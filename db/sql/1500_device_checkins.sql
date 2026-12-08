-- =============================================================================
-- 1500  Device check-ins: agents that went quiet, reinstalled agents, likely
--       duplicates, and devices that look like they are somewhere else
-- =============================================================================
--
-- Asked for by the MSP: "say a device doesn't check in to SentinelOne for a
-- while… how do we know it hasn't been decommissioned, or that there's a
-- duplicate agent? And what if it changes public IPs, will it stay at that
-- site?" Before this, the only signal was a 30-day rule on one dashboard
-- widget, a reinstalled SentinelOne agent made a second device with the same
-- serial number, and nothing compared a device's public IP with its location.
--
-- WHAT THIS STORES. Very little; the checks themselves are worked out when a
-- page is read (src/lib/devices/checkins.ts), as the network sketch's are:
--
--   * device_checkin_setting — after how many days an agent counts as "not
--     checking in" (default 14), and whether to ring the bell about it.
--   * external_identity_superseded — agent ids Helm has replaced on a device,
--     by a reinstall it recognised or by a person's Merge. A sync that meets
--     one again skips it rather than making the device a second time.
--   * device_check_dismissal — the answer when somebody says "not a
--     duplicate", "not this location", "ignore until it checks in again".
--
-- A DEVICE NEVER MOVES ON ITS OWN. Its location and its client stay what a
-- person set. A public IP that belongs to another location, or a SentinelOne
-- site that now maps to another client, is shown as a hint with a button.
--
-- A REINSTALL IS RECOGNISED ONLY WHEN IT IS UNAMBIGUOUS (helm.claim_agent):
-- the same client, the same serial number, exactly one device with an agent
-- of this connection, and the old agent's last check-in no later than an hour
-- after the new agent was registered. Anything less certain is left as two
-- devices and shown as a likely duplicate, for a person to Merge.
--
-- MERGE (helm.merge_devices) moves the integration links of one device onto
-- another and archives the one given up, which a person can restore. Notes,
-- documents and links on the archived one stay with it.
-- =============================================================================

SET search_path = public, extensions;

-- -----------------------------------------------------------------------------
-- Settings.
-- -----------------------------------------------------------------------------
CREATE TABLE device_checkin_setting (
  tenant_id         uuid PRIMARY KEY REFERENCES tenant(id) ON DELETE CASCADE,
  stale_after_days  integer NOT NULL DEFAULT 14,
  notify            boolean NOT NULL DEFAULT false,
  -- Up to when the bell has been rung, so each device is announced once.
  notified_through  timestamptz,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  updated_by        uuid REFERENCES app_user(id) ON DELETE SET NULL,
  CONSTRAINT device_checkin_days_range CHECK (stale_after_days BETWEEN 1 AND 365)
);

COMMENT ON TABLE device_checkin_setting IS
  'When an agent counts as not checking in, and whether to say so in the bell '
  '(1500). Written only through helm.set_device_checkin_setting().';

SELECT helm.apply_tenant_rls('device_checkin_setting', false, 100, NULL);
REVOKE ALL ON device_checkin_setting FROM PUBLIC, helm_app, helm_auth, helm_worker, helm_key_admin, helm_auditor;
GRANT SELECT ON device_checkin_setting TO helm_app;

-- The threshold, for anybody: a client's own staff see the same "not seen"
-- badge a technician does, so the number cannot be tenant-wide-only.
CREATE OR REPLACE FUNCTION helm.device_stale_after_days() RETURNS integer
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
  SELECT coalesce(
    (SELECT stale_after_days FROM device_checkin_setting WHERE tenant_id = helm.current_tenant_id()),
    14);
$$;
REVOKE ALL ON FUNCTION helm.device_stale_after_days() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.device_stale_after_days() TO helm_app;

CREATE OR REPLACE FUNCTION helm.set_device_checkin_setting(p_days integer, p_notify boolean) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := helm.require_tenant_id();
BEGIN
  IF NOT helm.has_permission('tenant:write') THEN
    RAISE EXCEPTION 'helm: device check-in settings are changed by tenant administrators (tenant:write)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_days IS NULL OR p_days NOT BETWEEN 1 AND 365 THEN
    RAISE EXCEPTION 'helm: pick between 1 and 365 days' USING ERRCODE = 'check_violation';
  END IF;

  INSERT INTO device_checkin_setting (tenant_id, stale_after_days, notify, notified_through, updated_at, updated_by)
  VALUES (v_tenant, p_days, coalesce(p_notify, false),
          -- Turning the bell on starts from now: no backlog of old news.
          CASE WHEN p_notify THEN now() END,
          now(), (SELECT id FROM app_user WHERE id = helm.current_actor_id()))
  ON CONFLICT (tenant_id) DO UPDATE SET
    stale_after_days = EXCLUDED.stale_after_days,
    notify = EXCLUDED.notify,
    notified_through = CASE
      WHEN EXCLUDED.notify AND NOT device_checkin_setting.notify THEN now()
      WHEN EXCLUDED.notify THEN device_checkin_setting.notified_through
    END,
    updated_at = EXCLUDED.updated_at,
    updated_by = EXCLUDED.updated_by;

  PERFORM helm.audit('device.checkin_settings_saved', 'tenant', v_tenant, 'success', NULL, NULL, NULL,
    jsonb_build_object('stale_after_days', p_days, 'notify', coalesce(p_notify, false)));
END;
$$;
REVOKE ALL ON FUNCTION helm.set_device_checkin_setting(integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.set_device_checkin_setting(integer, boolean) TO helm_app;

-- -----------------------------------------------------------------------------
-- An agent's own last check-in, from the profile its sync keeps.
--
-- Per agent, not device.last_seen_at, which is the latest of every agent on
-- the machine: a dead SentinelOne agent on a PC Action1 still hears from is
-- exactly what needs finding. NULL for anything else (Proxmox, NinjaOne, and
-- profiles written before the sync started recording it).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.agent_last_seen(p_type text, p_profile jsonb) RETURNS timestamptz
  LANGUAGE plpgsql STABLE
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v text := CASE p_type
    WHEN 'sentinelone_agent' THEN p_profile ->> 'lastActiveAt'
    WHEN 'action1_device'    THEN p_profile ->> 'lastSeenAt'
  END;
BEGIN
  IF v IS NULL OR v !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}' THEN RETURN NULL; END IF;
  RETURN v::timestamptz;
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$$;
GRANT EXECUTE ON FUNCTION helm.agent_last_seen(text, jsonb) TO helm_app;

-- Every agent link that counts: a sync that is switched on, a device that is
-- not archived. Read under the caller's RLS (external_identity shows to
-- tenant-wide people only), so a client's own staff simply see none.
CREATE VIEW device_agent_checkin WITH (security_invoker = true) AS
SELECT ei.tenant_id, n.organization_id, ei.node_id, ei.id AS identity_id, ei.connection_id,
       c.provider::text AS provider, ei.external_type, ei.external_id,
       helm.agent_last_seen(ei.external_type, ei.profile) AS last_seen_at,
       (ei.profile ->> 'retiredAt') AS retired_at,
       ei.profile
FROM external_identity ei
JOIN integration_connection c ON c.id = ei.connection_id
JOIN asset_node n ON n.id = ei.node_id
WHERE ei.external_type IN ('sentinelone_agent', 'action1_device')
  AND c.sync_enabled AND c.disabled_at IS NULL
  AND n.archived_at IS NULL;

GRANT SELECT ON device_agent_checkin TO helm_app;
COMMENT ON VIEW device_agent_checkin IS
  'One row per live agent link with its own last check-in (1500).';

-- -----------------------------------------------------------------------------
-- Agent ids a device no longer follows.
-- -----------------------------------------------------------------------------
CREATE TABLE external_identity_superseded (
  tenant_id      uuid NOT NULL,
  connection_id  uuid NOT NULL,
  external_type  text NOT NULL,
  external_id    text NOT NULL,
  node_id        uuid NOT NULL,
  reason         text NOT NULL,
  last_seen_at   timestamptz,
  superseded_at  timestamptz NOT NULL DEFAULT now(),
  superseded_by  uuid REFERENCES app_user(id) ON DELETE SET NULL,

  PRIMARY KEY (connection_id, external_type, external_id),
  CONSTRAINT external_identity_superseded_connection_fk FOREIGN KEY (connection_id, tenant_id)
    REFERENCES integration_connection (id, tenant_id) ON DELETE CASCADE,
  CONSTRAINT external_identity_superseded_node_fk FOREIGN KEY (node_id, tenant_id)
    REFERENCES asset_node (id, tenant_id) ON DELETE CASCADE,
  CONSTRAINT external_identity_superseded_reason CHECK (reason IN ('reinstall', 'merge'))
);
CREATE INDEX external_identity_superseded_node_idx ON external_identity_superseded (node_id);

SELECT helm.apply_tenant_rls('external_identity_superseded', false, 100, NULL);
REVOKE ALL ON external_identity_superseded FROM PUBLIC, helm_app, helm_auth, helm_worker, helm_key_admin, helm_auditor;
GRANT SELECT ON external_identity_superseded TO helm_app;
GRANT SELECT ON external_identity_superseded TO helm_auditor;

COMMENT ON TABLE external_identity_superseded IS
  'Agent ids replaced on a device by a recognised reinstall or a Merge (1500). '
  'A sync meeting one skips it. Written only by helm.claim_agent() and '
  'helm.merge_devices().';

-- -----------------------------------------------------------------------------
-- helm.claim_agent — asked by a sync BEFORE it upserts an agent.
--
--   'superseded'  skip it: this agent was replaced on its device.
--   'known'       this connection already follows it; upsert as usual.
--   'reinstalled' it replaces the agent a device had: the device's link now
--                 names it, and the old id is superseded. Upsert as usual.
--   'new'         nothing recognised; upsert as usual (adopt or create).
--
-- A reinstall: same client, same serial, exactly one live device of that
-- client with an agent of this connection, the incoming agent registered
-- no earlier than an hour before the old one last checked in, and checking in
-- later than it. The reverse (the old agent still listed in the console after
-- its replacement was linked) is recognised the same way and skipped.
-- Without a registration time there is no claim: Action1 gives none.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.claim_agent(
  p_connection_id   uuid,
  p_external_type   text,
  p_organization_id uuid,
  p_external_id     text,
  p_serial          text,
  p_last_seen       timestamptz,
  p_registered_at   timestamptz
) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant    uuid := helm.require_tenant_id();
  v_serial    text := nullif(btrim(p_serial), '');
  v_count     integer;
  v_old       external_identity%ROWTYPE;
  v_old_seen  timestamptz;
  v_old_reg   timestamptz;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM integration_connection
                 WHERE id = p_connection_id AND tenant_id = v_tenant) THEN
    RAISE EXCEPTION 'helm: no such connection' USING ERRCODE = 'no_data_found';
  END IF;

  IF EXISTS (SELECT 1 FROM external_identity_superseded
             WHERE connection_id = p_connection_id AND external_type = p_external_type
               AND external_id = p_external_id) THEN
    RETURN 'superseded';
  END IF;

  IF EXISTS (SELECT 1 FROM external_identity
             WHERE connection_id = p_connection_id AND external_type = p_external_type
               AND external_id = p_external_id) THEN
    RETURN 'known';
  END IF;

  IF v_serial IS NULL OR p_last_seen IS NULL THEN RETURN 'new'; END IF;

  SELECT count(*) INTO v_count
  FROM external_identity ei
  JOIN asset_node n ON n.id = ei.node_id
  JOIN device d ON d.id = n.id
  WHERE ei.connection_id = p_connection_id AND ei.external_type = p_external_type
    AND n.tenant_id = v_tenant AND n.organization_id = p_organization_id
    AND n.archived_at IS NULL
    AND lower(btrim(d.serial_number)) = lower(v_serial);
  IF v_count <> 1 THEN RETURN 'new'; END IF;

  SELECT ei.* INTO v_old
  FROM external_identity ei
  JOIN asset_node n ON n.id = ei.node_id
  JOIN device d ON d.id = n.id
  WHERE ei.connection_id = p_connection_id AND ei.external_type = p_external_type
    AND n.tenant_id = v_tenant AND n.organization_id = p_organization_id
    AND n.archived_at IS NULL
    AND lower(btrim(d.serial_number)) = lower(v_serial);

  v_old_seen := helm.agent_last_seen(p_external_type, v_old.profile);
  BEGIN
    v_old_reg := nullif(v_old.profile ->> 'registeredAt', '')::timestamptz;
  EXCEPTION WHEN others THEN
    v_old_reg := NULL;
  END;
  IF v_old_seen IS NULL THEN RETURN 'new'; END IF;

  -- The incoming agent replaced the linked one.
  IF p_registered_at IS NOT NULL
     AND v_old_seen <= p_registered_at + interval '1 hour'
     AND p_last_seen > v_old_seen THEN
    INSERT INTO external_identity_superseded
      (tenant_id, connection_id, external_type, external_id, node_id, reason, last_seen_at)
    VALUES (v_tenant, p_connection_id, p_external_type, v_old.external_id, v_old.node_id, 'reinstall', v_old_seen)
    ON CONFLICT DO NOTHING;
    -- The upsert that follows rewrites the profile and, with no hash, the
    -- observed fields (still only those this sync owns).
    UPDATE external_identity
    SET external_id = p_external_id, payload_sha256 = NULL
    WHERE id = v_old.id;
    PERFORM helm.audit('device.agent_reinstalled', 'asset_node', v_old.node_id, 'success',
      p_organization_id, v_old.node_id, NULL,
      jsonb_build_object('type', p_external_type, 'old_id', v_old.external_id, 'new_id', p_external_id));
    RETURN 'reinstalled';
  END IF;

  -- The incoming agent is the one that was replaced.
  IF v_old_reg IS NOT NULL
     AND p_last_seen <= v_old_reg + interval '1 hour'
     AND p_last_seen < v_old_seen THEN
    INSERT INTO external_identity_superseded
      (tenant_id, connection_id, external_type, external_id, node_id, reason, last_seen_at)
    VALUES (v_tenant, p_connection_id, p_external_type, p_external_id, v_old.node_id, 'reinstall', p_last_seen)
    ON CONFLICT DO NOTHING;
    RETURN 'superseded';
  END IF;

  RETURN 'new';
END;
$$;
REVOKE ALL ON FUNCTION helm.claim_agent(uuid, text, uuid, text, text, timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.claim_agent(uuid, text, uuid, text, text, timestamptz, timestamptz) TO helm_worker;

-- -----------------------------------------------------------------------------
-- helm.mark_agent_retired — the console says this agent is decommissioned or
-- uninstalled. The sync skips such agents, so without this the device would
-- only look quiet; with it the device says why. A later run that sees the
-- agent working again writes a fresh profile, which clears it.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.mark_agent_retired(
  p_connection_id uuid, p_external_type text, p_external_id text
) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := helm.require_tenant_id();
BEGIN
  UPDATE external_identity
  SET profile = coalesce(profile, '{}'::jsonb)
                || jsonb_build_object('retiredAt',
                     coalesce(profile ->> 'retiredAt',
                              to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))),
      last_synced_at = now()
  WHERE tenant_id = v_tenant AND connection_id = p_connection_id
    AND external_type = p_external_type AND external_id = p_external_id;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION helm.mark_agent_retired(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.mark_agent_retired(uuid, text, text) TO helm_worker;

-- -----------------------------------------------------------------------------
-- What a person said "no" to.
--
-- Keys: 'duplicate:<other node id>' (written both ways round), 'location:<site
-- id>', 'client:<organization id>', and 'stale:<last check-in>' so that
-- "ignore until it checks in again" lapses by itself once it does.
-- -----------------------------------------------------------------------------
CREATE TABLE device_check_dismissal (
  tenant_id        uuid NOT NULL,
  organization_id  uuid NOT NULL,
  node_id          uuid NOT NULL,
  key              text NOT NULL,
  dismissed_by     uuid REFERENCES app_user(id) ON DELETE SET NULL,
  dismissed_at     timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (node_id, key),
  CONSTRAINT device_check_dismissal_org_fk FOREIGN KEY (organization_id, tenant_id)
    REFERENCES organization (id, tenant_id) ON DELETE CASCADE,
  CONSTRAINT device_check_dismissal_node_fk FOREIGN KEY (node_id, tenant_id)
    REFERENCES asset_node (id, tenant_id) ON DELETE CASCADE,
  CONSTRAINT device_check_dismissal_key_ck CHECK (
    length(key) BETWEEN 6 AND 120 AND key ~ '^(duplicate|location|client|stale):'
  )
);

SELECT helm.apply_tenant_rls('device_check_dismissal', true, 40, NULL);
GRANT SELECT, INSERT, UPDATE, DELETE ON device_check_dismissal TO helm_app;
GRANT SELECT ON device_check_dismissal TO helm_auditor;

COMMENT ON TABLE device_check_dismissal IS
  'Device check hints a person dismissed (1500). The hints themselves are '
  'computed on read and never stored.';

-- -----------------------------------------------------------------------------
-- helm.merge_devices — keep one device, give up the other.
--
-- Each integration link on the one given up moves to the one kept. Where both
-- have a link of the same connection, the one that checked in last stays and
-- the other's agent id is superseded, so the sync does not bring it back.
-- A moved link keeps the field ownership the kept device's own link had, or
-- none, so fields a person or another sync filled stay as they are.
-- The device given up is archived (restorable), never deleted.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.merge_devices(p_keep uuid, p_other uuid) RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant  uuid := helm.require_tenant_id();
  v_keep    asset_node%ROWTYPE;
  v_other   asset_node%ROWTYPE;
  r         external_identity%ROWTYPE;
  v_mine    external_identity%ROWTYPE;
  v_moved   integer := 0;
  v_dropped integer := 0;
  v_r_seen  timestamptz;
  v_m_seen  timestamptz;
BEGIN
  IF NOT helm.has_permission('asset:write') OR NOT helm.is_tenant_wide() THEN
    RAISE EXCEPTION 'helm: merging devices needs asset:write across all clients'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_keep = p_other THEN
    RAISE EXCEPTION 'helm: pick two different devices' USING ERRCODE = 'check_violation';
  END IF;

  SELECT * INTO v_keep FROM asset_node WHERE id = p_keep AND tenant_id = v_tenant FOR UPDATE;
  SELECT * INTO v_other FROM asset_node WHERE id = p_other AND tenant_id = v_tenant FOR UPDATE;
  IF v_keep.id IS NULL OR v_other.id IS NULL
     OR v_keep.node_type <> 'device' OR v_other.node_type <> 'device' THEN
    RAISE EXCEPTION 'helm: no such device' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_keep.organization_id <> v_other.organization_id THEN
    RAISE EXCEPTION 'helm: only devices of the same client can be merged' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT helm.org_in_scope(v_keep.organization_id) THEN
    RAISE EXCEPTION 'helm: no such device' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_keep.archived_at IS NOT NULL OR v_other.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'helm: restore an archived device before merging it' USING ERRCODE = 'check_violation';
  END IF;

  FOR r IN SELECT * FROM external_identity WHERE node_id = p_other AND tenant_id = v_tenant LOOP
    SELECT * INTO v_mine FROM external_identity
    WHERE node_id = p_keep AND connection_id = r.connection_id AND external_type = r.external_type;

    IF v_mine.id IS NULL THEN
      UPDATE external_identity SET node_id = p_keep, applied = '{}'::jsonb, payload_sha256 = NULL
      WHERE id = r.id;
      v_moved := v_moved + 1;
    ELSE
      v_r_seen := helm.agent_last_seen(r.external_type, r.profile);
      v_m_seen := helm.agent_last_seen(v_mine.external_type, v_mine.profile);
      IF v_r_seen IS NOT NULL AND (v_m_seen IS NULL OR v_r_seen > v_m_seen) THEN
        -- The other device's agent is the live one: it takes over the kept
        -- device's link, field ownership included.
        INSERT INTO external_identity_superseded
          (tenant_id, connection_id, external_type, external_id, node_id, reason, last_seen_at, superseded_by)
        VALUES (v_tenant, v_mine.connection_id, v_mine.external_type, v_mine.external_id, p_keep, 'merge',
                v_m_seen, (SELECT id FROM app_user WHERE id = helm.current_actor_id()))
        ON CONFLICT DO NOTHING;
        DELETE FROM external_identity WHERE id = v_mine.id;
        UPDATE external_identity SET node_id = p_keep, applied = v_mine.applied, payload_sha256 = NULL
        WHERE id = r.id;
        v_moved := v_moved + 1;
      ELSE
        INSERT INTO external_identity_superseded
          (tenant_id, connection_id, external_type, external_id, node_id, reason, last_seen_at, superseded_by)
        VALUES (v_tenant, r.connection_id, r.external_type, r.external_id, p_keep, 'merge',
                v_r_seen, (SELECT id FROM app_user WHERE id = helm.current_actor_id()))
        ON CONFLICT DO NOTHING;
        DELETE FROM external_identity WHERE id = r.id;
      END IF;
      v_dropped := v_dropped + 1;
    END IF;
    v_mine := NULL;
  END LOOP;

  -- Earlier replacements follow the device too.
  UPDATE external_identity_superseded SET node_id = p_keep WHERE node_id = p_other AND tenant_id = v_tenant;

  UPDATE device SET last_seen_at = greatest(last_seen_at, (SELECT last_seen_at FROM device WHERE id = p_other))
  WHERE id = p_keep;

  UPDATE asset_node SET archived_at = now(), updated_at = now() WHERE id = p_other;
  DELETE FROM device_check_dismissal
  WHERE (node_id = p_keep AND key = 'duplicate:' || p_other::text)
     OR (node_id = p_other AND key = 'duplicate:' || p_keep::text);

  PERFORM helm.audit('device.merged', 'asset_node', p_keep, 'success', v_keep.organization_id, p_keep, NULL,
    jsonb_build_object('kept', p_keep, 'archived', p_other, 'archived_name', v_other.name,
                       'links_moved', v_moved, 'agents_superseded', v_dropped));

  RETURN jsonb_build_object('kept', p_keep, 'archived', p_other, 'moved', v_moved, 'superseded', v_dropped);
END;
$$;
REVOKE ALL ON FUNCTION helm.merge_devices(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.merge_devices(uuid, uuid) TO helm_app;

-- -----------------------------------------------------------------------------
-- helm.raise_device_checkin_notices — the hourly bell, across tenants.
--
-- For tenants that turned it on: devices whose newest live agent crossed the
-- threshold since the last pass, one bell row per pass with up to three names,
-- to the people who get "The machinery needs looking at" (operations).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.raise_device_checkin_notices() RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  s        record;
  v_now    timestamptz := now();
  v_count  integer;
  v_names  text;
  v_rows   integer;
  v_total  integer := 0;
BEGIN
  FOR s IN SELECT * FROM device_checkin_setting WHERE notify FOR UPDATE SKIP LOCKED LOOP
    WITH latest AS (
      SELECT ei.node_id, max(helm.agent_last_seen(ei.external_type, ei.profile)) AS seen
      FROM external_identity ei
      JOIN integration_connection c ON c.id = ei.connection_id
      JOIN asset_node n ON n.id = ei.node_id
      WHERE ei.tenant_id = s.tenant_id
        AND ei.external_type IN ('sentinelone_agent', 'action1_device')
        AND c.sync_enabled AND c.disabled_at IS NULL AND n.archived_at IS NULL
      GROUP BY ei.node_id
    ), crossed AS (
      SELECT l.node_id, n.name
      FROM latest l JOIN asset_node n ON n.id = l.node_id
      WHERE l.seen IS NOT NULL
        AND l.seen + make_interval(days => s.stale_after_days) <= v_now
        AND l.seen + make_interval(days => s.stale_after_days) > coalesce(s.notified_through, v_now)
        AND NOT EXISTS (SELECT 1 FROM device_check_dismissal x
                        WHERE x.node_id = l.node_id AND x.key LIKE 'stale:%')
    )
    SELECT count(*), string_agg(name, ', ' ORDER BY name) FILTER (WHERE rn <= 3)
    INTO v_count, v_names
    FROM (SELECT name, row_number() OVER (ORDER BY name) AS rn FROM crossed) c;

    IF v_count > 0 THEN
      INSERT INTO user_notification (tenant_id, user_id, kind, dedupe_key, subject, href, organization_id, occurred_at)
      SELECT s.tenant_id, a.user_id, 'operations',
             'checkins:' || to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24'),
             left(CASE WHEN v_count = 1 THEN v_names || ' stopped checking in'
                       ELSE v_count || ' devices stopped checking in: ' || v_names
                            || CASE WHEN v_count > 3 THEN ' and ' || (v_count - 3) || ' more' ELSE '' END
                  END, 400),
             '/global/checkins', NULL, v_now
      FROM helm.notification_audience(s.tenant_id, 'operations') a
      ON CONFLICT (tenant_id, user_id, kind, dedupe_key) DO NOTHING;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      v_total := v_total + v_rows;
    END IF;

    UPDATE device_checkin_setting SET notified_through = v_now WHERE tenant_id = s.tenant_id;
  END LOOP;
  RETURN v_total;
END;
$$;
REVOKE ALL ON FUNCTION helm.raise_device_checkin_notices() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.raise_device_checkin_notices() TO helm_worker;
