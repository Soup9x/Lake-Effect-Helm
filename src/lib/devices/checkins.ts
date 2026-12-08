/**
 * Device check-ins (1500): agents that went quiet, agents a device replaced,
 * likely duplicate devices, and devices that look like they are somewhere
 * other than where they are filed.
 *
 * Worked out when a page is read, from what the syncs already keep:
 *
 *   NOT CHECKING IN   each live agent's OWN last check-in (SentinelOne
 *                     lastActiveAt, Action1 lastSeenAt) against the threshold
 *                     an administrator sets (default 14 days), or the console
 *                     saying the agent was decommissioned or removed. A device
 *                     whose SentinelOne agent died while Action1 still hears
 *                     from it is flagged too: that is the agent problem worth
 *                     finding. Only syncs that are switched on count.
 *   LIKELY DUPLICATE  two live devices of one client with the same serial
 *                     number, or the same hostname.
 *   OTHER LOCATION    the public IP its agents report belongs to another of
 *                     the client's locations (site.public_ips).
 *   UNKNOWN ADDRESS   it is filed under a location with public IPs listed,
 *                     and reports one that no location has. Often an office
 *                     that changed internet provider. Not for laptops.
 *   OTHER CLIENT      its SentinelOne site now maps to another client.
 *
 * NOTHING HERE WRITES. A person moves, merges, adds the IP, or dismisses;
 * the routes do that. A device never moves on its own.
 *
 * external_identity reads only for tenant-wide people (RLS), so a client's
 * own staff see no agent rows and therefore no hints. Nothing to hide here.
 */
import type { HelmTx } from '../db/client';

export const DEFAULT_STALE_DAYS = 14;

/** Serial numbers that are not one (as NinjaOne's PLACEHOLDER_SERIAL), for SQL. */
const PLACEHOLDER_SERIAL_SQL =
  '^(0+|none|n/?a|default string|to be filled by o\\.?e\\.?m\\.?|system serial number|chassis serial number|123456789|not specified|invalid)$';

export interface CheckinSetting {
  staleAfterDays: number;
  notify: boolean;
  configured: boolean;
}

export async function readCheckinSetting(tx: HelmTx): Promise<CheckinSetting> {
  const [row] = await tx<{ stale_after_days: number; notify: boolean }[]>`
    SELECT stale_after_days, notify FROM device_checkin_setting
    WHERE tenant_id = helm.current_tenant_id()
  `;
  return row
    ? { staleAfterDays: row.stale_after_days, notify: row.notify, configured: true }
    : { staleAfterDays: DEFAULT_STALE_DAYS, notify: false, configured: false };
}

export type AgentProvider = 'sentinelone' | 'action1';

export const PROVIDER_LABEL: Record<AgentProvider, string> = {
  sentinelone: 'SentinelOne',
  action1: 'Action1',
};

export function providerOf(externalType: string): AgentProvider {
  return externalType === 'sentinelone_agent' ? 'sentinelone' : 'action1';
}

export interface AgentCheckin {
  provider: AgentProvider;
  externalId: string;
  lastSeenAt: string | null;
  retiredAt: string | null;
  /** Past the threshold (or retired). */
  stale: boolean;
  /** Whole days since it last checked in. */
  daysQuiet: number | null;
}

export interface SupersededAgent {
  provider: AgentProvider;
  externalId: string;
  reason: 'reinstall' | 'merge';
  lastSeenAt: string | null;
  supersededAt: string;
}

export interface DuplicateHint {
  otherId: string;
  otherName: string;
  reason: 'serial' | 'hostname';
  /** The shared value, as the other device has it. */
  value: string;
  otherLastSeenAt: string | null;
  otherCreatedAt: string;
  otherAgents: number;
}

export interface LocationHint {
  kind: 'other_location' | 'unknown_ip';
  publicIp: string;
  /** Where it is filed now. */
  currentSiteId: string | null;
  currentSiteName: string | null;
  /** For other_location: where its address belongs. */
  siteId: string | null;
  siteName: string | null;
}

export interface ClientHint {
  organizationId: string;
  organizationName: string;
}

export interface DeviceChecks {
  staleAfterDays: number;
  agents: AgentCheckin[];
  superseded: SupersededAgent[];
  duplicates: DuplicateHint[];
  location: LocationHint | null;
  client: ClientHint | null;
  /** Ignoring "not checking in" until the next check-in. */
  staleDismissed: boolean;
  /** The dismissal key for "ignore until it checks in again", when stale. */
  staleKey: string | null;
}

function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function daysSince(value: Date | null, now: number): number | null {
  return value ? Math.floor((now - value.getTime()) / 86_400_000) : null;
}

/** The key "ignore until it checks in again" writes: lapses once the newest check-in moves. */
export function staleKeyFor(newest: string | null): string {
  return `stale:${newest ?? 'never'}`;
}

/** Every check about one device, for its page. */
export async function readDeviceChecks(tx: HelmTx, nodeId: string): Promise<DeviceChecks> {
  const now = Date.now();
  const [{ days } = { days: DEFAULT_STALE_DAYS }] = await tx<{ days: number }[]>`
    SELECT helm.device_stale_after_days() AS days
  `;

  const agentRows = await tx<{ external_type: string; external_id: string; last_seen_at: Date | null; retired_at: string | null }[]>`
    SELECT external_type, external_id, last_seen_at, retired_at
    FROM device_agent_checkin WHERE node_id = ${nodeId}::uuid
    ORDER BY external_type
  `;
  const agents = agentRows.map<AgentCheckin>((r) => {
    const quiet = daysSince(r.last_seen_at, now);
    return {
      provider: providerOf(r.external_type),
      externalId: r.external_id,
      lastSeenAt: iso(r.last_seen_at),
      retiredAt: r.retired_at,
      stale: r.retired_at !== null || (quiet !== null && quiet >= days),
      daysQuiet: quiet,
    };
  });

  const supersededRows = await tx<{ external_type: string; external_id: string; reason: 'reinstall' | 'merge'; last_seen_at: Date | null; superseded_at: Date }[]>`
    SELECT external_type, external_id, reason, last_seen_at, superseded_at
    FROM external_identity_superseded WHERE node_id = ${nodeId}::uuid
    ORDER BY superseded_at DESC LIMIT 20
  `;

  const newest = agents.map((a) => a.lastSeenAt).filter((v): v is string => v !== null).sort().at(-1) ?? null;
  const staleKey = agents.some((a) => a.stale) ? staleKeyFor(newest) : null;
  const dismissed = await tx<{ key: string }[]>`
    SELECT key FROM device_check_dismissal WHERE node_id = ${nodeId}::uuid
  `;
  const keys = new Set(dismissed.map((d) => d.key));

  const [duplicates, locations, clients] = await Promise.all([
    findDuplicates(tx, { nodeId }),
    findLocationHints(tx, { nodeId }),
    findClientHints(tx, { nodeId }),
  ]);

  return {
    staleAfterDays: days,
    agents,
    superseded: supersededRows.map((r) => ({
      provider: providerOf(r.external_type),
      externalId: r.external_id,
      reason: r.reason,
      lastSeenAt: iso(r.last_seen_at),
      supersededAt: r.superseded_at.toISOString(),
    })),
    duplicates: duplicates
      .map<DuplicateHint>((d) => {
        const mineIsA = d.aId === nodeId;
        return {
          otherId: mineIsA ? d.bId : d.aId,
          otherName: mineIsA ? d.bName : d.aName,
          reason: d.reason,
          value: d.value,
          otherLastSeenAt: mineIsA ? d.bLastSeenAt : d.aLastSeenAt,
          otherCreatedAt: mineIsA ? d.bCreatedAt : d.aCreatedAt,
          otherAgents: mineIsA ? d.bAgents : d.aAgents,
        };
      }),
    location: locations[0]?.hint ?? null,
    client: clients[0]?.hint ?? null,
    staleDismissed: staleKey !== null && keys.has(staleKey),
    staleKey,
  };
}

// ---------------------------------------------------------------------------
// Not checking in
// ---------------------------------------------------------------------------

export interface StaleDevice {
  nodeId: string;
  name: string;
  organizationId: string;
  organizationName: string;
  siteName: string | null;
  deviceType: string;
  agents: AgentCheckin[];
  /** The newest check-in of any of its agents. */
  newestSeenAt: string | null;
  /** Every agent is quiet (versus one dead agent on a machine others still hear). */
  allQuiet: boolean;
}

/**
 * Devices with at least one quiet or retired agent, quietest first.
 * Dismissed ("ignore until it checks in again") devices are left out.
 */
export async function listStaleDevices(
  tx: HelmTx,
  opts: { organizationId?: string | null; limit?: number } = {},
): Promise<StaleDevice[]> {
  const now = Date.now();
  const rows = await tx<{
    node_id: string; name: string; organization_id: string; organization_name: string;
    site_name: string | null; device_type: string; days: number;
    agents: { type: string; id: string; seen: string | null; retired: string | null }[];
  }[]>`
    WITH st AS (SELECT helm.device_stale_after_days() AS days),
    agents AS (
      SELECT c.node_id,
             jsonb_agg(jsonb_build_object('type', c.external_type, 'id', c.external_id,
                                          'seen', c.last_seen_at, 'retired', c.retired_at)
                       ORDER BY c.external_type) AS agents,
             bool_or(c.retired_at IS NOT NULL
                     OR c.last_seen_at < now() - make_interval(days => (SELECT days FROM st))) AS any_quiet,
             max(c.last_seen_at) AS newest
      FROM device_agent_checkin c
      ${opts.organizationId ? tx`WHERE c.organization_id = ${opts.organizationId}::uuid` : tx``}
      GROUP BY c.node_id
    )
    SELECT n.id AS node_id, n.name, o.id AS organization_id, o.name AS organization_name,
           s.name AS site_name, d.device_type::text AS device_type, (SELECT days FROM st) AS days,
           a.agents
    FROM agents a
    JOIN asset_node n ON n.id = a.node_id
    JOIN device d ON d.id = n.id
    JOIN organization o ON o.id = n.organization_id AND o.deleted_at IS NULL AND o.archived_at IS NULL
    LEFT JOIN site s ON s.id = n.site_id
    WHERE a.any_quiet
      AND NOT EXISTS (
        SELECT 1 FROM device_check_dismissal x
        WHERE x.node_id = a.node_id
          AND x.key = 'stale:' || coalesce(to_char(a.newest AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'never'))
    ORDER BY a.newest NULLS FIRST, o.name, n.name
    LIMIT ${opts.limit ?? 500}
  `;

  return rows.map((r) => {
    const agents = r.agents.map<AgentCheckin>((a) => {
      const seen = a.seen ? new Date(a.seen) : null;
      const quiet = daysSince(seen, now);
      return {
        provider: providerOf(a.type),
        externalId: a.id,
        lastSeenAt: iso(seen),
        retiredAt: a.retired,
        stale: a.retired !== null || (quiet !== null && quiet >= r.days),
        daysQuiet: quiet,
      };
    });
    const newest = agents.map((a) => a.lastSeenAt).filter((v): v is string => v !== null).sort().at(-1) ?? null;
    return {
      nodeId: r.node_id,
      name: r.name,
      organizationId: r.organization_id,
      organizationName: r.organization_name,
      siteName: r.site_name,
      deviceType: r.device_type,
      agents,
      newestSeenAt: newest,
      allQuiet: agents.every((a) => a.stale),
    };
  });
}

/** One line per device for a list's "Check-in" column: null when it has no agents. */
export async function checkinCells(
  tx: HelmTx,
  organizationId: string,
): Promise<Map<string, string>> {
  const now = Date.now();
  const rows = await tx<{ node_id: string; days: number; newest: Date | null; retired: boolean; quiet: boolean }[]>`
    WITH st AS (SELECT helm.device_stale_after_days() AS days)
    SELECT c.node_id, (SELECT days FROM st) AS days, max(c.last_seen_at) AS newest,
           bool_and(c.retired_at IS NOT NULL) AS retired,
           bool_or(c.retired_at IS NOT NULL
                   OR c.last_seen_at < now() - make_interval(days => (SELECT days FROM st))) AS quiet
    FROM device_agent_checkin c
    WHERE c.organization_id = ${organizationId}::uuid
    GROUP BY c.node_id
  `;
  const out = new Map<string, string>();
  for (const r of rows) {
    const quiet = daysSince(r.newest, now);
    if (r.retired) out.set(r.node_id, 'Decommissioned');
    else if (quiet !== null && quiet >= r.days) out.set(r.node_id, `Not seen in ${quiet} days`);
    else if (r.quiet) out.set(r.node_id, 'An agent is not checking in');
    else if (quiet === null) out.set(r.node_id, 'Not reported');
    else out.set(r.node_id, quiet === 0 ? 'Today' : quiet === 1 ? 'Yesterday' : `${quiet} days ago`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Likely duplicates
// ---------------------------------------------------------------------------

export interface DuplicatePair {
  organizationId: string;
  organizationName: string;
  aId: string; aName: string; aLastSeenAt: string | null; aCreatedAt: string; aAgents: number;
  bId: string; bName: string; bLastSeenAt: string | null; bCreatedAt: string; bAgents: number;
  reason: 'serial' | 'hostname';
  value: string;
}

/**
 * Live devices of one client sharing a serial number, or a hostname. "Not a
 * duplicate" (a dismissal either way round) hides the pair.
 */
export async function findDuplicates(
  tx: HelmTx,
  opts: { organizationId?: string | null; nodeId?: string | null; limit?: number } = {},
): Promise<DuplicatePair[]> {
  const rows = await tx<{
    organization_id: string; organization_name: string;
    a_id: string; a_name: string; a_seen: Date | null; a_created: Date; a_agents: number;
    b_id: string; b_name: string; b_seen: Date | null; b_created: Date; b_agents: number;
    reason: 'serial' | 'hostname'; value: string;
  }[]>`
    WITH d AS (
      SELECT n.id, n.name, n.organization_id, n.created_at, dv.last_seen_at,
             CASE WHEN nullif(btrim(dv.serial_number), '') IS NOT NULL
                       AND btrim(dv.serial_number) !~* ${PLACEHOLDER_SERIAL_SQL}
                  THEN lower(btrim(dv.serial_number)) END AS serial,
             nullif(lower(btrim(dv.hostname::text)), '') AS host,
             dv.serial_number AS serial_shown, dv.hostname::text AS host_shown,
             (SELECT count(*)::int FROM external_identity ei WHERE ei.node_id = n.id) AS agents
      FROM asset_node n
      JOIN device dv ON dv.id = n.id
      WHERE n.node_type = 'device' AND n.archived_at IS NULL
        ${opts.organizationId ? tx`AND n.organization_id = ${opts.organizationId}::uuid` : tx``}
        ${opts.nodeId ? tx`AND n.organization_id = (SELECT organization_id FROM asset_node WHERE id = ${opts.nodeId}::uuid)` : tx``}
    )
    SELECT o.id AS organization_id, o.name AS organization_name,
           a.id AS a_id, a.name AS a_name, a.last_seen_at AS a_seen, a.created_at AS a_created, a.agents AS a_agents,
           b.id AS b_id, b.name AS b_name, b.last_seen_at AS b_seen, b.created_at AS b_created, b.agents AS b_agents,
           CASE WHEN a.serial = b.serial THEN 'serial' ELSE 'hostname' END AS reason,
           CASE WHEN a.serial = b.serial THEN b.serial_shown ELSE b.host_shown END AS value
    FROM d a
    JOIN d b ON b.organization_id = a.organization_id AND a.id < b.id
             AND (a.serial = b.serial OR a.host = b.host)
    JOIN organization o ON o.id = a.organization_id AND o.deleted_at IS NULL AND o.archived_at IS NULL
    WHERE NOT EXISTS (
        SELECT 1 FROM device_check_dismissal x
        WHERE (x.node_id = a.id AND x.key = 'duplicate:' || b.id::text)
           OR (x.node_id = b.id AND x.key = 'duplicate:' || a.id::text))
      ${opts.nodeId ? tx`AND ${opts.nodeId}::uuid IN (a.id, b.id)` : tx``}
    ORDER BY o.name, a.name, b.name
    LIMIT ${opts.limit ?? 500}
  `;
  return rows.map((r) => ({
    organizationId: r.organization_id,
    organizationName: r.organization_name,
    aId: r.a_id, aName: r.a_name, aLastSeenAt: iso(r.a_seen), aCreatedAt: r.a_created.toISOString(), aAgents: r.a_agents,
    bId: r.b_id, bName: r.b_name, bLastSeenAt: iso(r.b_seen), bCreatedAt: r.b_created.toISOString(), bAgents: r.b_agents,
    reason: r.reason,
    value: r.value,
  }));
}

// ---------------------------------------------------------------------------
// Location and client hints
// ---------------------------------------------------------------------------

export interface DeviceLocationHint {
  nodeId: string;
  name: string;
  organizationId: string;
  organizationName: string;
  hint: LocationHint;
}

/**
 * A device whose agents (checking in within the threshold) all report one
 * public IP, compared with the client's locations' public IPs.
 */
export async function findLocationHints(
  tx: HelmTx,
  opts: { organizationId?: string | null; nodeId?: string | null; limit?: number } = {},
): Promise<DeviceLocationHint[]> {
  const rows = await tx<{
    node_id: string; name: string; organization_id: string; organization_name: string;
    public_ip: string; current_site_id: string | null; current_site_name: string | null;
    match_site_id: string | null; match_site_name: string | null; kind: 'other_location' | 'unknown_ip';
  }[]>`
    WITH st AS (SELECT helm.device_stale_after_days() AS days),
    ips AS (
      SELECT c.node_id, c.organization_id,
             array_agg(DISTINCT c.profile ->> 'publicIp') AS ips
      FROM device_agent_checkin c
      WHERE c.retired_at IS NULL
        AND c.last_seen_at >= now() - make_interval(days => (SELECT days FROM st))
        AND c.profile ->> 'publicIp' ~ '^\\d{1,3}(\\.\\d{1,3}){3}$'
        ${opts.organizationId ? tx`AND c.organization_id = ${opts.organizationId}::uuid` : tx``}
        ${opts.nodeId ? tx`AND c.node_id = ${opts.nodeId}::uuid` : tx``}
      GROUP BY c.node_id, c.organization_id
      HAVING count(DISTINCT c.profile ->> 'publicIp') = 1
    ),
    placed AS (
      SELECT i.node_id, i.organization_id, i.ips[1] AS ip,
             (SELECT array_agg(s.id ORDER BY s.name) FROM site s
               WHERE s.organization_id = i.organization_id AND s.deleted_at IS NULL AND s.archived_at IS NULL
                 AND EXISTS (SELECT 1 FROM unnest(s.public_ips) p WHERE (i.ips[1])::inet <<= p)) AS matches
      FROM ips i
    )
    SELECT n.id AS node_id, n.name, o.id AS organization_id, o.name AS organization_name,
           p.ip AS public_ip, n.site_id AS current_site_id, cur.name AS current_site_name,
           CASE WHEN cardinality(p.matches) = 1 THEN p.matches[1] END AS match_site_id,
           m.name AS match_site_name,
           CASE WHEN coalesce(cardinality(p.matches), 0) = 0 THEN 'unknown_ip' ELSE 'other_location' END AS kind
    FROM placed p
    JOIN asset_node n ON n.id = p.node_id
    JOIN device d ON d.id = n.id
    JOIN organization o ON o.id = n.organization_id AND o.deleted_at IS NULL
    LEFT JOIN site cur ON cur.id = n.site_id
    LEFT JOIN site m ON m.id = CASE WHEN cardinality(p.matches) = 1 THEN p.matches[1] END
    WHERE (
        -- Its address belongs to exactly one location, and not the one it is filed under.
        (cardinality(p.matches) = 1 AND n.site_id IS DISTINCT FROM p.matches[1]
         AND NOT EXISTS (SELECT 1 FROM device_check_dismissal x
                         WHERE x.node_id = n.id AND x.key = 'location:' || p.matches[1]::text))
        OR
        -- Filed under a location that lists its public IPs, reporting one no
        -- location has. Laptops travel, so they are left out of this one.
        (coalesce(cardinality(p.matches), 0) = 0 AND d.device_type <> 'laptop'
         AND cur.id IS NOT NULL AND cardinality(cur.public_ips) > 0
         AND NOT EXISTS (SELECT 1 FROM device_check_dismissal x
                         WHERE x.node_id = n.id AND x.key = 'location:ip:' || p.ip))
      )
    ORDER BY o.name, n.name
    LIMIT ${opts.limit ?? 500}
  `;
  return rows.map((r) => ({
    nodeId: r.node_id,
    name: r.name,
    organizationId: r.organization_id,
    organizationName: r.organization_name,
    hint: {
      kind: r.kind,
      publicIp: r.public_ip,
      currentSiteId: r.current_site_id,
      currentSiteName: r.current_site_name,
      siteId: r.match_site_id,
      siteName: r.match_site_name,
    },
  }));
}

export interface DeviceClientHint {
  nodeId: string;
  name: string;
  organizationId: string;
  organizationName: string;
  hint: ClientHint;
}

/** Devices whose SentinelOne site maps to a different client from the device's own. */
export async function findClientHints(
  tx: HelmTx,
  opts: { organizationId?: string | null; nodeId?: string | null; limit?: number } = {},
): Promise<DeviceClientHint[]> {
  const rows = await tx<{
    node_id: string; name: string; organization_id: string; organization_name: string;
    other_id: string; other_name: string;
  }[]>`
    SELECT n.id AS node_id, n.name, o.id AS organization_id, o.name AS organization_name,
           other.id AS other_id, other.name AS other_name
    FROM device_agent_checkin c
    JOIN asset_node n ON n.id = c.node_id
    JOIN organization o ON o.id = n.organization_id AND o.deleted_at IS NULL
    JOIN organization other ON other.id::text = c.profile ->> 'helmClientId'
                           AND other.deleted_at IS NULL
    WHERE c.external_type = 'sentinelone_agent'
      AND c.profile ->> 'helmClientId' ~ '^[0-9a-f-]{36}$'
      AND other.id <> n.organization_id
      AND NOT EXISTS (SELECT 1 FROM device_check_dismissal x
                      WHERE x.node_id = n.id AND x.key = 'client:' || other.id::text)
      ${opts.organizationId ? tx`AND n.organization_id = ${opts.organizationId}::uuid` : tx``}
      ${opts.nodeId ? tx`AND n.id = ${opts.nodeId}::uuid` : tx``}
    ORDER BY o.name, n.name
    LIMIT ${opts.limit ?? 500}
  `;
  return rows.map((r) => ({
    nodeId: r.node_id,
    name: r.name,
    organizationId: r.organization_id,
    organizationName: r.organization_name,
    hint: { organizationId: r.other_id, organizationName: r.other_name },
  }));
}
