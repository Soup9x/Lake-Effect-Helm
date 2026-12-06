-- =============================================================================
-- 1370 — Retiring an RMM or endpoint integration (NinjaOne, Action1, SentinelOne)
--
-- An MSP that stops using a tool needs Helm to stop showing it, without losing
-- the machines another integration (or a person) also documents. Turning the
-- sync off only stops it: the links, the read-only "From NinjaOne" cards, the
-- profile data the dashboard flags devices with, the client mapping and the
-- machines only that tool knew about all stayed, active, forever. Deleting the
-- connection by hand would cascade the links away but leave the rest.
--
-- WHAT RETIRING DOES, in one transaction:
--
--   HANDS FIELDS OVER. On a device another integration also links, every field
--   still holding what the retired one last wrote (external_identity.applied)
--   is recorded as the other integration's own, so its next sync keeps it
--   current instead of treating it as a person's edit and leaving it stale.
--   A field a person edited is a person's, and stays theirs.
--
--   CLEARS NINJAONE'S ID. device.rmm_device_id is NinjaOne's device id; it is
--   emptied where it still holds the retired connection's id.
--
--   ARCHIVES WHAT ONLY IT KNEW. A device no other integration links, that the
--   sync created (asset_node.created_by IS NULL: every form and import sets
--   it), is archived. Archived, not deleted: it can be restored. A device a
--   person documented and the tool then adopted stays, as a plain entry.
--
--   FORGETS THE TOOL. The connection is deleted, which cascades its links and
--   cards (external_identity), its run history and its client mapping
--   (ninja_organization, ninja_location, action1_organization, sentinelone_site,
--   sentinelone_threat). The API secret it used is marked deleted unless
--   another connection uses it. Sites NinjaOne made from locations stay: they
--   are the client's sites now.
--
-- helm.preview_retire_integration() says all of that in numbers, first, and
-- changes nothing. The retiring call needs the provider's name typed back.
-- =============================================================================

SET search_path = public, extensions;

-- -----------------------------------------------------------------------------
-- Which providers can be retired here, and what their device links are called.
-- Proxmox and Microsoft 365 are per-client and gated on other permissions;
-- they are not offered.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.retirable_provider_label(p_provider integration_provider)
RETURNS text
  LANGUAGE sql IMMUTABLE
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
  SELECT CASE p_provider::text
    WHEN 'ninja_one' THEN 'NinjaOne'
    WHEN 'action1' THEN 'Action1'
    WHEN 'sentinelone' THEN 'SentinelOne'
  END;
$$;

-- The tenant-wide connection of a retirable provider, after the permission
-- check. Raises when there is none.
CREATE OR REPLACE FUNCTION helm.retirable_connection(p_provider text)
RETURNS integration_connection
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := helm.require_tenant_id();
  v_row    integration_connection%ROWTYPE;
BEGIN
  IF NOT helm.has_permission('integration:rmm:manage') THEN
    RAISE EXCEPTION 'helm: retiring an integration requires integration:rmm:manage'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_provider IS NULL OR p_provider NOT IN ('ninja_one', 'action1', 'sentinelone') THEN
    RAISE EXCEPTION 'helm: % cannot be retired here', coalesce(p_provider, 'nothing')
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT * INTO v_row FROM integration_connection
  WHERE tenant_id = v_tenant AND provider::text = p_provider AND organization_id IS NULL
  ORDER BY created_at LIMIT 1;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'helm: % is not set up', helm.retirable_provider_label(p_provider::integration_provider)
      USING ERRCODE = 'no_data_found';
  END IF;
  RETURN v_row;
END;
$$;

-- -----------------------------------------------------------------------------
-- helm.preview_retire_integration — what retiring would do. Changes nothing.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.preview_retire_integration(p_provider text)
RETURNS jsonb
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := helm.require_tenant_id();
  v_conn   integration_connection%ROWTYPE := helm.retirable_connection(p_provider);
  v_result jsonb;
BEGIN
  WITH linked AS (
    SELECT DISTINCT ei.node_id FROM external_identity ei
    WHERE ei.tenant_id = v_tenant AND ei.connection_id = v_conn.id
  ),
  classified AS (
    SELECT l.node_id, n.name, n.archived_at, n.created_by, o.name AS organization_name,
           EXISTS (SELECT 1 FROM external_identity x
                   WHERE x.node_id = l.node_id AND x.connection_id <> v_conn.id) AS shared
    FROM linked l
    JOIN asset_node n ON n.id = l.node_id
    JOIN organization o ON o.id = n.organization_id
  ),
  to_archive AS (
    SELECT * FROM classified WHERE NOT shared AND archived_at IS NULL AND created_by IS NULL
  )
  SELECT jsonb_build_object(
    'provider', v_conn.provider::text,
    'label', helm.retirable_provider_label(v_conn.provider),
    'syncEnabled', v_conn.sync_enabled,
    'running', EXISTS (SELECT 1 FROM integration_sync_run r
                       WHERE r.connection_id = v_conn.id AND r.status = 'running'
                         AND r.started_at > now() - interval '2 hours'),
    'linked', (SELECT count(*) FROM classified),
    'shared', (SELECT count(*) FROM classified WHERE shared),
    'toArchive', (SELECT count(*) FROM to_archive),
    'keptDocumentedByHand', (SELECT count(*) FROM classified
                             WHERE NOT shared AND archived_at IS NULL AND created_by IS NOT NULL),
    'alreadyArchived', (SELECT count(*) FROM classified WHERE NOT shared AND archived_at IS NOT NULL),
    'archiveSample', coalesce((
      SELECT jsonb_agg(jsonb_build_object('name', s.name, 'client', s.organization_name)
                       ORDER BY s.organization_name, s.name)
      FROM (SELECT * FROM to_archive ORDER BY organization_name, name LIMIT 8) s), '[]'::jsonb),
    'sharedWith', coalesce((
      SELECT jsonb_agg(jsonb_build_object('label', label, 'devices', devices, 'lastSuccessAt', last_success_at)
                       ORDER BY label)
      FROM (
        SELECT coalesce(helm.retirable_provider_label(c.provider), c.display_name) AS label,
               count(DISTINCT x.node_id) AS devices, max(c.last_success_at) AS last_success_at
        FROM external_identity x
        JOIN integration_connection c ON c.id = x.connection_id
        WHERE x.connection_id <> v_conn.id AND x.node_id IN (SELECT node_id FROM linked)
        GROUP BY 1) s), '[]'::jsonb),
    -- Device integrations that stay, so the page can say "sync these first".
    'otherIntegrations', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'label', coalesce(helm.retirable_provider_label(c.provider), c.display_name),
               'lastSuccessAt', c.last_success_at, 'syncEnabled', c.sync_enabled)
             ORDER BY c.display_name)
      FROM integration_connection c
      WHERE c.tenant_id = v_tenant AND c.id <> v_conn.id
        AND c.provider::text IN ('ninja_one', 'action1', 'sentinelone', 'proxmox')), '[]'::jsonb)
  ) INTO v_result;

  RETURN v_result;
END;
$$;

-- -----------------------------------------------------------------------------
-- helm.retire_integration — do it. p_confirm is the provider's name, typed.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.retire_integration(p_provider text, p_confirm text)
RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant   uuid := helm.require_tenant_id();
  v_conn     integration_connection%ROWTYPE := helm.retirable_connection(p_provider);
  v_label    text := helm.retirable_provider_label(v_conn.provider);
  v_identity external_identity%ROWTYPE;
  v_device   jsonb;
  v_handed   jsonb;
  v_key      text;
  v_fields   integer := 0;
  v_ids      integer := 0;
  v_shared   integer := 0;
  v_archived integer := 0;
  v_secrets  integer := 0;
  v_linked   integer;
BEGIN
  IF lower(btrim(coalesce(p_confirm, ''))) <> lower(v_label) THEN
    RAISE EXCEPTION 'helm: type % to confirm', v_label USING ERRCODE = 'check_violation';
  END IF;

  PERFORM 1 FROM integration_connection WHERE id = v_conn.id FOR UPDATE;

  IF EXISTS (SELECT 1 FROM integration_sync_run r
             WHERE r.connection_id = v_conn.id AND r.status = 'running'
               AND r.started_at > now() - interval '2 hours') THEN
    RAISE EXCEPTION 'helm: a % sync is running; try again when it has finished', v_label;
  END IF;

  SELECT count(DISTINCT node_id) INTO v_linked FROM external_identity
  WHERE tenant_id = v_tenant AND connection_id = v_conn.id;

  FOR v_identity IN
    SELECT * FROM external_identity
    WHERE tenant_id = v_tenant AND connection_id = v_conn.id
    ORDER BY node_id
  LOOP
    SELECT to_jsonb(d) INTO v_device FROM device d WHERE d.id = v_identity.node_id;

    -- Fields this integration still owns: what it last wrote, unchanged since.
    -- Its own id and its view of "last seen" are not handed on.
    v_handed := '{}'::jsonb;
    IF v_device IS NOT NULL THEN
      FOR v_key IN SELECT jsonb_object_keys(v_identity.applied) LOOP
        CONTINUE WHEN v_key IN ('rmm_device_id', 'last_seen_at', 'site_id');
        CONTINUE WHEN NOT (v_device ? v_key);
        CONTINUE WHEN v_device -> v_key IS DISTINCT FROM v_identity.applied -> v_key;
        CONTINUE WHEN jsonb_typeof(v_device -> v_key) = 'null';
        v_handed := v_handed || jsonb_build_object(v_key, v_device -> v_key);
      END LOOP;
    END IF;

    IF EXISTS (SELECT 1 FROM external_identity x
               WHERE x.node_id = v_identity.node_id AND x.connection_id <> v_conn.id) THEN
      v_shared := v_shared + 1;
      IF v_handed <> '{}'::jsonb THEN
        UPDATE external_identity x SET applied = x.applied || v_handed
        WHERE x.node_id = v_identity.node_id AND x.connection_id <> v_conn.id;
        v_fields := v_fields + (SELECT count(*) FROM jsonb_object_keys(v_handed));
      END IF;
    END IF;

    IF v_conn.provider::text = 'ninja_one' AND v_device IS NOT NULL
       AND v_device ->> 'rmm_device_id' = v_identity.external_id THEN
      UPDATE device SET rmm_device_id = NULL WHERE id = v_identity.node_id;
      v_ids := v_ids + 1;
    END IF;
  END LOOP;

  -- Only this integration knew it, and no person made it: archive.
  WITH archived AS (
    UPDATE asset_node n SET archived_at = now(), updated_at = now()
    WHERE n.tenant_id = v_tenant AND n.archived_at IS NULL AND n.created_by IS NULL
      AND n.id IN (SELECT node_id FROM external_identity WHERE connection_id = v_conn.id)
      AND NOT EXISTS (SELECT 1 FROM external_identity x
                      WHERE x.node_id = n.id AND x.connection_id <> v_conn.id)
    RETURNING 1)
  SELECT count(*) INTO v_archived FROM archived;

  -- The API secret, unless something else still points at it.
  WITH gone AS (
    UPDATE secret s SET deleted_at = now()
    WHERE s.tenant_id = v_tenant AND s.deleted_at IS NULL
      AND s.id::text IN (SELECT value FROM jsonb_each_text(v_conn.credential_secret_ids))
      AND NOT EXISTS (
        SELECT 1 FROM integration_connection c, jsonb_each_text(c.credential_secret_ids) cs
        WHERE c.tenant_id = v_tenant AND c.id <> v_conn.id AND cs.value = s.id::text)
    RETURNING 1)
  SELECT count(*) INTO v_secrets FROM gone;

  DELETE FROM integration_connection WHERE id = v_conn.id;

  PERFORM helm.audit(
    'integration.retired', 'integration_connection', v_conn.id, 'success',
    NULL, NULL, NULL,
    jsonb_build_object(
      'provider', v_conn.provider::text,
      'linked', v_linked,
      'shared', v_shared,
      'archived', v_archived,
      'fields_handed_over', v_fields,
      'rmm_ids_cleared', v_ids,
      'secrets_deleted', v_secrets));

  RETURN jsonb_build_object(
    'label', v_label,
    'linked', v_linked,
    'shared', v_shared,
    'archived', v_archived,
    'fieldsHandedOver', v_fields,
    'rmmIdsCleared', v_ids);
END;
$$;

REVOKE ALL ON FUNCTION helm.retirable_provider_label(integration_provider) FROM PUBLIC;
REVOKE ALL ON FUNCTION helm.retirable_connection(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION helm.preview_retire_integration(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION helm.retire_integration(text, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION helm.retirable_provider_label(integration_provider) TO helm_app;
GRANT EXECUTE ON FUNCTION helm.preview_retire_integration(text) TO helm_app;
GRANT EXECUTE ON FUNCTION helm.retire_integration(text, text) TO helm_app;
