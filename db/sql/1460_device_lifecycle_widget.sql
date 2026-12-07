-- =============================================================================
-- 1460  Device lifecycle dashboard widget
-- =============================================================================
--
-- Adds the widget key 'device_lifecycle' (Global → Device lifecycle, as a
-- dashboard card: devices on an out-of-support OS, Windows 10 machines that
-- can or cannot take Windows 11, old hardware and warranties, per client).
--
-- No table and no data: the page and the widget judge each device in
-- TypeScript (src/lib/lifecycle/), against an end-of-support date table kept
-- in code. Only the list of widget keys, last set in 1360, changes here.
--
-- 'network_map' is listed too: 1470 (the network map widget, a parallel
-- change) also redefines this function, and whichever of the two a host
-- applies last must keep both keys.
-- =============================================================================

SET search_path = public, extensions;

CREATE OR REPLACE FUNCTION helm.dashboard_layout_valid(p_widgets jsonb)
  RETURNS boolean
  LANGUAGE sql IMMUTABLE
  SET search_path = public, extensions, pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN jsonb_typeof(p_widgets) <> 'array' THEN false
    WHEN jsonb_array_length(p_widgets) > 20 THEN false
    ELSE NOT EXISTS (
           SELECT 1 FROM jsonb_array_elements_text(p_widgets) AS w(key)
           WHERE w.key NOT IN (
             'favorites', 'recently_viewed', 'expirations', 'audit_activity',
             'client_health', 'quick_actions', 'usage_summary', 'sync_status',
             'integration_health', 'device_attention', 'expiring_domains',
             'expiring_warranties', 'notifications', 'my_tasks',
             'sentinelone_threats', 'device_lifecycle', 'network_map'
           )
         )
         AND (SELECT count(DISTINCT w.key) FROM jsonb_array_elements_text(p_widgets) AS w(key))
             = jsonb_array_length(p_widgets)
  END;
$$;

DO $widget_guard$
DECLARE
  v_key text;
BEGIN
  FOREACH v_key IN ARRAY ARRAY[
    'favorites', 'recently_viewed', 'expirations', 'audit_activity',
    'client_health', 'quick_actions', 'usage_summary', 'sync_status',
    'integration_health', 'device_attention', 'expiring_domains',
    'expiring_warranties', 'notifications', 'my_tasks', 'sentinelone_threats',
    'device_lifecycle', 'network_map'
  ] LOOP
    IF NOT helm.dashboard_layout_valid(to_jsonb(ARRAY[v_key])) THEN
      RAISE EXCEPTION 'helm: dashboard_layout_valid() refuses the widget key %', v_key;
    END IF;
  END LOOP;

  IF helm.dashboard_layout_valid('["not_a_widget"]'::jsonb) THEN
    RAISE EXCEPTION 'helm: dashboard_layout_valid() now accepts unknown keys';
  END IF;
  IF NOT helm.dashboard_placement_valid('{"device_lifecycle": {"col": "full", "height": "auto"}}'::jsonb) THEN
    RAISE EXCEPTION 'helm: dashboard_placement_valid() refuses device_lifecycle';
  END IF;
END;
$widget_guard$;
