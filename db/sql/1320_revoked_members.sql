-- =============================================================================
-- 1320 — seeing who had their access revoked
-- =============================================================================
--
-- Revoking keeps the membership row (DELETE /api/users/[userId]) so audit rows
-- still resolve to a person. But app_user_rls_select lets helm_app see a person
-- only while they have an ACTIVE membership in the current tenant, so the
-- People page's join quietly dropped every revoked row: there was nowhere to
-- see them, and nothing to restore them from.
--
-- Widening app_user_rls_select would make revoked (and suspended) people
-- visible to every query in the app. This function is narrower: the people
-- whose membership in THIS tenant was revoked, their address and name, and the
-- membership facts an administrator needs to decide whether to restore them.
-- It needs user:read, the same permission that shows the membership rows.

CREATE OR REPLACE FUNCTION helm.revoked_members()
  RETURNS TABLE (
    user_id uuid, email citext, name text, role_key text, role_name text, rank integer,
    org_scope_all boolean, org_scope uuid[], revoked_at timestamptz, revoked_reason text
  )
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
  SELECT m.user_id, u.email, u.name, m.role_key, r.name, r.rank,
         m.org_scope_all, m.org_scope, m.revoked_at, m.revoked_reason
  FROM membership m
  JOIN app_user u ON u.id = m.user_id
  JOIN app_role r ON r.key = m.role_key
  WHERE m.tenant_id = helm.current_tenant_id()
    AND (m.revoked_at IS NOT NULL OR m.status = 'revoked')
    AND helm.has_permission('user:read')
  ORDER BY m.revoked_at DESC NULLS LAST, u.email;
$$;
REVOKE ALL ON FUNCTION helm.revoked_members() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.revoked_members() TO helm_app;
