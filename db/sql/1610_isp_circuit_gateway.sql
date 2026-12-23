-- =============================================================================
-- 1610 — an ISP circuit's gateway and subnet mask.
--
-- The provider hands over a static block, a gateway and a mask, and only the
-- block had a column (0060), so the other two were being typed into Notes.
--
-- Neither is checked against static_ip_block, deliberately: a provider that
-- ROUTES a block to the client puts the gateway and mask on a separate link
-- network, so a gateway outside the block is ordinary, not a mistake.
-- =============================================================================

ALTER TABLE isp_circuit
  ADD COLUMN gateway     inet,
  ADD COLUMN subnet_mask inet;

-- A dotted IPv4 mask: ones, then zeros. Inverted that is 2^n - 1, the only
-- numbers with no bit in common with their successor. 255.0.255.0 is refused.
ALTER TABLE isp_circuit
  ADD CONSTRAINT circuit_gateway_is_host CHECK (
    gateway IS NULL OR masklen(gateway) = CASE family(gateway) WHEN 4 THEN 32 ELSE 128 END
  ),
  ADD CONSTRAINT circuit_subnet_mask_valid CHECK (
    subnet_mask IS NULL OR (
      family(subnet_mask) = 4 AND masklen(subnet_mask) = 32
      AND (((~subnet_mask) - '0.0.0.0'::inet) & (((~subnet_mask) - '0.0.0.0'::inet) + 1)) = 0
    )
  );

COMMENT ON COLUMN isp_circuit.gateway IS
  'The provider''s gateway. May sit outside static_ip_block when the block is routed.';
COMMENT ON COLUMN isp_circuit.subnet_mask IS
  'Dotted IPv4 mask as the provider gives it, e.g. 255.255.255.248.';
