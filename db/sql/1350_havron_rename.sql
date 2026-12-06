-- =============================================================================
-- 1350 — Lake Effect Technology is now Havron Technology
--
-- The MSP behind this install was renamed. Bootstrap names the tenant and the
-- MSP's own (is_msp_internal) organisation after the company, so existing
-- databases still say "Lake Effect Technology" in both places.
--
-- Rename them ONLY while they still carry that exact name, and only the
-- internal organisation (and its legal name, if it is the old one): a fresh install, an install that was bootstrapped
-- under another name, or one where somebody already renamed it by hand is left
-- exactly as it is. Running this twice changes nothing the second time.
--
-- Slugs are deliberately kept. They appear in URLs and bookmarks, and nothing
-- shows them as the company name.
--
-- Also: new RADIUS configurations default their NAS-Identifier to
-- 'havron-helm'. Saved configurations keep whatever they have, because the
-- RADIUS server's client entry matches on that value and changing it under a
-- working setup would lock people out.
-- =============================================================================

SET search_path = public, extensions;

UPDATE organization
   SET name = 'Havron Technology'
 WHERE name = 'Lake Effect Technology'
   AND is_msp_internal;

UPDATE organization
   SET legal_name = 'Havron Technology LLC'
 WHERE legal_name IN ('Lake Effect Technology', 'Lake Effect Technology LLC')
   AND is_msp_internal;

UPDATE tenant
   SET name = 'Havron Technology'
 WHERE name = 'Lake Effect Technology';

ALTER TABLE radius_config ALTER COLUMN nas_identifier SET DEFAULT 'havron-helm';
