-- =============================================================================
-- 1490  A location's main number on the client's overview
-- =============================================================================
--
-- The client page's "Who to call" card listed contacts only. Somebody on the
-- phone for a client with several locations wants the number for the one they
-- are dealing with, labelled with its name, without opening Locations.
--
-- site.main_phone has been there since 0010 (and address lookup fills it when
-- the phone option is on), so the number itself needs nothing new. What is new
-- is a per-location choice: list this location's main number on the overview,
-- or not. On by default, so every location that has a number shows it the day
-- this ships; switched off for a warehouse nobody ever rings.
-- =============================================================================

SET search_path = public, extensions;

ALTER TABLE site ADD COLUMN phone_on_overview boolean NOT NULL DEFAULT true;

COMMENT ON COLUMN site.phone_on_overview IS
  'List main_phone under "Who to call" on the client overview (1490). '
  'Has no effect while main_phone is empty.';
