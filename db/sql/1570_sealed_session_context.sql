-- =============================================================================
-- 1570 — a sealed session context, read once per query (deep review D3, part 1)
--
-- WHAT WAS WRONG. helm.set_session_context() resolved the actor's role, scope
-- and permissions from the database and then stored them in custom settings
-- (helm.tenant_id, helm.permissions, helm.org_scope ...). PostgreSQL lets any
-- role SET a two-part custom setting, so one injected statement after the
-- context was opened could move the session into another tenant, widen its
-- organisation scope or add permissions, and the audit trail would name
-- whoever it claimed to be. Reproduced as helm_app in the deep review:
--
--   SELECT helm.set_session_context('<rival tenant>', '<rival admin>');
--   SET LOCAL helm.tenant_id = '<northwind>';    -- now sees Northwind's rows
--
-- THE SEAL. The resolved context now lives in helm.session_seal, one row per
-- database connection, written only by set_session_context() (SECURITY
-- DEFINER) and readable only through helm.sealed(). No runtime role has any
-- privilege on the table. A row counts only for the transaction that wrote it
-- (pg_current_xact_id()) on the server run that wrote it
-- (pg_postmaster_start_time()), so it ends at COMMIT or ROLLBACK exactly as
-- SET LOCAL did, cannot carry over to the next request on a pooled
-- connection, and a row restored from a backup never matches anything. The
-- table is UNLOGGED: nothing in it outlives the transaction that wrote it.
--
-- The custom settings are no longer set or read. Every accessor
-- (helm.current_tenant_id(), has_permission(), org_in_scope() ...) reads the
-- seal, and so does every function and policy that used to call
-- current_setting('helm....') directly; a SET of those names now changes
-- nothing. helm.context_setting(name) returns what current_setting() used to,
-- as text, for the functions rewritten below.
--
-- READ ONCE PER QUERY. A policy such as
--
--   tenant_id = helm.current_tenant_id() AND helm.org_in_scope(organization_id)
--
-- called its functions for every row it looked at. That was already the bulk
-- of a list page's cost (285 ms to count 100,000 assets, against 9 ms
-- without), and reading a table instead of a setting would have doubled it.
-- So the policies are rewritten so the context is read once per statement,
-- as an InitPlan:
--
--   tenant_id = (SELECT helm.current_tenant_id())
--   AND helm.org_visible((SELECT helm.is_tenant_wide()),
--                        (SELECT helm.current_org_ids()), organization_id)
--
-- helm.org_visible(), internal_visible_to() and node_visible_to() take the
-- per-query part as arguments, and the first two are plain SQL that the
-- planner inlines. Measured on 100,000 assets: 285 ms before, 9 ms after.
-- The old row-level helpers still work and still read the seal, for any
-- caller outside a policy.
--
-- WRITING A POLICY AFTER THIS. Call the accessors inside a sub-SELECT, as
-- above. db/tests/security.sql fails on a policy that calls one per row.
--
-- PARALLEL QUERY. pg_backend_pid() is a worker's own pid inside a parallel
-- worker, so the accessors are PARALLEL RESTRICTED: they run in the leader,
-- and an InitPlan hands its value to the workers.
--
-- WHAT IT COSTS. Opening a context writes one row (about 0.7 ms). The table
-- is unlogged, so the commit does not wait for a disk flush, but the write
-- needs a read-write transaction on the primary and takes a transaction id,
-- which a read-only request did not use before.
--
-- WHAT THIS DOES NOT DO. set_session_context() still takes the actor id from
-- its caller, so injected SQL could still open a genuine context for another
-- member. Binding it to the sign-in is part 2 (the next migration).
-- =============================================================================

SET search_path = public, extensions;

-- -----------------------------------------------------------------------------
-- 1. The seal.
-- -----------------------------------------------------------------------------
CREATE UNLOGGED TABLE helm.session_seal (
  backend_pid  integer     PRIMARY KEY,
  xact         xid8        NOT NULL,
  started      timestamptz NOT NULL,
  tenant_id    uuid        NOT NULL,
  actor_id     uuid        NOT NULL,
  actor_type   text        NOT NULL,
  actor_label  text,
  role_key     text        NOT NULL,
  role_rank    integer     NOT NULL,
  -- '*' (every organisation in the tenant), or a comma-separated list, or ''.
  org_scope    text        NOT NULL,
  -- The same list as an array; empty for '*' and ''.
  org_ids      uuid[]      NOT NULL,
  permissions  text[]      NOT NULL,
  step_up      boolean     NOT NULL,
  api_token_id uuid,
  request_id   text,
  ip           inet,
  user_agent   text
);
REVOKE ALL ON helm.session_seal FROM PUBLIC;
COMMENT ON TABLE helm.session_seal IS
  'The session context of each connection''s current transaction (1570). '
  'Written only by helm.set_session_context(); read through helm.sealed(). '
  'A row counts only for the transaction and server run that wrote it.';

-- -----------------------------------------------------------------------------
-- 2. Reading it.
-- -----------------------------------------------------------------------------
CREATE FUNCTION helm.sealed() RETURNS helm.session_seal
  LANGUAGE sql STABLE SECURITY DEFINER PARALLEL RESTRICTED
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT s.*
  FROM helm.session_seal s
  WHERE s.backend_pid = pg_backend_pid()
    AND s.xact = pg_current_xact_id_if_assigned()
    AND s.started = pg_postmaster_start_time();
$$;
COMMENT ON FUNCTION helm.sealed() IS
  'This transaction''s session context, or a row of NULLs when there is none. '
  'Only for the accessors; anything else should call one of them.';

-- What current_setting('helm.<name>', true) used to return, for the functions
-- rewritten in step 5: NULL with no context, '' for a field the context
-- leaves empty.
CREATE FUNCTION helm.context_setting(p_name text) RETURNS text
  LANGUAGE sql STABLE PARALLEL RESTRICTED
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN s.backend_pid IS NULL THEN NULL
    ELSE coalesce(CASE p_name
      WHEN 'tenant_id'        THEN s.tenant_id::text
      WHEN 'actor_id'         THEN s.actor_id::text
      WHEN 'actor_type'       THEN s.actor_type
      WHEN 'actor_label'      THEN s.actor_label
      WHEN 'role_key'         THEN s.role_key
      WHEN 'role_rank'        THEN s.role_rank::text
      WHEN 'org_scope'        THEN s.org_scope
      WHEN 'permissions'      THEN array_to_string(s.permissions, ',')
      WHEN 'step_up_verified' THEN CASE WHEN s.step_up THEN 'on' ELSE 'off' END
      WHEN 'request_id'       THEN s.request_id
      WHEN 'ip'               THEN s.ip::text
      WHEN 'user_agent'       THEN s.user_agent
      WHEN 'api_token_id'     THEN s.api_token_id::text
    END, '')
  END
  FROM helm.sealed() s;
$$;

-- -----------------------------------------------------------------------------
-- 3. The accessors read the seal. Same names, same answers, same grants
--    (CREATE OR REPLACE keeps them). No SET clause, so the planner can inline
--    the one-line ones.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.current_tenant_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL RESTRICTED
AS $$ SELECT (helm.sealed()).tenant_id $$;

CREATE OR REPLACE FUNCTION helm.require_tenant_id() RETURNS uuid
  LANGUAGE plpgsql STABLE PARALLEL RESTRICTED
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := helm.current_tenant_id();
BEGIN
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'helm: write attempted with no tenant context on this connection'
      USING ERRCODE = 'insufficient_privilege',
            HINT    = 'Call helm.set_session_context() inside the request transaction.';
  END IF;
  RETURN v_tenant;
END;
$$;

CREATE OR REPLACE FUNCTION helm.current_actor_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL RESTRICTED
AS $$ SELECT (helm.sealed()).actor_id $$;

CREATE OR REPLACE FUNCTION helm.current_actor_type() RETURNS text
  LANGUAGE sql STABLE PARALLEL RESTRICTED
AS $$ SELECT coalesce((helm.sealed()).actor_type, 'anonymous') $$;

CREATE OR REPLACE FUNCTION helm.current_role_key() RETURNS text
  LANGUAGE sql STABLE PARALLEL RESTRICTED
AS $$ SELECT coalesce(nullif((helm.sealed()).role_key, ''), 'anonymous') $$;

CREATE OR REPLACE FUNCTION helm.current_role_rank() RETURNS integer
  LANGUAGE sql STABLE PARALLEL RESTRICTED
AS $$ SELECT coalesce((helm.sealed()).role_rank, 0) $$;

CREATE OR REPLACE FUNCTION helm.is_tenant_wide() RETURNS boolean
  LANGUAGE sql STABLE PARALLEL RESTRICTED
AS $$ SELECT coalesce((helm.sealed()).org_scope = '*', false) $$;

CREATE OR REPLACE FUNCTION helm.has_permission(p_permission text) RETURNS boolean
  LANGUAGE sql STABLE PARALLEL RESTRICTED
AS $$ SELECT coalesce(p_permission = ANY ((helm.sealed()).permissions), false) $$;

CREATE OR REPLACE FUNCTION helm.step_up_verified() RETURNS boolean
  LANGUAGE sql STABLE PARALLEL RESTRICTED
AS $$ SELECT coalesce((helm.sealed()).step_up, false) $$;

CREATE OR REPLACE FUNCTION helm.current_request_id() RETURNS text
  LANGUAGE sql STABLE PARALLEL RESTRICTED
AS $$ SELECT nullif((helm.sealed()).request_id, '') $$;

CREATE OR REPLACE FUNCTION helm.current_ip() RETURNS inet
  LANGUAGE sql STABLE PARALLEL RESTRICTED
AS $$ SELECT (helm.sealed()).ip $$;

CREATE OR REPLACE FUNCTION helm.current_user_agent() RETURNS text
  LANGUAGE sql STABLE PARALLEL RESTRICTED
AS $$ SELECT nullif((helm.sealed()).user_agent, '') $$;

-- New: the organisation list, the actor's label and the token, which were
-- only ever read from the settings directly.
CREATE FUNCTION helm.current_org_ids() RETURNS uuid[]
  LANGUAGE sql STABLE PARALLEL RESTRICTED
AS $$ SELECT coalesce((helm.sealed()).org_ids, '{}'::uuid[]) $$;
COMMENT ON FUNCTION helm.current_org_ids() IS
  'The organisations a client-scoped actor may see. Empty for tenant-wide '
  'actors: test helm.is_tenant_wide() first, or use helm.org_visible().';

CREATE FUNCTION helm.current_actor_label() RETURNS text
  LANGUAGE sql STABLE PARALLEL RESTRICTED
AS $$ SELECT (helm.sealed()).actor_label $$;

CREATE FUNCTION helm.current_api_token_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL RESTRICTED
AS $$ SELECT (helm.sealed()).api_token_id $$;

-- The row-level helpers. The per-query part comes in as an argument, so a
-- policy can pass an InitPlan; the first two are plain expressions the
-- planner inlines. They use only built-in operators, schema-qualified.
CREATE FUNCTION helm.org_visible(p_tenant_wide boolean, p_org_ids uuid[], p_organization_id uuid)
  RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT p_organization_id IS NOT NULL
     AND (coalesce(p_tenant_wide, false)
          OR coalesce(p_organization_id OPERATOR(pg_catalog.=) ANY (p_org_ids), false))
$$;
COMMENT ON FUNCTION helm.org_visible(boolean, uuid[], uuid) IS
  'helm.org_in_scope() for a policy: pass (SELECT helm.is_tenant_wide()) and '
  '(SELECT helm.current_org_ids()), so they are read once per query.';

CREATE FUNCTION helm.internal_visible_to(p_tenant_wide boolean, p_is_internal boolean)
  RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  -- NULL is treated as internal, as in helm.internal_visible().
  SELECT coalesce(NOT p_is_internal, false) OR coalesce(p_tenant_wide, false)
$$;

CREATE FUNCTION helm.node_visible_to(p_tenant_wide boolean, p_node_id uuid)
  RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = public, extensions, pg_catalog, pg_temp
AS $$
  SELECT p_node_id IS NULL
      OR coalesce(p_tenant_wide, false)
      OR EXISTS (
           SELECT 1 FROM asset_node n
           WHERE n.id = p_node_id AND NOT n.is_internal_only
         );
$$;

CREATE OR REPLACE FUNCTION helm.org_in_scope(p_organization_id uuid) RETURNS boolean
  LANGUAGE sql STABLE PARALLEL RESTRICTED
AS $$
  SELECT helm.org_visible(s.org_scope = '*', s.org_ids, p_organization_id)
  FROM helm.sealed() s
$$;

CREATE OR REPLACE FUNCTION helm.internal_visible(p_is_internal boolean) RETURNS boolean
  LANGUAGE sql STABLE PARALLEL RESTRICTED
AS $$ SELECT helm.internal_visible_to(helm.is_tenant_wide(), p_is_internal) $$;

CREATE OR REPLACE FUNCTION helm.node_visible(p_node_id uuid) RETURNS boolean
  LANGUAGE sql STABLE PARALLEL RESTRICTED
AS $$ SELECT helm.node_visible_to(helm.is_tenant_wide(), p_node_id) $$;

-- New functions start with no grants (1540). They go to every role that can
-- already call the accessors, because a policy calls them as the querying
-- role. helm_worker inherits helm_app.
DO $grants$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT DISTINCT a.grantee::regrole::text AS grantee
    FROM pg_proc p, aclexplode(p.proacl) a
    WHERE p.oid = 'helm.current_tenant_id()'::regprocedure
      AND a.privilege_type = 'EXECUTE'
      AND a.grantee <> 0
      AND a.grantee <> p.proowner
  LOOP
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION helm.sealed(), helm.context_setting(text), '
      'helm.current_org_ids(), helm.current_actor_label(), helm.current_api_token_id(), '
      'helm.org_visible(boolean, uuid[], uuid), helm.internal_visible_to(boolean, boolean), '
      'helm.node_visible_to(boolean, uuid) TO %I', r.grantee);
  END LOOP;
END
$grants$;

-- -----------------------------------------------------------------------------
-- 4. set_session_context() writes the seal instead of the settings. The body
--    is 0750's line for line up to that point.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.set_session_context(
  p_tenant_id         uuid,
  p_actor_id          uuid,
  p_actor_type        actor_type DEFAULT 'user',
  p_request_id        text       DEFAULT NULL,
  p_ip                inet       DEFAULT NULL,
  p_user_agent        text       DEFAULT NULL,
  p_api_token_id      uuid       DEFAULT NULL
) RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_membership     membership%ROWTYPE;
  v_service        service_account%ROWTYPE;
  v_role_key       text;
  v_role_rank      integer;
  v_role_wide      boolean;
  v_scope_all      boolean;
  v_scope          uuid[];
  v_scope_setting  text;
  v_permissions    text[];
  v_token_scopes   text[];
  v_step_up        boolean := false;
  v_require_step_up boolean := true;
  v_actor_label    text;
  v_tenant_status  tenant_status;
BEGIN
  PERFORM helm.assert_in_transaction();

  SELECT status INTO v_tenant_status FROM tenant WHERE id = p_tenant_id;
  IF v_tenant_status IS NULL THEN
    RAISE EXCEPTION 'helm: unknown tenant %', p_tenant_id
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_tenant_status <> 'active' THEN
    RAISE EXCEPTION 'helm: tenant % is %', p_tenant_id, v_tenant_status
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_actor_type = 'user' THEN
    SELECT m.* INTO v_membership
    FROM membership m
    JOIN app_user u ON u.id = m.user_id
    WHERE m.tenant_id = p_tenant_id
      AND m.user_id = p_actor_id
      AND m.status = 'active'
      AND m.revoked_at IS NULL
      AND (m.expires_at IS NULL OR m.expires_at > now())
      AND u.disabled_at IS NULL;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'helm: user % has no active membership in tenant %',
        p_actor_id, p_tenant_id
        USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_role_key        := v_membership.role_key;
    v_scope_all       := v_membership.org_scope_all;
    v_scope           := v_membership.org_scope;
    v_require_step_up := v_membership.require_step_up;

    SELECT coalesce(array_agg(DISTINCT perm), '{}')
      INTO v_permissions
    FROM (
      SELECT rp.permission_key AS perm
      FROM role_permission rp
      WHERE rp.role_key = v_role_key
      UNION
      SELECT mp.permission_key
      FROM membership_permission mp
      WHERE mp.membership_id = v_membership.id
        AND mp.granted
        AND (mp.expires_at IS NULL OR mp.expires_at > now())
      EXCEPT
      SELECT mp.permission_key
      FROM membership_permission mp
      WHERE mp.membership_id = v_membership.id
        AND NOT mp.granted
        AND (mp.expires_at IS NULL OR mp.expires_at > now())
    ) resolved;

    SELECT coalesce(u.name, u.email::text) INTO v_actor_label
    FROM app_user u WHERE u.id = p_actor_id;

    SELECT EXISTS (
      SELECT 1 FROM step_up_verification s
      WHERE s.user_id = p_actor_id
        AND s.tenant_id = p_tenant_id
        AND s.expires_at > now()
    ) INTO v_step_up;

  ELSIF p_actor_type = 'service_account' THEN
    SELECT s.* INTO v_service
    FROM service_account s
    WHERE s.id = p_actor_id
      AND s.tenant_id = p_tenant_id
      AND s.disabled_at IS NULL;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'helm: unknown or disabled service account % in tenant %',
        p_actor_id, p_tenant_id
        USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_role_key  := v_service.role_key;
    v_scope_all := v_service.org_scope_all;
    v_scope     := v_service.org_scope;
    v_actor_label := v_service.name;
    -- Machine accounts cannot perform an interactive step-up, so they never
    -- satisfy it. Secrets that require step-up are unreachable to automation
    -- by construction.
    v_step_up := false;

    SELECT coalesce(array_agg(rp.permission_key), '{}')
      INTO v_permissions
    FROM role_permission rp WHERE rp.role_key = v_role_key;

  ELSE
    RAISE EXCEPTION 'helm: actor type % cannot open a session context', p_actor_type
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- A token may only narrow what its subject can already do — and since 0750
  -- the subject may be a person as well as a service account, so this runs for
  -- both. It used to sit inside the service-account branch, which meant a
  -- personal token's scopes were read and then ignored: the token carried the
  -- whole role, whatever it had been issued with.
  --
  -- The subject check is the second half of the rule. A token row names
  -- exactly one subject (api_token_one_subject); a context opened for a
  -- different actor with that token id is a bug in the caller, and the answer
  -- is a refusal, not the other subject's permissions.
  IF p_api_token_id IS NOT NULL THEN
    SELECT t.scopes INTO v_token_scopes
    FROM api_token t
    WHERE t.id = p_api_token_id
      AND t.tenant_id = p_tenant_id
      AND t.revoked_at IS NULL
      AND (t.expires_at IS NULL OR t.expires_at > now())
      AND CASE p_actor_type
            WHEN 'user'            THEN t.user_id = p_actor_id
            WHEN 'service_account' THEN t.service_account_id = p_actor_id
            ELSE false
          END;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'helm: api token % is unknown, revoked, expired or not this actor''s', p_api_token_id
        USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF NOT ('*' = ANY (v_token_scopes)) THEN
      SELECT coalesce(array_agg(p), '{}') INTO v_permissions
      FROM unnest(v_permissions) AS p
      WHERE p = ANY (v_token_scopes);
    END IF;

    -- A machine or a script cannot answer a re-authentication prompt, so a
    -- token never satisfies a step-up — even when its person has one open in
    -- a browser. Secrets that require step-up stay unreachable to automation.
    v_step_up := false;
  END IF;

  SELECT r.rank, r.is_tenant_wide INTO v_role_rank, v_role_wide
  FROM app_role r WHERE r.key = v_role_key;

  -- A client-side role can never hold a tenant-wide scope, whatever the
  -- membership row claims. Belt and braces against a bad admin UI write.
  IF v_scope_all AND NOT v_role_wide THEN
    RAISE EXCEPTION 'helm: role % is client-scoped and may not hold tenant-wide scope', v_role_key
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  v_scope_setting := CASE
    WHEN v_scope_all THEN '*'
    ELSE array_to_string(v_scope, ',')
  END;

  -- 1570: the seal, not settings. One row per connection, replaced by each
  -- new context; it counts only for this transaction on this server run.
  INSERT INTO helm.session_seal (
    backend_pid, xact, started, tenant_id, actor_id, actor_type, actor_label,
    role_key, role_rank, org_scope, org_ids, permissions, step_up,
    api_token_id, request_id, ip, user_agent
  ) VALUES (
    pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), pg_catalog.pg_postmaster_start_time(),
    p_tenant_id, p_actor_id, p_actor_type::text, v_actor_label,
    coalesce(v_role_key, ''), coalesce(v_role_rank, 0), coalesce(v_scope_setting, ''),
    CASE WHEN v_scope_all THEN '{}'::uuid[] ELSE coalesce(v_scope, '{}'::uuid[]) END,
    coalesce(v_permissions, '{}'::text[]), coalesce(v_step_up, false),
    p_api_token_id, nullif(p_request_id, ''), p_ip, nullif(p_user_agent, '')
  )
  ON CONFLICT (backend_pid) DO UPDATE SET
    xact = EXCLUDED.xact, started = EXCLUDED.started,
    tenant_id = EXCLUDED.tenant_id, actor_id = EXCLUDED.actor_id,
    actor_type = EXCLUDED.actor_type, actor_label = EXCLUDED.actor_label,
    role_key = EXCLUDED.role_key, role_rank = EXCLUDED.role_rank,
    org_scope = EXCLUDED.org_scope, org_ids = EXCLUDED.org_ids,
    permissions = EXCLUDED.permissions, step_up = EXCLUDED.step_up,
    api_token_id = EXCLUDED.api_token_id, request_id = EXCLUDED.request_id,
    ip = EXCLUDED.ip, user_agent = EXCLUDED.user_agent;

  RETURN jsonb_build_object(
    'tenant_id',   p_tenant_id,
    'actor_id',    p_actor_id,
    'actor_type',  p_actor_type,
    'actor_label', v_actor_label,
    'role_key',    v_role_key,
    'role_rank',   v_role_rank,
    'org_scope',   v_scope_setting,
    'permissions', to_jsonb(v_permissions),
    'step_up_verified', v_step_up,
    'require_step_up',  v_require_step_up
  );
END;
$$;

COMMENT ON FUNCTION helm.set_session_context(uuid, uuid, actor_type, text, inet, text, uuid) IS
  'Opens a tenant context for this transaction. Role, rank, organisation scope '
  'and permissions come from membership / service_account rows, never from the '
  'caller. The result is sealed in helm.session_seal (1570), which no runtime '
  'role can write, so a later SET cannot change it. The actor id is still taken '
  'from the caller on trust until the sign-in binding lands. See '
  'docs/architecture/01-security-model.md §7.1.';

-- -----------------------------------------------------------------------------
-- 5. Every other function that read a helm.* setting directly reads the seal.
--    Sixteen of them (audit, notifications, token issue and revoke, the
--    membership and role guards); the rewrite is mechanical, so it is done
--    from the catalogue and checked below rather than copied out by hand.
--    helm.purging and helm.cascading_internal are not context and stay
--    settings: the first is honoured only for the table's owner, and the
--    second only skips a convenience cascade the caller could undo anyway.
-- -----------------------------------------------------------------------------
DO $readers$
DECLARE
  r       record;
  v_def   text;
  v_new   text;
  v_count integer := 0;
BEGIN
  FOR r IN
    SELECT p.oid
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname IN ('helm', 'public')
      AND p.prokind IN ('f', 'p')
      AND p.prosrc ~ 'current_setting\(\s*''helm\.(tenant_id|actor_id|actor_type|actor_label|role_key|role_rank|org_scope|permissions|step_up_verified|request_id|ip|user_agent|api_token_id)'''
  LOOP
    v_def := pg_get_functiondef(r.oid);
    v_new := regexp_replace(
      v_def,
      'current_setting\(\s*''helm\.(tenant_id|actor_id|actor_type|actor_label|role_key|role_rank|org_scope|permissions|step_up_verified|request_id|ip|user_agent|api_token_id)''\s*(,\s*(true|false)\s*)?\)',
      'helm.context_setting(''\1'')',
      'g');
    EXECUTE v_new;
    v_count := v_count + 1;
  END LOOP;
  RAISE NOTICE '1570: % functions now read the sealed context', v_count;
END
$readers$;

-- -----------------------------------------------------------------------------
-- 6. Policies read the context once per query.
-- -----------------------------------------------------------------------------
CREATE FUNCTION pg_temp.once_per_query(p_expr text) RETURNS text
  LANGUAGE plpgsql IMMUTABLE
AS $$
DECLARE
  e text := p_expr;
BEGIN
  IF e IS NULL THEN
    RETURN NULL;
  END IF;
  -- A setting read straight from a policy (personal_credential_owner).
  e := regexp_replace(e,
    'current_setting\(''helm\.([a-z_]+)''::text, true\)',
    '(SELECT helm.context_setting(''\1''::text))', 'g');
  -- Accessors without arguments become InitPlans: one call per statement.
  e := regexp_replace(e,
    '(?<!SELECT )helm\.(current_tenant_id|require_tenant_id|current_actor_id|current_actor_type|current_role_key|current_role_rank|is_tenant_wide|step_up_verified|current_api_token_type)\(\)',
    '(SELECT helm.\1())', 'g');
  -- has_permission with a constant: the same.
  e := regexp_replace(e,
    '(?<!SELECT )helm\.has_permission\((''[^'']*''::text)\)',
    '(SELECT helm.has_permission(\1))', 'g');
  -- Row-level helpers take the per-query part as their first arguments.
  e := replace(e, 'helm.org_in_scope(',
    'helm.org_visible((SELECT helm.is_tenant_wide()), (SELECT helm.current_org_ids()), ');
  e := replace(e, 'helm.internal_visible(',
    'helm.internal_visible_to((SELECT helm.is_tenant_wide()), ');
  e := replace(e, 'helm.node_visible(',
    'helm.node_visible_to((SELECT helm.is_tenant_wide()), ');
  RETURN e;
END;
$$;

DO $policies$
DECLARE
  r        record;
  v_qual   text;
  v_check  text;
  v_sql    text;
  v_count  integer := 0;
BEGIN
  FOR r IN
    SELECT p.polname, n.nspname, c.relname,
           pg_get_expr(p.polqual, p.polrelid)      AS qual,
           pg_get_expr(p.polwithcheck, p.polrelid) AS wcheck
    FROM pg_policy p
    JOIN pg_class c     ON c.oid = p.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'helm')
    ORDER BY n.nspname, c.relname, p.polname
  LOOP
    v_qual  := pg_temp.once_per_query(r.qual);
    v_check := pg_temp.once_per_query(r.wcheck);
    CONTINUE WHEN v_qual IS NOT DISTINCT FROM r.qual AND v_check IS NOT DISTINCT FROM r.wcheck;

    v_sql := format('ALTER POLICY %I ON %I.%I', r.polname, r.nspname, r.relname);
    IF v_qual IS NOT NULL THEN
      v_sql := v_sql || format(' USING (%s)', v_qual);
    END IF;
    IF v_check IS NOT NULL THEN
      v_sql := v_sql || format(' WITH CHECK (%s)', v_check);
    END IF;
    EXECUTE v_sql;
    v_count := v_count + 1;
  END LOOP;
  RAISE NOTICE '1570: % policies now read the session context once per query', v_count;
END
$policies$;

-- -----------------------------------------------------------------------------
-- Guards.
-- -----------------------------------------------------------------------------
DO $verify$
DECLARE
  v_bad text;
BEGIN
  -- Nothing reads a context setting any more: not a function, a view, a
  -- policy, a default or a constraint.
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO v_bad
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname IN ('helm', 'public')
    AND p.prosrc ~ 'current_setting\(\s*''helm\.(tenant_id|actor_id|actor_type|actor_label|role_key|role_rank|org_scope|permissions|step_up_verified|request_id|ip|user_agent|api_token_id)''';
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'helm: functions still read a context setting: %', v_bad;
  END IF;

  SELECT string_agg(format('%I.%I', schemaname, viewname), ', ') INTO v_bad
  FROM pg_views
  WHERE schemaname IN ('helm', 'public') AND definition ~ 'current_setting\(''helm\.';
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'helm: views still read a context setting: %', v_bad;
  END IF;

  SELECT string_agg(format('%s on %s', polname, polrelid::regclass), ', ') INTO v_bad
  FROM pg_policy
  WHERE coalesce(pg_get_expr(polqual, polrelid), '') || ' ' || coalesce(pg_get_expr(polwithcheck, polrelid), '')
        ~ 'current_setting\(''helm\.';
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'helm: policies still read a context setting: %', v_bad;
  END IF;

  SELECT string_agg(format('%s.%s', adrelid::regclass, adnum), ', ') INTO v_bad
  FROM pg_attrdef WHERE pg_get_expr(adbin, adrelid) ~ 'current_setting\(''helm\.';
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'helm: column defaults still read a context setting: %', v_bad;
  END IF;

  SELECT string_agg(format('%s on %s', conname, conrelid::regclass), ', ') INTO v_bad
  FROM pg_constraint WHERE contype = 'c' AND pg_get_constraintdef(oid) ~ 'current_setting\(''helm\.';
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'helm: constraints still read a context setting: %', v_bad;
  END IF;

  -- Every policy reads the context once per query.
  SELECT string_agg(format('%s on %s', polname, polrelid::regclass), ', ') INTO v_bad
  FROM pg_policy
  WHERE coalesce(pg_get_expr(polqual, polrelid), '') || ' ' || coalesce(pg_get_expr(polwithcheck, polrelid), '')
        ~ '(?<!SELECT )helm\.(current_tenant_id|require_tenant_id|current_actor_id|current_actor_type|current_role_key|current_role_rank|is_tenant_wide|step_up_verified|current_api_token_type|current_org_ids)\(\)|helm\.(org_in_scope|internal_visible|node_visible)\(';
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'helm: policies still read the session context per row: %', v_bad;
  END IF;

  -- No runtime role can touch the seal itself.
  IF has_table_privilege('helm_app', 'helm.session_seal', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
     OR has_table_privilege('helm_worker', 'helm.session_seal', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
     OR has_table_privilege('helm_auth', 'helm.session_seal', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
     OR has_table_privilege('helm_key_admin', 'helm.session_seal', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
     OR has_table_privilege('helm_auditor', 'helm.session_seal', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') THEN
    RAISE EXCEPTION 'helm: a runtime role has a privilege on helm.session_seal';
  END IF;
END
$verify$;
