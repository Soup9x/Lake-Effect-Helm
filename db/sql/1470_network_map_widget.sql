-- =============================================================================
-- 1470 — the network map dashboard widget
--
-- Nolan asked (2026-12-07) for a large, living view of the estate he can pick
-- sites out of: a honeycomb where each client is a comb, each site a cell,
-- and the devices drift over their cells. It reads only data Helm already
-- has (sites, devices, synced profiles, expirations, integration health), so
-- the only schema change is the widget key.
--
-- 'network_map' joins helm.dashboard_layout_valid()'s list. Placement
-- (1420) validates its keys through the same function, so it needs no change.
--
-- The list also names 'device_lifecycle' (1460, opened alongside this one):
-- each redefinition must carry every key, or whichever runs last drops the
-- other's widget. Naming a key no client offers yet is harmless.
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
  IF helm.dashboard_layout_valid('["favorites", "favorites"]'::jsonb) THEN
    RAISE EXCEPTION 'helm: dashboard_layout_valid() no longer rejects duplicates';
  END IF;
  IF NOT helm.dashboard_placement_valid('{"network_map": {"col": "full", "height": "large"}}'::jsonb) THEN
    RAISE EXCEPTION 'helm: dashboard_placement_valid() refuses the network map';
  END IF;
END;
$widget_guard$;
