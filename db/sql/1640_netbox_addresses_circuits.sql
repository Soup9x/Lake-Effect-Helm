-- =============================================================================
-- 1640 — NetBox, part 2: the addresses in each network, circuits, providers
--
-- ADDRESSES are a list on the network, not entries of their own: Helm retired
-- that category because nobody keeps thousands of them by hand. NetBox does, so
-- they are shown where they are, read-only, and replaced by the sync.
--
-- CIRCUITS become ISP circuits of the client, matched by circuit id. A PROVIDER
-- becomes a vendor of every client with one of its circuits, because a vendor
-- in Helm belongs to a client: its identity is "<provider id>@<client id>".
--
-- 1630's rules hold: only a field this sync wrote and nobody changed since is
-- written, and what is gone from NetBox is marked, not removed.
-- =============================================================================
SET search_path = public, extensions;

-- Hangs off the network's identity, so forgetting the link forgets the list.
CREATE TABLE netbox_address (
  tenant_id     uuid NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  identity_id   uuid NOT NULL REFERENCES external_identity(id) ON DELETE CASCADE,
  kind          text NOT NULL,
  nb_id         text NOT NULL,
  first_ip      inet NOT NULL,
  -- Ranges only.
  last_ip       inet,
  status        text,
  role          text,
  dns_name      text,
  -- The device and interface NetBox has it on.
  assigned_to   text,
  description   text,
  -- NetBox's tenant, when it is not the one the network belongs to.
  other_tenant  text,

  PRIMARY KEY (identity_id, kind, nb_id),
  CONSTRAINT netbox_address_kind CHECK (
    (kind = 'address' AND last_ip IS NULL) OR (kind = 'range' AND last_ip IS NOT NULL AND last_ip >= first_ip)
  )
);

-- The MSP's own people only, as every other thing NetBox says.
SELECT helm.apply_tenant_rls('netbox_address', false, 80, NULL);

-- Once per query, not once per row (1570, and 1630 for the other two tables).
DO $policies$
DECLARE
  r       record;
  v_calls constant text :=
    '(?<!SELECT )helm\.(current_tenant_id|require_tenant_id|current_role_rank|is_tenant_wide)\(\)';
BEGIN
  FOR r IN
    SELECT p.polname,
           regexp_replace(pg_get_expr(p.polqual, p.polrelid), v_calls, '(SELECT helm.\1())', 'g')      AS qual,
           regexp_replace(pg_get_expr(p.polwithcheck, p.polrelid), v_calls, '(SELECT helm.\1())', 'g') AS wcheck
    FROM pg_policy p WHERE p.polrelid = 'public.netbox_address'::regclass
  LOOP
    EXECUTE format('ALTER POLICY %I ON public.netbox_address', r.polname)
      || coalesce(' USING (' || r.qual || ')', '')
      || coalesce(' WITH CHECK (' || r.wcheck || ')', '');
  END LOOP;
END
$policies$;

COMMENT ON TABLE netbox_address IS
  'The IP addresses and ranges NetBox has inside each linked prefix (1640). The '
  'current list, kept by the sync; not a history.';

-- -----------------------------------------------------------------------------
-- helm.record_netbox_addresses — make a prefix's list what NetBox returned.
-- Rows that did not change are not written.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.record_netbox_addresses(p_connection_id uuid, p_prefix_id text, p_rows jsonb)
  RETURNS void
  LANGUAGE plpgsql VOLATILE
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant   uuid := helm.require_tenant_id();
  v_identity uuid;
BEGIN
  IF jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION 'helm: addresses must be an array' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT ei.id INTO v_identity FROM external_identity ei
  JOIN integration_connection c ON c.id = ei.connection_id AND c.provider = 'netbox'
  WHERE ei.connection_id = p_connection_id AND ei.external_type = 'netbox_prefix' AND ei.external_id = p_prefix_id;
  IF v_identity IS NULL THEN RETURN; END IF;

  DELETE FROM netbox_address a
  WHERE a.identity_id = v_identity
    AND (a.kind, a.nb_id) NOT IN (SELECT r ->> 'kind', r ->> 'id' FROM jsonb_array_elements(p_rows) r);

  INSERT INTO netbox_address AS a (
    tenant_id, identity_id, kind, nb_id, first_ip, last_ip, status, role, dns_name, assigned_to, description, other_tenant)
  SELECT v_tenant, v_identity, r ->> 'kind', r ->> 'id', (r ->> 'first')::inet, (r ->> 'last')::inet,
         left(r ->> 'status', 100), left(r ->> 'role', 100), left(r ->> 'dnsName', 255),
         left(r ->> 'assignedTo', 255), left(r ->> 'description', 500), left(r ->> 'otherTenant', 200)
  FROM jsonb_array_elements(p_rows) r
  ON CONFLICT (identity_id, kind, nb_id) DO UPDATE SET
    first_ip = EXCLUDED.first_ip, last_ip = EXCLUDED.last_ip, status = EXCLUDED.status, role = EXCLUDED.role,
    dns_name = EXCLUDED.dns_name, assigned_to = EXCLUDED.assigned_to, description = EXCLUDED.description,
    other_tenant = EXCLUDED.other_tenant
  WHERE (a.first_ip, a.last_ip, a.status, a.role, a.dns_name, a.assigned_to, a.description, a.other_tenant)
    IS DISTINCT FROM (EXCLUDED.first_ip, EXCLUDED.last_ip, EXCLUDED.status, EXCLUDED.role, EXCLUDED.dns_name,
                      EXCLUDED.assigned_to, EXCLUDED.description, EXCLUDED.other_tenant);
END;
$$;

-- -----------------------------------------------------------------------------
-- helm.upsert_netbox_vendor — a provider, as a vendor of one client. Matched by
-- the identity, else by name to a vendor nobody here has claimed, else new.
-- Only the name is written, and only while it is still the sync's.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.upsert_netbox_vendor(
  p_connection_id   uuid,
  p_organization_id uuid,
  p_provider_id     text,
  p_name            text,
  p_profile         jsonb
) RETURNS TABLE (node_id uuid, outcome text)
  LANGUAGE plpgsql VOLATILE
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant   uuid := helm.require_tenant_id();
  v_ext      text := p_provider_id || '@' || p_organization_id::text;
  v_name     text := left(btrim(p_name), 200);
  v_respect  boolean;
  v_identity external_identity%ROWTYPE;
  v_node     uuid;
  v_current  text;
  v_outcome  text := 'unchanged';
  v_applied  jsonb := '{}'::jsonb;
BEGIN
  SELECT respect_manual_edits INTO v_respect FROM integration_connection
  WHERE id = p_connection_id AND tenant_id = v_tenant AND provider = 'netbox';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'helm: no such NetBox connection' USING ERRCODE = 'no_data_found';
  END IF;

  SELECT ei.* INTO v_identity FROM external_identity ei
  WHERE ei.connection_id = p_connection_id AND ei.external_type = 'netbox_provider' AND ei.external_id = v_ext;

  IF v_identity.id IS NOT NULL THEN
    v_node := v_identity.node_id;
    v_applied := v_identity.applied;
    SELECT n.name INTO v_current FROM asset_node n WHERE n.id = v_node;
    IF v_current <> v_name AND (NOT v_respect OR v_current = v_applied ->> 'name') THEN
      UPDATE asset_node n SET name = v_name WHERE n.id = v_node;
      v_applied := v_applied || jsonb_build_object('name', v_name);
      v_outcome := 'updated';
    END IF;
    UPDATE external_identity SET applied = v_applied, profile = p_profile, last_synced_at = now()
    WHERE id = v_identity.id;
  ELSE
    SELECT n.id INTO v_node FROM asset_node n JOIN vendor v ON v.id = n.id
    WHERE n.tenant_id = v_tenant AND n.organization_id = p_organization_id
      AND lower(v_name) IN (lower(btrim(n.name)), lower(btrim(v.legal_name)))
      AND NOT EXISTS (
        SELECT 1 FROM external_identity x
        WHERE x.connection_id = p_connection_id AND x.node_id = n.id AND x.external_type = 'netbox_provider')
    ORDER BY (n.archived_at IS NULL) DESC, n.created_at LIMIT 1;

    IF v_node IS NULL THEN
      INSERT INTO asset_node (tenant_id, organization_id, node_type, name, status)
      VALUES (v_tenant, p_organization_id, 'vendor', v_name, 'active')
      RETURNING id INTO v_node;
      INSERT INTO vendor (id, tenant_id, node_type) VALUES (v_node, v_tenant, 'vendor');
      v_applied := jsonb_build_object('name', v_name);
      v_outcome := 'created';
    END IF;
    INSERT INTO external_identity (tenant_id, connection_id, node_id, external_id, external_type, applied, profile)
    VALUES (v_tenant, p_connection_id, v_node, v_ext, 'netbox_provider', v_applied, p_profile);
  END IF;

  RETURN QUERY SELECT v_node, v_outcome;
END;
$$;

-- -----------------------------------------------------------------------------
-- helm.upsert_netbox_circuit — one circuit, as the sync worker, under RLS.
--
-- Matched by the identity, else by circuit id to a circuit of the same client
-- nobody here has claimed, else new. p_create false (planned, decommissioned)
-- keeps a linked one current and links or makes nothing: the outcome is
-- 'skipped'.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.upsert_netbox_circuit(
  p_connection_id   uuid,
  p_organization_id uuid,
  p_external_id     text,
  p_vendor_id       uuid,
  p_nb_site_id      text,
  p_create          boolean,
  p_name            text,
  p_values          jsonb,
  p_profile         jsonb
) RETURNS TABLE (node_id uuid, outcome text)
  LANGUAGE plpgsql VOLATILE
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant   uuid := helm.require_tenant_id();
  v_respect  boolean;
  v_identity external_identity%ROWTYPE;
  v_node     uuid;
  v_site     uuid;
  v_created  boolean := false;
  v_name     text := left(btrim(p_name), 200);
  v_cid      text := nullif(btrim(p_values ->> 'circuit_id'), '');
  v_values   jsonb;
  v_current  jsonb;
  v_writes   jsonb := '{}'::jsonb;
  v_applied  jsonb := '{}'::jsonb;
  v_key      text;
  v_new      jsonb;
  v_now_val  jsonb;
BEGIN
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
  WHERE ei.connection_id = p_connection_id AND ei.external_type = 'netbox_circuit' AND ei.external_id = p_external_id;

  -- Imported to another client before: it stays that client's documentation (1110).
  IF v_identity.id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM asset_node n WHERE n.id = v_identity.node_id AND n.organization_id = p_organization_id) THEN
    DELETE FROM external_identity WHERE id = v_identity.id;
    v_identity := NULL;
  END IF;

  IF v_identity.id IS NULL THEN
    IF NOT p_create THEN
      RETURN QUERY SELECT NULL::uuid, 'skipped'::text;
      RETURN;
    END IF;

    SELECT n.id INTO v_node FROM asset_node n JOIN isp_circuit i ON i.id = n.id
    WHERE n.tenant_id = v_tenant AND n.organization_id = p_organization_id
      AND lower(btrim(i.circuit_id)) = lower(v_cid)
      AND NOT EXISTS (
        SELECT 1 FROM external_identity x
        WHERE x.connection_id = p_connection_id AND x.node_id = n.id AND x.external_type = 'netbox_circuit')
    ORDER BY (n.archived_at IS NULL) DESC, n.created_at LIMIT 1;

    IF v_node IS NULL THEN
      INSERT INTO asset_node (tenant_id, organization_id, site_id, node_type, name, status)
      VALUES (v_tenant, p_organization_id, v_site, 'isp_circuit', v_name, 'active')
      RETURNING id INTO v_node;
      INSERT INTO isp_circuit (id, tenant_id, node_type) VALUES (v_node, v_tenant, 'isp_circuit');
      v_applied := jsonb_strip_nulls(jsonb_build_object('name', v_name, 'site_id', v_site));
      v_created := true;
    END IF;

    INSERT INTO external_identity (tenant_id, connection_id, node_id, external_id, external_type, applied)
    VALUES (v_tenant, p_connection_id, v_node, p_external_id, 'netbox_circuit', v_applied)
    RETURNING * INTO v_identity;
  END IF;

  v_node := v_identity.node_id;
  v_applied := v_identity.applied;

  -- As the columns read them back, so every comparison is like for like.
  v_values := jsonb_build_object(
    'name', v_name, 'site_id', v_site, 'vendor_id', p_vendor_id,
    'circuit_id', left(v_cid, 200),
    'service_type', nullif(left(btrim(coalesce(p_values ->> 'service_type', '')), 200), ''),
    'account_number', nullif(left(btrim(coalesce(p_values ->> 'account_number', '')), 200), ''),
    'download_mbps', (p_values ->> 'download_mbps')::integer,
    'upload_mbps', (p_values ->> 'upload_mbps')::integer);
  SELECT jsonb_build_object('name', n.name, 'site_id', n.site_id, 'vendor_id', i.vendor_id,
                            'circuit_id', i.circuit_id, 'service_type', i.service_type,
                            'account_number', i.account_number,
                            'download_mbps', i.download_mbps, 'upload_mbps', i.upload_mbps)
  INTO v_current FROM asset_node n JOIN isp_circuit i ON i.id = n.id WHERE n.id = v_node;

  FOR v_key IN SELECT jsonb_object_keys(v_values) LOOP
    v_new := v_values -> v_key;
    CONTINUE WHEN v_new IS NULL OR jsonb_typeof(v_new) = 'null';
    v_now_val := v_current -> v_key;
    CONTINUE WHEN v_now_val = v_new;
    IF NOT v_respect OR jsonb_typeof(v_now_val) = 'null' OR v_now_val = v_applied -> v_key THEN
      v_writes := v_writes || jsonb_build_object(v_key, v_new);
    END IF;
  END LOOP;

  IF v_writes ?| ARRAY['name', 'site_id'] THEN
    UPDATE asset_node n SET
      name    = CASE WHEN v_writes ? 'name' THEN v_writes ->> 'name' ELSE n.name END,
      site_id = CASE WHEN v_writes ? 'site_id' THEN (v_writes ->> 'site_id')::uuid ELSE n.site_id END
    WHERE n.id = v_node;
  END IF;
  -- Every column named, and nothing a person owns among them; the guard at the
  -- end of this file fails if one is added.
  IF v_writes ?| ARRAY['vendor_id', 'circuit_id', 'service_type', 'account_number', 'download_mbps', 'upload_mbps'] THEN
    UPDATE isp_circuit i SET
      vendor_id      = CASE WHEN v_writes ? 'vendor_id' THEN (v_writes ->> 'vendor_id')::uuid ELSE i.vendor_id END,
      circuit_id     = CASE WHEN v_writes ? 'circuit_id' THEN v_writes ->> 'circuit_id' ELSE i.circuit_id END,
      service_type   = CASE WHEN v_writes ? 'service_type' THEN v_writes ->> 'service_type' ELSE i.service_type END,
      account_number = CASE WHEN v_writes ? 'account_number' THEN v_writes ->> 'account_number' ELSE i.account_number END,
      download_mbps  = CASE WHEN v_writes ? 'download_mbps' THEN (v_writes ->> 'download_mbps')::integer ELSE i.download_mbps END,
      upload_mbps    = CASE WHEN v_writes ? 'upload_mbps' THEN (v_writes ->> 'upload_mbps')::integer ELSE i.upload_mbps END
    WHERE i.id = v_node;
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
-- helm.mark_netbox_missing — 1630's, for circuits and providers too.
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
  IF p_kind NOT IN ('prefix', 'vlan', 'circuit', 'provider') THEN
    RAISE EXCEPTION 'helm: NetBox has no %', p_kind USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- A provider's identity has the client after the @; the others have no @.
  UPDATE external_identity SET profile = profile - 'missingSince'
  WHERE connection_id = p_connection_id AND external_type = v_type
    AND profile ? 'missingSince' AND split_part(external_id, '@', 1) = ANY (p_present);
  UPDATE external_identity
  SET profile = coalesce(profile, '{}'::jsonb) || jsonb_build_object('missingSince', now())
  WHERE connection_id = p_connection_id AND external_type = v_type
    AND NOT coalesce(profile ? 'missingSince', false) AND NOT (split_part(external_id, '@', 1) = ANY (p_present));

  SELECT count(*)::int INTO v_count FROM external_identity
  WHERE connection_id = p_connection_id AND external_type = v_type AND profile ? 'missingSince';
  RETURN v_count;
END;
$$;

DO $grants$
DECLARE
  v_fn text;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'helm.record_netbox_addresses(uuid, text, jsonb)',
    'helm.upsert_netbox_vendor(uuid, uuid, text, text, jsonb)',
    'helm.upsert_netbox_circuit(uuid, uuid, text, uuid, text, boolean, text, jsonb, jsonb)',
    'helm.mark_netbox_missing(uuid, text, text[])'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO helm_app', v_fn);
  END LOOP;
END
$grants$;

-- -----------------------------------------------------------------------------
-- Guard: neither upsert assigns a column a person owns.
-- -----------------------------------------------------------------------------
DO $guard$
DECLARE
  v_fn  text;
  v_src text;
  v_col text;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'helm.upsert_netbox_vendor(uuid, uuid, text, text, jsonb)',
    'helm.upsert_netbox_circuit(uuid, uuid, text, uuid, text, boolean, text, jsonb, jsonb)'
  ] LOOP
    SELECT prosrc INTO v_src FROM pg_proc WHERE oid = v_fn::regprocedure;
    FOREACH v_col IN ARRAY ARRAY[
      'notes', 'gateway', 'subnet_mask', 'static_ip_block', 'is_primary', 'support_phone', 'support_email',
      'contract_ends_at', 'monthly_cost', 'handoff_device_node_id', 'legal_name', 'tags', 'archived_at', 'status'
    ] LOOP
      IF v_src ~ ('\m' || v_col || '\s*=\s') THEN
        RAISE EXCEPTION '1640: % assigns %, which a person owns', v_fn, v_col;
      END IF;
    END LOOP;
  END LOOP;
END
$guard$;
