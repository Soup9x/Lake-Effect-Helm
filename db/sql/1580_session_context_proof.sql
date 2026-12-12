-- =============================================================================
-- 1580 — a session context needs the request's own sign-in (deep review D3,
--        part 2)
--
-- WHAT WAS LEFT. 1570 sealed the context, so nothing can change it once it is
-- open. But helm.set_session_context() still took the actor id from its
-- caller on trust: one injected statement in a request could open a genuine
-- context for any member of any tenant, a rival MSP's super admin included,
-- just by naming them.
--
-- THE PROOF. set_session_context() now also takes the credential the request
-- carried (p_proof), and opens a context only for the person or service
-- account that credential belongs to:
--
--   * a session cookie's token: an auth_session row of this user that has not
--     expired. The table stores sha256 of the token (1290), so the token
--     itself appears nowhere in the database;
--   * an API token (helm_sa_..., helm_pa_..., helm_be_...): a live token of
--     this actor in this tenant. The context is then narrowed to the token's
--     scopes, even when the caller did not say a token was used.
--
-- Injected SQL has neither. The request's own credential travels as a bind
-- parameter of an earlier statement, and the database holds only hashes. It
-- can still act as the person whose request it rode in on, which that person
-- could do anyway; it can no longer become anybody else.
--
-- WHO IS NOT ASKED. The worker (helm_worker), key administration
-- (helm_key_admin) and the auditor (helm_auditor) open contexts for jobs,
-- scripts and reports with no sign-in behind them, and a superuser is a
-- superuser. Which role a connection is comes from session_user, the role it
-- logged in as, which SET ROLE cannot change; the request role (helm_app) is
-- a member of none of them.
--
-- One refusal for every failure: missing, malformed, unknown, expired or
-- somebody else's, so a caller learns nothing about which.
-- =============================================================================

SET search_path = public, extensions;

-- -----------------------------------------------------------------------------
-- 1. Remember who may call set_session_context(), then replace it: a new
--    parameter is a new signature, so it is a DROP and a CREATE, and the
--    grants have to be put back by hand.
-- -----------------------------------------------------------------------------
CREATE TEMP TABLE helm_1580_grantees AS
SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC'
            ELSE (SELECT quote_ident(r.rolname) FROM pg_roles r WHERE r.oid = a.grantee) END AS grantee
FROM pg_proc p, aclexplode(p.proacl) a
WHERE p.oid = 'helm.set_session_context(uuid, uuid, actor_type, text, inet, text, uuid)'::regprocedure
  AND a.privilege_type = 'EXECUTE'
  AND a.grantee <> p.proowner;

DROP FUNCTION helm.set_session_context(uuid, uuid, actor_type, text, inet, text, uuid);

-- -----------------------------------------------------------------------------
-- 2. set_session_context(), with the proof. Everything after the proof is
--    1570's body, with the token id the proof establishes in place of the
--    one the caller passed.
-- -----------------------------------------------------------------------------
CREATE FUNCTION helm.set_session_context(
  p_tenant_id         uuid,
  p_actor_id          uuid,
  p_actor_type        actor_type DEFAULT 'user',
  p_request_id        text       DEFAULT NULL,
  p_ip                inet       DEFAULT NULL,
  p_user_agent        text       DEFAULT NULL,
  p_api_token_id      uuid       DEFAULT NULL,
  p_proof             text       DEFAULT NULL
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
  v_proof_token    uuid;
  v_api_token_id   uuid;
  v_proven         boolean := false;
BEGIN
  PERFORM helm.assert_in_transaction();

  -- 1580: the request's own sign-in. Asked of every caller except the roles
  -- that open contexts for work with no sign-in behind it (the worker, key
  -- administration, the auditor) and a superuser. session_user, not
  -- current_user: it is the role the connection logged in as, which SET ROLE
  -- cannot change, so the request role cannot borrow another's trust.
  IF NOT (pg_has_role(session_user, 'helm_worker', 'MEMBER')
          OR pg_has_role(session_user, 'helm_key_admin', 'MEMBER')
          OR pg_has_role(session_user, 'helm_auditor', 'MEMBER')) THEN
    IF p_proof ~ '^helm_(sa|pa|be)_[A-Za-z0-9]{8}[.][A-Za-z0-9_-]{32,}$' THEN
      -- An API token: a live token of this actor in this tenant. The table
      -- holds sha256 of the whole token, as auth/tokens.ts computes it.
      SELECT t.id INTO v_proof_token
      FROM api_token t
      WHERE t.token_prefix = split_part(p_proof, '.', 1)
        AND t.token_hash = sha256(convert_to(p_proof, 'UTF8'))
        AND t.tenant_id = p_tenant_id
        AND t.revoked_at IS NULL
        AND (t.expires_at IS NULL OR t.expires_at > now())
        AND CASE p_actor_type
              WHEN 'user'            THEN t.user_id = p_actor_id
              WHEN 'service_account' THEN t.service_account_id = p_actor_id
              ELSE false
            END;
      v_proven := v_proof_token IS NOT NULL
        AND (p_api_token_id IS NULL OR p_api_token_id = v_proof_token);
    ELSIF p_proof IS NOT NULL AND p_actor_type = 'user' AND p_api_token_id IS NULL THEN
      -- A session cookie's token: this person's session, not expired. Stored
      -- as sha256 hex since 1290, so the token itself is nowhere in here.
      v_proven := EXISTS (
        SELECT 1 FROM auth_session s
        WHERE s.session_token = encode(sha256(convert_to(p_proof, 'UTF8')), 'hex')
          AND s.user_id = p_actor_id
          AND s.expires > now()
      );
    END IF;

    -- One answer for every failure (missing, malformed, unknown, expired,
    -- somebody else's), so a caller cannot tell which it was.
    IF NOT v_proven THEN
      RAISE EXCEPTION 'helm: a session context opened by the web app needs that request''s own sign-in'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  -- A token proves which token the request used, so its scopes narrow the
  -- context even when the caller did not say a token was involved.
  v_api_token_id := coalesce(p_api_token_id, v_proof_token);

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
  IF v_api_token_id IS NOT NULL THEN
    SELECT t.scopes INTO v_token_scopes
    FROM api_token t
    WHERE t.id = v_api_token_id
      AND t.tenant_id = p_tenant_id
      AND t.revoked_at IS NULL
      AND (t.expires_at IS NULL OR t.expires_at > now())
      AND CASE p_actor_type
            WHEN 'user'            THEN t.user_id = p_actor_id
            WHEN 'service_account' THEN t.service_account_id = p_actor_id
            ELSE false
          END;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'helm: api token % is unknown, revoked, expired or not this actor''s', v_api_token_id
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

  -- The seal (1570). One row per connection, replaced by each new context;
  -- it counts only for this transaction on this server run.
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
    v_api_token_id, nullif(p_request_id, ''), p_ip, nullif(p_user_agent, '')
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

REVOKE ALL ON FUNCTION helm.set_session_context(uuid, uuid, actor_type, text, inet, text, uuid, text) FROM PUBLIC;

DO $grants$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT grantee FROM helm_1580_grantees LOOP
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION helm.set_session_context(uuid, uuid, actor_type, text, inet, text, uuid, text) TO %s',
      r.grantee);
  END LOOP;
END;
$grants$;

DROP TABLE helm_1580_grantees;

COMMENT ON FUNCTION helm.set_session_context(uuid, uuid, actor_type, text, inet, text, uuid, text) IS
  'Opens a tenant context for this transaction. Role, rank, organisation scope '
  'and permissions come from membership / service_account rows, never from the '
  'caller, and are sealed in helm.session_seal (1570). Since 1580 a caller that '
  'logged in as anything but the worker, key administration or auditor role '
  'must pass p_proof, the request''s own session token or API token, and gets '
  'a context only for the actor that credential belongs to. See '
  'docs/architecture/01-security-model.md §7.1.';

-- -----------------------------------------------------------------------------
-- 3. Checks. The request role may still call it, and the trusted roles are
--    roles the request role does not belong to.
-- -----------------------------------------------------------------------------
DO $verify$
BEGIN
  IF NOT has_function_privilege('helm_app',
       'helm.set_session_context(uuid, uuid, actor_type, text, inet, text, uuid, text)', 'EXECUTE') THEN
    RAISE EXCEPTION '1580: helm_app lost EXECUTE on set_session_context';
  END IF;
  IF pg_has_role('helm_app', 'helm_worker', 'MEMBER')
     OR pg_has_role('helm_app', 'helm_key_admin', 'MEMBER')
     OR pg_has_role('helm_app', 'helm_auditor', 'MEMBER') THEN
    RAISE EXCEPTION '1580: helm_app belongs to a role that set_session_context trusts without a sign-in';
  END IF;
END;
$verify$;
