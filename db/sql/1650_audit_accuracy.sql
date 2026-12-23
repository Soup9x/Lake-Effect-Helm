-- =============================================================================
-- 1650 — the audit log says what happened
--
-- Entries that were wrong, or missing:
--
--   1. Every read of a stored file was `document.downloaded`, including the
--      previews the Documents grid draws by itself, so an upload looked like a
--      download. open_document() now takes what the read is for.
--   2. Adding, changing, suspending, revoking and restoring a person left no
--      entry. A trigger on membership writes one, whichever path did it.
--   3. A data key rotation wrote `secret.rotated` for every password and moved
--      its "rotated" date, though no password changed.
--   4. Excluding an organisation from an integration was logged as mapping it.
--
-- WHO SEES WHAT DOES NOT WIDEN. The app now names the client on entries that
-- lacked one (bulk actions, links, credential settings). organization_id is
-- also what lets a co-managed client's own administrator read an entry, so the
-- policy keeps those hidden from them, as they were. It also closes a gap: an
-- entry about an internal-only document carries the file's name and has no
-- node_id for 0390 to test, so that administrator could read it.
--
-- Rows already written are not touched; the chain is over their content.
-- =============================================================================

SET search_path = public, extensions;

-- -----------------------------------------------------------------------------
-- 1. What a file was read for. The caller says, exactly as reveal_secret()'s
--    purpose works: the read itself is always recorded, and always with the
--    same checks. Dropped rather than overloaded, so there is one door; the
--    default keeps a caller that passes only the id meaning a download.
-- -----------------------------------------------------------------------------
DROP FUNCTION helm.open_document(uuid);

CREATE OR REPLACE FUNCTION helm.open_document(p_attachment_id uuid, p_purpose text DEFAULT 'download')
 RETURNS TABLE(ok boolean, deny_reason text, attachment_id uuid, organization_id uuid, filename text, content_type text, byte_size bigint, storage_key text, data_key_id uuid, encryption_nonce bytea, content_sha256 bytea, audit_event_uid uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'helm', 'extensions', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_doc attachment%ROWTYPE;
  v_uid uuid;
BEGIN
  IF p_purpose IS NULL OR p_purpose NOT IN ('download', 'view', 'preview') THEN
    RAISE EXCEPTION 'helm: unknown reason to open a document: %', p_purpose
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT * INTO v_doc FROM attachment
  WHERE id = p_attachment_id
    AND tenant_id = helm.require_tenant_id()
    AND (is_document OR node_id IS NOT NULL OR page_id IS NOT NULL)
    AND deleted_at IS NULL;

  -- Every clause RLS would have applied, applied by hand because this function
  -- is not subject to it. Out of scope, internal-only to a client actor, or
  -- simply absent all answer the same way: there is no such document. A
  -- distinguishable "exists but you may not" tells a client which folders the
  -- MSP keeps from them.
  IF NOT FOUND
     OR NOT helm.org_in_scope(v_doc.organization_id)
     OR NOT helm.internal_visible(v_doc.is_internal_only)
     OR NOT helm.has_permission('asset:read') THEN
    -- RETURNED, NOT RAISED, and that is the whole reason this reads oddly.
    -- helm.audit() writes a row; RAISE would roll it back, taking the record of
    -- the refusal with it. A denied attempt on a client's files is precisely
    -- what an investigation needs, so the refusal comes back as data the way
    -- helm.reveal_secret() has done since 0210.
    v_uid := helm.audit(
      'document.download_denied', 'attachment', p_attachment_id, 'denied',
      CASE WHEN v_doc.id IS NOT NULL THEN v_doc.organization_id END, NULL,
      'not visible to this actor', '{}'::jsonb);
    RETURN QUERY SELECT false, 'not_found'::text, NULL::uuid, NULL::uuid, NULL::text,
                        NULL::text, NULL::bigint, NULL::text, NULL::uuid, NULL::bytea,
                        NULL::bytea, v_uid;
    RETURN;
  END IF;

  v_uid := helm.audit(
    CASE p_purpose
      WHEN 'preview' THEN 'document.previewed'
      WHEN 'view'    THEN 'document.viewed'
      ELSE 'document.downloaded'
    END, 'attachment', v_doc.id, 'success',
    v_doc.organization_id, NULL, NULL,
    jsonb_build_object(
      'filename', v_doc.filename,
      'path', helm.document_folder_path(v_doc.folder_id),
      'byte_size', v_doc.byte_size,
      'is_internal_only', v_doc.is_internal_only,
      'archived', v_doc.archived_at IS NOT NULL));

  RETURN QUERY SELECT
    true, NULL::text,
    v_doc.id, v_doc.organization_id, v_doc.filename, v_doc.content_type,
    v_doc.byte_size, v_doc.storage_key, v_doc.data_key_id, v_doc.encryption_nonce,
    v_doc.content_sha256, v_uid;
END;
$function$;
REVOKE ALL ON FUNCTION helm.open_document(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.open_document(uuid, text) TO helm_app;

-- -----------------------------------------------------------------------------
-- 2. People. A trigger rather than a call in each route, so an invitation, a
--    restore and whatever is added later cannot forget. No tenant context is
--    bootstrap or a migration, which has no actor to name.
-- -----------------------------------------------------------------------------
CREATE FUNCTION helm.audit_membership_change() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_action  text;
  v_changes jsonb := '{}'::jsonb;
  v_person  text;
BEGIN
  IF helm.current_tenant_id() IS DISTINCT FROM NEW.tenant_id THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'INSERT' THEN
    v_action := 'membership.added';
    v_changes := jsonb_build_object('role', jsonb_build_array(NULL, NEW.role_key));
  ELSE
    IF NEW.role_key IS DISTINCT FROM OLD.role_key THEN
      v_changes := v_changes || jsonb_build_object('role', jsonb_build_array(OLD.role_key, NEW.role_key));
    END IF;
    IF NEW.org_scope_all IS DISTINCT FROM OLD.org_scope_all THEN
      v_changes := v_changes || jsonb_build_object('all_clients', jsonb_build_array(OLD.org_scope_all, NEW.org_scope_all));
    END IF;
    IF NEW.org_scope IS DISTINCT FROM OLD.org_scope THEN
      v_changes := v_changes || jsonb_build_object('clients', jsonb_build_array(to_jsonb(OLD.org_scope), to_jsonb(NEW.org_scope)));
    END IF;
    IF NEW.require_step_up IS DISTINCT FROM OLD.require_step_up THEN
      v_changes := v_changes || jsonb_build_object('require_step_up', jsonb_build_array(OLD.require_step_up, NEW.require_step_up));
    END IF;
    IF NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
      v_changes := v_changes || jsonb_build_object('expires_at', jsonb_build_array(OLD.expires_at, NEW.expires_at));
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      v_changes := v_changes || jsonb_build_object('status', jsonb_build_array(OLD.status, NEW.status));
    END IF;

    v_action := CASE
      WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN 'membership.revoked'
      WHEN OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NULL THEN 'membership.restored'
      WHEN OLD.status <> 'suspended' AND NEW.status = 'suspended' THEN 'membership.suspended'
      WHEN OLD.status = 'suspended' AND NEW.status = 'active' THEN 'membership.reactivated'
      WHEN v_changes <> '{}'::jsonb THEN 'membership.updated'
    END;
    IF v_action IS NULL THEN RETURN NULL; END IF;
  END IF;

  SELECT coalesce(nullif(btrim(u.name), ''), u.email::text) INTO v_person
  FROM app_user u WHERE u.id = NEW.user_id;

  PERFORM helm.audit(
    v_action, 'membership', NEW.id, 'success', NULL, NULL,
    CASE WHEN v_action = 'membership.revoked' THEN NEW.revoked_reason END,
    jsonb_build_object('person', v_person, 'subject_user_id', NEW.user_id,
                       'role_key', NEW.role_key, 'changes', v_changes));
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION helm.audit_membership_change() FROM PUBLIC;

CREATE TRIGGER membership_audit
  AFTER INSERT OR UPDATE ON membership
  FOR EACH ROW EXECUTE FUNCTION helm.audit_membership_change();

-- -----------------------------------------------------------------------------
-- 3. Re-encryption is not a rotation. Told apart by the database login, which
--    a request cannot choose, not by the reason, which a person types: only
--    the key rotation job writes as helm_key_admin.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.write_secret_version(p_secret_id uuid, p_data_key_id uuid, p_ciphertext bytea, p_nonce bytea, p_auth_tag bytea, p_aad text, p_reuse_hmac bytea DEFAULT NULL::bytea, p_strength_score smallint DEFAULT NULL::smallint, p_plaintext_length smallint DEFAULT NULL::smallint, p_rotation_reason text DEFAULT NULL::text)
 RETURNS TABLE(version integer, audit_event_uid uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'helm', 'extensions', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_tenant     uuid := helm.require_tenant_id();
  v_secret     secret%ROWTYPE;
  v_next       integer;
  v_key_status data_key_status;
  v_event      uuid;
  v_reencrypt  boolean := session_user = 'helm_key_admin';
BEGIN
  SELECT * INTO v_secret FROM secret
  WHERE id = p_secret_id AND tenant_id = v_tenant AND deleted_at IS NULL;

  IF NOT FOUND OR NOT helm.org_in_scope(v_secret.organization_id) THEN
    PERFORM helm.audit('secret.write_denied', 'secret', p_secret_id, 'denied',
                       NULL, NULL, NULL, jsonb_build_object('cause', 'not_found_or_out_of_scope'));
    RAISE EXCEPTION 'helm: secret % not found', p_secret_id USING ERRCODE = 'no_data_found';
  END IF;

  IF NOT helm.has_permission('secret:write') THEN
    PERFORM helm.audit('secret.write_denied', 'secret', p_secret_id, 'denied',
                       v_secret.organization_id, p_secret_id, NULL,
                       jsonb_build_object('cause', 'missing_permission'));
    RAISE EXCEPTION 'helm: secret:write is required' USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF helm.current_role_rank() < v_secret.min_role_rank THEN
    PERFORM helm.audit('secret.write_denied', 'secret', p_secret_id, 'denied',
                       v_secret.organization_id, p_secret_id, NULL,
                       jsonb_build_object('cause', 'insufficient_role_rank'));
    RAISE EXCEPTION 'helm: role rank % is below the % required by this secret',
      helm.current_role_rank(), v_secret.min_role_rank
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF v_secret.sensitivity = 'critical' AND NOT helm.step_up_verified() THEN
    PERFORM helm.audit('secret.write_denied', 'secret', p_secret_id, 'denied',
                       v_secret.organization_id, p_secret_id, NULL,
                       jsonb_build_object('cause', 'step_up_required'));
    RAISE EXCEPTION 'helm: step-up verification required to write a critical secret'
      USING ERRCODE = 'insufficient_privilege',
            DETAIL  = 'step_up_required';
  END IF;

  SELECT status INTO v_key_status FROM tenant_data_key
  WHERE id = p_data_key_id AND tenant_id = v_tenant;

  IF v_key_status IS NULL THEN
    RAISE EXCEPTION 'helm: data key % does not belong to tenant %', p_data_key_id, v_tenant
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF v_key_status <> 'active' THEN
    RAISE EXCEPTION 'helm: data key % is % and cannot encrypt new material',
      p_data_key_id, v_key_status
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  v_next := v_secret.current_version + 1;

  INSERT INTO secret_version (
    tenant_id, secret_id, version, data_key_id, algorithm,
    ciphertext, nonce, auth_tag, aad,
    reuse_hmac, strength_score, plaintext_length,
    created_by, created_by_type, rotation_reason
  )
  VALUES (
    v_tenant, v_secret.id, v_next, p_data_key_id, 'AES-256-GCM',
    p_ciphertext, p_nonce, p_auth_tag, p_aad,
    p_reuse_hmac, p_strength_score, p_plaintext_length,
    helm.current_actor_id(), helm.current_actor_type()::actor_type, p_rotation_reason
  );

  UPDATE secret
  SET current_version  = v_next,
      last_rotated_at  = CASE WHEN v_next > 1 AND NOT v_reencrypt THEN now() ELSE last_rotated_at END,
      -- Denormalised so v_secret_metadata needs no read on secret_version.
      current_strength_score     = p_strength_score,
      current_plaintext_length   = p_plaintext_length,
      current_version_created_at = now(),
      updated_by       = helm.current_actor_id(),
      updated_at       = now()
  WHERE id = v_secret.id;

  v_event := helm.audit(
    CASE WHEN v_next = 1 THEN 'secret.created'
         WHEN v_reencrypt THEN 'secret.reencrypted'
         ELSE 'secret.rotated' END,
    'secret', v_secret.id, 'success',
    v_secret.organization_id, v_secret.id, p_rotation_reason,
    jsonb_build_object(
      'version', v_next,
      'kind', v_secret.kind,
      'sensitivity', v_secret.sensitivity,
      'data_key_id', p_data_key_id,
      'strength_score', p_strength_score));

  RETURN QUERY SELECT v_next, v_event;
END;
$function$;

-- -----------------------------------------------------------------------------
-- 4. Mapping and excluding are different entries. An exclusion names the client
--    it was taken from, if there was one.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.map_ninja_organization(p_connection_id uuid, p_ninja_org_id text, p_organization_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'helm', 'extensions', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_tenant   uuid := helm.require_tenant_id();
  v_before   uuid;
  v_excluded timestamptz;
  v_name     text;
BEGIN
  IF NOT helm.has_permission('integration:rmm:manage') THEN
    RAISE EXCEPTION 'helm: choosing what NinjaOne imports requires integration:rmm:manage'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_organization_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM organization
    WHERE id = p_organization_id AND tenant_id = v_tenant AND deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'helm: no such client' USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT organization_id, excluded_at, name INTO v_before, v_excluded, v_name FROM ninja_organization
  WHERE tenant_id = v_tenant AND connection_id = p_connection_id AND ninja_org_id = p_ninja_org_id
  FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  IF v_before IS NOT DISTINCT FROM p_organization_id
     AND (p_organization_id IS NOT NULL OR v_excluded IS NOT NULL) THEN
    RETURN true;
  END IF;

  UPDATE ninja_organization SET
    organization_id = p_organization_id,
    excluded_at = CASE WHEN p_organization_id IS NULL THEN coalesce(excluded_at, now()) END
  WHERE tenant_id = v_tenant AND connection_id = p_connection_id AND ninja_org_id = p_ninja_org_id;

  PERFORM helm.audit(
    CASE WHEN p_organization_id IS NULL THEN 'integration.rmm_organization_excluded'
         ELSE 'integration.rmm_organization_mapped' END,
    'integration_connection', p_connection_id, 'success',
    coalesce(p_organization_id, v_before), NULL, NULL,
    jsonb_build_object('provider', 'ninja_one', 'ninja_org_id', p_ninja_org_id, 'ninja_org_name', v_name,
                       'from', v_before, 'to', p_organization_id));
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION helm.map_action1_organization(p_connection_id uuid, p_action1_org_id text, p_organization_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'helm', 'extensions', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_tenant   uuid := helm.require_tenant_id();
  v_before   uuid;
  v_excluded timestamptz;
  v_name     text;
BEGIN
  IF NOT helm.has_permission('integration:rmm:manage') THEN
    RAISE EXCEPTION 'helm: choosing what Action1 imports requires integration:rmm:manage'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_organization_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM organization
    WHERE id = p_organization_id AND tenant_id = v_tenant AND deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'helm: no such client' USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT organization_id, excluded_at, name INTO v_before, v_excluded, v_name FROM action1_organization
  WHERE tenant_id = v_tenant AND connection_id = p_connection_id AND action1_org_id = p_action1_org_id
  FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  IF v_before IS NOT DISTINCT FROM p_organization_id
     AND (p_organization_id IS NOT NULL OR v_excluded IS NOT NULL) THEN
    RETURN true;
  END IF;

  UPDATE action1_organization SET
    organization_id = p_organization_id,
    excluded_at = CASE WHEN p_organization_id IS NULL THEN coalesce(excluded_at, now()) END
  WHERE tenant_id = v_tenant AND connection_id = p_connection_id AND action1_org_id = p_action1_org_id;

  PERFORM helm.audit(
    CASE WHEN p_organization_id IS NULL THEN 'integration.rmm_organization_excluded'
         ELSE 'integration.rmm_organization_mapped' END,
    'integration_connection', p_connection_id, 'success',
    coalesce(p_organization_id, v_before), NULL, NULL,
    jsonb_build_object('provider', 'action1', 'action1_org_id', p_action1_org_id,
                       'action1_org_name', v_name, 'from', v_before, 'to', p_organization_id));
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION helm.map_sentinelone_site(p_connection_id uuid, p_s1_site_id text, p_organization_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'helm', 'extensions', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_tenant   uuid := helm.require_tenant_id();
  v_before   uuid;
  v_excluded timestamptz;
  v_name     text;
BEGIN
  IF NOT helm.has_permission('integration:rmm:manage') THEN
    RAISE EXCEPTION 'helm: choosing what SentinelOne imports requires integration:rmm:manage'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_organization_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM organization
    WHERE id = p_organization_id AND tenant_id = v_tenant AND deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'helm: no such client' USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT organization_id, excluded_at, name INTO v_before, v_excluded, v_name FROM sentinelone_site
  WHERE tenant_id = v_tenant AND connection_id = p_connection_id AND s1_site_id = p_s1_site_id
  FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  IF v_before IS NOT DISTINCT FROM p_organization_id
     AND (p_organization_id IS NOT NULL OR v_excluded IS NOT NULL) THEN
    RETURN true;
  END IF;

  UPDATE sentinelone_site SET
    organization_id = p_organization_id,
    excluded_at = CASE WHEN p_organization_id IS NULL THEN coalesce(excluded_at, now()) END
  WHERE tenant_id = v_tenant AND connection_id = p_connection_id AND s1_site_id = p_s1_site_id;

  PERFORM helm.audit(
    CASE WHEN p_organization_id IS NULL THEN 'integration.rmm_organization_excluded'
         ELSE 'integration.rmm_organization_mapped' END,
    'integration_connection', p_connection_id, 'success',
    coalesce(p_organization_id, v_before), NULL, NULL,
    jsonb_build_object('provider', 'sentinelone', 's1_site_id', p_s1_site_id,
                       's1_site_name', v_name, 'from', v_before, 'to', p_organization_id));
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION helm.map_netbox_tenant(p_connection_id uuid, p_nb_tenant_id text, p_organization_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'helm', 'extensions', 'pg_catalog', 'pg_temp'
AS $function$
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
    CASE WHEN p_organization_id IS NULL THEN 'integration.network_tenant_excluded'
         ELSE 'integration.network_tenant_mapped' END,
    'integration_connection', p_connection_id, 'success',
    coalesce(p_organization_id, v_row.organization_id), NULL, NULL,
    jsonb_build_object('provider', 'netbox', 'nb_tenant_id', p_nb_tenant_id,
                       'nb_tenant_name', v_row.name, 'from', v_row.organization_id, 'to', p_organization_id));
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION helm.map_netbox_site(p_connection_id uuid, p_nb_site_id text, p_site_id uuid, p_created boolean DEFAULT false)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'helm', 'extensions', 'pg_catalog', 'pg_temp'
AS $function$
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
    CASE WHEN p_site_id IS NULL THEN 'integration.network_site_excluded'
         ELSE 'integration.network_site_mapped' END,
    'integration_connection', p_connection_id, 'success',
    coalesce(v_site.organization_id, (SELECT s.organization_id FROM site s WHERE s.id = v_row.site_id)), NULL, NULL,
    jsonb_build_object('provider', 'netbox', 'nb_site_id', p_nb_site_id, 'nb_site_name', v_row.name,
                       'from', v_row.site_id, 'to', p_site_id));
  RETURN true;
END;
$function$;

-- -----------------------------------------------------------------------------
-- A deleted written document's entry says whether it was internal-only, as an
-- uploaded file's already does, so the policy below can tell.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.delete_document_page(p_page_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'helm', 'extensions', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_page document_page%ROWTYPE;
  v_keys text[];
BEGIN
  SELECT * INTO v_page FROM document_page
  WHERE id = p_page_id AND tenant_id = helm.require_tenant_id() AND deleted_at IS NULL;

  IF NOT FOUND
     OR NOT helm.org_in_scope(v_page.organization_id)
     OR NOT helm.internal_visible(v_page.is_internal_only) THEN
    RETURN jsonb_build_object('deleted', false, 'reason', 'not_found');
  END IF;
  IF NOT helm.has_permission('asset:delete') THEN
    RETURN jsonb_build_object('deleted', false, 'reason', 'forbidden',
      'audit_event_uid', helm.audit('document_page.delete_denied', 'document_page', p_page_id, 'denied',
        v_page.organization_id, NULL, 'asset:delete required', '{}'::jsonb));
  END IF;
  IF v_page.archived_at IS NULL THEN
    RETURN jsonb_build_object('deleted', false, 'reason', 'not_archived',
      'message', 'archive this document first — permanent deletion is only available from the archive');
  END IF;

  SELECT coalesce(array_agg(a.storage_key), '{}') INTO v_keys
  FROM attachment a WHERE a.page_id = p_page_id;

  PERFORM helm.audit(
    'document_page.deleted', 'document_page', p_page_id, 'success',
    v_page.organization_id, NULL, NULL,
    jsonb_build_object('title', v_page.title, 'path', helm.document_folder_path(v_page.folder_id),
                       'is_internal_only', v_page.is_internal_only,
                       'attachments', coalesce(array_length(v_keys, 1), 0)));

  DELETE FROM document_page WHERE id = p_page_id;
  RETURN jsonb_build_object('deleted', true, 'storage_keys', to_jsonb(v_keys));
END;
$function$;

-- -----------------------------------------------------------------------------
-- The read policy. 0610's, narrowed for a client-side reader; see the header.
-- 1570 rewrote the live policies to read the session once per query but not this
-- function, so the predicate here is in that form: running it must not undo it.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.apply_audit_partition_rls()
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  r record;
  v_predicate constant text :=
    'tenant_id = (SELECT helm.current_tenant_id()) '
    'AND (SELECT helm.has_permission(''audit:read'')) '
    'AND ((SELECT helm.is_tenant_wide()) OR ('
    '  organization_id IS NOT NULL '
    '  AND helm.org_visible((SELECT helm.is_tenant_wide()), (SELECT helm.current_org_ids()), organization_id) '
    -- A row about a secret names no asset_node, so node_visible() can only
    -- ever be false for one. secret_node_visible() asks the question the row
    -- can actually answer: is the credential this secret belongs to visible?
    '  AND CASE '
    '        WHEN entity_type = ''secret'' '
    '             AND action IN (''secret.created'', ''secret.rotated'') '
    '        THEN helm.secret_node_visible(entity_id) '
    '        ELSE helm.node_visible_to((SELECT helm.is_tenant_wide()), node_id) '
    '      END '
    -- Named their client only from 1650 on, and stay the provider's own.
    '  AND action NOT LIKE ''bulk.%'' '
    '  AND action NOT IN (''secret.updated'', ''asset.linked'', ''asset.unlinked'', ''document.delete_denied'', '
    '    ''integration.rmm_organization_excluded'', ''integration.network_tenant_excluded'', ''integration.network_site_excluded'') '
    -- The entry quotes the name of something they may not know exists.
    '  AND coalesce(metadata->>''is_internal_only'', metadata->>''isInternalOnly'', ''false'') <> ''true''))';
BEGIN
  FOR r IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_inherits i ON i.inhrelid = c.oid
    JOIN pg_class p ON p.oid = i.inhparent
    WHERE p.relname = 'audit_log'
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', r.relname);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', r.relname);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', r.relname || '_rls_select', r.relname);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (%s)',
                   r.relname || '_rls_select', r.relname, v_predicate);
  END LOOP;

  -- The parent too, so a query that does not prune to a partition is scoped.
  EXECUTE 'DROP POLICY IF EXISTS audit_log_rls_select ON audit_log';
  EXECUTE format('CREATE POLICY audit_log_rls_select ON audit_log FOR SELECT USING (%s)',
                 v_predicate);
END;
$function$;

SELECT helm.apply_audit_partition_rls();
