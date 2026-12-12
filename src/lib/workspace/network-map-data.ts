/**
 * What the network map widget (1470) draws: every client, its sites, and its
 * devices, each with a health state.
 *
 * Runs under the caller's RLS like every dashboard query, so a co-managed
 * client user sees one comb, their own.
 *
 * DEVICE STATE is the worst thing any synced profile says about it, using the
 * same readings the devices-needing-attention widget uses (dashboard-data.ts):
 *
 *   threat     SentinelOne active threats, or infected
 *   offline    NinjaOne offline · Action1 agent not connected or not seen for
 *              30+ days · SentinelOne not active for 7+ days
 *   attention  critical patches/updates · needs a reboot · disk under 10% ·
 *              antivirus problem · isolated from the network · agent unhealthy
 *   ok         synced and nothing above
 *   unknown    documented in Helm but no tool reports on it
 *
 * Capped at MAX_DEVICES (worst first) so a tenant with tens of thousands of
 * devices still ships a page, not a megabyte; the counts stay exact.
 */
import type { HelmTx } from '@/lib/db/client';
import { listIntegrationHealth, providerLabel } from '@/lib/workspace/dashboard-data';

export type DeviceState = 'threat' | 'offline' | 'attention' | 'ok' | 'unknown';

export const DEVICE_STATES: readonly DeviceState[] = ['threat', 'offline', 'attention', 'ok', 'unknown'];

export type StateCounts = Record<DeviceState, number>;

/** One device, compact: [id, name, state]. Hundreds of these go to the browser. */
export type MapDevice = [id: string, name: string, state: DeviceState];

export interface MapSite {
  /** null: the client's devices that are not at any site. */
  id: string | null;
  name: string;
  counts: StateCounts;
  devices: MapDevice[];
}

export interface MapClient {
  id: string;
  name: string;
  internal: boolean;
  /** Red/amber/green from v_client_health (expirations, threats, quiet devices). */
  health: 'red' | 'amber' | 'green';
  /** The first few things expiring, for the hover card. */
  reasons: string[];
  counts: StateCounts;
  sites: MapSite[];
  /** Per-client integrations (Proxmox, M365) that are failing or stale. */
  syncProblems: string[];
}

export interface NetworkMapData {
  clients: MapClient[];
  /** Tenant-wide integrations (NinjaOne, Action1, SentinelOne) failing or stale. */
  syncProblems: string[];
  totalDevices: number;
  /** Devices left out of `devices` lists by the cap; counts include them. */
  truncated: number;
}

export const MAX_DEVICES = 3000;

const RANK: Record<DeviceState, number> = { threat: 0, offline: 1, attention: 2, ok: 3, unknown: 4 };

export function emptyCounts(): StateCounts {
  return { threat: 0, offline: 0, attention: 0, ok: 0, unknown: 0 };
}

/** The worst state among counts, or 'unknown' for none. */
export function worstState(counts: StateCounts): DeviceState {
  for (const state of DEVICE_STATES) if (counts[state] > 0) return state;
  return 'unknown';
}

export async function getNetworkMap(tx: HelmTx): Promise<NetworkMapData> {
  const orgs = await tx<{
    id: string; name: string; internal: boolean; health: string | null; reasons: string[] | null;
  }[]>`
    SELECT o.id, o.name, o.is_msp_internal AS internal, h.health, h.reasons
    FROM organization o
    LEFT JOIN v_client_health h ON h.organization_id = o.id
    WHERE o.deleted_at IS NULL AND o.archived_at IS NULL
    ORDER BY o.is_msp_internal DESC, o.name
  `;

  const sites = await tx<{ id: string; organization_id: string; name: string }[]>`
    SELECT s.id, s.organization_id, s.name
    FROM site s
    JOIN organization o ON o.id = s.organization_id AND o.deleted_at IS NULL AND o.archived_at IS NULL
    WHERE s.deleted_at IS NULL AND s.archived_at IS NULL
    ORDER BY s.is_primary DESC, s.name
  `;

  const devices = await tx<{
    id: string; name: string; organization_id: string; site_id: string | null; state: DeviceState;
  }[]>`
    WITH readings AS (
      SELECT ei.node_id,
        CASE
          WHEN ei.external_type = 'sentinelone_agent'
               AND (coalesce((p ->> 'activeThreats')::int, 0) > 0 OR (p ->> 'infected') = 'true')
            THEN 0
          WHEN (ei.external_type = 'ninja_device' AND (p ->> 'offline') = 'true')
            OR (ei.external_type = 'action1_device'
                AND ((p ->> 'onlineStatus') = 'ERROR'
                     OR (p ? 'agentStatus' AND (p ->> 'agentStatus') !~* '^connected$')))
            OR (ei.external_type = 'sentinelone_agent'
                AND (p ->> 'lastActiveAt') IS NOT NULL
                AND (p ->> 'lastActiveAt')::timestamptz < now() - interval '7 days')
            THEN 1
          WHEN coalesce((p -> 'pendingPatches' ->> 'critical')::int, 0) > 0
            OR coalesce((p -> 'missingUpdates' ->> 'critical')::int, 0) > 0
            OR (p ->> 'needsReboot') = 'true'
            OR (p ->> 'rebootRequired') = 'true'
            OR (p ->> 'networkStatus') = 'disconnected'
            OR (ei.external_type = 'sentinelone_agent' AND p ? 'operationalState')
            OR (p ->> 'vulnerabilityStatus') = 'ERROR'
            OR EXISTS (
                 SELECT 1 FROM jsonb_array_elements(
                   CASE WHEN jsonb_typeof(p -> 'antivirus') = 'array' THEN p -> 'antivirus' ELSE '[]' END) av
                 WHERE (av ->> 'state') ~* '(off|disabled|expired|snoozed)' OR (av ->> 'definitions') ~* 'out')
            OR EXISTS (
                 SELECT 1 FROM jsonb_array_elements(
                   CASE WHEN jsonb_typeof(p -> 'volumes') = 'array' THEN p -> 'volumes' ELSE '[]' END) v
                 WHERE jsonb_typeof(v -> 'capacityGb') = 'number'
                   AND jsonb_typeof(v -> 'freeGb') = 'number'
                   AND (v ->> 'capacityGb')::numeric > 0
                   AND (v ->> 'freeGb')::numeric / (v ->> 'capacityGb')::numeric < 0.1)
            THEN 2
          ELSE 3
        END AS rank
      FROM external_identity ei
      CROSS JOIN LATERAL (SELECT ei.profile AS p) prof
      WHERE ei.external_type IN ('ninja_device', 'action1_device', 'sentinelone_agent')
        AND jsonb_typeof(ei.profile) = 'object'
    ),
    worst AS (
      SELECT node_id, min(rank) AS rank FROM readings GROUP BY node_id
    )
    SELECT n.id, n.name, n.organization_id, n.site_id,
           CASE w.rank WHEN 0 THEN 'threat' WHEN 1 THEN 'offline' WHEN 2 THEN 'attention'
                       WHEN 3 THEN 'ok' ELSE 'unknown' END AS state
    FROM asset_node n
    JOIN organization o ON o.id = n.organization_id AND o.deleted_at IS NULL AND o.archived_at IS NULL
    LEFT JOIN worst w ON w.node_id = n.id
    WHERE n.node_type = 'device' AND n.archived_at IS NULL
    ORDER BY coalesce(w.rank, 4), n.name
  `;

  const integrations = await listIntegrationHealth(tx);
  const problem = (row: (typeof integrations)[number]) =>
    row.state === 'failing' || row.state === 'stale';
  const describe = (row: (typeof integrations)[number]) =>
    `${providerLabel(row.provider)} ${row.state === 'failing' ? 'failing' : 'not syncing'}`;

  const byOrg = new Map<string, MapClient>();
  const siteByKey = new Map<string, MapSite>();
  for (const org of orgs) {
    const health = org.health === 'red' || org.health === 'amber' ? org.health : 'green';
    byOrg.set(org.id, {
      id: org.id,
      name: org.name,
      internal: org.internal,
      health,
      reasons: org.reasons ?? [],
      counts: emptyCounts(),
      sites: [],
      syncProblems: integrations
        .filter((row) => row.organizationId === org.id && problem(row))
        .map(describe),
    });
  }
  for (const site of sites) {
    const client = byOrg.get(site.organization_id);
    if (!client) continue;
    const entry: MapSite = { id: site.id, name: site.name, counts: emptyCounts(), devices: [] };
    client.sites.push(entry);
    siteByKey.set(site.id, entry);
  }

  let shipped = 0;
  for (const device of devices) {
    const client = byOrg.get(device.organization_id);
    if (!client) continue;
    let site = device.site_id ? siteByKey.get(device.site_id) : undefined;
    if (!site) {
      site = client.sites.find((s) => s.id === null);
      if (!site) {
        site = { id: null, name: 'No site', counts: emptyCounts(), devices: [] };
        client.sites.push(site);
      }
    }
    client.counts[device.state] += 1;
    site.counts[device.state] += 1;
    // Worst first from the query, so the cap drops healthy devices first.
    if (shipped < MAX_DEVICES) {
      site.devices.push([device.id, device.name, device.state]);
      shipped += 1;
    }
  }

  for (const client of byOrg.values()) {
    // A client with no sites and no devices still gets one cell, so it can be
    // found and opened from the map.
    if (client.sites.length === 0) {
      client.sites.push({ id: null, name: 'No sites yet', counts: emptyCounts(), devices: [] });
    }
    client.sites.sort((a, b) => RANK[worstState(a.counts)] - RANK[worstState(b.counts)]
      || (a.id === null ? 1 : 0) - (b.id === null ? 1 : 0));
  }

  return {
    clients: [...byOrg.values()],
    syncProblems: integrations.filter((row) => !row.organizationId && problem(row)).map(describe),
    totalDevices: devices.length,
    truncated: Math.max(0, devices.length - MAX_DEVICES),
  };
}
