-- =============================================================================
-- 1430  Where updates come from: the GitHub repository, set on the Updates page
-- =============================================================================
--
-- Helm checks one GitHub repository for updates, the host updater pulls from
-- it, and the browser-extension download links point at its releases. Until
-- now that was HELM_UPDATE_REPO in .env plus the checkout's `origin` remote,
-- both changed by hand on the server. Renaming the repository on GitHub meant
-- a shell session. This lets a Super Administrator change it from
-- Administration → Updates instead.
--
-- WHOEVER SETS THIS DECIDES WHAT CODE ROOT RUNS on the next update, so the
-- door is the same as "Update now" (1210) and then some:
--
--   * tenant:write, in a session that has JUST re-entered its password (and
--     authenticator code, if it has one) — helm.step_up_verified().
--   * GitHub only. The row holds "owner/name" and nothing else, checked here
--     against GitHub's own rules for names. The updater builds the address
--     itself, https://github.com/<owner>/<name>.git, so no scheme, host, port,
--     path or git option can come from the database.
--   * IT ONLY FOLLOWS A RENAME. The route asks GitHub whether the new name is
--     the same repository as the current one (the same numeric repository id,
--     which a rename or transfer keeps and a fork does not), and the host
--     updater asks GitHub the same question itself, about the address the
--     checkout really pulls from, before it switches. It also checks the new
--     address answers, has the branch, and that the branch contains the commit
--     the server runs. Until all that passes, the checkout keeps pulling from
--     where it did. Moving Helm to a different repository stays a change made
--     on the server by hand.
--   * Every change is audited (update.source_changed) with the old and new
--     names.
--
-- No row means "the default": HELM_UPDATE_REPO from .env, or the built-in
-- repository. Nothing on the server changes until somebody saves a value.
--
-- INSTANCE-WIDE, like 1210's tables: one checkout, one stack, no tenant_id,
-- closed to every runtime role and reached only through the functions below.
-- =============================================================================

CREATE TABLE helm_update_source (
  id             smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  -- GitHub's rules: an owner is 1–39 letters, digits or single hyphens, not
  -- starting with one; a repository name is letters, digits, '.', '-' and '_',
  -- and cannot be '.' or '..'. A trailing .git is not part of the name.
  repo           text NOT NULL CHECK (
                   repo ~ '^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$'
                   AND repo !~ '/\.{1,2}$'
                   AND repo !~* '\.git$'),
  previous_repo  text,
  set_at         timestamptz NOT NULL DEFAULT now(),
  set_by         uuid REFERENCES app_user(id) ON DELETE SET NULL,
  -- Written by the host updater (deploy/updater.sh) once it has looked:
  -- pending until then, applied once the checkout's origin points here, failed
  -- (with why) when the address did not pass its checks.
  state          text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'applied', 'failed')),
  checked_at     timestamptz,
  error          text CHECK (error IS NULL OR length(error) <= 2000)
);

COMMENT ON TABLE helm_update_source IS 'The GitHub repository Helm updates from (1430), set on Administration → Updates. Read by the app through helm.helm_update_repo() / helm.helm_update_source(), set through helm.set_helm_update_repo(); the host updater applies it to the checkout''s origin and writes state as the superuser.';

REVOKE ALL ON helm_update_source FROM PUBLIC, helm_app, helm_auth, helm_worker, helm_key_admin, helm_auditor;

-- The name alone, for anybody signed in to the tenant: the extension download
-- links on Personal → Browser extension point at its releases. The repository
-- is public on GitHub; the name is not a secret.
CREATE OR REPLACE FUNCTION helm.helm_update_repo()
  RETURNS text
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM helm.require_tenant_id();
  RETURN (SELECT repo FROM helm_update_source WHERE id = 1);
END;
$$;

-- Everything, for the Updates page: who set it, and whether the server has
-- switched.
CREATE OR REPLACE FUNCTION helm.helm_update_source()
  RETURNS SETOF helm_update_source
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM helm.require_update_admin();
  RETURN QUERY SELECT * FROM helm_update_source WHERE id = 1;
END;
$$;

CREATE OR REPLACE FUNCTION helm.set_helm_update_repo(p_repo text)
  RETURNS helm_update_source
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_old text;
  v_row helm_update_source;
BEGIN
  PERFORM helm.require_update_admin();
  IF NOT helm.step_up_verified() THEN
    RAISE EXCEPTION 'helm: changing where updates come from needs your password again'
      USING ERRCODE = 'insufficient_privilege', DETAIL = 'step_up_required';
  END IF;
  IF p_repo IS NULL
     OR p_repo !~ '^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$'
     OR p_repo ~ '/\.{1,2}$' OR p_repo ~* '\.git$' THEN
    RAISE EXCEPTION 'helm: a repository is owner/name on GitHub' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM helm_update WHERE status = 'running') THEN
    RAISE EXCEPTION 'helm: an update is installing; change this once it has finished'
      USING ERRCODE = 'unique_violation';
  END IF;

  SELECT repo INTO v_old FROM helm_update_source WHERE id = 1;

  INSERT INTO helm_update_source (id, repo, previous_repo, set_at, set_by, state, checked_at, error)
  VALUES (1, p_repo, v_old, now(), helm.current_actor_id(), 'pending', NULL, NULL)
  ON CONFLICT (id) DO UPDATE
    SET repo = EXCLUDED.repo, previous_repo = EXCLUDED.previous_repo, set_at = EXCLUDED.set_at,
        set_by = EXCLUDED.set_by, state = 'pending', checked_at = NULL, error = NULL
  RETURNING * INTO v_row;

  PERFORM helm.audit('update.source_changed', 'helm_update_source', NULL, 'success', NULL, NULL, NULL,
                     jsonb_build_object('from', v_old, 'to', p_repo));
  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION helm.helm_update_repo() FROM PUBLIC;
REVOKE ALL ON FUNCTION helm.helm_update_source() FROM PUBLIC;
REVOKE ALL ON FUNCTION helm.set_helm_update_repo(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.helm_update_repo() TO helm_app;
GRANT EXECUTE ON FUNCTION helm.helm_update_source() TO helm_app;
GRANT EXECUTE ON FUNCTION helm.set_helm_update_repo(text) TO helm_app;
