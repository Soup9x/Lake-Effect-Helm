-- =============================================================================
-- 1530 — rotating the master key moves every key it protects
--
-- From the deep review of 2026-12-11 (D1). `pnpm helm:rotate-kek` re-wrapped
-- tenant_data_key and nothing else, then printed "0 left on an older KEK
-- version", and the guide said to remove the old version from the key ring.
-- Six more tables wrap their own data key directly under the master key:
--
--   local_totp           authenticator apps for local sign-in (per person)
--   oidc_provider        the Entra / OpenID Connect client secret
--   radius_config        the RADIUS shared secret
--   smtp_setting         the SMTP password or Graph client secret
--   webhook_endpoint     outbound notification webhook addresses
--   unifi_site_mapping   UniFi webhook signing secrets
--
-- None of them moved, so removing the old version locked people out of Entra
-- and authenticator sign-in and stopped email and webhooks.
--
-- helm_key_admin, the role rotate-kek runs as, can read and write
-- tenant_data_key and no other table that holds a key, and that stays true.
-- It gets four functions instead, each granted to it alone:
--
--   helm.kek_store_keys()       the current tenant's wrapped keys in the five
--                               tenant stores. Wrapped keys only, which open
--                               nothing without the master key.
--   helm.kek_totp_keys()        the same for local_totp, which belongs to a
--                               person rather than to a tenant.
--   helm.rewrap_store_key(...)  put a re-wrapped key in place, but only if the
--                               row still holds exactly the key that was read
--                               (compare and swap). A row re-sealed meanwhile,
--                               say by somebody saving a new SMTP password, is
--                               left alone: writing the old key's re-wrap over
--                               it would make the new secret unreadable.
--   helm.kek_versions_in_use()  how many keys each of the seven stores holds
--                               under each master key version, across every
--                               tenant. Counts only. rotate-kek's "0 left on an
--                               older version" is now this count rather than
--                               an assumption.
--
-- The data key inside each envelope does not change and no secret is
-- re-encrypted, exactly as for tenant_data_key. The touch trigger on four of
-- these tables moves updated_at, which is true: the row did change.
-- =============================================================================

SET search_path = public, extensions;

-- -----------------------------------------------------------------------------
-- The current tenant's keys outside tenant_data_key.
--
-- row_id is what identifies the envelope to rewrap_store_key(): the tenant id
-- for the three stores keyed by tenant, the row id for the other two.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.kek_store_keys()
  RETURNS TABLE (
    store       text,
    row_id      uuid,
    kek_id      text,
    wrapped_dek bytea
  )
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = public, extensions, pg_temp
AS $$
  SELECT s.store, s.row_id, s.kek_id, s.wrapped_dek
  FROM (
    SELECT 'oidc_provider'::text AS store, o.tenant_id AS row_id, o.kek_id, o.wrapped_dek
      FROM oidc_provider o
     WHERE o.tenant_id = helm.require_tenant_id()
    UNION ALL
    SELECT 'radius_config', r.tenant_id, r.kek_id, r.wrapped_dek
      FROM radius_config r
     WHERE r.tenant_id = helm.require_tenant_id()
    UNION ALL
    SELECT 'smtp_setting', m.tenant_id, m.kek_id, m.wrapped_dek
      FROM smtp_setting m
     WHERE m.tenant_id = helm.require_tenant_id() AND m.wrapped_dek IS NOT NULL
    UNION ALL
    SELECT 'webhook_endpoint', w.id, w.kek_id, w.wrapped_dek
      FROM webhook_endpoint w
     WHERE w.tenant_id = helm.require_tenant_id() AND w.wrapped_dek IS NOT NULL
    UNION ALL
    SELECT 'unifi_site_mapping', u.id, u.webhook_kek_id, u.webhook_wrapped_dek
      FROM unifi_site_mapping u
     WHERE u.tenant_id = helm.require_tenant_id() AND u.webhook_wrapped_dek IS NOT NULL
  ) s
  ORDER BY s.store, s.row_id;
$$;

COMMENT ON FUNCTION helm.kek_store_keys() IS
  'Master key rotation: the current tenant''s wrapped keys outside tenant_data_key. '
  'helm_key_admin only (1530).';

-- -----------------------------------------------------------------------------
-- Authenticator seeds' keys. A person's, not a tenant's, so no tenant context.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.kek_totp_keys()
  RETURNS TABLE (
    user_id     uuid,
    kek_id      text,
    wrapped_dek bytea
  )
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = public, extensions, pg_temp
AS $$
  SELECT t.user_id, t.kek_id, t.wrapped_dek
  FROM local_totp t
  ORDER BY t.user_id;
$$;

COMMENT ON FUNCTION helm.kek_totp_keys() IS
  'Master key rotation: every local_totp wrapped key. helm_key_admin only (1530).';

-- -----------------------------------------------------------------------------
-- Put one re-wrapped key in place, if nothing changed since it was read.
--
-- Returns false when the row is gone or holds a different key now. The caller
-- counts that as "changed during the run", not as a failure: whoever changed it
-- sealed it under the current version, and kek_versions_in_use() has the final
-- word either way.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.rewrap_store_key(
  p_store         text,
  p_row_id        uuid,
  p_from_kek_id   text,
  p_from_wrapped  bytea,
  p_to_kek_id     text,
  p_to_wrapped    bytea,
  p_to_provider   text
) RETURNS boolean
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_rows integer;
BEGIN
  IF p_row_id IS NULL OR p_from_kek_id IS NULL OR p_from_wrapped IS NULL THEN
    RAISE EXCEPTION 'helm: rewrap_store_key needs the row and the key it holds now'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF coalesce(length(btrim(p_to_kek_id)), 0) = 0 OR coalesce(octet_length(p_to_wrapped), 0) = 0 THEN
    RAISE EXCEPTION 'helm: rewrap_store_key needs the re-wrapped key and its master key id'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_to_provider IS NULL OR p_to_provider NOT IN
       ('aws-kms', 'gcp-kms', 'azure-keyvault', 'vault-transit', 'local-keyfile', 'local-dev') THEN
    RAISE EXCEPTION 'helm: unknown key provider %', p_to_provider
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  CASE p_store
    WHEN 'local_totp' THEN
      UPDATE local_totp
         SET wrap_provider = p_to_provider, kek_id = p_to_kek_id, wrapped_dek = p_to_wrapped
       WHERE user_id = p_row_id
         AND kek_id = p_from_kek_id AND wrapped_dek = p_from_wrapped;
    WHEN 'oidc_provider' THEN
      UPDATE oidc_provider
         SET wrap_provider = p_to_provider, kek_id = p_to_kek_id, wrapped_dek = p_to_wrapped
       WHERE tenant_id = helm.require_tenant_id() AND tenant_id = p_row_id
         AND kek_id = p_from_kek_id AND wrapped_dek = p_from_wrapped;
    WHEN 'radius_config' THEN
      UPDATE radius_config
         SET wrap_provider = p_to_provider, kek_id = p_to_kek_id, wrapped_dek = p_to_wrapped
       WHERE tenant_id = helm.require_tenant_id() AND tenant_id = p_row_id
         AND kek_id = p_from_kek_id AND wrapped_dek = p_from_wrapped;
    WHEN 'smtp_setting' THEN
      UPDATE smtp_setting
         SET wrap_provider = p_to_provider, kek_id = p_to_kek_id, wrapped_dek = p_to_wrapped
       WHERE tenant_id = helm.require_tenant_id() AND tenant_id = p_row_id
         AND kek_id = p_from_kek_id AND wrapped_dek = p_from_wrapped;
    WHEN 'webhook_endpoint' THEN
      UPDATE webhook_endpoint
         SET wrap_provider = p_to_provider, kek_id = p_to_kek_id, wrapped_dek = p_to_wrapped
       WHERE tenant_id = helm.require_tenant_id() AND id = p_row_id
         AND kek_id = p_from_kek_id AND wrapped_dek = p_from_wrapped;
    WHEN 'unifi_site_mapping' THEN
      UPDATE unifi_site_mapping
         SET webhook_wrap_provider = p_to_provider,
             webhook_kek_id = p_to_kek_id,
             webhook_wrapped_dek = p_to_wrapped
       WHERE tenant_id = helm.require_tenant_id() AND id = p_row_id
         AND webhook_kek_id = p_from_kek_id AND webhook_wrapped_dek = p_from_wrapped;
    ELSE
      RAISE EXCEPTION 'helm: % is not a key store rotate-kek knows', coalesce(p_store, 'NULL')
        USING ERRCODE = 'invalid_parameter_value';
  END CASE;

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows = 1;
END;
$$;

COMMENT ON FUNCTION helm.rewrap_store_key(text, uuid, text, bytea, text, bytea, text) IS
  'Master key rotation: compare-and-swap one re-wrapped key outside tenant_data_key. '
  'helm_key_admin only (1530).';

-- -----------------------------------------------------------------------------
-- What is on which master key version, everywhere. Counts only.
--
-- Destroyed tenant keys are left out: their material is gone and nothing will
-- ever unwrap them, so they do not hold an old version in use.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.kek_versions_in_use()
  RETURNS TABLE (
    store         text,
    wrap_provider text,
    kek_id        text,
    keys          bigint
  )
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = public, extensions, pg_temp
AS $$
  SELECT s.store, s.wrap_provider, s.kek_id, count(*)
  FROM (
    SELECT 'tenant_data_key'::text AS store, k.wrap_provider, k.kek_id
      FROM tenant_data_key k WHERE k.status <> 'destroyed'
    UNION ALL
    SELECT 'local_totp', t.wrap_provider, t.kek_id FROM local_totp t
    UNION ALL
    SELECT 'oidc_provider', o.wrap_provider, o.kek_id FROM oidc_provider o
    UNION ALL
    SELECT 'radius_config', r.wrap_provider, r.kek_id FROM radius_config r
    UNION ALL
    SELECT 'smtp_setting', m.wrap_provider, m.kek_id
      FROM smtp_setting m WHERE m.wrapped_dek IS NOT NULL
    UNION ALL
    SELECT 'webhook_endpoint', w.wrap_provider, w.kek_id
      FROM webhook_endpoint w WHERE w.wrapped_dek IS NOT NULL
    UNION ALL
    SELECT 'unifi_site_mapping', u.webhook_wrap_provider, u.webhook_kek_id
      FROM unifi_site_mapping u WHERE u.webhook_wrapped_dek IS NOT NULL
  ) s
  GROUP BY s.store, s.wrap_provider, s.kek_id
  ORDER BY s.store, s.kek_id;
$$;

COMMENT ON FUNCTION helm.kek_versions_in_use() IS
  'Master key rotation: keys per store and master key version, all tenants, counts only. '
  'helm_key_admin only (1530).';

-- -----------------------------------------------------------------------------
-- Grants: the rotation role, and nobody else.
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION helm.kek_store_keys() FROM PUBLIC;
REVOKE ALL ON FUNCTION helm.kek_totp_keys() FROM PUBLIC;
REVOKE ALL ON FUNCTION helm.rewrap_store_key(text, uuid, text, bytea, text, bytea, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION helm.kek_versions_in_use() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION helm.kek_store_keys() TO helm_key_admin;
GRANT EXECUTE ON FUNCTION helm.kek_totp_keys() TO helm_key_admin;
GRANT EXECUTE ON FUNCTION helm.rewrap_store_key(text, uuid, text, bytea, text, bytea, text) TO helm_key_admin;
GRANT EXECUTE ON FUNCTION helm.kek_versions_in_use() TO helm_key_admin;

-- Guard, as for tenants_with_keys() in 0280: none of these may become reachable
-- from a request or a background job.
DO $guard$
DECLARE
  v_role text;
  v_fn   text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['helm_app', 'helm_auth', 'helm_auditor', 'helm_worker'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role);
    FOREACH v_fn IN ARRAY ARRAY[
      'helm.kek_store_keys()',
      'helm.kek_totp_keys()',
      'helm.rewrap_store_key(text, uuid, text, bytea, text, bytea, text)',
      'helm.kek_versions_in_use()'
    ] LOOP
      IF has_function_privilege(v_role, v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION 'helm: % must not be able to call %', v_role, v_fn;
      END IF;
    END LOOP;
  END LOOP;
END
$guard$;
