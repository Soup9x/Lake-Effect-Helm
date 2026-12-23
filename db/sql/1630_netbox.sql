-- =============================================================================
-- 1630 — NetBox: prefixes and VLANs as a client's networks
--
-- NetBox is a source of truth for networks. ONE tenant-wide
-- integration_connection (provider 'netbox', organization_id NULL) reads one
-- NetBox, which holds every client as a NetBox TENANT. One way: Helm reads and
-- never writes to NetBox.
--
-- WHICH CLIENT something belongs to is decided by a person, once per NetBox
-- tenant, in netbox_tenant. An object with no tenant of its own takes its
-- site's. One with neither is counted in the run and not imported: guessing
-- would put one client's network in another's documentation.
--
-- LOCATIONS. A NetBox site is matched to a Helm location by a person too, in
-- netbox_site: an existing location of that client, a new one, or none. Until
-- somebody answers, its networks import without a location.
--
-- WHAT BECOMES A NETWORK
--
--   Each prefix, except those with status "container", which only group
--   others. A prefix on a VLAN carries the VLAN's number.
--   Each VLAN with no prefix that imports to the same client.
--
-- WHAT A SYNC MAY CHANGE is NinjaOne's rule (0980): the name, subnet, VLAN
-- number, kind, purpose and location of a network, and of those only one that
-- is empty or still holds what this sync last wrote. Gateways, DHCP and DNS
-- are not in a NetBox prefix and are never touched. A network already
-- documented with the same subnet is adopted, not doubled.
--
-- GONE FROM NETBOX is recorded (profile.missingSince) and shown. Nothing is
-- archived or deleted.
--
-- WHERE THE TOKEN MAY GO. NetBox is self-hosted, so as for Proxmox (1110):
-- https only, a token kept as an API key in the MSP's own organisation, and an
-- address or certificate pin that cannot change without the token changing too.
-- =============================================================================

SET search_path = public, extensions;

-- The same people who connect a network controller connect NetBox.
UPDATE permission
SET description = 'Connect network controllers and NetBox, their credentials, and the client each imports to'
WHERE key = 'integration:network:manage';

-- -----------------------------------------------------------------------------
-- netbox_tenant — NetBox's tenants, and the client each imports to.
-- -----------------------------------------------------------------------------
CREATE TABLE netbox_tenant (
  tenant_id        uuid NOT NULL,
  connection_id    uuid NOT NULL,
  nb_tenant_id     text NOT NULL,
  name             text NOT NULL,
  group_name       text,
  organization_id  uuid,
  -- Somebody chose "Don't import", or deleted the client it imported to.
  -- NULL with a NULL organization_id: nobody has decided yet.
  excluded_at      timestamptz,
  prefix_count     integer,
  seen_at          timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (connection_id, nb_tenant_id),
  CONSTRAINT netbox_tenant_connection_fk FOREIGN KEY (connection_id, tenant_id)
    REFERENCES integration_connection (id, tenant_id) ON DELETE CASCADE,
  CONSTRAINT netbox_tenant_org_fk FOREIGN KEY (organization_id, tenant_id)
    REFERENCES organization (id, tenant_id) ON DELETE SET NULL (organization_id),
  CONSTRAINT netbox_tenant_count_ck CHECK (prefix_count IS NULL OR prefix_count >= 0)
);
SELECT helm.apply_tenant_rls('netbox_tenant', false, 80, NULL);
CREATE TRIGGER netbox_tenant_touch BEFORE UPDATE ON netbox_tenant
  FOR EACH ROW EXECUTE FUNCTION helm.touch_updated_at();

-- -----------------------------------------------------------------------------
-- netbox_site — NetBox's sites, and the Helm location each is.
-- -----------------------------------------------------------------------------
CREATE TABLE netbox_site (
  tenant_id        uuid NOT NULL,
  connection_id    uuid NOT NULL,
  nb_site_id       text NOT NULL,
  -- Not a foreign key: NetBox may show a site and not its tenant.
  nb_tenant_id     text,
  name             text NOT NULL,
  address          text,
  site_id          uuid,
  -- Somebody chose "No location", or deleted the location.
  excluded_at      timestamptz,
  -- Field -> what the sync last wrote to the location (1080's rule).
  applied          jsonb NOT NULL DEFAULT '{}'::jsonb,
  seen_at          timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (connection_id, nb_site_id),
  CONSTRAINT netbox_site_connection_fk FOREIGN KEY (connection_id, tenant_id)
    REFERENCES integration_connection (id, tenant_id) ON DELETE CASCADE,
  CONSTRAINT netbox_site_site_fk FOREIGN KEY (site_id, tenant_id)
    REFERENCES site (id, tenant_id) ON DELETE SET NULL (site_id),
  CONSTRAINT netbox_site_applied_object CHECK (jsonb_typeof(applied) = 'object')
);
CREATE INDEX netbox_site_site_idx ON netbox_site (site_id) WHERE site_id IS NOT NULL;
SELECT helm.apply_tenant_rls('netbox_site', false, 80, NULL);

-- apply_tenant_rls writes the context calls bare, which runs them once per row.
-- Since 1570 a policy reads the session context once per query.
DO $policies$
DECLARE
  r       record;
  v_calls constant text :=
    '(?<!SELECT )helm\.(current_tenant_id|require_tenant_id|current_role_rank|is_tenant_wide)\(\)';
BEGIN
  FOR r IN
    SELECT p.polname, c.relname,
           regexp_replace(pg_get_expr(p.polqual, p.polrelid), v_calls, '(SELECT helm.\1())', 'g')      AS qual,
           regexp_replace(pg_get_expr(p.polwithcheck, p.polrelid), v_calls, '(SELECT helm.\1())', 'g') AS wcheck
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
    WHERE p.polrelid IN ('public.netbox_tenant'::regclass, 'public.netbox_site'::regclass)
  LOOP
    EXECUTE format('ALTER POLICY %I ON public.%I', r.polname, r.relname)
      || coalesce(' USING (' || r.qual || ')', '')
      || coalesce(' WITH CHECK (' || r.wcheck || ')', '');
  END LOOP;
END
$policies$;
CREATE TRIGGER netbox_site_touch BEFORE UPDATE ON netbox_site
  FOR EACH ROW EXECUTE FUNCTION helm.touch_updated_at();

-- 1070's rule for both: choosing clears the exclusion, losing a choice sets it.
CREATE OR REPLACE FUNCTION helm.netbox_tenant_track_exclusion() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.organization_id IS NOT NULL THEN
    NEW.excluded_at := NULL;
  ELSIF OLD.organization_id IS NOT NULL THEN
    NEW.excluded_at := coalesce(NEW.excluded_at, now());
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER netbox_tenant_track_exclusion BEFORE UPDATE OF organization_id ON netbox_tenant
  FOR EACH ROW EXECUTE FUNCTION helm.netbox_tenant_track_exclusion();

CREATE OR REPLACE FUNCTION helm.netbox_site_track_exclusion() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.site_id IS NOT NULL THEN
    NEW.excluded_at := NULL;
  ELSIF OLD.site_id IS NOT NULL THEN
    NEW.excluded_at := coalesce(NEW.excluded_at, now());
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER netbox_site_track_exclusion BEFORE UPDATE OF site_id ON netbox_site
  FOR EACH ROW EXECUTE FUNCTION helm.netbox_site_track_exclusion();

-- -----------------------------------------------------------------------------
-- What a NetBox connection's row may hold. NetBox can be served under a path
-- (its BASE_PATH), so unlike Proxmox's an address may have one.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.netbox_base_url_ok(p_url text) RETURNS boolean
  LANGUAGE sql IMMUTABLE
  SET search_path = public, extensions, pg_catalog, pg_temp
AS $$
  SELECT coalesce(p_url ~ '^https://([A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])(:[0-9]{1,5})?(/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*$', false);
$$;

CREATE OR REPLACE FUNCTION helm.guard_netbox_connection() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_secret text;
BEGIN
  IF NEW.provider <> 'netbox' THEN
    RETURN NEW;
  END IF;

  -- A run recording its outcome, or a change of interval, touches none of it.
  IF TG_OP = 'UPDATE'
     AND NEW.provider = OLD.provider
     AND NEW.organization_id IS NOT DISTINCT FROM OLD.organization_id
     AND NEW.base_url IS NOT DISTINCT FROM OLD.base_url
     AND NEW.config ->> 'tls_sha256' IS NOT DISTINCT FROM OLD.config ->> 'tls_sha256'
     AND NEW.credential_secret_ids = OLD.credential_secret_ids THEN
    RETURN NEW;
  END IF;

  IF NEW.organization_id IS NOT NULL THEN
    RAISE EXCEPTION 'helm: a NetBox connection covers every client and has no organisation'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NOT helm.netbox_base_url_ok(NEW.base_url) THEN
    RAISE EXCEPTION 'helm: % is not an https address', coalesce(NEW.base_url, 'no address')
      USING ERRCODE = 'check_violation', HINT = 'Like https://netbox.example.com.';
  END IF;

  IF NEW.config ? 'tls_sha256' AND coalesce(NEW.config ->> 'tls_sha256', '') !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'helm: a certificate pin is 64 lowercase hex characters'
      USING ERRCODE = 'check_violation';
  END IF;

  IF TG_OP = 'UPDATE'
     AND (NEW.base_url IS DISTINCT FROM OLD.base_url
          OR NEW.config ->> 'tls_sha256' IS DISTINCT FROM OLD.config ->> 'tls_sha256')
     AND NEW.credential_secret_ids = OLD.credential_secret_ids THEN
    RAISE EXCEPTION 'helm: a NetBox connection''s address or certificate changes only with its token'
      USING ERRCODE = 'check_violation',
            HINT = 'Enter the token again, so the stored one is never sent somewhere new.';
  END IF;

  IF NOT (NEW.credential_secret_ids ? 'api_token') THEN
    RAISE EXCEPTION 'helm: a NetBox connection needs its API token'
      USING ERRCODE = 'check_violation';
  END IF;

  FOR v_secret IN SELECT value FROM jsonb_each_text(NEW.credential_secret_ids) LOOP
    IF NOT EXISTS (
      SELECT 1 FROM secret s
      JOIN organization o ON o.id = s.organization_id AND o.tenant_id = s.tenant_id
      WHERE s.id::text = v_secret AND s.tenant_id = NEW.tenant_id
        AND s.kind = 'api_key' AND o.is_msp_internal AND s.deleted_at IS NULL
    ) THEN
      RAISE EXCEPTION 'helm: a NetBox connection may only use an API key kept in the MSP''s own organisation'
        USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION helm.guard_netbox_connection() FROM PUBLIC;

CREATE TRIGGER integration_connection_netbox_guard
  BEFORE INSERT OR UPDATE ON integration_connection
  FOR EACH ROW EXECUTE FUNCTION helm.guard_netbox_connection();

-- -----------------------------------------------------------------------------
-- helm.set_netbox_connection — create or change the one connection. An absent
-- token keeps the stored one, which the trigger refuses when the address or
-- pin changed.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.set_netbox_connection(
  p_base_url         text,
  p_secret_id        uuid,
  p_tls_sha256       text,
  p_sync_enabled     boolean,
  p_interval_minutes integer
) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant   uuid := helm.require_tenant_id();
  v_actor    uuid := helm.current_actor_id();
  v_existing integration_connection%ROWTYPE;
  v_secrets  jsonb;
  v_config   jsonb;
  v_changed  boolean;
  v_url      text := rtrim(btrim(coalesce(p_base_url, '')), '/');
  v_pin      text := nullif(lower(replace(btrim(coalesce(p_tls_sha256, '')), ':', '')), '');
BEGIN
  IF NOT helm.has_permission('integration:network:manage') THEN
    RAISE EXCEPTION 'helm: connecting NetBox requires integration:network:manage'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT * INTO v_existing FROM integration_connection
  WHERE tenant_id = v_tenant AND provider = 'netbox'
  ORDER BY created_at LIMIT 1 FOR UPDATE;

  v_secrets := CASE
    WHEN p_secret_id IS NOT NULL THEN jsonb_build_object('api_token', p_secret_id::text)
    ELSE coalesce(v_existing.credential_secret_ids, '{}'::jsonb) END;
  v_config := (coalesce(v_existing.config, '{}'::jsonb) - 'tls_sha256')
    || CASE WHEN v_pin IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('tls_sha256', v_pin) END;

  IF v_existing.id IS NULL THEN
    INSERT INTO integration_connection (
      tenant_id, organization_id, provider, display_name, status, direction, base_url, config,
      credential_secret_ids, sync_enabled, sync_interval_minutes, created_by)
    VALUES (
      v_tenant, NULL, 'netbox', 'NetBox',
      CASE WHEN p_sync_enabled THEN 'configured' ELSE 'disabled' END::integration_status,
      'inbound', v_url, v_config, v_secrets, p_sync_enabled, p_interval_minutes,
      (SELECT id FROM app_user WHERE id = v_actor))
    RETURNING * INTO v_existing;
  ELSE
    v_changed := p_secret_id IS NOT NULL;

    UPDATE integration_connection SET
      base_url = v_url,
      config = v_config,
      credential_secret_ids = v_secrets,
      sync_enabled = p_sync_enabled,
      sync_interval_minutes = p_interval_minutes,
      status = CASE WHEN NOT p_sync_enabled THEN 'disabled'::integration_status
                    WHEN v_changed OR status = 'disabled' THEN 'configured'::integration_status
                    ELSE status END,
      consecutive_failures = CASE WHEN v_changed THEN 0 ELSE consecutive_failures END,
      last_error = CASE WHEN v_changed THEN NULL ELSE last_error END,
      last_sync_at = CASE WHEN v_changed THEN NULL ELSE last_sync_at END
    WHERE id = v_existing.id;
  END IF;

  PERFORM helm.audit(
    'integration.network_connection_saved', 'integration_connection', v_existing.id, 'success',
    NULL, NULL, NULL,
    jsonb_build_object(
      'provider', 'netbox',
      'base_url', v_url,
      'tls_pinned', v_pin IS NOT NULL,
      'secret_changed', p_secret_id IS NOT NULL,
      'sync_enabled', p_sync_enabled,
      'interval_minutes', p_interval_minutes));

  RETURN v_existing.id;
END;
$$;

-- -----------------------------------------------------------------------------
-- helm.forget_netbox_connection — disconnect. The networks and locations it
-- made stay, as the clients' documentation; only the links back go.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.forget_netbox_connection() RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := helm.require_tenant_id();
  v_id     uuid;
BEGIN
  IF NOT helm.has_permission('integration:network:manage') THEN
    RAISE EXCEPTION 'helm: disconnecting NetBox requires integration:network:manage'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  DELETE FROM integration_connection WHERE tenant_id = v_tenant AND provider = 'netbox'
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN RETURN false; END IF;

  PERFORM helm.audit('integration.network_connection_removed', 'integration_connection', v_id, 'success',
                     NULL, NULL, NULL, jsonb_build_object('provider', 'netbox'));
  RETURN true;
END;
$$;

-- -----------------------------------------------------------------------------
-- helm.request_netbox_sync — "Sync now", with a queued run row (1310).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.request_netbox_sync() RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := helm.require_tenant_id();
  v_id     uuid;
BEGIN
  IF NOT helm.has_permission('integration:network:manage') THEN
    RAISE EXCEPTION 'helm: running a NetBox sync requires integration:network:manage'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  UPDATE integration_connection SET last_sync_at = NULL
  WHERE tenant_id = v_tenant AND provider = 'netbox' AND sync_enabled AND disabled_at IS NULL
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN RETURN false; END IF;

  PERFORM helm.queue_manual_sync_run(v_tenant, v_id);
  PERFORM helm.audit('integration.network_sync_requested', 'integration_connection', v_id, 'success',
                     NULL, NULL, NULL, jsonb_build_object('provider', 'netbox'));
  RETURN true;
END;
$$;

-- -----------------------------------------------------------------------------
-- helm.release_netbox_sites — a NetBox site whose tenant no longer imports to
-- the client its location belongs to goes back to "not decided", so a network
-- is never put at another client's location.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.release_netbox_sites(p_connection_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_ids text[];
BEGIN
  SELECT array_agg(ns.nb_site_id) INTO v_ids
  FROM netbox_site ns
  JOIN site s ON s.id = ns.site_id
  WHERE ns.connection_id = p_connection_id
    AND NOT EXISTS (
      SELECT 1 FROM netbox_tenant nt
      WHERE nt.connection_id = ns.connection_id AND nt.nb_tenant_id = ns.nb_tenant_id
        AND nt.organization_id = s.organization_id);
  IF v_ids IS NULL THEN RETURN; END IF;

  UPDATE netbox_site SET site_id = NULL, applied = '{}'::jsonb
  WHERE connection_id = p_connection_id AND nb_site_id = ANY (v_ids);
  -- The trigger read that as somebody's decision. It was not one.
  UPDATE netbox_site SET excluded_at = NULL
  WHERE connection_id = p_connection_id AND nb_site_id = ANY (v_ids);
END;
$$;

-- -----------------------------------------------------------------------------
-- helm.record_netbox_lists — the tenants and sites NetBox returned. What each
-- is matched to is never touched, except that one gone from NetBox before
-- anybody decided on it is dropped from the list.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.record_netbox_lists(p_connection_id uuid, p_tenants jsonb, p_sites jsonb)
  RETURNS void
  LANGUAGE plpgsql VOLATILE
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := helm.require_tenant_id();
BEGIN
  IF jsonb_typeof(p_tenants) <> 'array' OR jsonb_typeof(p_sites) <> 'array' THEN
    RAISE EXCEPTION 'helm: tenants and sites must be arrays' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  INSERT INTO netbox_tenant (tenant_id, connection_id, nb_tenant_id, name, group_name, prefix_count, seen_at)
  SELECT v_tenant, p_connection_id, t ->> 'id',
         left(coalesce(nullif(btrim(t ->> 'name'), ''), 'Tenant ' || (t ->> 'id')), 200),
         left(nullif(btrim(t ->> 'group'), ''), 200),
         (t ->> 'prefixCount')::integer, now()
  FROM jsonb_array_elements(p_tenants) AS t
  WHERE nullif(t ->> 'id', '') IS NOT NULL
  ON CONFLICT (connection_id, nb_tenant_id) DO UPDATE SET
    name = EXCLUDED.name, group_name = EXCLUDED.group_name,
    prefix_count = EXCLUDED.prefix_count, seen_at = now();

  INSERT INTO netbox_site (tenant_id, connection_id, nb_site_id, nb_tenant_id, name, address, seen_at)
  SELECT v_tenant, p_connection_id, s ->> 'id', nullif(s ->> 'tenantId', ''),
         left(coalesce(nullif(btrim(s ->> 'name'), ''), 'Site ' || (s ->> 'id')), 200),
         left(nullif(btrim(s ->> 'address'), ''), 500), now()
  FROM jsonb_array_elements(p_sites) AS s
  WHERE nullif(s ->> 'id', '') IS NOT NULL
  ON CONFLICT (connection_id, nb_site_id) DO UPDATE SET
    name = EXCLUDED.name, nb_tenant_id = EXCLUDED.nb_tenant_id,
    address = EXCLUDED.address, seen_at = now();

  DELETE FROM netbox_tenant
  WHERE connection_id = p_connection_id AND organization_id IS NULL AND excluded_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_tenants) t WHERE t ->> 'id' = nb_tenant_id);
  DELETE FROM netbox_site
  WHERE connection_id = p_connection_id AND site_id IS NULL AND excluded_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_sites) s WHERE s ->> 'id' = nb_site_id);

  PERFORM helm.release_netbox_sites(p_connection_id);
END;
$$;

-- -----------------------------------------------------------------------------
-- helm.map_netbox_tenant — which client a tenant imports to. NULL is "Don't
-- import", recorded as a decision.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.map_netbox_tenant(
  p_connection_id   uuid,
  p_nb_tenant_id    text,
  p_organization_id uuid
) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := helm.require_tenant_id();
  v_row    netbox_tenant%ROWTYPE;
BEGIN
  IF NOT helm.has_permission('integration:network:manage') THEN
    RAISE EXCEPTION 'helm: choosing what NetBox imports requires integration:network:manage'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_organization_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM organization
    WHERE id = p_organization_id AND tenant_id = v_tenant AND deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'helm: no such client' USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT * INTO v_row FROM netbox_tenant
  WHERE tenant_id = v_tenant AND connection_id = p_connection_id AND nb_tenant_id = p_nb_tenant_id
  FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  IF v_row.organization_id IS NOT DISTINCT FROM p_organization_id
     AND (p_organization_id IS NOT NULL OR v_row.excluded_at IS NOT NULL) THEN
    RETURN true;
  END IF;

  UPDATE netbox_tenant SET
    organization_id = p_organization_id,
    excluded_at = CASE WHEN p_organization_id IS NULL THEN coalesce(excluded_at, now()) END
  WHERE tenant_id = v_tenant AND connection_id = p_connection_id AND nb_tenant_id = p_nb_tenant_id;
  PERFORM helm.release_netbox_sites(p_connection_id);

  PERFORM helm.audit(
    'integration.network_tenant_mapped', 'integration_connection', p_connection_id, 'success',
    p_organization_id, NULL, NULL,
    jsonb_build_object('provider', 'netbox', 'nb_tenant_id', p_nb_tenant_id,
                       'nb_tenant_name', v_row.name, 'from', v_row.organization_id, 'to', p_organization_id));
  RETURN true;
END;
$$;

-- -----------------------------------------------------------------------------
-- helm.map_netbox_site — the location a NetBox site is. NULL is "No location",
-- recorded as a decision. p_created: the location was made from this site just
-- now, so its name and address are the sync's to keep until somebody edits them.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.map_netbox_site(
  p_connection_id uuid,
  p_nb_site_id    text,
  p_site_id       uuid,
  p_created       boolean DEFAULT false
) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := helm.require_tenant_id();
  v_row    netbox_site%ROWTYPE;
  v_site   site%ROWTYPE;
BEGIN
  IF NOT helm.has_permission('integration:network:manage') THEN
    RAISE EXCEPTION 'helm: choosing what NetBox imports requires integration:network:manage'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT * INTO v_row FROM netbox_site
  WHERE tenant_id = v_tenant AND connection_id = p_connection_id AND nb_site_id = p_nb_site_id
  FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  IF p_site_id IS NOT NULL THEN
    SELECT s.* INTO v_site FROM site s
    JOIN netbox_tenant nt ON nt.organization_id = s.organization_id
    WHERE s.id = p_site_id AND s.tenant_id = v_tenant AND s.deleted_at IS NULL
      AND nt.connection_id = p_connection_id AND nt.nb_tenant_id = v_row.nb_tenant_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'helm: that location is not one of the client this NetBox site imports to'
        USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;

  IF v_row.site_id IS NOT DISTINCT FROM p_site_id
     AND (p_site_id IS NOT NULL OR v_row.excluded_at IS NOT NULL) THEN
    RETURN true;
  END IF;

  UPDATE netbox_site SET
    site_id = p_site_id,
    excluded_at = CASE WHEN p_site_id IS NULL THEN coalesce(excluded_at, now()) END,
    applied = CASE WHEN p_created AND p_site_id IS NOT NULL
      THEN jsonb_build_object('name', v_site.name, 'address_line1', v_site.address_line1)
      ELSE '{}'::jsonb END
  WHERE tenant_id = v_tenant AND connection_id = p_connection_id AND nb_site_id = p_nb_site_id;

  PERFORM helm.audit(
    'integration.network_site_mapped', 'integration_connection', p_connection_id, 'success',
    v_site.organization_id, NULL, NULL,
    jsonb_build_object('provider', 'netbox', 'nb_site_id', p_nb_site_id, 'nb_site_name', v_row.name,
                       'from', v_row.site_id, 'to', p_site_id));
  RETURN true;
END;
$$;

-- -----------------------------------------------------------------------------
-- helm.refresh_netbox_locations — the name and address of matched locations,
-- as the sync worker. A name only where this sync wrote it; an address also
-- where there is none. Returns how many locations changed.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.refresh_netbox_locations(p_connection_id uuid) RETURNS integer
  LANGUAGE plpgsql VOLATILE
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  r         record;
  v_applied jsonb;
  v_changed boolean;
  v_count   integer := 0;
BEGIN
  FOR r IN
    SELECT ns.nb_site_id, ns.name AS nb_name, ns.address AS nb_address, ns.applied,
           s.id, s.name, s.address_line1
    FROM netbox_site ns
    JOIN site s ON s.id = ns.site_id
    WHERE ns.connection_id = p_connection_id AND s.deleted_at IS NULL AND s.archived_at IS NULL
  LOOP
    v_applied := r.applied;
    v_changed := false;
    IF r.name IS DISTINCT FROM r.nb_name AND r.name = r.applied ->> 'name' THEN
      UPDATE site SET name = r.nb_name WHERE id = r.id;
      v_applied := v_applied || jsonb_build_object('name', r.nb_name);
      v_changed := true;
    END IF;
    IF r.nb_address IS NOT NULL AND r.address_line1 IS DISTINCT FROM r.nb_address
       AND (nullif(btrim(coalesce(r.address_line1, '')), '') IS NULL
            OR r.address_line1 = r.applied ->> 'address_line1') THEN
      UPDATE site SET address_line1 = r.nb_address WHERE id = r.id;
      v_applied := v_applied || jsonb_build_object('address_line1', r.nb_address);
      v_changed := true;
    END IF;
    IF v_changed THEN
      UPDATE netbox_site SET applied = v_applied
      WHERE connection_id = p_connection_id AND nb_site_id = r.nb_site_id;
      v_count := v_count + 1;
    END IF;
  END LOOP;
  RETURN v_count;
END;
$$;

-- -----------------------------------------------------------------------------
-- helm.upsert_netbox_network — one prefix or VLAN, as the sync worker, under RLS.
--
-- p_kind is 'prefix' or 'vlan'; p_external_id its id in NetBox. p_vlan_ext_id
-- is a prefix's VLAN in NetBox, so a VLAN imported alone becomes that prefix's
-- network when it gains one, instead of a second entry.
--
-- Matching, in order: the identity this connection holds; the VLAN's own
-- entry, as above; a network of the same client nobody here has claimed, with
-- the same subnet, or the same VLAN number where that one has no subnet, and
-- not at a different location; else a new one.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.upsert_netbox_network(
  p_connection_id   uuid,
  p_organization_id uuid,
  p_kind            text,
  p_external_id     text,
  p_vlan_ext_id     text,
  p_nb_site_id      text,
  p_name            text,
  p_values          jsonb,
  p_profile         jsonb
) RETURNS TABLE (node_id uuid, outcome text)
  LANGUAGE plpgsql VOLATILE
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant   uuid := helm.require_tenant_id();
  v_type     text;
  v_respect  boolean;
  v_identity external_identity%ROWTYPE;
  v_vlan     external_identity%ROWTYPE;
  v_node     uuid;
  v_site     uuid;
  v_created  boolean := false;
  v_cidr     cidr := (p_values ->> 'cidr')::cidr;
  v_vid      integer := (p_values ->> 'vlan_id')::integer;
  v_values   jsonb;
  v_current  jsonb;
  v_writes   jsonb := '{}'::jsonb;
  v_applied  jsonb;
  v_key      text;
  v_new      jsonb;
  v_now_val  jsonb;
BEGIN
  IF p_kind NOT IN ('prefix', 'vlan') THEN
    RAISE EXCEPTION 'helm: a NetBox network is a prefix or a vlan' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_type := 'netbox_' || p_kind;

  SELECT respect_manual_edits INTO v_respect FROM integration_connection
  WHERE id = p_connection_id AND tenant_id = v_tenant AND provider = 'netbox';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'helm: no such NetBox connection' USING ERRCODE = 'no_data_found';
  END IF;

  SELECT s.id INTO v_site FROM netbox_site ns
  JOIN site s ON s.id = ns.site_id
  WHERE ns.connection_id = p_connection_id AND ns.nb_site_id = p_nb_site_id
    AND s.organization_id = p_organization_id AND s.deleted_at IS NULL AND s.archived_at IS NULL;

  SELECT ei.* INTO v_identity FROM external_identity ei
  WHERE ei.connection_id = p_connection_id AND ei.external_type = v_type AND ei.external_id = p_external_id;

  -- Imported to another client before: that one stays the old client's
  -- documentation, and this client gets its own (1110).
  IF v_identity.id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM asset_node n WHERE n.id = v_identity.node_id AND n.organization_id = p_organization_id) THEN
    DELETE FROM external_identity WHERE id = v_identity.id;
    v_identity := NULL;
  END IF;

  IF v_identity.id IS NULL THEN
    v_applied := '{}'::jsonb;

    IF p_kind = 'prefix' AND p_vlan_ext_id IS NOT NULL THEN
      SELECT ei.* INTO v_vlan FROM external_identity ei
      JOIN asset_node n ON n.id = ei.node_id
      JOIN network w ON w.id = n.id
      WHERE ei.connection_id = p_connection_id AND ei.external_type = 'netbox_vlan'
        AND ei.external_id = p_vlan_ext_id AND n.organization_id = p_organization_id AND w.cidr IS NULL;
      IF v_vlan.id IS NOT NULL THEN
        v_node := v_vlan.node_id;
        v_applied := v_vlan.applied;
        DELETE FROM external_identity WHERE id = v_vlan.id;
      END IF;
    END IF;

    IF v_node IS NULL THEN
      SELECT n.id INTO v_node FROM asset_node n
      JOIN network w ON w.id = n.id
      WHERE n.tenant_id = v_tenant AND n.organization_id = p_organization_id
        AND (w.cidr = v_cidr OR (w.vlan_id = v_vid AND (w.cidr IS NULL OR v_cidr IS NULL)))
        AND (n.site_id IS NULL OR v_site IS NULL OR n.site_id = v_site)
        AND NOT EXISTS (
          SELECT 1 FROM external_identity x
          WHERE x.connection_id = p_connection_id AND x.node_id = n.id AND x.external_type LIKE 'netbox\_%')
      ORDER BY (w.cidr IS NOT DISTINCT FROM v_cidr) DESC, (n.site_id IS NOT DISTINCT FROM v_site) DESC,
               (n.archived_at IS NULL) DESC, n.created_at
      LIMIT 1;
    END IF;

    IF v_node IS NULL THEN
      INSERT INTO asset_node (tenant_id, organization_id, site_id, node_type, name, status)
      VALUES (v_tenant, p_organization_id, v_site, 'network', left(btrim(p_name), 200), 'active')
      RETURNING id INTO v_node;
      INSERT INTO network (id, tenant_id, node_type, kind)
      VALUES (v_node, v_tenant, 'network', (p_values ->> 'kind')::network_kind);
      v_applied := jsonb_strip_nulls(jsonb_build_object(
        'name', left(btrim(p_name), 200), 'kind', p_values ->> 'kind', 'site_id', v_site));
      v_created := true;
    END IF;

    INSERT INTO external_identity (tenant_id, connection_id, node_id, external_id, external_type, applied)
    VALUES (v_tenant, p_connection_id, v_node, p_external_id, v_type, v_applied)
    RETURNING * INTO v_identity;
  END IF;

  v_node := v_identity.node_id;
  v_applied := v_identity.applied;

  -- As the columns read them back, so every comparison is like for like.
  v_values := jsonb_build_object(
    'name', left(btrim(p_name), 200),
    'cidr', v_cidr, 'vlan_id', v_vid,
    'kind', p_values ->> 'kind',
    'purpose', nullif(left(btrim(coalesce(p_values ->> 'purpose', '')), 200), ''),
    'site_id', v_site);
  SELECT jsonb_build_object('name', n.name, 'cidr', w.cidr, 'vlan_id', w.vlan_id, 'kind', w.kind,
                            'purpose', w.purpose, 'site_id', n.site_id, 'gateway', w.gateway)
  INTO v_current FROM asset_node n JOIN network w ON w.id = n.id WHERE n.id = v_node;

  FOR v_key IN SELECT jsonb_object_keys(v_values) LOOP
    v_new := v_values -> v_key;
    CONTINUE WHEN v_new IS NULL OR jsonb_typeof(v_new) = 'null';
    v_now_val := v_current -> v_key;
    CONTINUE WHEN v_now_val = v_new;
    IF NOT v_respect OR jsonb_typeof(v_now_val) = 'null' OR v_now_val = v_applied -> v_key THEN
      v_writes := v_writes || jsonb_build_object(v_key, v_new);
    END IF;
  END LOOP;

  -- A gateway somebody typed that is outside the new subnet: the subnet waits
  -- for a person. The "From NetBox" card shows what NetBox says meanwhile.
  IF v_writes ? 'cidr' AND jsonb_typeof(v_current -> 'gateway') <> 'null'
     AND NOT ((v_current ->> 'gateway')::inet << v_cidr) THEN
    v_writes := v_writes - 'cidr';
  END IF;

  IF v_writes ?| ARRAY['name', 'site_id'] THEN
    UPDATE asset_node n SET
      name    = CASE WHEN v_writes ? 'name' THEN v_writes ->> 'name' ELSE n.name END,
      site_id = CASE WHEN v_writes ? 'site_id' THEN (v_writes ->> 'site_id')::uuid ELSE n.site_id END
    WHERE n.id = v_node;
  END IF;
  -- Every column named, and nothing a person owns among them; the guard at the
  -- end of this file fails if one is added.
  IF v_writes ?| ARRAY['cidr', 'vlan_id', 'kind', 'purpose'] THEN
    UPDATE network w SET
      cidr    = CASE WHEN v_writes ? 'cidr' THEN (v_writes ->> 'cidr')::cidr ELSE w.cidr END,
      vlan_id = CASE WHEN v_writes ? 'vlan_id' THEN (v_writes ->> 'vlan_id')::integer ELSE w.vlan_id END,
      kind    = CASE WHEN v_writes ? 'kind' THEN (v_writes ->> 'kind')::network_kind ELSE w.kind END,
      purpose = CASE WHEN v_writes ? 'purpose' THEN v_writes ->> 'purpose' ELSE w.purpose END
    WHERE w.id = v_node;
  END IF;

  UPDATE external_identity SET
    applied = v_applied || v_writes, profile = p_profile, last_synced_at = now()
  WHERE id = v_identity.id;

  RETURN QUERY SELECT v_node,
    CASE WHEN v_created THEN 'created'
         WHEN v_writes <> '{}'::jsonb THEN 'updated'
         ELSE 'unchanged' END;
END;
$$;

-- -----------------------------------------------------------------------------
-- helm.mark_netbox_missing — after a complete read, which linked prefixes or
-- VLANs NetBox no longer has. Only a mark, cleared if it comes back. Returns
-- how many are marked.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.mark_netbox_missing(p_connection_id uuid, p_kind text, p_present text[])
  RETURNS integer
  LANGUAGE plpgsql VOLATILE
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_type  text := 'netbox_' || p_kind;
  v_count integer;
BEGIN
  IF p_kind NOT IN ('prefix', 'vlan') THEN
    RAISE EXCEPTION 'helm: a NetBox network is a prefix or a vlan' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  UPDATE external_identity SET profile = profile - 'missingSince'
  WHERE connection_id = p_connection_id AND external_type = v_type
    AND profile ? 'missingSince' AND external_id = ANY (p_present);
  UPDATE external_identity
  SET profile = coalesce(profile, '{}'::jsonb) || jsonb_build_object('missingSince', now())
  WHERE connection_id = p_connection_id AND external_type = v_type
    AND NOT coalesce(profile ? 'missingSince', false) AND NOT (external_id = ANY (p_present));

  SELECT count(*)::int INTO v_count FROM external_identity
  WHERE connection_id = p_connection_id AND external_type = v_type AND profile ? 'missingSince';
  RETURN v_count;
END;
$$;

-- -----------------------------------------------------------------------------
-- Grants. The SECURITY DEFINER ones check integration:network:manage themselves.
-- -----------------------------------------------------------------------------
DO $grants$
DECLARE
  v_fn text;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'helm.netbox_base_url_ok(text)',
    'helm.set_netbox_connection(text, uuid, text, boolean, integer)',
    'helm.forget_netbox_connection()',
    'helm.request_netbox_sync()',
    'helm.release_netbox_sites(uuid)',
    'helm.record_netbox_lists(uuid, jsonb, jsonb)',
    'helm.map_netbox_tenant(uuid, text, uuid)',
    'helm.map_netbox_site(uuid, text, uuid, boolean)',
    'helm.refresh_netbox_locations(uuid)',
    'helm.upsert_netbox_network(uuid, uuid, text, text, text, text, text, jsonb, jsonb)',
    'helm.mark_netbox_missing(uuid, text, text[])'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO helm_app', v_fn);
  END LOOP;
END
$grants$;

-- -----------------------------------------------------------------------------
-- Guard: the network upsert assigns no column a person owns.
-- -----------------------------------------------------------------------------
DO $guard$
DECLARE
  v_src text;
  v_col text;
BEGIN
  SELECT prosrc INTO v_src FROM pg_proc
  WHERE oid = 'helm.upsert_netbox_network(uuid, uuid, text, text, text, text, text, jsonb, jsonb)'::regprocedure;

  FOREACH v_col IN ARRAY ARRAY[
    'notes', 'gateway', 'dns_servers', 'dhcp_range_start', 'dhcp_range_end', 'dhcp_server_node_id',
    'ssid', 'is_guest', 'tags', 'archived_at', 'status'
  ] LOOP
    IF v_src ~ ('\m' || v_col || '\s*=') THEN
      RAISE EXCEPTION '1630: helm.upsert_netbox_network assigns %, which a person owns', v_col;
    END IF;
  END LOOP;
END
$guard$;
