-- =============================================================================
-- 1510 — free disk space on the Helm server
--
-- Nolan asked (2026-12-11) whether Helm can see how much disk is left on the
-- host it runs on. It can, without any new access to the host: everything
-- Helm keeps (the database, documents, exports, Docker's images) sits in
-- Docker's storage on the host's disk, and a process can ask the kernel how
-- full the filesystem under any path it can see is (statfs). So:
--
--   * The WORKER measures every few minutes the filesystems under its own
--     volumes (documents, exports, anchors, passphrases: the same Docker
--     volume folder as the database) and under its own root (Docker's image
--     and container storage), and records them with helm.record_host_disk().
--   * The BACKUP SERVICE does the same for the backups folder, which is a
--     plain host folder and may be on another disk.
--   * Paths that turn out to share a filesystem are reported as one disk.
--
-- No Docker socket, no host mount, nothing new in docker-compose.yml.
--
-- What is stored is sizes and what each disk holds in Helm's own words
-- ("Database and documents", "Backups"). Never a host path.
--
-- LOW SPACE is under a tenant's warning levels (default: below 10% or below
-- 5 GB free). The worker then writes the audit event host.disk_low once a day
-- while it lasts, which the ordinary fan-out turns into:
--   * the bell, for people who get "The machinery needs looking at", and
--   * the new outbound event system.disk_low, for any email / Teams /
--     Discord / Slack destination subscribed to it.
-- The watchdog (1440) also reports it, as problem code disk_low.
--
-- The dashboard gains the widget key 'host_disk'.
-- =============================================================================

SET search_path = public, extensions;

-- -----------------------------------------------------------------------------
-- What was measured. Not tenant data: one row per measuring service.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS helm_host_disk (
  source          text PRIMARY KEY CHECK (source IN ('worker', 'backup')),
  measured_at     timestamptz NOT NULL DEFAULT now(),
  -- [{key, holds: [..], totalBytes, freeBytes, usedBytes}]
  disks           jsonb NOT NULL,
  -- The database's own size, from the worker (pg_database_size).
  database_bytes  bigint,
  CONSTRAINT helm_host_disk_disks_array CHECK (jsonb_typeof(disks) = 'array'),
  CONSTRAINT helm_host_disk_disks_small CHECK (jsonb_array_length(disks) <= 16)
);

COMMENT ON TABLE helm_host_disk IS
  'Free space on the Helm server''s disks, as each service last measured it '
  '(1510). Written only by helm.record_host_disk(); read through '
  'helm.host_disk_view() and helm.watchdog_status().';

REVOKE ALL ON helm_host_disk FROM PUBLIC, helm_app, helm_auth, helm_worker, helm_key_admin, helm_auditor;

-- Returns every source's latest disks measured in the last two hours (this
-- one included), so the worker can judge the backups disk too without being
-- granted the table.
CREATE OR REPLACE FUNCTION helm.record_host_disk(p_source text, p_disks jsonb, p_database_bytes bigint)
  RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  d jsonb;
BEGIN
  IF p_source NOT IN ('worker', 'backup') THEN
    RAISE EXCEPTION 'helm: % is not a disk source', p_source USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF jsonb_typeof(p_disks) <> 'array' OR jsonb_array_length(p_disks) > 16 THEN
    RAISE EXCEPTION 'helm: disks must be an array of at most 16' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR d IN SELECT * FROM jsonb_array_elements(p_disks) LOOP
    IF jsonb_typeof(d) <> 'object'
       OR jsonb_typeof(d -> 'key') <> 'string' OR length(d ->> 'key') > 80
       OR jsonb_typeof(d -> 'holds') <> 'array' OR jsonb_array_length(d -> 'holds') > 8
       OR jsonb_typeof(d -> 'totalBytes') <> 'number' OR (d ->> 'totalBytes')::numeric < 0
       OR jsonb_typeof(d -> 'freeBytes') <> 'number' OR (d ->> 'freeBytes')::numeric < 0
       OR jsonb_typeof(d -> 'usedBytes') <> 'number' OR (d ->> 'usedBytes')::numeric < 0 THEN
      RAISE EXCEPTION 'helm: a disk entry is malformed' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(d -> 'holds') h
               WHERE jsonb_typeof(h) <> 'string' OR length(h #>> '{}') > 60) THEN
      RAISE EXCEPTION 'helm: a disk''s contents are malformed' USING ERRCODE = 'invalid_parameter_value';
    END IF;
  END LOOP;

  INSERT INTO helm_host_disk (source, measured_at, disks, database_bytes)
  VALUES (p_source, now(), p_disks, p_database_bytes)
  ON CONFLICT (source) DO UPDATE SET
    measured_at = EXCLUDED.measured_at,
    disks = EXCLUDED.disks,
    -- The backup service does not measure the database; keep the worker's.
    database_bytes = coalesce(EXCLUDED.database_bytes, helm_host_disk.database_bytes);

  RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object(
            'source', d.source, 'measuredAt', d.measured_at, 'disks', d.disks) ORDER BY d.source), '[]'::jsonb)
          FROM helm_host_disk d WHERE d.measured_at > now() - interval '2 hours');
END;
$$;
REVOKE ALL ON FUNCTION helm.record_host_disk(text, jsonb, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.record_host_disk(text, jsonb, bigint) TO helm_worker;

-- -----------------------------------------------------------------------------
-- When to warn, per tenant.
-- -----------------------------------------------------------------------------
CREATE TABLE host_disk_setting (
  tenant_id     uuid PRIMARY KEY REFERENCES tenant(id) ON DELETE CASCADE,
  warn_percent  integer NOT NULL DEFAULT 10,
  warn_gb       integer NOT NULL DEFAULT 5,
  notify        boolean NOT NULL DEFAULT true,
  -- When the last low-space notice went out; NULL while there is room.
  alerted_at    timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    uuid REFERENCES app_user(id) ON DELETE SET NULL,
  CONSTRAINT host_disk_percent_range CHECK (warn_percent BETWEEN 0 AND 50),
  CONSTRAINT host_disk_gb_range CHECK (warn_gb BETWEEN 0 AND 10000)
);

COMMENT ON TABLE host_disk_setting IS
  'Below how much free space the server counts as low on disk, and whether to '
  'say so (1510). Written only through helm.set_host_disk_setting() and the '
  'worker''s helm.note_host_disk().';

SELECT helm.apply_tenant_rls('host_disk_setting', false, 100, NULL);
REVOKE ALL ON host_disk_setting FROM PUBLIC, helm_app, helm_auth, helm_worker, helm_key_admin, helm_auditor;

-- Who may see the server's disks: administrators and people who read the
-- audit log. Not a client's own staff.
CREATE OR REPLACE FUNCTION helm.can_see_host_disk() RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
  SELECT helm.has_permission('tenant:write') OR helm.has_permission('audit:read');
$$;
REVOKE ALL ON FUNCTION helm.can_see_host_disk() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.can_see_host_disk() TO helm_app;

CREATE OR REPLACE FUNCTION helm.host_disk_view() RETURNS jsonb
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := helm.require_tenant_id();
  v_sources jsonb;
  v_setting jsonb;
BEGIN
  IF NOT helm.can_see_host_disk() THEN
    RAISE EXCEPTION 'helm: the server''s disk space is shown to administrators'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'source', d.source, 'measuredAt', d.measured_at, 'disks', d.disks,
    'databaseBytes', d.database_bytes
  ) ORDER BY d.source), '[]'::jsonb) INTO v_sources
  FROM helm_host_disk d;

  SELECT jsonb_build_object(
    'warnPercent', coalesce(s.warn_percent, 10),
    'warnGb', coalesce(s.warn_gb, 5),
    'notify', coalesce(s.notify, true),
    'alertedAt', s.alerted_at
  ) INTO v_setting
  FROM (SELECT 1) one
  LEFT JOIN host_disk_setting s ON s.tenant_id = v_tenant;

  RETURN jsonb_build_object('now', now(), 'sources', v_sources, 'setting', v_setting);
END;
$$;
REVOKE ALL ON FUNCTION helm.host_disk_view() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.host_disk_view() TO helm_app;

CREATE OR REPLACE FUNCTION helm.set_host_disk_setting(p_percent integer, p_gb integer, p_notify boolean)
  RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := helm.require_tenant_id();
BEGIN
  IF NOT helm.has_permission('tenant:write') THEN
    RAISE EXCEPTION 'helm: disk space warnings are changed by tenant administrators (tenant:write)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_percent IS NULL OR p_percent NOT BETWEEN 0 AND 50 THEN
    RAISE EXCEPTION 'helm: pick between 0 and 50 percent' USING ERRCODE = 'check_violation';
  END IF;
  IF p_gb IS NULL OR p_gb NOT BETWEEN 0 AND 10000 THEN
    RAISE EXCEPTION 'helm: pick between 0 and 10000 GB' USING ERRCODE = 'check_violation';
  END IF;

  INSERT INTO host_disk_setting (tenant_id, warn_percent, warn_gb, notify, updated_at, updated_by)
  VALUES (v_tenant, p_percent, p_gb, coalesce(p_notify, true), now(),
          (SELECT id FROM app_user WHERE id = helm.current_actor_id()))
  ON CONFLICT (tenant_id) DO UPDATE SET
    warn_percent = EXCLUDED.warn_percent,
    warn_gb = EXCLUDED.warn_gb,
    notify = EXCLUDED.notify,
    -- New levels are a fresh start: the next check says so again if still low.
    alerted_at = NULL,
    updated_at = EXCLUDED.updated_at,
    updated_by = EXCLUDED.updated_by;

  PERFORM helm.audit('host.disk_settings_saved', 'tenant', v_tenant, 'success', NULL, NULL, NULL,
    jsonb_build_object('warn_percent', p_percent, 'warn_gb', p_gb, 'notify', coalesce(p_notify, true)));
END;
$$;
REVOKE ALL ON FUNCTION helm.set_host_disk_setting(integer, integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.set_host_disk_setting(integer, integer, boolean) TO helm_app;

-- -----------------------------------------------------------------------------
-- The worker's side: every active tenant's levels, then one call per tenant,
-- in that tenant's context, with what is low (or nothing).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.host_disk_tenants()
  RETURNS TABLE (tenant_id uuid, worker_actor_id uuid, warn_percent integer, warn_gb integer, notify boolean)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
  SELECT t.id, helm.worker_actor(t.id, 'system_alerts'),
         coalesce(s.warn_percent, 10), coalesce(s.warn_gb, 5), coalesce(s.notify, true)
  FROM tenant t
  LEFT JOIN host_disk_setting s ON s.tenant_id = t.id
  WHERE t.status = 'active'
    AND helm.worker_actor(t.id, 'system_alerts') IS NOT NULL
  ORDER BY t.id;
$$;
REVOKE ALL ON FUNCTION helm.host_disk_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.host_disk_tenants() TO helm_worker;

-- p_low: the worst low disk, in words, or NULL when every disk has room.
-- Returns true when a notice went out. Once a day while space stays low;
-- room again resets it, so the next shortage is news straight away.
CREATE OR REPLACE FUNCTION helm.note_host_disk(p_low jsonb) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := helm.require_tenant_id();
  v_setting host_disk_setting;
  v_meta jsonb;
BEGIN
  SELECT * INTO v_setting FROM host_disk_setting WHERE tenant_id = v_tenant FOR UPDATE;

  IF p_low IS NULL OR jsonb_typeof(p_low) <> 'object' THEN
    IF v_setting.alerted_at IS NOT NULL THEN
      UPDATE host_disk_setting SET alerted_at = NULL WHERE tenant_id = v_tenant;
    END IF;
    RETURN false;
  END IF;

  IF v_setting.tenant_id IS NOT NULL AND NOT v_setting.notify THEN
    RETURN false;
  END IF;
  IF v_setting.alerted_at IS NOT NULL AND v_setting.alerted_at > now() - interval '23 hours 30 minutes' THEN
    RETURN false;
  END IF;

  -- Only these keys, as short strings; the allow-list in
  -- notification_payload() is the second lock.
  SELECT coalesce(jsonb_object_agg(k, left(p_low ->> k, 80)), '{}'::jsonb) INTO v_meta
  FROM unnest(ARRAY['disk', 'free', 'total', 'free_percent', 'threshold']) k
  WHERE p_low ? k;

  INSERT INTO host_disk_setting (tenant_id, alerted_at) VALUES (v_tenant, now())
  ON CONFLICT (tenant_id) DO UPDATE SET alerted_at = EXCLUDED.alerted_at;

  PERFORM helm.audit('host.disk_low', 'tenant', v_tenant, 'error', NULL, NULL, NULL, v_meta);
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION helm.note_host_disk(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.note_host_disk(jsonb) TO helm_worker;

-- -----------------------------------------------------------------------------
-- Notifications: the event system.disk_low. Each function below is the
-- latest definition (0870, 0420, 0700) with one addition marked 1510.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.notification_events() RETURNS text[]
  LANGUAGE sql IMMUTABLE
  SET search_path = public, extensions, pg_catalog, pg_temp
AS $$
  SELECT ARRAY[
    'export.requested',
    'export.rendered',
    'export.downloaded',
    'export.revoked',
    'secret.revealed',
    'access.denied',
    'expiration.warning',
    'integration.failed',
    'key.rotated',
    -- 0870: checklist work, for team channels.
    'task.assigned',
    'task.overdue',
    -- 1510: the Helm server running out of disk.
    'system.disk_low'
  ]::text[];
$$;

CREATE OR REPLACE FUNCTION helm.notification_event_for(p_action text, p_outcome audit_outcome)
  RETURNS text
  LANGUAGE sql IMMUTABLE
  SET search_path = public, extensions, pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN p_action = 'export.requested'  AND p_outcome = 'success' THEN 'export.requested'
    WHEN p_action = 'export.rendered'   AND p_outcome = 'success' THEN 'export.rendered'
    WHEN p_action = 'export.downloaded' AND p_outcome = 'success' THEN 'export.downloaded'
    WHEN p_action = 'export.revoked'    AND p_outcome = 'success' THEN 'export.revoked'
    WHEN p_action = 'secret.revealed'   AND p_outcome = 'success' THEN 'secret.revealed'
    -- Every refusal, from any surface, under one subscription. Somebody
    -- watching for an attack does not want to pick three checkboxes and miss
    -- the fourth kind of denial added later.
    WHEN p_action IN ('secret.reveal_denied', 'secret.write_denied', 'export.download_denied')
      THEN 'access.denied'
    WHEN p_action = 'integration.sync_finished' AND p_outcome <> 'success' THEN 'integration.failed'
    WHEN p_action IN ('key.rotation_started', 'key.kek_rewrapped', 'key.retired')
      THEN 'key.rotated'
    -- 1510. Raised by the worker's disk check, once a day while it lasts.
    WHEN p_action = 'host.disk_low' THEN 'system.disk_low'
    ELSE NULL
  END;
$$;

CREATE OR REPLACE FUNCTION helm.notification_payload(p_event text, p_metadata jsonb)
  RETURNS jsonb
  LANGUAGE sql IMMUTABLE
  SET search_path = public, extensions, pg_catalog, pg_temp
AS $$
  SELECT coalesce(
    jsonb_object_agg(k, p_metadata -> k) FILTER (WHERE p_metadata ? k),
    '{}'::jsonb)
  FROM unnest(
    CASE p_event
      WHEN 'export.requested' THEN
        ARRAY['kind', 'format', 'include_secrets', 'expires_in_hours']
      WHEN 'export.rendered' THEN
        ARRAY['record_count', 'secret_count', 'byte_size', 'omissions', 'encryption_method']
      WHEN 'export.downloaded' THEN
        ARRAY['download_number', 'byte_size']
      WHEN 'export.revoked' THEN
        ARRAY['previous_status', 'downloads']
      WHEN 'secret.revealed' THEN
        ARRAY['purpose', 'sensitivity', 'label', 'version', 'step_up']
      WHEN 'access.denied' THEN
        ARRAY['cause', 'purpose', 'sensitivity', 'required_rank', 'actor_rank']
      WHEN 'integration.failed' THEN
        ARRAY['provider', 'error', 'consecutive_failures']
      WHEN 'key.rotated' THEN
        ARRAY['generation', 'data_key_id', 'wrap_provider']
      WHEN 'expiration.warning' THEN
        ARRAY['kind', 'label', 'days_remaining', 'severity', 'expires_at']
      -- Names and a date: what the work is and who has it. Never a step's
      -- note, which is free text somebody may have pasted anything into.
      WHEN 'task.assigned' THEN
        ARRAY['run', 'procedure', 'step', 'assignee', 'due_at']
      WHEN 'task.overdue' THEN
        ARRAY['run', 'procedure', 'step', 'assignee', 'due_at']
      -- 1510. Sizes and a share, already in words; never a path on the host.
      WHEN 'system.disk_low' THEN
        ARRAY['disk', 'free', 'total', 'free_percent', 'threshold']
      ELSE ARRAY[]::text[]
    END
  ) AS k;
$$;

CREATE OR REPLACE FUNCTION helm.notification_subject(
  p_event   text,
  p_actor   text,
  p_org     text,
  p_payload jsonb
) RETURNS text
  LANGUAGE sql IMMUTABLE
  SET search_path = public, extensions, pg_catalog, pg_temp
AS $$
  SELECT CASE p_event
    WHEN 'export.requested' THEN
      format('%s requested a%s export for %s',
             p_actor,
             CASE WHEN p_payload ->> 'include_secrets' = 'true'
                  THEN ' CREDENTIAL-BEARING' ELSE 'n' END,
             coalesce(p_org, 'the tenant'))
    WHEN 'export.rendered' THEN
      format('An export for %s finished: %s records, %s credentials',
             coalesce(p_org, 'the tenant'),
             coalesce(p_payload ->> 'record_count', '0'),
             coalesce(p_payload ->> 'secret_count', '0'))
    WHEN 'export.downloaded' THEN
      format('%s downloaded an export for %s (download #%s)',
             p_actor, coalesce(p_org, 'the tenant'),
             coalesce(p_payload ->> 'download_number', '1'))
    WHEN 'export.revoked' THEN
      format('%s revoked an export for %s', p_actor, coalesce(p_org, 'the tenant'))
    WHEN 'secret.revealed' THEN
      format('%s revealed %s (%s) for %s',
             p_actor,
             coalesce(p_payload ->> 'label', 'a credential'),
             coalesce(p_payload ->> 'sensitivity', 'standard'),
             coalesce(p_payload ->> 'purpose', 'view'))
    WHEN 'access.denied' THEN
      format('%s was refused: %s',
             p_actor, coalesce(p_payload ->> 'cause', 'not permitted'))
    WHEN 'integration.failed' THEN
      format('The %s sync for %s is failing',
             coalesce(p_payload ->> 'provider', 'integration'),
             coalesce(p_org, 'the tenant'))
    WHEN 'key.rotated' THEN
      format('%s moved a tenant encryption key', p_actor)
    WHEN 'expiration.warning' THEN
      format('%s: %s %s',
             coalesce(p_org, 'the tenant'),
             coalesce(p_payload ->> 'label', 'an item'),
             CASE
               WHEN (p_payload ->> 'days_remaining')::int < 0
                 THEN format('expired %s day(s) ago', abs((p_payload ->> 'days_remaining')::int))
               WHEN (p_payload ->> 'days_remaining')::int = 0 THEN 'expires today'
               ELSE format('expires in %s day(s)', p_payload ->> 'days_remaining')
             END)
    WHEN 'task.assigned' THEN
      format('%s: %s was assigned work on “%s”',
             coalesce(p_org, 'the tenant'),
             coalesce(p_payload ->> 'assignee', 'somebody'),
             coalesce(p_payload ->> 'run', 'a checklist'))
    WHEN 'task.overdue' THEN
      format('%s: “%s” is overdue on “%s” (%s)',
             coalesce(p_org, 'the tenant'),
             coalesce(p_payload ->> 'step', 'a step'),
             coalesce(p_payload ->> 'run', 'a checklist'),
             coalesce(p_payload ->> 'assignee', 'unassigned'))
    WHEN 'system.disk_low' THEN
      format('The Helm server is low on disk space: %s free of %s (%s%%) on the %s disk',
             coalesce(p_payload ->> 'free', '?'),
             coalesce(p_payload ->> 'total', '?'),
             coalesce(p_payload ->> 'free_percent', '?'),
             lower(coalesce(p_payload ->> 'disk', 'data')))
    ELSE format('%s: %s', p_event, p_actor)
  END;
$$;

CREATE OR REPLACE FUNCTION helm.notification_kind_for_event(p_event text)
  RETURNS text
  LANGUAGE sql IMMUTABLE
AS $$
  SELECT CASE p_event
    WHEN 'export.requested'    THEN 'export_activity'
    WHEN 'export.rendered'     THEN 'export_activity'
    WHEN 'export.downloaded'   THEN 'export_activity'
    WHEN 'export.revoked'      THEN 'export_activity'
    WHEN 'secret.revealed'     THEN 'credential_access'
    WHEN 'access.denied'       THEN 'credential_access'
    WHEN 'expiration.warning'  THEN 'expiring_soon'
    WHEN 'integration.failed'  THEN 'operations'
    WHEN 'key.rotated'         THEN 'operations'
    WHEN 'system.disk_low'     THEN 'operations'
  END;
$$;

-- -----------------------------------------------------------------------------
-- The watchdog (1440), now with the disks: problem code disk_low.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.watchdog_status(p_prefix text, p_hash bytea)
  RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_token  watchdog_token;
  v_tenant tenant;
  v_worker jsonb;
  v_syncs  jsonb;
  v_disks  jsonb;
  v_limits jsonb;
BEGIN
  SELECT * INTO v_token FROM watchdog_token WHERE token_prefix = p_prefix;
  IF v_token.id IS NULL OR v_token.token_hash <> p_hash OR v_token.revoked_at IS NOT NULL THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_tenant FROM tenant WHERE id = v_token.tenant_id;
  IF v_tenant.id IS NULL OR v_tenant.status <> 'active' THEN
    RETURN NULL;
  END IF;

  UPDATE watchdog_token SET last_used_at = now(), use_count = use_count + 1 WHERE id = v_token.id;

  -- The most recently seen worker process (1310). Not tenant data.
  SELECT jsonb_build_object(
    'seenAt', h.seen_at,
    'startedAt', h.started_at,
    'running', h.running,
    'lockedOut', h.locked_out
  ) INTO v_worker
  FROM helm_worker_heartbeat h
  ORDER BY h.seen_at DESC
  LIMIT 1;

  -- One entry per sync-enabled connection, WITHOUT its name or client. When
  -- it is due mirrors helm.sync_due (1260): the interval, stretched by the
  -- failure back-off, after the last attempt; a connection never synced is
  -- due from when it was made. A Sync now (1310) is due from when it was
  -- asked for. A run in progress is not "late": the job checks cover it.
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'provider', c.provider,
    'failures', c.consecutive_failures,
    'lastSuccessAt', c.last_success_at,
    'dueAt', CASE
      WHEN q.requested_at IS NOT NULL THEN q.requested_at
      ELSE coalesce(c.last_sync_at
                      + make_interval(mins => c.sync_interval_minutes
                                              * least(2 ^ least(c.consecutive_failures, 5), 32)::integer),
                    c.created_at)
      END,
    'runningSince', r.started_at
  ) ORDER BY c.provider, c.created_at), '[]'::jsonb) INTO v_syncs
  FROM integration_connection c
  LEFT JOIN LATERAL (
    SELECT max(s.started_at) AS started_at FROM integration_sync_run s
    WHERE s.connection_id = c.id AND s.status = 'running'
  ) r ON true
  LEFT JOIN LATERAL (
    SELECT min(coalesce(s.requested_at, now())) AS requested_at FROM integration_sync_run s
    WHERE s.connection_id = c.id AND s.status = 'queued'
  ) q ON true
  WHERE c.tenant_id = v_token.tenant_id
    AND c.sync_enabled AND c.disabled_at IS NULL AND c.status <> 'disabled';

  -- 1510: free space on the server's disks, as the worker and the backup
  -- service last measured it, and this tenant's warning levels. Sizes only:
  -- what each disk holds is said in Helm's own words, never a host path.
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'source', d.source, 'measuredAt', d.measured_at, 'disks', d.disks
  ) ORDER BY d.source), '[]'::jsonb) INTO v_disks
  FROM helm_host_disk d;

  SELECT jsonb_build_object(
    'warnPercent', coalesce(s.warn_percent, 10),
    'warnGb', coalesce(s.warn_gb, 5)
  ) INTO v_limits
  FROM (SELECT 1) one
  LEFT JOIN host_disk_setting s ON s.tenant_id = v_token.tenant_id;

  RETURN jsonb_build_object(
    'now', now(),
    'worker', v_worker,
    'syncs', v_syncs,
    'disks', v_disks,
    'diskLimits', v_limits
  );
END;
$$;

-- -----------------------------------------------------------------------------
-- The dashboard widget. Every key from 1470, plus 'host_disk'.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.dashboard_layout_valid(p_widgets jsonb)
  RETURNS boolean
  LANGUAGE sql IMMUTABLE
  SET search_path = public, extensions, pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN jsonb_typeof(p_widgets) <> 'array' THEN false
    WHEN jsonb_array_length(p_widgets) > 20 THEN false
    ELSE NOT EXISTS (
           SELECT 1 FROM jsonb_array_elements_text(p_widgets) AS w(key)
           WHERE w.key NOT IN (
             'favorites', 'recently_viewed', 'expirations', 'audit_activity',
             'client_health', 'quick_actions', 'usage_summary', 'sync_status',
             'integration_health', 'device_attention', 'expiring_domains',
             'expiring_warranties', 'notifications', 'my_tasks',
             'sentinelone_threats', 'device_lifecycle', 'network_map', 'host_disk'
           )
         )
         AND (SELECT count(DISTINCT w.key) FROM jsonb_array_elements_text(p_widgets) AS w(key))
             = jsonb_array_length(p_widgets)
  END;
$$;

DO $guard$
BEGIN
  IF NOT helm.dashboard_layout_valid('["host_disk", "network_map", "device_lifecycle"]'::jsonb) THEN
    RAISE EXCEPTION 'helm: dashboard_layout_valid() refuses host_disk';
  END IF;
  IF helm.notification_event_for('host.disk_low', 'error') IS DISTINCT FROM 'system.disk_low' THEN
    RAISE EXCEPTION 'helm: host.disk_low does not reach system.disk_low';
  END IF;
  IF helm.notification_kind_for_event('system.disk_low') IS DISTINCT FROM 'operations' THEN
    RAISE EXCEPTION 'helm: system.disk_low has no bell';
  END IF;
  IF NOT ('system.disk_low' = ANY (helm.notification_events())) THEN
    RAISE EXCEPTION 'helm: system.disk_low is not subscribable';
  END IF;
END;
$guard$;
