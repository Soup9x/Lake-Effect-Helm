-- =============================================================================
-- 1380  Homarr board links: delete one that no longer works
-- =============================================================================
--
-- 1240 let an administrator revoke a board link, and kept the revoked row so
-- the list said what had happened to it. Nothing removed it afterwards, so
-- the list filled up with greyed-out links that could not be used again and
-- could not be cleared away.
--
-- helm.delete_homarr_board_link() removes a link for good, and ONLY a revoked
-- one: a live link has to be revoked first, so deleting can never be the step
-- that turns somebody's board off without them meaning it. The audit log keeps
-- that the link existed, who made it, who revoked it and who deleted it; the
-- row itself only ever held the name, the prefix, the token's hash and the
-- addresses, and the hash is of no use to anybody once the link is revoked.
-- =============================================================================

SET search_path = public, extensions;

CREATE OR REPLACE FUNCTION helm.delete_homarr_board_link(p_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE v_prefix text; v_name text;
BEGIN
  PERFORM helm.require_homarr_admin();
  DELETE FROM homarr_board_link
   WHERE id = p_id AND tenant_id = helm.current_tenant_id() AND revoked_at IS NOT NULL
  RETURNING token_prefix, name INTO v_prefix, v_name;
  IF v_prefix IS NULL THEN
    IF EXISTS (SELECT 1 FROM homarr_board_link
               WHERE id = p_id AND tenant_id = helm.current_tenant_id()) THEN
      RAISE EXCEPTION 'helm: revoke this Homarr board link before deleting it'
        USING ERRCODE = 'check_violation';
    END IF;
    RAISE EXCEPTION 'helm: there is no such Homarr board link' USING ERRCODE = 'no_data_found';
  END IF;
  PERFORM helm.audit('homarr_board.deleted', 'homarr_board_link', p_id, 'success', NULL, NULL, NULL,
                     jsonb_build_object('prefix', v_prefix, 'name', v_name));
END;
$$;

REVOKE ALL ON FUNCTION helm.delete_homarr_board_link(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.delete_homarr_board_link(uuid) TO helm_app;
