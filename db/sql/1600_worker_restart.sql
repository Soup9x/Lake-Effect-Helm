-- =============================================================================
-- 1600 — restarting a frozen worker from Helm itself.
--
-- On 2026-12-12 seven worker jobs froze within four minutes and never
-- finished. The worker runs a few jobs at a time, so every sync, reminder and
-- notification queued behind them for three days, while the heartbeat (1310)
-- kept saying the worker was alive. The only fix was a restart, which needs a
-- shell on the server.
--
-- Two ways out, both recorded here:
--
--   'requested'  a person pressed "Restart the worker" on an integration card.
--                The worker reads the request on its next heartbeat (it has
--                its own connection, which still works when every job is
--                frozen) and exits; Docker starts a fresh one.
--   'frozen'     the worker saw a job running past its limit (an hour by
--                default) and restarted itself. Written so the cards can say
--                so afterwards.
--
-- Not tenant data: one worker serves the whole install.
-- =============================================================================

CREATE TABLE IF NOT EXISTS helm_worker_restart (
  id            bigserial PRIMARY KEY,
  reason        text NOT NULL,
  requested_at  timestamptz NOT NULL DEFAULT now(),
  -- Who pressed the button; NULL when the worker restarted itself.
  requested_by  uuid,
  -- The jobs that were frozen, [{ "name", "since", "minutes", "phase" }].
  jobs          jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- When a worker acted on it, and which process.
  handled_at    timestamptz,
  handled_by    text,
  CONSTRAINT worker_restart_reason CHECK (reason IN ('requested', 'frozen')),
  CONSTRAINT worker_restart_jobs_array CHECK (jsonb_typeof(jobs) = 'array')
);

REVOKE ALL ON helm_worker_restart FROM PUBLIC, helm_app, helm_auth, helm_worker, helm_key_admin, helm_auditor;
REVOKE ALL ON SEQUENCE helm_worker_restart_id_seq FROM PUBLIC, helm_app, helm_auth, helm_worker, helm_key_admin, helm_auditor;

-- -----------------------------------------------------------------------------
-- The button. Anyone who manages an integration, or administers the tenant,
-- may ask: a restart loses nothing (an interrupted sync run is closed by 1260
-- and runs again) and it is the only remedy for a frozen worker.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.request_worker_restart() RETURNS timestamptz
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_at timestamptz;
BEGIN
  PERFORM helm.require_tenant_id();
  IF NOT (helm.has_permission('tenant:write')
          OR helm.has_permission('integration:rmm:manage')
          OR helm.has_permission('integration:m365:manage')
          OR helm.has_permission('integration:hypervisor:manage')
          OR helm.has_permission('integration:network:manage')) THEN
    RAISE EXCEPTION 'helm: restarting the worker requires managing an integration'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- A second press while the first is still waiting changes nothing.
  SELECT requested_at INTO v_at FROM helm_worker_restart
  WHERE handled_at IS NULL AND reason = 'requested' AND requested_at > now() - interval '10 minutes'
  ORDER BY requested_at DESC LIMIT 1;
  IF v_at IS NOT NULL THEN RETURN v_at; END IF;

  INSERT INTO helm_worker_restart (reason, requested_by, jobs)
  SELECT 'requested', helm.current_actor_id(),
         coalesce((SELECT jsonb_agg(jsonb_build_object('name', k, 'since', v->>'since', 'phase', v->>'phase'))
                   FROM jsonb_each(h.running) AS e(k, v)
                   WHERE v->>'phase' IS DISTINCT FROM 'waiting'), '[]'::jsonb)
  FROM (SELECT coalesce((SELECT running FROM helm_worker_heartbeat ORDER BY seen_at DESC LIMIT 1), '{}'::jsonb) AS running) h
  RETURNING requested_at INTO v_at;

  PERFORM helm.audit('worker.restart_requested', NULL, NULL, 'success');
  RETURN v_at;
END;
$$;

-- -----------------------------------------------------------------------------
-- The worker, on every heartbeat: should this process exit? True when a
-- person asked after it started. A request older than the process was
-- already answered by its start, and is marked handled.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.claim_worker_restart(p_instance text, p_started_at timestamptz)
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_claimed integer;
BEGIN
  UPDATE helm_worker_restart SET handled_at = now(), handled_by = 'started ' || left(p_instance, 180)
  WHERE handled_at IS NULL AND requested_at <= p_started_at;

  UPDATE helm_worker_restart SET handled_at = now(), handled_by = left(p_instance, 200)
  WHERE handled_at IS NULL AND requested_at > p_started_at;
  GET DIAGNOSTICS v_claimed = ROW_COUNT;

  -- Kept 90 days, long enough to see a pattern.
  DELETE FROM helm_worker_restart WHERE requested_at < now() - interval '90 days';
  RETURN v_claimed > 0;
END;
$$;

-- The worker found frozen jobs and is about to exit.
CREATE OR REPLACE FUNCTION helm.record_worker_frozen(p_instance text, p_jobs jsonb)
  RETURNS void
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = public, extensions, pg_catalog, pg_temp
AS $$
  INSERT INTO helm_worker_restart (reason, jobs, handled_at, handled_by)
  VALUES ('frozen',
          CASE WHEN jsonb_typeof(p_jobs) = 'array' THEN p_jobs ELSE '[]'::jsonb END,
          now(), left(p_instance, 200));
$$;

-- -----------------------------------------------------------------------------
-- The latest restart, for the cards: "restarting…" while a request waits,
-- "restarted itself at … because … froze" afterwards.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.worker_last_restart()
  RETURNS TABLE (reason text, requested_at timestamptz, jobs jsonb, handled_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, extensions, pg_catalog, pg_temp
AS $$
  SELECT r.reason, r.requested_at, r.jobs, r.handled_at
  FROM helm_worker_restart r
  ORDER BY r.requested_at DESC
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION helm.request_worker_restart() FROM PUBLIC;
REVOKE ALL ON FUNCTION helm.claim_worker_restart(text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION helm.record_worker_frozen(text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION helm.worker_last_restart() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.request_worker_restart() TO helm_app;
GRANT EXECUTE ON FUNCTION helm.claim_worker_restart(text, timestamptz) TO helm_worker;
GRANT EXECUTE ON FUNCTION helm.record_worker_frozen(text, jsonb) TO helm_worker;
GRANT EXECUTE ON FUNCTION helm.worker_last_restart() TO helm_app;
