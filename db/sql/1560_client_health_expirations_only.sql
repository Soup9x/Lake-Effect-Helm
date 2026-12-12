-- =============================================================================
-- 1560 — client health goes back to expirations only (hotfix for 1550).
--
-- 1550 added unresolved SentinelOne threats and quiet devices to
-- v_client_health. After it was deployed the Organizations page and the
-- Dashboard, which both read this view, stopped loading on the production
-- host. This puts the 0370 definition back so those pages work while the
-- cause is found.
--
-- threat_count and quiet_device_count stay, always 0: a view cannot drop
-- columns with CREATE OR REPLACE, and the application reads them. When the
-- facets come back they will come back through a new migration.
--
-- Same body as the SQL given to the operator by hand on 2026-12-12, so a host
-- that already ran that gets an identical view from this file.
-- =============================================================================

CREATE OR REPLACE VIEW v_client_health
  WITH (security_invoker = true, security_barrier = true) AS
SELECT
  o.id                AS organization_id,
  o.tenant_id,
  o.name              AS organization_name,
  CASE
    WHEN count(*) FILTER (WHERE e.severity IN ('expired', 'critical')) > 0 THEN 'red'
    WHEN count(*) FILTER (WHERE e.severity = 'warning') > 0               THEN 'amber'
    ELSE 'green'
  END                 AS health,
  count(*) FILTER (WHERE e.severity = 'expired')::int  AS expired_count,
  count(*) FILTER (WHERE e.severity = 'critical')::int AS critical_count,
  count(*) FILTER (WHERE e.severity = 'warning')::int  AS warning_count,
  min(e.expires_at) FILTER (
    WHERE e.severity IN ('expired', 'critical', 'warning')
  )                   AS soonest_at,
  (array_agg(e.label ORDER BY e.expires_at)
     FILTER (WHERE e.severity IN ('expired', 'critical', 'warning')))[1:3] AS reasons,
  0                   AS threat_count,
  0                   AS quiet_device_count
FROM organization o
LEFT JOIN v_expiration_dashboard e ON e.organization_id = o.id
WHERE o.deleted_at IS NULL
GROUP BY o.id, o.tenant_id, o.name;

COMMENT ON VIEW v_client_health IS
  'Red/amber/green per client from v_expiration_dashboard (0370, restored by '
  '1560). threat_count and quiet_device_count are kept for the app and are 0.';

GRANT SELECT ON v_client_health TO helm_app, helm_auditor;
