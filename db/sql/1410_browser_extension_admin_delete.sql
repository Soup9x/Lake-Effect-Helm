-- =============================================================================
-- 1410 — administrators can delete removed and lapsed paired browsers
--
-- Administration → Browser extensions (1121's tenant_browser_extensions())
-- listed every pairing, live or not, for 30 days, greyed out once removed or
-- lapsed. 1180 let a person clear those from their OWN list (hidden_at) but
-- left them on the administrator's, so after a few reinstalls the bottom of
-- that list was a pile of dead rows nobody could get rid of.
--
-- helm.delete_browser_extensions() deletes them for good: the one named by
-- p_id, or (p_id NULL) every removed or lapsed pairing in the tenant. ONLY one
-- that is already removed or lapsed: a live pairing has to be revoked first,
-- so deleting can never be the step that signs somebody's extension out
-- without the administrator meaning it. A lapsed pairing cannot come back
-- (renew_browser_extension_token() needs an unexpired token), and its token
-- is revoked here anyway so nothing is left that could be presented.
--
-- Nothing references browser_extension_install by foreign key. The api_token
-- row stays (revoked), and the audit log keeps that the pairing existed, who
-- paired it, who revoked it and who deleted it, with its name and owner.
-- =============================================================================

SET search_path = public, extensions;

CREATE OR REPLACE FUNCTION helm.delete_browser_extensions(p_id uuid DEFAULT NULL)
  RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_rows jsonb;
  v_ids  uuid[];
  v_tokens uuid[];
BEGIN
  IF helm.current_actor_type() <> 'user' OR NOT helm.has_permission('user:write') THEN
    RAISE EXCEPTION 'helm: user:write is required to delete somebody''s paired browser'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- From a session, as revoking is (1121).
  IF nullif(current_setting('helm.api_token_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'helm: delete a paired browser from a signed-in Helm tab'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  WITH gone AS (
    DELETE FROM browser_extension_install i
    WHERE i.tenant_id = helm.current_tenant_id()
      AND (p_id IS NULL OR i.id = p_id)
      AND (
        i.revoked_at IS NOT NULL
        OR NOT EXISTS (
          SELECT 1 FROM api_token t
          WHERE t.id = i.api_token_id AND t.revoked_at IS NULL AND t.expires_at > now()
        )
      )
    RETURNING i.id, i.user_id, i.device_label, i.api_token_id
  )
  SELECT coalesce(array_agg(id), '{}'),
         coalesce(array_agg(api_token_id) FILTER (WHERE api_token_id IS NOT NULL), '{}'),
         coalesce(jsonb_agg(jsonb_build_object('id', id, 'userId', user_id, 'label', device_label)), '[]')
    INTO v_ids, v_tokens, v_rows
  FROM gone;

  IF cardinality(v_ids) = 0 THEN
    IF p_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM browser_extension_install
      WHERE id = p_id AND tenant_id = helm.current_tenant_id()
    ) THEN
      RAISE EXCEPTION 'helm: revoke this browser before deleting it' USING ERRCODE = 'check_violation';
    END IF;
    RETURN 0;
  END IF;

  UPDATE api_token SET revoked_at = now(), revoked_reason = 'paired browser deleted by an administrator'
  WHERE id = ANY (v_tokens) AND revoked_at IS NULL;

  PERFORM helm.audit(
    'browser_extension.deleted', 'browser_extension_install',
    CASE WHEN cardinality(v_ids) = 1 THEN v_ids[1] END, 'success', NULL, NULL, NULL,
    jsonb_build_object('by', 'administrator', 'installs', v_rows)
  );
  RETURN cardinality(v_ids);
END;
$$;

COMMENT ON FUNCTION helm.delete_browser_extensions(uuid) IS
  'Delete a removed or lapsed paired browser (or, with NULL, all of them in the tenant), '
  'from a session holding user:write. Never a live one. Returns how many. Audited.';

REVOKE ALL ON FUNCTION helm.delete_browser_extensions(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.delete_browser_extensions(uuid) TO helm_app;
