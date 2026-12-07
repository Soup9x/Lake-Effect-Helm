-- =============================================================================
-- 1450 — the network sketch: what a person said "not this one" to
--
-- A client's Networks page now suggests, from what SentinelOne (and NinjaOne
-- and Action1) report about its machines, which public IPs, LAN ranges and
-- gateways each of its sites has (src/lib/network-sketch). Suggestions are
-- worked out when the page is read and are never stored: what IS stored is
-- the answer when somebody dismisses one, so it stays dismissed.
--
-- Keys are the sketch's own: 'subnet:<cidr>', 'wan:<public ip>', and
-- 'gateway:<network id>:<gateway>' for "Keep mine" when Helm's Network entry
-- names a different gateway from the one the machines use. A key that no
-- longer appears in the sketch is harmless and is left alone.
--
-- Accepting a suggestion is an ordinary Network entry or an ordinary edit to
-- a location's public IPs, so it needs nothing here.
-- =============================================================================
SET search_path = public, extensions;

CREATE TABLE network_sketch_dismissal (
  tenant_id        uuid NOT NULL,
  organization_id  uuid NOT NULL,
  key              text NOT NULL,
  dismissed_by     uuid REFERENCES app_user(id) ON DELETE SET NULL,
  dismissed_at     timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (organization_id, key),
  CONSTRAINT network_sketch_dismissal_org_fk FOREIGN KEY (organization_id, tenant_id)
    REFERENCES organization (id, tenant_id) ON DELETE CASCADE,
  CONSTRAINT network_sketch_dismissal_key_ck CHECK (
    length(key) BETWEEN 5 AND 120 AND key ~ '^(subnet|wan|gateway):'
  )
);

-- Organisation-scoped; anybody who may edit the client's records may
-- dismiss a suggestion about it (rank 40, as Network entries).
SELECT helm.apply_tenant_rls('network_sketch_dismissal', true, 40, NULL);
GRANT SELECT, INSERT, UPDATE, DELETE ON network_sketch_dismissal TO helm_app;
GRANT SELECT ON network_sketch_dismissal TO helm_auditor;

COMMENT ON TABLE network_sketch_dismissal IS
  'Network sketch suggestions a person dismissed, per client (1450). The '
  'suggestions themselves are computed on read and never stored.';
