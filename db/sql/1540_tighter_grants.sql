-- =============================================================================
-- 1540 — tighter database grants (deep review 2026-12-11: D6, D9, D10)
--
-- Three places where a runtime role could do more than Helm needs. None is
-- reachable without SQL injection, and none is known; each is cheap to close.
--
-- D6  NEW FUNCTIONS WERE EXECUTABLE BY EVERYONE. 0220 ends with
--
--       ALTER DEFAULT PRIVILEGES IN SCHEMA helm REVOKE ALL ON FUNCTIONS FROM PUBLIC;
--
--     which does nothing. PostgreSQL's built-in default (PUBLIC may execute a
--     new function) is a GLOBAL default, and a per-schema entry can only add
--     to it, never take away from it. pg_default_acl never had a row for it.
--     So every function created since arrived executable by PUBLIC unless its
--     own migration revoked that, and seven SECURITY DEFINER functions never
--     were revoked:
--
--       helm.claim_notifications(integer)  worker only; returns endpoint
--                                          secrets and wrapped data keys
--       helm.unifi_mappings()              tenant-wide check inside
--       helm.webhook_endpoints()           tenant-wide check inside
--       four trigger functions             a trigger needs no EXECUTE to fire,
--                                          so these were untidy, not open
--
--     Fixed with the global form, for the role running migrations, which is
--     the role that creates (and owns) every function. The `extensions`
--     schema gets PUBLIC back explicitly, so a later CREATE EXTENSION or
--     ALTER EXTENSION UPDATE stays callable the way pgcrypto and citext are.
--
--     WHAT CHANGES FOR A MIGRATION WRITTEN AFTER THIS ONE: a new function in
--     `helm` is executable by its owner only, until the migration grants it.
--     That was 0220's intent ("adding one is a deliberate act"). It includes
--     small helpers that a CHECK constraint, a column default, a policy or a
--     view calls, because PostgreSQL checks EXECUTE on those as the querying
--     role. CREATE OR REPLACE keeps a function's existing grants; DROP and
--     CREATE starts from nothing. db/tests/security.sql fails if a policy,
--     constraint, default, index or view calls a function that helm_app,
--     helm_worker or helm_auditor cannot execute.
--
--     Functions that already exist keep the grants they have. The other 73
--     PUBLIC functions in `helm` are SECURITY INVOKER: they run with the
--     caller's own privileges, so PUBLIC on them gives nothing away, and the
--     views and constraints that call them rely on it.
--
-- D9  app_user WAS FULLY WRITABLE BY helm_app. 0220 granted full DML on every
--     table in `public`, app_user included, so injected SQL could have set a
--     person's own email, disabled_at or is_platform_admin, and an
--     administrator holding user:write could have changed the email of
--     someone who also belongs to another MSP. The web tier only ever changes
--     a person's own name, time zone and theme (PATCH /api/account). Sign-in
--     times, email and the rest are written by helm_auth or by SECURITY
--     DEFINER functions, which column grants do not affect. helm_app keeps
--     SELECT and gets UPDATE on exactly the columns the account page writes.
--
-- D10 WORKER-ONLY FUNCTIONS WERE GRANTED TO THE WEB TIER.
--     helm.finish_export_render() (records where an export's file is),
--     helm.expire_exports() and helm.claim_unifi_poll() are called only by the
--     worker, as helm_worker. They move there. helm_worker is a member of
--     helm_app, so the move is a grant to helm_worker plus a revoke from
--     helm_app. helm.record_network_threat() stays with helm_app: the UniFi
--     webhook receiver runs in the web tier.
--
-- Not here: D3 (the session context). See docs/architecture/01-security-model.md
-- §7.1 for what the context does and does not protect against; the comment on
-- helm.set_session_context() below replaces the 0030 header's claim.
-- =============================================================================

SET search_path = public, extensions;

-- -----------------------------------------------------------------------------
-- D6. The global default, for whoever runs migrations, and `extensions` as it
-- was.
-- -----------------------------------------------------------------------------
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA extensions GRANT EXECUTE ON FUNCTIONS TO PUBLIC;

-- Every SECURITY DEFINER function in `helm` that PUBLIC can still execute. A
-- loop rather than a list, so a database that took a different path here is
-- brought to the same end state; the guard below proves none are left.
-- Explicit grants are untouched: claim_notifications keeps helm_worker,
-- unifi_mappings and webhook_endpoints keep helm_app.
DO $definers$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'helm'
      AND p.prosecdef
      AND has_function_privilege('public', p.oid, 'EXECUTE')
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', r.sig);
  END LOOP;
END
$definers$;

-- -----------------------------------------------------------------------------
-- D9. app_user: read, and change your own name, time zone and theme.
--
-- The row is still chosen by app_user_rls_update (your own row, or anyone's
-- with user:write); this decides which COLUMNS any such update may touch.
-- updated_at is in the list because the account route sets it.
-- -----------------------------------------------------------------------------
REVOKE INSERT, UPDATE, DELETE ON app_user FROM helm_app;
GRANT UPDATE (name, first_name, last_name, timezone, theme, updated_at) ON app_user TO helm_app;

-- -----------------------------------------------------------------------------
-- D10. Worker-only functions belong to the worker.
-- -----------------------------------------------------------------------------
REVOKE EXECUTE ON FUNCTION
  helm.finish_export_render(uuid, export_status, text, bigint, bytea, text, integer, integer, jsonb, text),
  helm.expire_exports(),
  helm.claim_unifi_poll(uuid, integer)
FROM helm_app;
GRANT EXECUTE ON FUNCTION
  helm.finish_export_render(uuid, export_status, text, bigint, bytea, text, integer, integer, jsonb, text),
  helm.expire_exports(),
  helm.claim_unifi_poll(uuid, integer)
TO helm_worker;

-- -----------------------------------------------------------------------------
-- D3, words only. 0030's header says the worst an injected SET can do is claim
-- a rank. It is not: every policy reads these settings back, has_permission()
-- included, and so do the SECURITY DEFINER functions. The comment travels
-- with the function, where the next reader will look.
-- -----------------------------------------------------------------------------
COMMENT ON FUNCTION helm.set_session_context(uuid, uuid, actor_type, text, inet, text, uuid) IS
  'Opens a tenant context for this transaction. Role, rank, organisation scope '
  'and permissions come from membership / service_account rows, never from the '
  'caller, which protects against application mistakes. It does not protect '
  'against injected SQL: the actor id is taken from the caller on trust, and '
  'the helm.* settings it writes are ordinary session settings that a later SET '
  'in the same transaction can overwrite. See docs/architecture/'
  '01-security-model.md §7.1.';

-- -----------------------------------------------------------------------------
-- Guards.
-- -----------------------------------------------------------------------------
DO $verify$
DECLARE
  v_bad text;
  v_probe_public boolean;
BEGIN
  -- D6: no SECURITY DEFINER function in helm is executable by PUBLIC.
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO v_bad
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'helm'
    AND p.prosecdef
    AND has_function_privilege('public', p.oid, 'EXECUTE');
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'helm: SECURITY DEFINER functions still executable by PUBLIC: %', v_bad;
  END IF;

  -- D6: and the next one will not be. Created the way a migration creates one,
  -- checked, and dropped again inside this transaction.
  CREATE FUNCTION helm.zz_1540_default_probe() RETURNS integer
    LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
    AS 'SELECT 1';
  v_probe_public := has_function_privilege('public', 'helm.zz_1540_default_probe()', 'EXECUTE');
  DROP FUNCTION helm.zz_1540_default_probe();
  IF v_probe_public THEN
    RAISE EXCEPTION 'helm: a new function in helm is still executable by PUBLIC';
  END IF;

  -- ...while the explicit grants the callers rely on survive.
  IF NOT has_function_privilege('helm_worker', 'helm.claim_notifications(integer)', 'EXECUTE')
     OR NOT has_function_privilege('helm_app', 'helm.unifi_mappings()', 'EXECUTE')
     OR NOT has_function_privilege('helm_app', 'helm.webhook_endpoints()', 'EXECUTE') THEN
    RAISE EXCEPTION 'helm: revoking PUBLIC took a grant a caller needs';
  END IF;
  IF has_function_privilege('helm_app', 'helm.claim_notifications(integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'helm: the web tier can still claim outbound notifications';
  END IF;

  -- D9: the account page's columns, and nothing else.
  SELECT string_agg(col, ', ') INTO v_bad
  FROM unnest(ARRAY['name', 'first_name', 'last_name', 'timezone', 'theme', 'updated_at']) AS col
  WHERE NOT has_column_privilege('helm_app', 'app_user', col, 'UPDATE');
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'helm: helm_app can no longer update app_user.%', v_bad;
  END IF;
  SELECT string_agg(a.attname, ', ') INTO v_bad
  FROM pg_attribute a
  WHERE a.attrelid = 'app_user'::regclass AND a.attnum > 0 AND NOT a.attisdropped
    AND a.attname NOT IN ('name', 'first_name', 'last_name', 'timezone', 'theme', 'updated_at')
    AND has_column_privilege('helm_app', 'app_user', a.attname, 'UPDATE');
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'helm: helm_app can still update app_user.%', v_bad;
  END IF;
  IF has_table_privilege('helm_app', 'app_user', 'INSERT')
     OR has_table_privilege('helm_app', 'app_user', 'DELETE') THEN
    RAISE EXCEPTION 'helm: helm_app can still insert or delete app_user rows';
  END IF;
  IF NOT has_table_privilege('helm_app', 'app_user', 'SELECT') THEN
    RAISE EXCEPTION 'helm: helm_app lost SELECT on app_user';
  END IF;

  -- D10: the worker can, the web tier cannot.
  SELECT string_agg(f, ', ') INTO v_bad
  FROM unnest(ARRAY[
    'helm.finish_export_render(uuid, export_status, text, bigint, bytea, text, integer, integer, jsonb, text)',
    'helm.expire_exports()',
    'helm.claim_unifi_poll(uuid, integer)'
  ]) AS f
  WHERE has_function_privilege('helm_app', f, 'EXECUTE')
     OR NOT has_function_privilege('helm_worker', f, 'EXECUTE');
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'helm: not moved to the worker: %', v_bad;
  END IF;
  IF NOT has_function_privilege('helm_app',
       'helm.record_network_threat(uuid, uuid, uuid, text, text, text, timestamptz, uuid, bytea, bytea, bytea, bytea, text)',
       'EXECUTE') THEN
    RAISE EXCEPTION 'helm: the UniFi webhook receiver can no longer record threats';
  END IF;
END
$verify$;
