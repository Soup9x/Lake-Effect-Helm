-- =============================================================================
-- 1620 — 'netbox', alone, for the reason 1100 and 1330 give
--
-- A new enum value cannot be used in the transaction that added it, and
-- db/migrate.ts runs each file in one transaction. 1630 uses the value in
-- function bodies and a trigger, so it gets a committed type to do that with.
-- =============================================================================

SET search_path = public, extensions;

ALTER TYPE integration_provider ADD VALUE IF NOT EXISTS 'netbox';
