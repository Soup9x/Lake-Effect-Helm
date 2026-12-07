-- =============================================================================
-- 1440  Watchdog tokens: a health check an outside monitor can call
-- =============================================================================
--
-- Helm's background worker has more than once gone quiet while Docker still
-- called it healthy (see 1310), and nobody found out until a sync was days
-- late. A check that runs INSIDE Helm cannot report Helm being down, so the
-- watchdog lives outside it: a Cloudflare Worker on a timer (watchdog/ in the
-- repository), or any uptime monitor, calls GET /api/watchdog every few
-- minutes and raises an alarm when the answer changes.
--
-- The caller is a machine, not a person, so it presents a TOKEN that an
-- administrator makes in Administration → Integrations → Watchdog. What the
-- token opens is made small rather than the token made strong:
--
--   * It opens ONE read-only answer and nothing else. It is not an api_token
--     and no other route accepts it. There is no actor, no session and no RLS
--     identity behind it. The answer comes from one SECURITY DEFINER function,
--     helm.watchdog_status(), below.
--   * The answer names no client, connection, person, device or secret: only
--     whether the worker has checked in, which of its jobs are running and for
--     how long, and, per integration PROVIDER, how late its syncs are. A job
--     name such as "ninja.sync" is code, not tenant data.
--   * It is revocable at once, and every use is counted.
--
-- The token is stored as SHA-256 only, with a visible prefix for lookup, the
-- same shape as api_token (0020) and the Homarr board links (1240):
-- helm_wd_<8>.<secret>.
--
-- NOT EXPOSED TO ROLES. Nothing at runtime touches the table directly; the
-- app goes through the functions below. Managing tokens needs tenant:write.
-- =============================================================================

SET search_path = public, extensions;

CREATE TABLE watchdog_token (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  token_prefix  text NOT NULL CHECK (token_prefix ~ '^helm_wd_[A-Za-z0-9]{8}$'),
  token_hash    bytea NOT NULL CHECK (octet_length(token_hash) = 32),
  created_by    uuid REFERENCES app_user(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz,
  use_count     bigint NOT NULL DEFAULT 0,
  revoked_at    timestamptz,
  revoked_by    uuid REFERENCES app_user(id) ON DELETE SET NULL,
  CONSTRAINT watchdog_token_prefix_uk UNIQUE (token_prefix)
);
CREATE INDEX watchdog_token_tenant_idx ON watchdog_token (tenant_id, created_at DESC);

COMMENT ON TABLE watchdog_token IS 'Tokens an outside monitor presents to GET /api/watchdog (1440). Reached only through helm.watchdog_tokens(), helm.create_watchdog_token(), helm.revoke_watchdog_token(), helm.delete_watchdog_token() and helm.watchdog_status().';

REVOKE ALL ON watchdog_token FROM PUBLIC, helm_app, helm_auth, helm_worker, helm_key_admin, helm_auditor;

-- RLS as a second lock, like every table carrying tenant_id. With no grants it
-- decides nothing today; it is here so a future GRANT does not open every
-- tenant's tokens to every other.
SELECT helm.apply_tenant_rls('watchdog_token', false, 100, NULL);

-- -----------------------------------------------------------------------------
-- Managing tokens: tenant:write, in a session.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.require_watchdog_admin() RETURNS void
  LANGUAGE plpgsql STABLE
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM helm.require_tenant_id();
  IF NOT helm.has_permission('tenant:write') THEN
    RAISE EXCEPTION 'helm: watchdog tokens are managed by tenant administrators (tenant:write)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION helm.watchdog_tokens()
  RETURNS TABLE (
    id uuid, name text, token_prefix text, created_at timestamptz, created_by_name text,
    last_used_at timestamptz, use_count bigint, revoked_at timestamptz
  )
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM helm.require_watchdog_admin();
  RETURN QUERY
    SELECT w.id, w.name, w.token_prefix, w.created_at, u.name, w.last_used_at, w.use_count, w.revoked_at
    FROM watchdog_token w
    LEFT JOIN app_user u ON u.id = w.created_by
    WHERE w.tenant_id = helm.current_tenant_id()
    ORDER BY (w.revoked_at IS NULL) DESC, w.created_at DESC
    LIMIT 100;
END;
$$;

-- The token is minted by the app, which hands it to the administrator once;
-- the database is given only the prefix and the hash.
CREATE OR REPLACE FUNCTION helm.create_watchdog_token(p_name text, p_prefix text, p_hash bytea)
  RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE v_id uuid;
BEGIN
  PERFORM helm.require_watchdog_admin();
  IF (SELECT count(*) FROM watchdog_token
      WHERE tenant_id = helm.current_tenant_id() AND revoked_at IS NULL) >= 10 THEN
    RAISE EXCEPTION 'helm: revoke a watchdog token before making another (10 at most)'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO watchdog_token (tenant_id, name, token_prefix, token_hash, created_by)
  VALUES (helm.current_tenant_id(), btrim(p_name), p_prefix, p_hash, helm.current_actor_id())
  RETURNING id INTO v_id;
  PERFORM helm.audit('watchdog_token.created', 'watchdog_token', v_id, 'success', NULL, NULL, NULL,
                     jsonb_build_object('name', btrim(p_name), 'prefix', p_prefix));
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION helm.revoke_watchdog_token(p_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE v_prefix text;
BEGIN
  PERFORM helm.require_watchdog_admin();
  UPDATE watchdog_token
     SET revoked_at = now(), revoked_by = helm.current_actor_id()
   WHERE id = p_id AND tenant_id = helm.current_tenant_id() AND revoked_at IS NULL
  RETURNING token_prefix INTO v_prefix;
  IF v_prefix IS NULL THEN
    RAISE EXCEPTION 'helm: there is no such live watchdog token' USING ERRCODE = 'no_data_found';
  END IF;
  PERFORM helm.audit('watchdog_token.revoked', 'watchdog_token', p_id, 'success', NULL, NULL, NULL,
                     jsonb_build_object('prefix', v_prefix));
END;
$$;

-- Removes a token for good, and only a revoked one (the same rule as 1380).
CREATE OR REPLACE FUNCTION helm.delete_watchdog_token(p_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE v_prefix text; v_name text;
BEGIN
  PERFORM helm.require_watchdog_admin();
  DELETE FROM watchdog_token
   WHERE id = p_id AND tenant_id = helm.current_tenant_id() AND revoked_at IS NOT NULL
  RETURNING token_prefix, name INTO v_prefix, v_name;
  IF v_prefix IS NULL THEN
    IF EXISTS (SELECT 1 FROM watchdog_token WHERE id = p_id AND tenant_id = helm.current_tenant_id()) THEN
      RAISE EXCEPTION 'helm: revoke this watchdog token before deleting it' USING ERRCODE = 'check_violation';
    END IF;
    RAISE EXCEPTION 'helm: there is no such watchdog token' USING ERRCODE = 'no_data_found';
  END IF;
  PERFORM helm.audit('watchdog_token.deleted', 'watchdog_token', p_id, 'success', NULL, NULL, NULL,
                     jsonb_build_object('prefix', v_prefix, 'name', v_name));
END;
$$;

-- -----------------------------------------------------------------------------
-- helm.watchdog_status — the answer, for a token and nothing else.
--
-- Runs with NO tenant context: the token names the tenant. Returns NULL for an
-- unknown prefix, a wrong secret, a revoked token or an inactive tenant, and
-- the caller answers all four the same way.
--
-- Raw facts only; the app (lib/watchdog/status.ts) decides what is a problem,
-- so the thresholds live in one place and are unit tested.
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

  RETURN jsonb_build_object(
    'now', now(),
    'worker', v_worker,
    'syncs', v_syncs
  );
END;
$$;

REVOKE ALL ON FUNCTION helm.require_watchdog_admin() FROM PUBLIC;
REVOKE ALL ON FUNCTION helm.watchdog_tokens() FROM PUBLIC;
REVOKE ALL ON FUNCTION helm.create_watchdog_token(text, text, bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION helm.revoke_watchdog_token(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION helm.delete_watchdog_token(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION helm.watchdog_status(text, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.require_watchdog_admin() TO helm_app;
GRANT EXECUTE ON FUNCTION helm.watchdog_tokens() TO helm_app;
GRANT EXECUTE ON FUNCTION helm.create_watchdog_token(text, text, bytea) TO helm_app;
GRANT EXECUTE ON FUNCTION helm.revoke_watchdog_token(uuid) TO helm_app;
GRANT EXECUTE ON FUNCTION helm.delete_watchdog_token(uuid) TO helm_app;
GRANT EXECUTE ON FUNCTION helm.watchdog_status(text, bytea) TO helm_app;
