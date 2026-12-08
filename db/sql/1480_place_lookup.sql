-- =============================================================================
-- 1480  Address lookup: find a client's locations by business name
-- =============================================================================
--
-- Typing "Baker Buick GMC of Lowell" and getting back the street, city, state,
-- postal code and time zone, to put in a location's form. Asked for by the
-- MSP so that a new client's sites are not typed in from a search page by hand.
--
-- WHAT IS LOOKED UP WITH WHAT. Two providers, both off until an administrator
-- turns them on (an air-gapped install must keep working with nothing set up,
-- as 0670 says for domain checks):
--
--   * Google Places (Text Search). Needs an API key, which goes in `secret` in
--     the MSP's own organisation, as every other integration credential does,
--     and is referenced from here. Good at business names.
--   * OpenStreetMap (Nominatim). No key, but weak at business names and bound
--     by a usage policy (one search a second, a named client). Offered as a
--     fallback, never as the only answer to rely on.
--
-- ONLY THE SEARCH TEXT LEAVES HELM. The provider is sent what the person typed
-- (by default the client's name), nothing else about the client.
--
-- NOTHING IS SAVED BY A LOOKUP. The answer fills the location form, where a
-- person reads it and presses Save, or doesn't. This table only holds the
-- settings.
--
-- WHO OPENS THE KEY. The person searching, through the audited reveal path
-- with purpose 'integration' (each search is one secret.revealed row naming
-- "Address lookup"). That needs secret:reveal and a role at or above the key's
-- floor, which the route sets to Tier 1, so every technician can look up and a
-- client's own staff cannot. is_integration_credential() learns about this
-- table below, as it learnt about UniFi's in 0430; without that every search
-- would be refused with 'not_an_integration_credential'.
--
-- Changing the settings needs tenant:write, here and in the route.
-- =============================================================================

SET search_path = public, extensions;

CREATE TABLE place_lookup_setting (
  tenant_id              uuid PRIMARY KEY REFERENCES tenant(id) ON DELETE CASCADE,
  google_enabled         boolean NOT NULL DEFAULT false,
  -- No foreign key, as integration_connection.credential_secret_ids has none:
  -- a key into `secret` would make helm.secret_node_visible() (0460) answer
  -- for this table too. The trigger below checks the reference instead.
  google_key_secret_id   uuid,
  -- Phone number and website are Google's "Enterprise" fields, billed at a
  -- higher rate with a smaller free allowance, so asking for them is a choice.
  google_include_contact boolean NOT NULL DEFAULT false,
  osm_enabled            boolean NOT NULL DEFAULT false,
  updated_at             timestamptz NOT NULL DEFAULT now(),
  updated_by             uuid REFERENCES app_user(id) ON DELETE SET NULL,
  CONSTRAINT place_lookup_google_needs_key
    CHECK (NOT google_enabled OR google_key_secret_id IS NOT NULL)
);

COMMENT ON TABLE place_lookup_setting IS 'Address lookup providers (1480). Read under RLS by tenant-wide people; written only through helm.set_place_lookup().';

-- Tenant-wide people read it (the lookup route needs the key reference); no
-- direct writes from the app at all.
SELECT helm.apply_tenant_rls('place_lookup_setting', false, 100, NULL);
REVOKE ALL ON place_lookup_setting FROM PUBLIC, helm_app, helm_auth, helm_worker, helm_key_admin, helm_auditor;
GRANT SELECT ON place_lookup_setting TO helm_app;

-- -----------------------------------------------------------------------------
-- A key may only be an API key kept in the MSP's own organisation.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.guard_place_lookup_setting() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.google_key_secret_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM secret s
    JOIN organization o ON o.id = s.organization_id AND o.tenant_id = s.tenant_id
    WHERE s.id = NEW.google_key_secret_id AND s.tenant_id = NEW.tenant_id
      AND s.kind = 'api_key' AND o.is_msp_internal AND s.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'helm: the address lookup key must be an API key kept in the MSP''s own organisation'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION helm.guard_place_lookup_setting() FROM PUBLIC;

CREATE TRIGGER place_lookup_setting_guard
  BEFORE INSERT OR UPDATE ON place_lookup_setting
  FOR EACH ROW EXECUTE FUNCTION helm.guard_place_lookup_setting();

-- -----------------------------------------------------------------------------
-- helm.set_place_lookup — save the settings. p_secret_id NULL keeps the stored
-- key unless p_remove_key, which forgets it (and switches Google off).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.set_place_lookup(
  p_google_enabled   boolean,
  p_secret_id        uuid,
  p_remove_key       boolean,
  p_include_contact  boolean,
  p_osm_enabled      boolean
) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := helm.require_tenant_id();
  v_key    uuid;
BEGIN
  IF NOT helm.has_permission('tenant:write') THEN
    RAISE EXCEPTION 'helm: address lookup is set up by tenant administrators (tenant:write)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT google_key_secret_id INTO v_key FROM place_lookup_setting WHERE tenant_id = v_tenant;
  IF p_remove_key THEN
    v_key := NULL;
  ELSIF p_secret_id IS NOT NULL THEN
    v_key := p_secret_id;
  END IF;

  IF p_google_enabled AND v_key IS NULL THEN
    RAISE EXCEPTION 'helm: Google lookups need an API key'
      USING ERRCODE = 'check_violation';
  END IF;

  INSERT INTO place_lookup_setting (
    tenant_id, google_enabled, google_key_secret_id, google_include_contact, osm_enabled,
    updated_at, updated_by)
  VALUES (
    v_tenant, p_google_enabled, v_key, p_include_contact, p_osm_enabled,
    now(), (SELECT id FROM app_user WHERE id = helm.current_actor_id()))
  ON CONFLICT (tenant_id) DO UPDATE SET
    google_enabled = EXCLUDED.google_enabled,
    google_key_secret_id = EXCLUDED.google_key_secret_id,
    google_include_contact = EXCLUDED.google_include_contact,
    osm_enabled = EXCLUDED.osm_enabled,
    updated_at = EXCLUDED.updated_at,
    updated_by = EXCLUDED.updated_by;

  PERFORM helm.audit(
    'integration.place_lookup_saved', 'tenant', v_tenant, 'success', NULL, NULL, NULL,
    jsonb_build_object(
      'google_enabled', p_google_enabled,
      'key_changed', p_secret_id IS NOT NULL OR p_remove_key,
      'key_set', v_key IS NOT NULL,
      'include_contact', p_include_contact,
      'osm_enabled', p_osm_enabled));
END;
$$;
REVOKE ALL ON FUNCTION helm.set_place_lookup(boolean, uuid, boolean, boolean, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.set_place_lookup(boolean, uuid, boolean, boolean, boolean) TO helm_app;

-- -----------------------------------------------------------------------------
-- The key is an integration credential. Transformed from the live definition
-- (0430): both original branches verbatim, a third beside them.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.is_integration_credential(p_secret_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM integration_connection c
    CROSS JOIN LATERAL jsonb_each_text(c.credential_secret_ids) AS cred(role_key, secret_id)
    WHERE c.tenant_id = helm.current_tenant_id()
      AND c.disabled_at IS NULL
      AND cred.secret_id = p_secret_id::text
  )
  OR EXISTS (
    -- Added in 0430. A UniFi controller's API key is an integration credential
    -- by every meaning of the phrase; it simply lives on its own table.
    SELECT 1
    FROM unifi_site_mapping m
    WHERE m.tenant_id = helm.current_tenant_id()
      AND m.api_key_secret_id = p_secret_id
  )
  OR EXISTS (
    -- Added in 1480: the address lookup's Google key, while Google is on.
    SELECT 1
    FROM place_lookup_setting p
    WHERE p.tenant_id = helm.current_tenant_id()
      AND p.google_enabled
      AND p.google_key_secret_id = p_secret_id
  );
$function$;

-- -----------------------------------------------------------------------------
-- Guards.
-- -----------------------------------------------------------------------------
DO $guard$
BEGIN
  IF has_table_privilege('helm_app', 'place_lookup_setting', 'INSERT')
     OR has_table_privilege('helm_app', 'place_lookup_setting', 'UPDATE')
     OR has_table_privilege('helm_app', 'place_lookup_setting', 'DELETE') THEN
    RAISE EXCEPTION '1480: helm_app can write place_lookup_setting directly';
  END IF;
  IF NOT (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'place_lookup_setting'::regclass) THEN
    RAISE EXCEPTION '1480: place_lookup_setting needs RLS, forced';
  END IF;
END
$guard$;
