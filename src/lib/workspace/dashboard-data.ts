/**
 * What the integration-era widgets read (1230).
 *
 * Every query here runs under the caller's RLS, so a client-side user sees
 * their own organisation's devices and expirations and no integrations at all
 * (integration_connection is tenant-wide only), from the same SQL a super admin
 * runs. Nothing here is fetched unless the widget asking for it is on the
 * layout; the dashboard page decides that.
 */
import type { HelmTx } from '@/lib/db/client';

// ---------------------------------------------------------------------------
// Integration health
// ---------------------------------------------------------------------------

export type IntegrationState = 'healthy' | 'failing' | 'partial' | 'stale' | 'paused' | 'waiting';

export interface IntegrationHealthRow {
  id: string;
  provider: string;
  name: string;
  /** The client a per-client connection belongs to (Proxmox, M365); null when tenant-wide. */
  organizationId: string | null;
  organizationName: string | null;
  state: IntegrationState;
  lastSyncAt: string | null;
  lastSuccessAt: string | null;
  consecutiveFailures: number;
  /** The last failure, or the warning a partial run left. */
  message: string | null;
}

const PROVIDER_LABELS: Record<string, string> = {
  ninja_one: 'NinjaOne',
  action1: 'Action1',
  sentinelone: 'SentinelOne',
  microsoft_graph: 'Microsoft 365',
  proxmox: 'Proxmox',
  netbox: 'NetBox',
};

export function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider.replace(/_/g, ' ');
}

/**
 * The state of one connection, worst first.
 *
 * STALE is the one that matters most and is easiest to miss: nothing is red,
 * the last run succeeded, and it succeeded a week ago because the worker
 * stopped picking it up. Three missed intervals is the same threshold the
 * UniFi widget uses (src/lib/ui/sync-health.ts).
 */
export function integrationState(row: {
  syncEnabled: boolean;
  intervalMinutes: number;
  lastSyncAt: Date | null;
  lastSuccessAt: Date | null;
  consecutiveFailures: number;
  lastRunStatus: string | null;
}, now = Date.now()): IntegrationState {
  if (!row.syncEnabled) return 'paused';
  if (row.consecutiveFailures > 0) return 'failing';
  if (!row.lastSyncAt) return 'waiting';
  if (row.lastRunStatus === 'partial') return 'partial';
  const since = row.lastSuccessAt ?? row.lastSyncAt;
  if (now - since.getTime() > row.intervalMinutes * 3 * 60_000) return 'stale';
  return 'healthy';
}

const STATE_ORDER: Record<IntegrationState, number> = {
  failing: 0, stale: 1, partial: 2, waiting: 3, paused: 4, healthy: 5,
};

export async function listIntegrationHealth(tx: HelmTx): Promise<IntegrationHealthRow[]> {
  const rows = await tx<{
    id: string; provider: string; display_name: string;
    organization_id: string | null; organization_name: string | null;
    sync_enabled: boolean; sync_interval_minutes: number;
    last_sync_at: Date | null; last_success_at: Date | null;
    consecutive_failures: number; last_error: string | null;
    last_run_status: string | null; last_run_error: string | null;
  }[]>`
    SELECT c.id, c.provider::text AS provider, c.display_name,
           c.organization_id, o.name AS organization_name,
           c.sync_enabled, c.sync_interval_minutes, c.last_sync_at, c.last_success_at,
           c.consecutive_failures, c.last_error,
           r.status AS last_run_status, r.error_summary AS last_run_error
    FROM integration_connection c
    LEFT JOIN organization o ON o.id = c.organization_id
    LEFT JOIN LATERAL (
      SELECT status::text AS status, error_summary
      FROM integration_sync_run
      WHERE connection_id = c.id AND finished_at IS NOT NULL
      ORDER BY coalesce(started_at, requested_at) DESC NULLS LAST
      LIMIT 1
    ) r ON true
    WHERE c.disabled_at IS NULL
    ORDER BY c.provider, o.name NULLS FIRST, c.display_name
  `;

  const now = Date.now();
  return rows
    .map((r) => {
      const state = integrationState({
        syncEnabled: r.sync_enabled,
        intervalMinutes: r.sync_interval_minutes,
        lastSyncAt: r.last_sync_at,
        lastSuccessAt: r.last_success_at,
        consecutiveFailures: r.consecutive_failures,
        lastRunStatus: r.last_run_status,
      }, now);
      return {
        id: r.id,
        provider: r.provider,
        name: r.display_name,
        organizationId: r.organization_id,
        organizationName: r.organization_name,
        state,
        lastSyncAt: r.last_sync_at?.toISOString() ?? null,
        lastSuccessAt: r.last_success_at?.toISOString() ?? null,
        consecutiveFailures: r.consecutive_failures,
        message: state === 'failing' ? r.last_error ?? r.last_run_error
          : state === 'partial' ? r.last_run_error
          : null,
      };
    })
    .sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state]);
}

// ---------------------------------------------------------------------------
// Devices needing attention
// ---------------------------------------------------------------------------

export interface DeviceAttentionRow {
  nodeId: string;
  name: string;
  organizationId: string;
  organizationName: string;
  /** Short phrases, worst first: "Offline", "3 critical patches", … */
  issues: string[];
  /** Whether any issue is the serious kind (offline, critical patches, antivirus). */
  serious: boolean;
  sources: string[];
}

/**
 * Devices whose synced profile says something is wrong.
 *
 * The rules, per source, are what the device cards already flag:
 *
 *   NinjaOne   offline · critical patches pending · needs a reboot ·
 *              a volume under 10% free · antivirus off or out of date
 *   Action1    agent not connected · not seen for the check-in threshold
 *              (1500, default 14 days) · critical updates missing · needs a reboot ·
 *              vulnerability status ERROR
 *   SentinelOne active threats or infected · isolated from the network ·
 *              not active for the check-in threshold · decommissioned ·
 *              agent health problem (operational
 *              state other than enabled) · reboot needed to finish a fix
 *
 * The antivirus test matches NinjaOne's wording loosely ("OFF", "DISABLED",
 * "OUT_OF_DATE") because the field values were read from the API reference,
 * not from a real tenant; see the NinjaOne runbook. A device linked to both
 * tools appears once, with both sets of issues.
 *
 * Filtered in SQL so a tenant with two thousand healthy devices does not ship
 * two thousand profiles to the page to find the eleven that matter.
 */
export async function listDevicesNeedingAttention(
  tx: HelmTx,
  limit = 25,
): Promise<{ rows: DeviceAttentionRow[]; total: number }> {
  const rows = await tx<{
    node_id: string; name: string; organization_id: string; organization_name: string;
    issues: string[]; serious: boolean; sources: string[]; total: number;
  }[]>`
    WITH flagged AS (
      SELECT ei.node_id, ei.external_type,
             array_remove(ARRAY[
               CASE WHEN ei.external_type = 'ninja_device'
                         AND (p ->> 'offline') = 'true' THEN 'Offline' END,
               -- Each agent's own last check-in against the threshold set
               -- under Integrations → Device check-ins (1500). Action1 rows
               -- written before 1500 have no lastSeenAt: fall back to ERROR.
               CASE WHEN ei.external_type = 'action1_device'
                         AND coalesce(helm.agent_last_seen(ei.external_type, p) < now() - make_interval(days => st.days),
                                      (p ->> 'onlineStatus') = 'ERROR')
                    THEN 'Not seen in ' || st.days || '+ days' END,
               CASE WHEN p ? 'retiredAt' THEN CASE ei.external_type
                      WHEN 'sentinelone_agent' THEN 'Decommissioned in SentinelOne'
                      ELSE 'Removed from Action1' END END,
               CASE WHEN ei.external_type = 'action1_device'
                         AND p ? 'agentStatus' AND (p ->> 'agentStatus') !~* '^connected$'
                    THEN 'Agent ' || lower(p ->> 'agentStatus') END,
               CASE WHEN ei.external_type = 'sentinelone_agent'
                         AND (coalesce((p ->> 'activeThreats')::int, 0) > 0 OR (p ->> 'infected') = 'true')
                    THEN CASE WHEN coalesce((p ->> 'activeThreats')::int, 0) > 0
                              THEN (p ->> 'activeThreats') || ' active threat'
                                   || CASE WHEN (p ->> 'activeThreats')::int = 1 THEN '' ELSE 's' END
                              ELSE 'Infected' END END,
               CASE WHEN ei.external_type = 'sentinelone_agent'
                         AND (p ->> 'networkStatus') = 'disconnected' THEN 'Isolated from the network' END,
               CASE WHEN ei.external_type = 'sentinelone_agent'
                         AND (p ->> 'lastActiveAt') IS NOT NULL
                         AND helm.agent_last_seen(ei.external_type, p) < now() - make_interval(days => st.days)
                    THEN 'Not seen in ' || st.days || '+ days' END,
               CASE WHEN ei.external_type = 'sentinelone_agent' AND p ? 'operationalState'
                    THEN 'Agent ' || replace(p ->> 'operationalState', '_', ' ') END,
               CASE WHEN ei.external_type = 'sentinelone_agent'
                         AND (p ->> 'rebootRequired') = 'true' THEN 'Needs a reboot' END,
               CASE WHEN coalesce((p -> 'pendingPatches' ->> 'critical')::int, 0) > 0
                    THEN (p -> 'pendingPatches' ->> 'critical') || ' critical patch'
                         || CASE WHEN (p -> 'pendingPatches' ->> 'critical')::int = 1 THEN '' ELSE 'es' END END,
               CASE WHEN coalesce((p -> 'missingUpdates' ->> 'critical')::int, 0) > 0
                    THEN (p -> 'missingUpdates' ->> 'critical') || ' critical update'
                         || CASE WHEN (p -> 'missingUpdates' ->> 'critical')::int = 1 THEN '' ELSE 's' END END,
               CASE WHEN EXISTS (
                      SELECT 1 FROM jsonb_array_elements(
                        CASE WHEN jsonb_typeof(p -> 'antivirus') = 'array' THEN p -> 'antivirus' ELSE '[]' END) av
                      WHERE (av ->> 'state') ~* '(off|disabled|expired|snoozed)'
                         OR (av ->> 'definitions') ~* 'out')
                    THEN 'Antivirus problem' END,
               CASE WHEN (p ->> 'vulnerabilityStatus') = 'ERROR' THEN 'Vulnerabilities' END,
               CASE WHEN EXISTS (
                      SELECT 1 FROM jsonb_array_elements(
                        CASE WHEN jsonb_typeof(p -> 'volumes') = 'array' THEN p -> 'volumes' ELSE '[]' END) v
                      WHERE jsonb_typeof(v -> 'capacityGb') = 'number'
                        AND jsonb_typeof(v -> 'freeGb') = 'number'
                        AND (v ->> 'capacityGb')::numeric > 0
                        AND (v ->> 'freeGb')::numeric / (v ->> 'capacityGb')::numeric < 0.1)
                    THEN 'Disk under 10% free' END,
               CASE WHEN (p ->> 'needsReboot') = 'true' THEN 'Needs a reboot' END
             ], NULL) AS issues
      FROM external_identity ei
      CROSS JOIN LATERAL (SELECT ei.profile AS p) prof
      CROSS JOIN (SELECT helm.device_stale_after_days() AS days) st
      WHERE ei.external_type IN ('ninja_device', 'action1_device', 'sentinelone_agent')
        AND jsonb_typeof(ei.profile) = 'object'
    ),
    -- One pass over the flagged agents, one row per issue. This used to
    -- collect each device's issues with a subquery over the whole of
    -- "flagged" per device, which grows with the square of the agent count:
    -- 0.75 s for 3,000 devices with two agents each, most of a dashboard load.
    -- An agent with no issues unnests to no rows, so it adds no source either.
    per_node AS (
      SELECT f.node_id,
             array_agg(DISTINCT CASE f.external_type
               WHEN 'ninja_device' THEN 'NinjaOne'
               WHEN 'sentinelone_agent' THEN 'SentinelOne' ELSE 'Action1' END) AS sources,
             array_agg(DISTINCT i) AS issues
      FROM flagged f
      CROSS JOIN LATERAL unnest(f.issues) i
      GROUP BY f.node_id
    )
    SELECT n.id AS node_id, n.name, o.id AS organization_id, o.name AS organization_name,
           pn.issues, pn.sources,
           EXISTS (SELECT 1 FROM unnest(pn.issues) i
                   WHERE i ~ '^(Offline|Not seen|Agent|Antivirus|Infected|Isolated|Decommissioned|Removed)' OR i ~ 'critical|threat') AS serious,
           count(*) OVER ()::int AS total
    FROM per_node pn
    JOIN asset_node n ON n.id = pn.node_id AND n.archived_at IS NULL
    JOIN organization o ON o.id = n.organization_id AND o.deleted_at IS NULL
    ORDER BY 7 DESC, cardinality(pn.issues) DESC, o.name, n.name
    LIMIT ${limit}
  `;

  // Worst first within a device, so the line reads in order of urgency.
  const rank = (issue: string) =>
    /threat|^Infected|^Isolated/.test(issue) ? 0
      : /^(Offline|Not seen|Agent|Decommissioned|Removed)/.test(issue) ? 0
      : /critical/.test(issue) ? 1
      : /^Antivirus|^Vulnerab/.test(issue) ? 2
      : /^Disk/.test(issue) ? 3
      : 4;

  return {
    total: rows[0]?.total ?? 0,
    rows: rows.map((r) => ({
      nodeId: r.node_id,
      name: r.name,
      organizationId: r.organization_id,
      organizationName: r.organization_name,
      issues: [...r.issues].sort((a, b) => rank(a) - rank(b)),
      serious: r.serious,
      sources: r.sources,
    })),
  };
}

// ---------------------------------------------------------------------------
// One kind of expiration
// ---------------------------------------------------------------------------

export interface ExpiringRow {
  id: string;
  nodeId: string | null;
  label: string;
  organizationId: string;
  organizationName: string;
  expiresAt: Date;
  daysRemaining: number;
  severity: string;
  autoRenew: boolean;
}

/**
 * Expirations of one kind within `days`, including ones already past (they are
 * still the most urgent thing on the list until somebody acknowledges them).
 */
export async function listExpiring(
  tx: HelmTx,
  kind: 'domain_registration' | 'device_warranty',
  days = 90,
  limit = 10,
): Promise<{ rows: ExpiringRow[]; total: number }> {
  const rows = await tx<{
    id: string; node_id: string | null; label: string; organization_id: string;
    organization_name: string; expires_at: Date; days_remaining: number;
    severity: string; auto_renew: boolean; total: number;
  }[]>`
    SELECT id, node_id, label, organization_id, organization_name, expires_at,
           days_remaining, severity::text AS severity, coalesce(auto_renew, false) AS auto_renew,
           count(*) OVER ()::int AS total
    FROM v_expiration_dashboard
    WHERE kind = ${kind}::expiration_kind AND days_remaining <= ${days}
    ORDER BY expires_at
    LIMIT ${limit}
  `;
  return {
    total: rows[0]?.total ?? 0,
    rows: rows.map((r) => ({
      id: r.id,
      nodeId: r.node_id,
      label: r.label,
      organizationId: r.organization_id,
      organizationName: r.organization_name,
      expiresAt: r.expires_at,
      daysRemaining: r.days_remaining,
      severity: r.severity,
      autoRenew: r.auto_renew,
    })),
  };
}

// ---------------------------------------------------------------------------
// SentinelOne threat overview (1360)
// ---------------------------------------------------------------------------

export interface SentinelOneTotals {
  agents: number;
  /** Unresolved threats Helm holds (1360's list). */
  threats: number;
  /** Agents SentinelOne calls infected, or with active threats. */
  infected: number;
  /** Network-isolated by SentinelOne (networkStatus disconnected). */
  isolated: number;
  /** Not active for 7+ days. */
  offline: number;
  /** Agent disabled or in an error state, pending uninstall, needs a reboot or a user action. */
  unhealthy: number;
}

export interface SentinelOneClientRow extends SentinelOneTotals {
  organizationId: string;
  organizationName: string;
}

export interface SentinelOneThreatRow {
  id: string;
  name: string;
  classification: string | null;
  confidenceLevel: string | null;
  mitigationStatus: string | null;
  incidentStatus: string | null;
  identifiedAt: string | null;
  computerName: string | null;
  /** The documented device, when the agent is one. */
  nodeId: string | null;
  organizationId: string;
  organizationName: string;
  /** For "Open in SentinelOne"; null when the connection isn't visible. */
  consoleUrl: string | null;
}

export interface SentinelOneDeviceRow {
  nodeId: string;
  name: string;
  organizationId: string;
  organizationName: string;
  issues: string[];
  agentId: string | null;
}

export interface SentinelOneOverview {
  /** The connection, when this person may see it (tenant-wide roles only). */
  connection: {
    baseUrl: string;
    syncEnabled: boolean;
    lastSuccessAt: string | null;
    mappedSites: number;
  } | null;
  totals: SentinelOneTotals;
  clients: SentinelOneClientRow[];
  threats: SentinelOneThreatRow[];
  threatTotal: number;
  devices: SentinelOneDeviceRow[];
  deviceTotal: number;
}

const ZERO: SentinelOneTotals = { agents: 0, threats: 0, infected: 0, isolated: 0, offline: 0, unhealthy: 0 };

/**
 * Everything the SentinelOne widget shows, under the caller's RLS: a client-side
 * user gets their own organisation's agents and threats, and no connection.
 *
 * The agent rules read 1340's profile. "Offline" is seven days without
 * checking in rather than "not connected right now", which every laptop that
 * is shut overnight would be.
 */
export async function getSentinelOneOverview(
  tx: HelmTx,
  limits: { threats?: number; devices?: number } = {},
): Promise<SentinelOneOverview> {
  const [connection] = await tx<{
    base_url: string; sync_enabled: boolean; last_success_at: Date | null; mapped_sites: number;
  }[]>`
    SELECT c.base_url, c.sync_enabled, c.last_success_at,
           (SELECT count(*) FROM sentinelone_site s
             WHERE s.connection_id = c.id AND s.organization_id IS NOT NULL)::int AS mapped_sites
    FROM integration_connection c
    WHERE c.provider = 'sentinelone' AND c.disabled_at IS NULL
    ORDER BY c.created_at
    LIMIT 1
  `;

  const perClient = await tx<{
    organization_id: string; organization_name: string;
    agents: number; threats: number; infected: number; isolated: number; offline: number; unhealthy: number;
  }[]>`
    WITH agent AS (
      SELECT n.organization_id,
             (coalesce((p ->> 'activeThreats')::int, 0) > 0 OR (p ->> 'infected') = 'true') AS infected,
             (p ->> 'networkStatus') = 'disconnected' AS isolated,
             ((p ->> 'lastActiveAt') IS NOT NULL
               AND (p ->> 'lastActiveAt')::timestamptz < now() - interval '7 days') AS offline,
             (p ? 'operationalState' OR (p ->> 'pendingUninstall') = 'true'
               OR (p ->> 'rebootRequired') = 'true'
               OR jsonb_array_length(CASE WHEN jsonb_typeof(p -> 'userActionsNeeded') = 'array'
                                          THEN p -> 'userActionsNeeded' ELSE '[]' END) > 0) AS unhealthy
      FROM external_identity ei
      CROSS JOIN LATERAL (SELECT ei.profile AS p) prof
      JOIN asset_node n ON n.id = ei.node_id AND n.archived_at IS NULL
      WHERE ei.external_type = 'sentinelone_agent' AND jsonb_typeof(ei.profile) = 'object'
    ),
    agents AS (
      SELECT organization_id,
             count(*)::int AS agents,
             count(*) FILTER (WHERE infected)::int AS infected,
             count(*) FILTER (WHERE isolated)::int AS isolated,
             count(*) FILTER (WHERE offline)::int AS offline,
             count(*) FILTER (WHERE unhealthy)::int AS unhealthy
      FROM agent GROUP BY organization_id
    ),
    threats AS (
      SELECT organization_id, count(*)::int AS threats FROM sentinelone_threat GROUP BY organization_id
    )
    SELECT o.id AS organization_id, o.name AS organization_name,
           coalesce(a.agents, 0) AS agents, coalesce(t.threats, 0) AS threats,
           coalesce(a.infected, 0) AS infected, coalesce(a.isolated, 0) AS isolated,
           coalesce(a.offline, 0) AS offline, coalesce(a.unhealthy, 0) AS unhealthy
    FROM organization o
    LEFT JOIN agents a ON a.organization_id = o.id
    LEFT JOIN threats t ON t.organization_id = o.id
    WHERE o.deleted_at IS NULL AND (a.organization_id IS NOT NULL OR t.organization_id IS NOT NULL)
    ORDER BY coalesce(t.threats, 0) + coalesce(a.infected, 0) DESC,
             coalesce(a.isolated, 0) DESC,
             coalesce(a.unhealthy, 0) + coalesce(a.offline, 0) DESC,
             o.name
  `;

  const threatRows = await tx<{
    id: string; threat_name: string; classification: string | null; confidence_level: string | null;
    mitigation_status: string | null; incident_status: string | null; identified_at: Date | null;
    computer_name: string | null; node_id: string | null; organization_id: string;
    organization_name: string; base_url: string | null; total: number;
  }[]>`
    SELECT t.s1_threat_id AS id, t.threat_name, t.classification, t.confidence_level,
           t.mitigation_status, t.incident_status, t.identified_at, t.computer_name,
           n.id AS node_id, o.id AS organization_id, o.name AS organization_name,
           c.base_url, count(*) OVER ()::int AS total
    FROM sentinelone_threat t
    JOIN organization o ON o.id = t.organization_id AND o.deleted_at IS NULL
    LEFT JOIN integration_connection c ON c.id = t.connection_id
    LEFT JOIN external_identity ei
      ON ei.connection_id = t.connection_id AND ei.external_type = 'sentinelone_agent'
     AND ei.external_id = t.s1_agent_id
    LEFT JOIN asset_node n ON n.id = ei.node_id AND n.archived_at IS NULL
    ORDER BY (t.mitigation_status IS DISTINCT FROM 'mitigated'
              AND t.mitigation_status IS DISTINCT FROM 'marked_as_benign') DESC,
             (t.confidence_level = 'malicious') DESC,
             t.identified_at DESC NULLS LAST
    LIMIT ${limits.threats ?? 8}
  `;

  const deviceRows = await tx<{
    node_id: string; name: string; organization_id: string; organization_name: string;
    issues: string[]; agent_id: string | null; total: number;
  }[]>`
    WITH flagged AS (
      SELECT n.id AS node_id, n.name, o.id AS organization_id, o.name AS organization_name,
             p ->> 'agentId' AS agent_id,
             array_remove(ARRAY[
               CASE WHEN coalesce((p ->> 'activeThreats')::int, 0) > 0
                    THEN (p ->> 'activeThreats') || ' active threat'
                         || CASE WHEN (p ->> 'activeThreats')::int = 1 THEN '' ELSE 's' END
                    WHEN (p ->> 'infected') = 'true' THEN 'Infected' END,
               CASE WHEN (p ->> 'networkStatus') = 'disconnected' THEN 'Isolated' END,
               CASE WHEN p ? 'operationalState'
                    THEN 'Agent ' || replace(p ->> 'operationalState', '_', ' ') END,
               CASE WHEN (p ->> 'pendingUninstall') = 'true' THEN 'Pending uninstall' END,
               CASE WHEN (p ->> 'rebootRequired') = 'true' THEN 'Needs a reboot' END,
               CASE WHEN jsonb_array_length(CASE WHEN jsonb_typeof(p -> 'userActionsNeeded') = 'array'
                                                 THEN p -> 'userActionsNeeded' ELSE '[]' END) > 0
                    THEN 'User action needed' END,
               CASE WHEN (p ->> 'lastActiveAt') IS NOT NULL
                         AND (p ->> 'lastActiveAt')::timestamptz < now() - interval '7 days'
                    THEN 'Offline since ' || to_char((p ->> 'lastActiveAt')::timestamptz, 'DD Mon') END
             ], NULL) AS issues,
             (coalesce((p ->> 'activeThreats')::int, 0) > 0 OR (p ->> 'infected') = 'true') AS infected,
             (p ->> 'networkStatus') = 'disconnected' AS isolated
      FROM external_identity ei
      CROSS JOIN LATERAL (SELECT ei.profile AS p) prof
      JOIN asset_node n ON n.id = ei.node_id AND n.archived_at IS NULL
      JOIN organization o ON o.id = n.organization_id AND o.deleted_at IS NULL
      WHERE ei.external_type = 'sentinelone_agent' AND jsonb_typeof(ei.profile) = 'object'
    )
    SELECT node_id, name, organization_id, organization_name, issues, agent_id,
           count(*) OVER ()::int AS total
    FROM flagged
    WHERE cardinality(issues) > 0
    ORDER BY infected DESC, isolated DESC, cardinality(issues) DESC, organization_name, name
    LIMIT ${limits.devices ?? 8}
  `;

  const totals = perClient.reduce<SentinelOneTotals>((sum, r) => ({
    agents: sum.agents + r.agents,
    threats: sum.threats + r.threats,
    infected: sum.infected + r.infected,
    isolated: sum.isolated + r.isolated,
    offline: sum.offline + r.offline,
    unhealthy: sum.unhealthy + r.unhealthy,
  }), { ...ZERO });

  return {
    connection: connection
      ? {
        baseUrl: connection.base_url,
        syncEnabled: connection.sync_enabled,
        lastSuccessAt: connection.last_success_at?.toISOString() ?? null,
        mappedSites: connection.mapped_sites,
      }
      : null,
    totals,
    clients: perClient.map((r) => ({
      organizationId: r.organization_id,
      organizationName: r.organization_name,
      agents: r.agents,
      threats: r.threats,
      infected: r.infected,
      isolated: r.isolated,
      offline: r.offline,
      unhealthy: r.unhealthy,
    })),
    threats: threatRows.map((r) => ({
      id: r.id,
      name: r.threat_name,
      classification: r.classification,
      confidenceLevel: r.confidence_level,
      mitigationStatus: r.mitigation_status,
      incidentStatus: r.incident_status,
      identifiedAt: r.identified_at?.toISOString() ?? null,
      computerName: r.computer_name,
      nodeId: r.node_id,
      organizationId: r.organization_id,
      organizationName: r.organization_name,
      consoleUrl: r.base_url,
    })),
    threatTotal: threatRows[0]?.total ?? 0,
    devices: deviceRows.map((r) => ({
      nodeId: r.node_id,
      name: r.name,
      organizationId: r.organization_id,
      organizationName: r.organization_name,
      issues: r.issues,
      agentId: r.agent_id,
    })),
    deviceTotal: deviceRows[0]?.total ?? 0,
  };
}
