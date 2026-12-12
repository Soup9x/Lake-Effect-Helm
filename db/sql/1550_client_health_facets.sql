-- =============================================================================
-- 1550 — client health counts more than expirations.
--
-- v_client_health (0370) was red/amber/green from tracked expirations only.
-- It now also counts two things Helm already syncs for each client:
--
--   * Unresolved SentinelOne threats (sentinelone_threat, 1360, which only
--     ever holds unresolved / in-progress threats). Any one makes the client
--     red: an active threat is a fire, like an expired certificate.
--   * Devices that stopped checking in: a SentinelOne or Action1 agent that
--     has not been heard from for helm.device_stale_after_days() days, or that
--     the console retired (1500). Any one makes the client amber. A device a
--     person dismissed with "ignore until it checks in again" does not count,
--     using the same dismissal key as Global → Device check-ins, so the badge
--     and that list always agree.
--
-- Expirations still decide red/amber exactly as before, through
-- helm.expiration_severity(); the new facets can only make a client worse,
-- never better.
--
-- The leading columns are unchanged (CREATE OR REPLACE VIEW only allows new
-- columns at the end). threat_count and quiet_device_count are new. reasons
-- still holds at most three labels, threats first ("Trojan.X on PC-01"), then
-- expirations by date, then quiet devices (the device's name). The badge's
-- counts ("1 unresolved threat, 1 device not checking in") say which is which.
--
-- security_invoker stays, so each facet is scoped by its own table's RLS: a
-- client administrator who cannot see SentinelOne threats gets health from
-- what they can see.
-- =============================================================================

CREATE OR REPLACE VIEW v_client_health
  WITH (security_invoker = true, security_barrier = true) AS
WITH exp AS (
  SELECT
    e.organization_id,
    count(*) FILTER (WHERE e.severity = 'expired')::int  AS expired_count,
    count(*) FILTER (WHERE e.severity = 'critical')::int AS critical_count,
    count(*) FILTER (WHERE e.severity = 'warning')::int  AS warning_count,
    min(e.expires_at) FILTER (
      WHERE e.severity IN ('expired', 'critical', 'warning')
    )                                                    AS soonest_at,
    array_agg(e.label ORDER BY e.expires_at)
      FILTER (WHERE e.severity IN ('expired', 'critical', 'warning')) AS labels
  FROM v_expiration_dashboard e
  GROUP BY e.organization_id
),
threat AS (
  SELECT
    t.organization_id,
    count(*)::int AS threat_count,
    array_agg(
      coalesce(nullif(t.threat_name, ''), 'Unnamed threat')
        || coalesce(' on ' || nullif(t.computer_name, ''), '')
      ORDER BY t.identified_at DESC NULLS LAST
    ) AS labels
  FROM sentinelone_threat t
  WHERE t.organization_id IS NOT NULL
  GROUP BY t.organization_id
),
agent AS (
  -- One row per device: is any of its agents quiet, and when was it last
  -- heard from at all (the dismissal key is built from that).
  SELECT
    c.organization_id,
    c.node_id,
    bool_or(c.retired_at IS NOT NULL
            OR c.last_seen_at < now() - make_interval(days => helm.device_stale_after_days()))
      AS any_quiet,
    max(c.last_seen_at) AS newest
  FROM device_agent_checkin c
  GROUP BY c.organization_id, c.node_id
),
quiet AS (
  SELECT
    a.organization_id,
    count(*)::int AS quiet_device_count,
    array_agg(n.name ORDER BY a.newest NULLS FIRST, n.name) AS labels
  FROM agent a
  JOIN asset_node n ON n.id = a.node_id
  WHERE a.any_quiet
    AND NOT EXISTS (
      SELECT 1 FROM device_check_dismissal x
      WHERE x.node_id = a.node_id
        AND x.key = 'stale:' || coalesce(
          to_char(a.newest AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'never'))
  GROUP BY a.organization_id
)
SELECT
  o.id                AS organization_id,
  o.tenant_id,
  o.name              AS organization_name,
  CASE
    WHEN coalesce(t.threat_count, 0) > 0
      OR coalesce(x.expired_count, 0) + coalesce(x.critical_count, 0) > 0 THEN 'red'
    WHEN coalesce(x.warning_count, 0) > 0
      OR coalesce(q.quiet_device_count, 0) > 0                           THEN 'amber'
    ELSE 'green'
  END                 AS health,
  coalesce(x.expired_count, 0)  AS expired_count,
  coalesce(x.critical_count, 0) AS critical_count,
  coalesce(x.warning_count, 0)  AS warning_count,
  x.soonest_at,
  -- What to say on hover, without a second round trip per row. NULL when
  -- there is nothing, as before.
  nullif(
    (coalesce(t.labels, '{}') || coalesce(x.labels, '{}') || coalesce(q.labels, '{}'))[1:3],
    '{}'
  )                   AS reasons,
  coalesce(t.threat_count, 0)       AS threat_count,
  coalesce(q.quiet_device_count, 0) AS quiet_device_count
FROM organization o
LEFT JOIN exp    x ON x.organization_id = o.id
LEFT JOIN threat t ON t.organization_id = o.id
LEFT JOIN quiet  q ON q.organization_id = o.id
WHERE o.deleted_at IS NULL;

COMMENT ON VIEW v_client_health IS
  'Red/amber/green per client (1550): red for an expired/critical expiration '
  '(helm.expiration_severity) or an unresolved SentinelOne threat; amber for a '
  'warning expiration or a device not checking in (helm.device_stale_after_days).';

GRANT SELECT ON v_client_health TO helm_app, helm_auditor;

-- The auditor already reads v_client_health and every table under it; the
-- check-in threshold is the one new thing it needs to evaluate the view.
GRANT EXECUTE ON FUNCTION helm.device_stale_after_days() TO helm_auditor;
