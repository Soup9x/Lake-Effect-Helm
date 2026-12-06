-- =============================================================================
-- 1400  Browser extension: an administrator may let senior staff fill Elevated
-- =============================================================================
--
-- 1120 let only Standard passwords leave through the browser extension, so a
-- Microsoft 365 Global Admin login marked Elevated could never be filled.
-- Nolan asked (2026-12-06) for a bypass for elevated users only.
--
-- extension_policy.elevated_fill_min_rank: NULL (the default) keeps 1120's
-- rule. A rank (Tier 2 = 60, Tier 3 = 80, Super Administrator = 100) lets a
-- person whose role is at or above it copy and fill ELEVATED passwords from
-- the extension. Everything else on the ladder still applies: a Critical
-- password, one that asks for the password again (step-up), one needing a
-- written reason, and the secret's own minimum role are all unchanged, and
-- every reveal is audited with purpose copy or autofill as before.
-- =============================================================================

SET search_path = public, extensions;

ALTER TABLE extension_policy
  ADD COLUMN elevated_fill_min_rank integer,
  ADD CONSTRAINT extension_policy_elevated_rank_range
    CHECK (elevated_fill_min_rank IS NULL OR elevated_fill_min_rank BETWEEN 40 AND 100);

COMMENT ON COLUMN extension_policy.elevated_fill_min_rank IS
  'Lowest role rank allowed to copy/fill Elevated passwords from the browser extension; NULL = nobody (1400).';

-- Whether the person on this request may have Elevated passwords from the
-- extension. SECURITY DEFINER: extension_policy is not readable directly.
CREATE FUNCTION helm.extension_may_fill_elevated() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
  SELECT coalesce((
    SELECT helm.current_role_rank() >= p.elevated_fill_min_rank
    FROM extension_policy p
    WHERE p.tenant_id = helm.current_tenant_id() AND p.elevated_fill_min_rank IS NOT NULL
  ), false);
$$;
REVOKE ALL ON FUNCTION helm.extension_may_fill_elevated() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.extension_may_fill_elevated() TO helm_app;

-- The policy, with the new setting. A new column changes the return type.
DROP FUNCTION helm.extension_policy();
CREATE FUNCTION helm.extension_policy()
RETURNS TABLE (require_lock boolean, updated_at timestamptz, elevated_fill_min_rank integer)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
  SELECT coalesce(p.require_lock, false), p.updated_at, p.elevated_fill_min_rank
  FROM (SELECT helm.require_tenant_id() AS tenant_id) t
  LEFT JOIN extension_policy p ON p.tenant_id = t.tenant_id;
$$;
REVOKE ALL ON FUNCTION helm.extension_policy() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.extension_policy() TO helm_app;

-- user:write, as the lock requirement is (1300). Never from an extension token.
CREATE FUNCTION helm.set_extension_elevated_fill(p_min_rank integer) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := helm.require_tenant_id();
  v_actor  uuid := helm.current_actor_id();
BEGIN
  IF NOT helm.has_permission('user:write') THEN
    RAISE EXCEPTION 'helm: changing the browser extension policy requires user:write'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF helm.current_api_token_type() = 'browser_extension' THEN
    RAISE EXCEPTION 'helm: the browser extension cannot change its own policy'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_min_rank IS NOT NULL AND p_min_rank NOT BETWEEN 40 AND 100 THEN
    RAISE EXCEPTION 'helm: the role rank must be between 40 and 100' USING ERRCODE = 'check_violation';
  END IF;

  INSERT INTO extension_policy (tenant_id, elevated_fill_min_rank, updated_by)
  VALUES (v_tenant, p_min_rank, v_actor)
  ON CONFLICT (tenant_id) DO UPDATE SET
    elevated_fill_min_rank = EXCLUDED.elevated_fill_min_rank,
    updated_at = now(),
    updated_by = v_actor;

  PERFORM helm.audit(
    'extension_policy.updated', 'tenant', v_tenant, 'success', NULL, NULL, NULL,
    jsonb_build_object('elevatedFillMinRank', p_min_rank));
END;
$$;
REVOKE ALL ON FUNCTION helm.set_extension_elevated_fill(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.set_extension_elevated_fill(integer) TO helm_app;

-- reveal_secret, as 1120 left it, with the two sensitivity rungs allowing an
-- Elevated secret to an extension when helm.extension_may_fill_elevated().
CREATE OR REPLACE FUNCTION helm.reveal_secret(p_secret_id uuid, p_reason text DEFAULT NULL::text, p_purpose text DEFAULT 'view'::text, p_version integer DEFAULT NULL::integer)
 RETURNS TABLE(granted boolean, denial_reason text, audit_event_uid uuid, secret_id uuid, version integer, kind secret_kind, algorithm text, ciphertext bytea, nonce bytea, auth_tag bytea, aad text, data_key_id uuid, wrapped_dek bytea, kek_id text, wrap_provider text, wrap_context jsonb)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'helm', 'extensions', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_tenant   uuid := helm.current_tenant_id();
  v_secret   secret%ROWTYPE;
  v_version  secret_version%ROWTYPE;
  v_key      tenant_data_key%ROWTYPE;
  v_deny     text := NULL;
  v_event    uuid;
  v_target   integer;
  v_purposes text[];
  -- 1120: a request made by the browser extension. Read once, here, from the
  -- token that authenticated it, never from anything the request says.
  v_extension boolean := helm.current_api_token_type() IS NOT DISTINCT FROM 'browser_extension';
BEGIN
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'helm: no tenant context'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_purpose NOT IN ('view', 'copy', 'autofill', 'export', 'integration', 'rotation', 'totp') THEN
    RAISE EXCEPTION 'helm: unknown reveal purpose %', p_purpose
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT * INTO v_secret FROM secret
  WHERE id = p_secret_id AND tenant_id = v_tenant AND deleted_at IS NULL;

  -- Unknown and out-of-scope are the same answer on purpose: probing for secret
  -- ids must not distinguish "no such secret" from "not yours".
  IF NOT FOUND OR NOT helm.org_in_scope(v_secret.organization_id) THEN
    v_event := helm.audit('secret.reveal_denied', 'secret', p_secret_id, 'denied',
                          NULL, NULL, p_reason,
                          jsonb_build_object('purpose', p_purpose, 'cause', 'not_found_or_out_of_scope'));
    RETURN QUERY SELECT false, 'not_found', v_event,
      NULL::uuid, NULL::integer, NULL::secret_kind, NULL::text,
      NULL::bytea, NULL::bytea, NULL::bytea, NULL::text,
      NULL::uuid, NULL::bytea, NULL::text, NULL::text, NULL::jsonb;
    RETURN;
  END IF;

  -- A machine identity may be pinned to the purposes its job actually has.
  IF helm.current_actor_type() = 'service_account' THEN
    SELECT sa.allowed_reveal_purposes INTO v_purposes
    FROM service_account sa
    WHERE sa.id = helm.current_actor_id() AND sa.tenant_id = v_tenant;
  END IF;

  -- Authorisation ladder, most specific refusal first.
  -- Visibility leads the ladder. Until 0390 this rung did not exist, and a
  -- credential on an internal-only asset was withheld from a co-managed client
  -- only because the shipped client roles happen to hold neither secret:reveal
  -- nor a rank reaching any secret — two coincidences, not a rule.
  --
  -- First rather than last because the audit row records the reason, and "your
  -- rank is too low" is a different fact from "you may not see this at all".
  -- The second is the one an MSP needs when the client asks why.
  IF NOT helm.is_tenant_wide() AND NOT helm.secret_node_visible(v_secret.id) THEN
    v_deny := 'internal_only';
  ELSIF NOT helm.has_permission('secret:reveal') THEN
    v_deny := 'missing_permission';
  ELSIF v_purposes IS NOT NULL AND NOT (p_purpose = ANY (v_purposes)) THEN
    v_deny := 'purpose_not_permitted_for_actor';
  ELSIF v_extension AND p_purpose NOT IN ('copy', 'autofill', 'totp') THEN
    -- 1120. The extension copies, fills and asks for a code; it never "views",
    -- exports, rotates or integrates, so a stolen extension token cannot be
    -- made to read like any of those in the audit log.
    v_deny := 'not_permitted_for_extension';
  ELSIF v_extension AND p_purpose <> 'totp' AND v_secret.sensitivity <> 'standard'
        AND NOT (v_secret.sensitivity = 'elevated' AND helm.extension_may_fill_elevated()) THEN
    -- 1400: an administrator may let people at or above a chosen role copy
    -- and fill ELEVATED passwords through the extension. Critical never.
    -- 1120. Only a standard password leaves through a browser extension,
    -- whatever the purpose: the autofill rung below said so for filling, and
    -- this says it for copying too. Elevated and critical credentials are
    -- copied from Helm itself, where the person is in front of the page.
    -- A TOTP seed is stored elevated by design (0590), so a code is gated by
    -- the seed's own step-up and reason rules instead, which a token cannot
    -- satisfy for anything critical.
    v_deny := 'not_permitted_for_extension';
  ELSIF v_secret.kind = 'totp_seed' AND p_purpose NOT IN ('totp', 'export', 'rotation') THEN
    -- A TOTP seed is a code-generating key with no expiry. Handed to a browser
    -- once, every future code for that account is computable off the record
    -- forever, which makes the secret:reveal gate on the code endpoint
    -- decorative. The seed comes out for exactly three reasons: to compute the
    -- current code ('totp'), to hand the account back to a client who needs to
    -- re-enrol ('export', itself gated on a live export job below), and to
    -- re-wrap it under a new key ('rotation').
    v_deny := 'seed_not_directly_revealable';
  ELSIF p_purpose = 'totp' AND v_secret.kind <> 'totp_seed' THEN
    -- The inverse, and not pedantry. Without it 'totp' would be a purpose any
    -- caller could attach to a password reveal, and the audit row for reading a
    -- domain admin password would read like somebody glancing at an MFA code.
    v_deny := 'not_a_totp_seed';
  ELSIF helm.current_role_rank() < v_secret.min_role_rank THEN
    v_deny := 'insufficient_role_rank';
  ELSIF v_secret.requires_step_up AND NOT helm.step_up_verified() THEN
    v_deny := 'step_up_required';
  ELSIF v_secret.requires_reason AND coalesce(length(btrim(p_reason)), 0) < 10 THEN
    v_deny := 'reason_required';
  ELSIF p_purpose = 'export' AND NOT helm.has_permission('secret:export') THEN
    v_deny := 'export_not_permitted';
  ELSIF p_purpose = 'export' AND NOT helm.is_in_live_secret_export(v_secret.id) THEN
    -- Reached by the export worker, whose whole capability is this purpose.
    -- Re-derived from export_job every time, so a job revoked mid-render stops
    -- yielding material immediately. Until 0400 this also required the job to
    -- have been APPROVED — which, with approval removed, would have meant the
    -- worker could never reveal anything and every credential export rendered
    -- silently empty.
    v_deny := 'not_in_a_live_export';
  ELSIF p_purpose = 'integration' AND NOT helm.is_integration_credential(v_secret.id) THEN
    v_deny := 'not_an_integration_credential';
  ELSIF p_purpose = 'autofill' AND v_secret.sensitivity <> 'standard'
        AND NOT (v_extension AND v_secret.sensitivity = 'elevated' AND helm.extension_may_fill_elevated()) THEN
    -- Elevated and critical credentials are never auto-filled into a browser.
    -- A domain admin password belongs in a deliberate, observed copy action.
    v_deny := 'autofill_not_permitted_for_sensitivity';
  END IF;

  IF v_deny IS NOT NULL THEN
    v_event := helm.audit('secret.reveal_denied', 'secret', v_secret.id, 'denied',
                          v_secret.organization_id, v_secret.id, p_reason,
                          jsonb_build_object(
                            'purpose', p_purpose,
                            'cause', v_deny,
                            'sensitivity', v_secret.sensitivity,
                            'required_rank', v_secret.min_role_rank,
                            'actor_rank', helm.current_role_rank()));
    RETURN QUERY SELECT false, v_deny, v_event,
      NULL::uuid, NULL::integer, NULL::secret_kind, NULL::text,
      NULL::bytea, NULL::bytea, NULL::bytea, NULL::text,
      NULL::uuid, NULL::bytea, NULL::text, NULL::text, NULL::jsonb;
    RETURN;
  END IF;

  v_target := coalesce(p_version, v_secret.current_version);

  SELECT * INTO v_version FROM secret_version sv
  WHERE sv.secret_id = v_secret.id AND sv.version = v_target;

  IF NOT FOUND THEN
    v_event := helm.audit('secret.reveal_denied', 'secret', v_secret.id, 'error',
                          v_secret.organization_id, v_secret.id, p_reason,
                          jsonb_build_object('purpose', p_purpose, 'cause', 'no_such_version',
                                             'requested_version', v_target));
    RETURN QUERY SELECT false, 'no_such_version', v_event,
      NULL::uuid, NULL::integer, NULL::secret_kind, NULL::text,
      NULL::bytea, NULL::bytea, NULL::bytea, NULL::text,
      NULL::uuid, NULL::bytea, NULL::text, NULL::text, NULL::jsonb;
    RETURN;
  END IF;

  SELECT * INTO v_key FROM tenant_data_key WHERE id = v_version.data_key_id;

  IF v_key.status = 'destroyed' THEN
    v_event := helm.audit('secret.reveal_denied', 'secret', v_secret.id, 'error',
                          v_secret.organization_id, v_secret.id, p_reason,
                          jsonb_build_object('purpose', p_purpose, 'cause', 'key_destroyed',
                                             'data_key_id', v_key.id));
    RETURN QUERY SELECT false, 'key_destroyed', v_event,
      NULL::uuid, NULL::integer, NULL::secret_kind, NULL::text,
      NULL::bytea, NULL::bytea, NULL::bytea, NULL::text,
      NULL::uuid, NULL::bytea, NULL::text, NULL::text, NULL::jsonb;
    RETURN;
  END IF;

  -- Granted. The audit row and the material leave together.
  v_event := helm.audit(
    'secret.revealed', 'secret', v_secret.id, 'success',
    v_secret.organization_id, v_secret.id, p_reason,
    jsonb_build_object(
      'purpose',      p_purpose,
      'version',      v_version.version,
      'kind',         v_secret.kind,
      'sensitivity',  v_secret.sensitivity,
      'label',        v_secret.label,
      'data_key_id',  v_key.id,
      'step_up',      helm.step_up_verified()));

  UPDATE secret
  SET last_accessed_at = now(), access_count = access_count + 1
  WHERE id = v_secret.id;

  RETURN QUERY SELECT
    true, NULL::text, v_event,
    v_secret.id, v_version.version, v_secret.kind, v_version.algorithm,
    v_version.ciphertext, v_version.nonce, v_version.auth_tag, v_version.aad,
    v_key.id, v_key.wrapped_dek, v_key.kek_id, v_key.wrap_provider, v_key.wrap_context;
END;
$function$;
