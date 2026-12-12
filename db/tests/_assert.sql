-- Minimal assertion helper. Installed as a superuser; callable by any role.
CREATE SCHEMA IF NOT EXISTS helm_test;

CREATE OR REPLACE FUNCTION helm_test.check(p_description text, p_condition boolean)
  RETURNS void
  LANGUAGE plpgsql
AS $$
BEGIN
  IF p_condition IS NOT TRUE THEN
    RAISE EXCEPTION E'\n  FAIL: %', p_description USING ERRCODE = 'assert_failure';
  END IF;
  RAISE NOTICE '  ok  %', p_description;
END;
$$;

-- Asserts that a statement raises. Used for the "this must be impossible" tests.
CREATE OR REPLACE FUNCTION helm_test.check_raises(p_description text, p_sql text)
  RETURNS void
  LANGUAGE plpgsql
AS $$
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE '  ok  % (rejected: %)', p_description, left(SQLERRM, 70);
    RETURN;
  END;
  RAISE EXCEPTION E'\n  FAIL: % — statement was ACCEPTED but should have been rejected', p_description
    USING ERRCODE = 'assert_failure';
END;
$$;

-- check_raises, and the refusal must be the one the test is about: a test of
-- one guard must not pass because an earlier guard refused first.
CREATE OR REPLACE FUNCTION helm_test.check_raises_like(p_description text, p_sql text, p_pattern text)
  RETURNS void
  LANGUAGE plpgsql
AS $$
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM !~* p_pattern THEN
      RAISE EXCEPTION E'\n  FAIL: % — rejected, but for another reason: %', p_description, SQLERRM
        USING ERRCODE = 'assert_failure';
    END IF;
    RAISE NOTICE '  ok  % (rejected: %)', p_description, left(SQLERRM, 70);
    RETURN;
  END;
  RAISE EXCEPTION E'\n  FAIL: % — statement was ACCEPTED but should have been rejected', p_description
    USING ERRCODE = 'assert_failure';
END;
$$;

-- Signs a person in for a test: a real auth_session row, as Auth.js or local
-- sign-in would write it (sha256 of the token, 1290), and the token that a
-- browser's cookie would carry. Since 1590 the request role needs one to open
-- a context. A negative lifetime gives an expired session. Not a person (a
-- service account, an unknown id): no row, and a token that proves nothing.
CREATE OR REPLACE FUNCTION helm_test.sign_in(p_user uuid, p_lifetime interval DEFAULT interval '1 hour')
  RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_token text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
BEGIN
  IF EXISTS (SELECT 1 FROM app_user WHERE id = p_user) THEN
    INSERT INTO auth_session (session_token, user_id, expires)
    VALUES (encode(sha256(convert_to(v_token, 'UTF8')), 'hex'), p_user, now() + p_lifetime);
  END IF;
  RETURN v_token;
END;
$$;

-- Issues an API token for a test, in the shape auth/tokens.ts mints them
-- (helm_<kind>_<8>.<secret>, sha256 of the whole token stored), and returns
-- the token itself.
CREATE OR REPLACE FUNCTION helm_test.issue_token(
  p_tenant uuid, p_actor uuid, p_actor_type actor_type DEFAULT 'user',
  p_scopes text[] DEFAULT '{*}', p_expires_at timestamptz DEFAULT NULL)
  RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_prefix text := CASE WHEN p_actor_type = 'service_account' THEN 'helm_sa_' ELSE 'helm_pa_' END
                   || substr(md5(gen_random_uuid()::text), 1, 8);
  v_token  text := v_prefix || '.' || replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
BEGIN
  INSERT INTO api_token (tenant_id, token_type, service_account_id, user_id, name,
                         token_prefix, token_hash, scopes, expires_at)
  VALUES (p_tenant,
          CASE WHEN p_actor_type = 'service_account' THEN 'service_account' ELSE 'user_pat' END::api_token_type,
          CASE WHEN p_actor_type = 'service_account' THEN p_actor END,
          CASE WHEN p_actor_type = 'user' THEN p_actor END,
          'test token', v_prefix, sha256(convert_to(v_token, 'UTF8')), p_scopes, p_expires_at);
  RETURN v_token;
END;
$$;

-- Void-returning wrapper so the test scripts do not print the whole resolved
-- context jsonb on every BEGIN. psql does not interpolate :variables inside
-- dollar-quoted blocks, so a DO block is not an option here. Signs the actor
-- in first, as a request would arrive signed in (1590).
CREATE OR REPLACE FUNCTION helm_test.ctx(p_tenant uuid, p_actor uuid)
  RETURNS void
  LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM helm.set_session_context(p_tenant, p_actor, p_proof => helm_test.sign_in(p_actor));
END;
$$;

-- The same for a service account, which proves itself with an API token.
CREATE OR REPLACE FUNCTION helm_test.ctx_service(p_tenant uuid, p_service uuid)
  RETURNS void
  LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM helm.set_session_context(p_tenant, p_service, 'service_account',
    p_proof => helm_test.issue_token(p_tenant, p_service, 'service_account'));
END;
$$;

-- Overwrites one field of this transaction's sealed session context (1570).
-- SECURITY DEFINER and owned by the superuser that loads this file, so a test
-- can play a compromised request role: since 1570 helm_app cannot change its
-- context, and the guards behind the context (the membership triggers, for
-- one) are still worth testing as the second wall. Never in a migration.
CREATE OR REPLACE FUNCTION helm_test.forge_context(p_field text, p_value text)
  RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_type text;
  v_rows integer;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod) INTO v_type
  FROM pg_attribute a
  WHERE a.attrelid = 'helm.session_seal'::regclass
    AND a.attname = p_field AND a.attnum > 0 AND NOT a.attisdropped;
  IF v_type IS NULL THEN
    RAISE EXCEPTION 'helm_test.forge_context: no field %', p_field;
  END IF;
  EXECUTE format(
    'UPDATE helm.session_seal SET %I = $1::%s
      WHERE backend_pid = pg_backend_pid() AND xact = pg_current_xact_id_if_assigned()',
    p_field, v_type)
  USING p_value;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'helm_test.forge_context: no sealed context in this transaction';
  END IF;
END;
$$;

-- =============================================================================
-- The catalogue backstop: "a table carrying tenant_id that nobody wired up".
--
-- WHY IT LIVES HERE AND NOT IN A MIGRATION. 0200 ends with a DO block asserting
-- exactly this, and that assertion was true at the moment 0200 ran and has been
-- false ever since. A one-time check cannot see a table created by a LATER
-- migration, which is the only case it was ever meant to catch — and three
-- tables duly slipped past it: radius_config (0360), oidc_provider (0410) and
-- notification_cursor (0420), each carrying tenant_id with RLS switched off.
-- 0550 enabled it on all three; this is what stops the fourth.
--
-- The block stays in 0200 because an applied migration is immutable (see
-- scripts/check-migrations.ts). It is harmless there: it passes at that point
-- in the sequence and always will. It simply is not the backstop. This is.
--
-- It is a FUNCTION rather than a query pasted into security.sql so that the
-- tamper suite — which is superuser and can therefore actually create a table
-- — proves this exact query catches one, rather than proving it about a
-- lookalike.
--
-- FOUR GAPS, and the last is not the one 0200 looked for:
--
--   RLS disabled                the table is wide open to anything holding a
--                               grant, and a grant is one reasonable-sounding
--                               request away.
--   RLS not FORCEd              without FORCE the table OWNER is exempt, and
--                               every SECURITY DEFINER function in this schema
--                               runs as an owner.
--   enabled but no policy       denies everything, for every role, forever. Not
--                               a leak — but for any table the application
--                               actually reads directly it is an outage waiting
--                               for the first tenant to use the feature, and it
--                               means nobody decided what the rule should be.
--   a deny-all table grew one   the inverse, and the dangerous direction. See
--                               DENY_ALL below.
-- =============================================================================
CREATE OR REPLACE FUNCTION helm_test.rls_catalogue_gaps()
  RETURNS TABLE (table_name text, gap text)
  LANGUAGE sql STABLE
AS $$
  WITH tenant_tables AS (
    SELECT c.oid, c.relname::text AS name, c.relrowsecurity, c.relforcerowsecurity
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND a.attnum > 0
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  ),
  -- DENY_ALL: tables where "RLS on, no policy at all" is the DESIGN.
  --
  -- secret_version is the ciphertext store. 0200 enables RLS and deliberately
  -- creates no policy, so every direct read returns zero rows for every role
  -- forever, and the only way to ciphertext is helm.reveal_secret(), which
  -- writes the audit row in the same transaction. That is what makes "every
  -- secret read is audited" a property of the database.
  --
  -- Listed by name rather than skipped by a heuristic, because the interesting
  -- failure is the opposite one: a permissive SELECT policy appearing here
  -- would quietly turn the audited-only door into a door, and would otherwise
  -- look like somebody finally wiring up a table that was missing a policy.
  deny_all(name) AS (VALUES ('secret_version'))
  SELECT t.name, 'RLS disabled'
    FROM tenant_tables t WHERE NOT t.relrowsecurity
  UNION ALL
  SELECT t.name, 'RLS enabled but not FORCEd'
    FROM tenant_tables t WHERE t.relrowsecurity AND NOT t.relforcerowsecurity
  UNION ALL
  SELECT t.name, 'RLS enforced but the table has no policy at all'
    FROM tenant_tables t
    WHERE t.relrowsecurity
      AND t.name NOT IN (SELECT name FROM deny_all)
      AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = t.oid)
  UNION ALL
  SELECT t.name, 'deny-all by design, but a policy has appeared on it'
    FROM tenant_tables t
    WHERE t.name IN (SELECT name FROM deny_all)
      AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = t.oid)
  ORDER BY 1, 2;
$$;

-- The assertion, so a failure names the tables instead of saying "false".
CREATE OR REPLACE FUNCTION helm_test.check_rls_catalogue()
  RETURNS void
  LANGUAGE plpgsql
AS $$
DECLARE
  v_gaps  text;
  v_count integer;
BEGIN
  SELECT string_agg(table_name || ' — ' || gap, E'\n        ' ORDER BY table_name, gap)
    INTO v_gaps
  FROM helm_test.rls_catalogue_gaps();

  -- Quantifying over something: a query that found no tenant tables at all
  -- would report no gaps and read exactly like success.
  SELECT count(*) INTO v_count
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND a.attnum > 0
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p');

  PERFORM helm_test.check(
    format('all %s tables carrying tenant_id enforce RLS and have a decided policy%s',
           v_count, coalesce(E' — but:\n        ' || v_gaps, '')),
    v_count >= 60 AND v_gaps IS NULL);
END;
$$;

-- =============================================================================
-- The function-grant backstop: "a helper the schema calls that a role cannot".
--
-- WHY IT EXISTS. Since 1540 a function created by a migration is executable by
-- its owner only until the migration grants it (before, PUBLIC could execute
-- every new function, by accident). PostgreSQL checks EXECUTE as the QUERYING
-- role on every function a policy, CHECK constraint, column default, index
-- expression or view calls. So a helper that a migration adds, or drops and
-- re-creates, without a grant turns into "permission denied for function" on
-- the first page that reads the table, or the first save that writes it.
--
-- This finds those ahead of time, from pg_depend: every such use, joined to
-- the runtime roles that can reach the table, minus what each role can
-- execute. Trigger functions are not listed: a trigger needs no EXECUTE to
-- fire.
--
-- helm_app (and helm_worker, its member) and helm_auditor are checked: they
-- read and write through the policies all day. helm_auth and helm_key_admin
-- hold a few table grants they never use directly (their paths go through
-- SECURITY DEFINER functions), and a direct read would fail today; that is
-- the narrower direction, so it is not reported.
-- =============================================================================
CREATE OR REPLACE FUNCTION helm_test.function_grant_gaps()
  RETURNS TABLE (function_name text, role_name text, used_by text)
  LANGUAGE sql STABLE
AS $$
  WITH runtime(role) AS (
    VALUES ('helm_app'::name), ('helm_worker'), ('helm_auditor')
  ),
  uses AS (
    SELECT d.refobjid AS fn, pol.polrelid AS rel, 'policy'::text AS kind, pol.polroles AS roles
    FROM pg_depend d JOIN pg_policy pol ON pol.oid = d.objid
    WHERE d.classid = 'pg_policy'::regclass AND d.refclassid = 'pg_proc'::regclass
    UNION ALL
    SELECT d.refobjid, con.conrelid, 'constraint', NULL
    FROM pg_depend d JOIN pg_constraint con ON con.oid = d.objid
    WHERE d.classid = 'pg_constraint'::regclass AND d.refclassid = 'pg_proc'::regclass
      AND con.conrelid <> 0
    UNION ALL
    SELECT d.refobjid, ad.adrelid, 'default', NULL
    FROM pg_depend d JOIN pg_attrdef ad ON ad.oid = d.objid
    WHERE d.classid = 'pg_attrdef'::regclass AND d.refclassid = 'pg_proc'::regclass
    UNION ALL
    SELECT d.refobjid, rw.ev_class, 'view', NULL
    FROM pg_depend d JOIN pg_rewrite rw ON rw.oid = d.objid
    WHERE d.classid = 'pg_rewrite'::regclass AND d.refclassid = 'pg_proc'::regclass
    UNION ALL
    SELECT d.refobjid, i.indrelid, 'index', NULL
    FROM pg_depend d JOIN pg_index i ON i.indexrelid = d.objid
    WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_proc'::regclass
  ),
  needed AS (
    SELECT DISTINCT u.fn, u.rel, u.kind, r.role
    FROM uses u
    CROSS JOIN runtime r
    JOIN pg_class c ON c.oid = u.rel
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND CASE u.kind
        -- A policy is evaluated for the roles it names (0 is PUBLIC), when
        -- that role can reach the table at all.
        WHEN 'policy' THEN
          (0::oid = ANY (u.roles)
           OR EXISTS (SELECT 1 FROM unnest(u.roles) pr
                      WHERE pr <> 0 AND pg_has_role(r.role, pr, 'USAGE')))
          AND (has_table_privilege(r.role, c.oid, 'SELECT')
               OR has_table_privilege(r.role, c.oid, 'INSERT')
               OR has_table_privilege(r.role, c.oid, 'UPDATE')
               OR has_table_privilege(r.role, c.oid, 'DELETE'))
        WHEN 'view' THEN has_table_privilege(r.role, c.oid, 'SELECT')
        -- Constraints, defaults and indexes run when a row is written.
        ELSE has_table_privilege(r.role, c.oid, 'INSERT')
          OR has_table_privilege(r.role, c.oid, 'UPDATE')
      END
  )
  SELECT nd.fn::regprocedure::text, nd.role::text,
         string_agg(DISTINCT nd.kind || ' on ' || nd.rel::regclass::text, ', ')
  FROM needed nd
  JOIN pg_proc p ON p.oid = nd.fn
  JOIN pg_namespace pn ON pn.oid = p.pronamespace
  WHERE pn.nspname NOT IN ('pg_catalog', 'information_schema')
    AND NOT has_function_privilege(nd.role, nd.fn, 'EXECUTE')
  GROUP BY 1, 2
  ORDER BY 1, 2;
$$;

CREATE OR REPLACE FUNCTION helm_test.check_function_grants()
  RETURNS void
  LANGUAGE plpgsql
AS $$
DECLARE
  v_gaps  text;
  v_count integer;
BEGIN
  SELECT string_agg(function_name || ' for ' || role_name || ' (' || used_by || ')',
                    E'\n        ' ORDER BY function_name, role_name)
    INTO v_gaps
  FROM helm_test.function_grant_gaps();

  -- Quantifying over something, as above: count the helm functions the schema
  -- leans on at all, so a query that matched nothing cannot read as success.
  SELECT count(DISTINCT d.refobjid) INTO v_count
  FROM pg_depend d
  JOIN pg_proc p ON p.oid = d.refobjid
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE d.refclassid = 'pg_proc'::regclass
    AND d.classid IN ('pg_policy'::regclass, 'pg_constraint'::regclass,
                      'pg_attrdef'::regclass, 'pg_rewrite'::regclass)
    AND n.nspname = 'helm';

  PERFORM helm_test.check(
    format('the runtime roles can execute all %s helm functions that policies, '
           'constraints, defaults and views call%s',
           v_count, coalesce(E' — but not:\n        ' || v_gaps, '')),
    v_count >= 20 AND v_gaps IS NULL);
END;
$$;

-- ---------------------------------------------------------------------------
-- helm_test.disable_user — sets app_user.disabled_at, as an administrator's
-- tooling would.
--
-- Since 1540 helm_app may update only the columns the account page writes, so
-- the suite (which runs as helm_app) cannot disable somebody the old way.
-- SECURITY DEFINER and owned by a superuser, like plant_notification: a
-- fixture, not an assertion. What is tested is what happens afterwards.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm_test.disable_user(p_user uuid)
  RETURNS void
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
  UPDATE app_user SET disabled_at = now() WHERE id = p_user;
$$;

-- ---------------------------------------------------------------------------
-- helm_test.plant_reminder — a real task_reminder row, for the RLS assertions.
--
-- 0690's reminder queue is written only by SECURITY DEFINER functions (helm_app
-- and helm_worker both hold no INSERT on it), and its step_id references a
-- sop_run_step — so a test that wants to READ one has to build the chain
-- asset_node → sop → sop_version → sop_run → sop_run_step first. Done here
-- rather than inline so the five assertions that use it read as assertions.
--
-- SECURITY DEFINER AND OWNED BY A SUPERUSER, so this bypasses RLS. That is the
-- point: it is a fixture, not an assertion. What is being tested is who can
-- READ the row afterwards, from a seat established with helm_test.ctx().
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm_test.plant_reminder(
  p_tenant uuid,
  p_user   uuid,
  p_kind   text DEFAULT 'assigned',
  p_suffix text DEFAULT ''
) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_org     uuid;
  v_sop     uuid := gen_random_uuid();
  v_version uuid := gen_random_uuid();
  v_run     uuid := gen_random_uuid();
  v_step    uuid := gen_random_uuid();
  v_id      uuid;
BEGIN
  SELECT id INTO v_org FROM organization WHERE tenant_id = p_tenant ORDER BY name LIMIT 1;

  INSERT INTO asset_node (id, tenant_id, organization_id, node_type, name)
  VALUES (v_sop, p_tenant, v_org, 'sop', 'zz planted procedure ' || p_suffix || v_sop::text);
  INSERT INTO sop (id, tenant_id, summary, current_version)
  VALUES (v_sop, p_tenant, 'planted for the reminder RLS assertions', 1);
  INSERT INTO sop_version (id, tenant_id, sop_id, version, snapshot, snapshot_sha256)
  VALUES (v_version, p_tenant, v_sop, 1, '{"steps":[]}'::jsonb,
          digest('planted'::text, 'sha256'));
  INSERT INTO sop_run (id, tenant_id, organization_id, sop_id, sop_version_id, title,
                       assigned_to, status)
  VALUES (v_run, p_tenant, v_org, v_sop, v_version, 'zz planted run', p_user, 'in_progress');
  INSERT INTO sop_run_step (id, tenant_id, run_id, position, title, kind, assigned_to,
                            due_at)
  VALUES (v_step, p_tenant, v_run, 1, 'zz planted step', 'manual', p_user,
          now() + interval '1 day');

  INSERT INTO task_reminder (tenant_id, step_id, user_id, kind, lead_day, next_attempt_at)
  VALUES (p_tenant, v_step, p_user, p_kind::task_reminder_kind, 0, now())
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

/**
 * Whether `p_reader` can see a reminder addressed to `p_owner`.
 *
 * Plants the row, re-establishes the session as the reader, and asks. The
 * context is left pointing at the reader, so a caller that wants another seat
 * afterwards calls helm_test.ctx() again — the assertions below do.
 */
CREATE OR REPLACE FUNCTION helm_test.reminder_visible(
  p_tenant uuid,
  p_owner  uuid,
  p_reader uuid
) RETURNS boolean
  LANGUAGE plpgsql VOLATILE
  SET search_path = public, helm, helm_test, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_id      uuid := helm_test.plant_reminder(p_tenant, p_owner);
  v_visible boolean;
BEGIN
  -- INVOKER rights, deliberately: the read below has to happen as the role
  -- running the suite, under the policy, or this proves nothing.
  PERFORM helm_test.ctx(p_tenant, p_reader);
  SELECT EXISTS (SELECT 1 FROM task_reminder WHERE id = v_id) INTO v_visible;
  RETURN v_visible;
END;
$$;

-- ---------------------------------------------------------------------------
-- helm_test.plant_notification — a real user_notification row.
--
-- 0700's inbox is written only by SECURITY DEFINER functions and a trigger:
-- helm_app holds no INSERT at all, which is the point of the table. A test
-- that wants to READ one therefore cannot create it the ordinary way.
--
-- SECURITY DEFINER AND OWNED BY A SUPERUSER, so this bypasses RLS and the
-- grant. That is deliberate — it is a fixture, standing in for the fan-out,
-- not an assertion. Everything being tested is what happens AFTERWARDS, from
-- a seat established with helm_test.ctx().
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm_test.plant_notification(
  p_tenant uuid,
  p_user   uuid,
  p_kind   text,
  p_key    text
) RETURNS uuid
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
  INSERT INTO user_notification (
    tenant_id, user_id, kind, dedupe_key, subject, href, occurred_at)
  VALUES (
    p_tenant, p_user, p_kind, p_key,
    'zz planted ' || p_key, '/audit', now())
  RETURNING id;
$$;

GRANT USAGE ON SCHEMA helm_test TO PUBLIC;
GRANT EXECUTE ON FUNCTION helm_test.check(text, boolean) TO PUBLIC;
GRANT EXECUTE ON FUNCTION helm_test.check_raises(text, text) TO PUBLIC;
GRANT EXECUTE ON FUNCTION helm_test.ctx(uuid, uuid) TO PUBLIC;
GRANT EXECUTE ON FUNCTION helm_test.ctx_service(uuid, uuid) TO PUBLIC;
GRANT EXECUTE ON FUNCTION helm_test.sign_in(uuid, interval) TO PUBLIC;
GRANT EXECUTE ON FUNCTION helm_test.issue_token(uuid, uuid, actor_type, text[], timestamptz) TO PUBLIC;
GRANT EXECUTE ON FUNCTION helm_test.check_raises_like(text, text, text) TO PUBLIC;
GRANT EXECUTE ON FUNCTION helm_test.forge_context(text, text) TO PUBLIC;
GRANT EXECUTE ON FUNCTION helm_test.rls_catalogue_gaps() TO PUBLIC;
GRANT EXECUTE ON FUNCTION helm_test.check_rls_catalogue() TO PUBLIC;
GRANT EXECUTE ON FUNCTION helm_test.function_grant_gaps() TO PUBLIC;
GRANT EXECUTE ON FUNCTION helm_test.check_function_grants() TO PUBLIC;
GRANT EXECUTE ON FUNCTION helm_test.disable_user(uuid) TO PUBLIC;
GRANT EXECUTE ON FUNCTION helm_test.plant_reminder(uuid, uuid, text, text) TO PUBLIC;
GRANT EXECUTE ON FUNCTION helm_test.reminder_visible(uuid, uuid, uuid) TO PUBLIC;
GRANT EXECUTE ON FUNCTION helm_test.plant_notification(uuid, uuid, text, text) TO PUBLIC;
