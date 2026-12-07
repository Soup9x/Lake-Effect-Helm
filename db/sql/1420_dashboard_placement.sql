-- =============================================================================
-- 1420 — dashboard columns and widget heights
--
-- Until now the dashboard was a two-column grid in rows: a tall widget (the
-- SentinelOne threats panel) beside a short one (devices needing attention
-- with one device) left a block of empty space under the short one, because
-- the next widget started on the next row. Nolan asked (2026-12-07) to stack
-- several widgets beside a tall one, and to make widgets smaller with
-- scrolling inside.
--
-- placement: { "<widget key>": { "col": "left"|"right"|"full",
--                                "height": "auto"|"small"|"medium"|"large" } }
--
-- Consecutive left/right widgets share a band of two independent columns, so
-- each column stacks on its own; `full` spans the row. `height` caps a widget
-- and it scrolls inside; `auto` fits its content as before.
--
-- NULL means "never chosen": the interface places such a layout the way the
-- old grid showed it (full-width widgets from `wide`, half-width ones
-- alternating left and right), so every saved layout looks the same the day
-- this ships. `wide` is kept, and written in step with placement, so an older
-- client and the team default saved before 1420 keep working.
-- =============================================================================
SET search_path = public, extensions;

CREATE OR REPLACE FUNCTION helm.dashboard_placement_valid(p_placement jsonb)
  RETURNS boolean
  LANGUAGE sql IMMUTABLE
  SET search_path = public, extensions, pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN jsonb_typeof(p_placement) <> 'object' THEN false
    -- Every key a known widget: the same list dashboard_layout_valid() keeps,
    -- rather than a third copy of it.
    WHEN NOT helm.dashboard_layout_valid(
           coalesce((SELECT jsonb_agg(k) FROM jsonb_object_keys(p_placement) AS k), '[]'::jsonb))
      THEN false
    ELSE NOT EXISTS (
      SELECT 1 FROM jsonb_each(p_placement) AS e(key, value)
      WHERE jsonb_typeof(e.value) <> 'object'
         OR NOT (e.value ?& ARRAY['col', 'height'])
         OR (SELECT count(*) FROM jsonb_object_keys(e.value)) <> 2
         OR e.value ->> 'col' NOT IN ('left', 'right', 'full')
         OR e.value ->> 'height' NOT IN ('auto', 'small', 'medium', 'large')
    )
  END;
$$;

ALTER TABLE user_dashboard ADD COLUMN placement jsonb;
ALTER TABLE user_dashboard ADD CONSTRAINT user_dashboard_placement_valid
  CHECK (placement IS NULL OR helm.dashboard_placement_valid(placement));
COMMENT ON COLUMN user_dashboard.placement IS
  'Column (left/right/full) and height (auto/small/medium/large) per widget (1420). '
  'NULL: never chosen, placed from wide.';

ALTER TABLE tenant_dashboard_default ADD COLUMN placement jsonb;
ALTER TABLE tenant_dashboard_default ADD CONSTRAINT tenant_dashboard_default_placement_valid
  CHECK (placement IS NULL OR helm.dashboard_placement_valid(placement));
COMMENT ON COLUMN tenant_dashboard_default.placement IS
  'Column and height per widget for the team default (1420). NULL: placed from wide.';

-- =============================================================================
-- Guards.
-- =============================================================================
DO $placement_guard$
BEGIN
  IF NOT helm.dashboard_placement_valid('{}'::jsonb) THEN
    RAISE EXCEPTION 'helm: dashboard_placement_valid() refuses an empty placement';
  END IF;
  IF NOT helm.dashboard_placement_valid(
       '{"sentinelone_threats": {"col": "left", "height": "large"},
         "device_attention": {"col": "right", "height": "small"},
         "favorites": {"col": "full", "height": "auto"}}'::jsonb) THEN
    RAISE EXCEPTION 'helm: dashboard_placement_valid() refuses a valid placement';
  END IF;
  IF helm.dashboard_placement_valid('{"not_a_widget": {"col": "left", "height": "auto"}}'::jsonb) THEN
    RAISE EXCEPTION 'helm: dashboard_placement_valid() accepts an unknown widget';
  END IF;
  IF helm.dashboard_placement_valid('{"favorites": {"col": "middle", "height": "auto"}}'::jsonb) THEN
    RAISE EXCEPTION 'helm: dashboard_placement_valid() accepts an unknown column';
  END IF;
  IF helm.dashboard_placement_valid('{"favorites": {"col": "left", "height": "huge"}}'::jsonb) THEN
    RAISE EXCEPTION 'helm: dashboard_placement_valid() accepts an unknown height';
  END IF;
  IF helm.dashboard_placement_valid('{"favorites": {"col": "left"}}'::jsonb) THEN
    RAISE EXCEPTION 'helm: dashboard_placement_valid() accepts a missing height';
  END IF;
  IF helm.dashboard_placement_valid(
       '{"favorites": {"col": "left", "height": "auto", "x": 1}}'::jsonb) THEN
    RAISE EXCEPTION 'helm: dashboard_placement_valid() accepts extra fields';
  END IF;
  IF helm.dashboard_placement_valid('["favorites"]'::jsonb) THEN
    RAISE EXCEPTION 'helm: dashboard_placement_valid() accepts an array';
  END IF;
END;
$placement_guard$;
