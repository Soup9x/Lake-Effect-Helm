-- =============================================================================
-- 1520 — changing backup settings needs the password again
--
-- From the deep review of 2026-12-11 (D7). Backups are what you fall back on
-- when an administrator's session is in the wrong hands, and until now that
-- same session could quietly undo them: turn them off, point them at another
-- folder or bucket, or cut retention to one day and one set, after which the
-- next couple of nightly runs prune every backup taken before the damage.
-- Every one of those was a plain tenant:write save.
--
-- So, like installing an update (1210) and changing where updates come from
-- (1430): any change to the settings needs a fresh step-up, which the route
-- gets by asking for the password (and the authenticator code, if the person
-- has one) on Save. The check lives here as well as in the route, so a future
-- caller of the function cannot skip it.
--
-- A save that changes nothing still succeeds without one: the settings form
-- sends every field on every save.
--
-- Same signature as 0820, so CREATE OR REPLACE keeps its grants.
-- =============================================================================

CREATE OR REPLACE FUNCTION helm.set_backup_settings(p jsonb)
  RETURNS backup_setting
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_row backup_setting;
  v_before backup_setting;
BEGIN
  PERFORM helm.require_backup_admin();
  SELECT * INTO v_before FROM backup_setting WHERE id = 1 FOR UPDATE;

  UPDATE backup_setting SET
    enabled          = coalesce((p->>'enabled')::boolean, enabled),
    schedule         = coalesce(nullif(trim(p->>'schedule'), ''), schedule),
    destination_kind = coalesce(p->>'destinationKind', destination_kind),
    local_subdir     = coalesce(trim(both '/' from p->>'localSubdir'), local_subdir),
    s3_bucket        = CASE WHEN p ? 's3Bucket' THEN nullif(trim(p->>'s3Bucket'), '') ELSE s3_bucket END,
    s3_prefix        = coalesce(trim(both '/' from p->>'s3Prefix'), s3_prefix),
    s3_endpoint      = CASE WHEN p ? 's3Endpoint' THEN nullif(trim(p->>'s3Endpoint'), '') ELSE s3_endpoint END,
    s3_region        = coalesce(nullif(trim(p->>'s3Region'), ''), s3_region),
    keep_days        = coalesce((p->>'keepDays')::integer, keep_days),
    keep_count       = coalesce((p->>'keepCount')::integer, keep_count),
    include_volumes  = coalesce((p->>'includeVolumes')::boolean, include_volumes),
    verify_weekday   = CASE WHEN p ? 'verifyWeekday' THEN (p->>'verifyWeekday')::smallint ELSE verify_weekday END,
    updated_at       = now(),
    updated_by       = helm.current_actor_id()
  WHERE id = 1
  RETURNING * INTO v_row;

  -- Nothing the service reads changed: keep the row as it was, no step-up,
  -- no audit row for a save that did nothing.
  IF (v_row.enabled, v_row.schedule, v_row.destination_kind, v_row.local_subdir, v_row.s3_bucket,
      v_row.s3_prefix, v_row.s3_endpoint, v_row.s3_region, v_row.keep_days, v_row.keep_count,
      v_row.include_volumes, v_row.verify_weekday)
     IS NOT DISTINCT FROM
     (v_before.enabled, v_before.schedule, v_before.destination_kind, v_before.local_subdir, v_before.s3_bucket,
      v_before.s3_prefix, v_before.s3_endpoint, v_before.s3_region, v_before.keep_days, v_before.keep_count,
      v_before.include_volumes, v_before.verify_weekday)
  THEN
    UPDATE backup_setting SET updated_at = v_before.updated_at, updated_by = v_before.updated_by WHERE id = 1
    RETURNING * INTO v_row;
    RETURN v_row;
  END IF;

  IF NOT helm.step_up_verified() THEN
    RAISE EXCEPTION 'helm: changing backup settings needs your password again'
      USING ERRCODE = 'insufficient_privilege', DETAIL = 'step_up_required';
  END IF;

  PERFORM helm.audit(
    'backup.settings_changed', 'backup_setting', NULL, 'success', NULL, NULL, NULL,
    jsonb_build_object(
      'enabled', v_row.enabled, 'schedule', v_row.schedule, 'destination', v_row.destination_kind,
      'localSubdir', v_row.local_subdir, 's3Bucket', v_row.s3_bucket, 's3Prefix', v_row.s3_prefix,
      'keepDays', v_row.keep_days, 'keepCount', v_row.keep_count,
      'wasEnabled', v_before.enabled,
      'wasKeepDays', v_before.keep_days, 'wasKeepCount', v_before.keep_count,
      'wasDestination', v_before.destination_kind));
  RETURN v_row;
END;
$$;

COMMENT ON FUNCTION helm.set_backup_settings(jsonb) IS
  'Change the backup settings (0820). Any real change needs tenant:write and a fresh step-up (1520).';
