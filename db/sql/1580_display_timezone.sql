-- =============================================================================
-- 1580 — the time zone dates are shown in.
--
-- Until now every date in Helm rendered in UTC. app_user.timezone (0630) only
-- added a local reading beside your own sign-in sessions. Now:
--
--   tenant.timezone      the team default, chosen under Administration →
--                        General. America/New_York, which is where this MSP
--                        works; any zone pg_timezone_names knows, UTC included.
--   app_user.timezone    the person's own choice (Personal → Profile). NULL
--                        means "use the team default".
--
-- The zone a page should use is resolved with the membership lookup every page
-- already makes (helm.memberships_for_user), so showing dates in the right zone
-- costs no extra query. That function's result gains one column, which needs a
-- DROP and CREATE (a function's result type cannot be changed in place). Its
-- body is otherwise the 0830 definition, unchanged, and its grants are
-- restored as 0830 set them.
--
-- Both statements are cheap: ADD COLUMN with a constant default does not
-- rewrite the table, and tenant has one row per MSP.
-- =============================================================================

ALTER TABLE tenant
  ADD COLUMN IF NOT EXISTS timezone text NOT NULL DEFAULT 'America/New_York';

COMMENT ON COLUMN tenant.timezone IS
  'Team default zone for showing dates. A person''s app_user.timezone wins when set.';

-- The same check as app_user.timezone (0630): a CHECK cannot read
-- pg_timezone_names, so a trigger does. The function is 0630's and already
-- reads NEW.timezone.
DROP TRIGGER IF EXISTS tenant_timezone_known ON tenant;
CREATE TRIGGER tenant_timezone_known
  BEFORE INSERT OR UPDATE OF timezone ON tenant
  FOR EACH ROW EXECUTE FUNCTION helm.reject_unknown_timezone();

-- -----------------------------------------------------------------------------
-- memberships_for_user, with the zone each membership should see dates in.
-- -----------------------------------------------------------------------------
DROP FUNCTION helm.memberships_for_user(uuid);
CREATE FUNCTION helm.memberships_for_user(p_user_id uuid)
  RETURNS TABLE (
    tenant_id    uuid,
    tenant_slug  citext,
    tenant_name  text,
    role_key     text,
    role_rank    integer,
    org_scope_all boolean,
    require_step_up boolean,
    role_name    text,
    display_timezone text
  )
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
  SELECT ten.id, ten.slug, ten.name, m.role_key, r.rank, m.org_scope_all, m.require_step_up, r.name,
         coalesce(u.timezone, ten.timezone)
  FROM membership m
  JOIN tenant ten ON ten.id = m.tenant_id
  JOIN app_role r ON r.key = m.role_key
  JOIN app_user u ON u.id = m.user_id
  WHERE m.user_id = p_user_id
    AND m.status = 'active'
    AND m.revoked_at IS NULL
    AND (m.expires_at IS NULL OR m.expires_at > now())
    AND u.disabled_at IS NULL
    AND ten.status = 'active'
  ORDER BY ten.name;
$$;
REVOKE ALL ON FUNCTION helm.memberships_for_user(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.memberships_for_user(uuid) TO helm_app, helm_auth;
