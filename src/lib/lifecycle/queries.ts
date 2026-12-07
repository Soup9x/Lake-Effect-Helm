/**
 * The rows the lifecycle page, its CSV, the dashboard widget and the client
 * card read. One query, every live device the reader may see (RLS scopes it,
 * so a client-side user gets their own organisation's machines), and the
 * judging done in TypeScript by ./classify.ts, where the date table lives.
 *
 * Devices that are archived, retired or decommissioned are left out: a
 * retired Windows 7 box in the cupboard is not a risk anybody needs to see.
 */
import type { HelmTx } from '@/lib/db/client';
import { assessDevice, severityRank, type IssueKey, type Lifecycle } from './classify';

export interface LifecycleDevice {
  id: string;
  name: string;
  organizationId: string;
  organizationName: string;
  siteName: string | null;
  deviceType: string;
  operatingSystem: string | null;
  osVersion: string | null;
  manufacturer: string | null;
  model: string | null;
  serialNumber: string | null;
  cpu: string | null;
  lastSeenAt: Date | null;
  /** Integrations that report this device (empty for client-side readers). */
  sources: string[];
  lifecycle: Lifecycle;
}

export async function loadLifecycleDevices(
  tx: HelmTx,
  opts: { organizationId?: string | null; today?: Date } = {},
): Promise<LifecycleDevice[]> {
  const rows = await tx<{
    id: string; name: string; organization_id: string; organization_name: string;
    site_name: string | null; device_type: string; operating_system: string | null;
    os_version: string | null; manufacturer: string | null; model: string | null;
    serial_number: string | null; cpu: string | null; purchased_at: Date | null;
    warranty_expires_at: Date | null; end_of_life_at: Date | null; last_seen_at: Date | null;
    warranty_start: string | null; warranty_end: string | null; sources: string[] | null;
  }[]>`
    SELECT n.id, n.name, n.organization_id, o.name AS organization_name, s.name AS site_name,
           d.device_type::text, d.operating_system, d.os_version, d.manufacturer, d.model,
           d.serial_number, d.cpu, d.purchased_at, d.warranty_expires_at, d.end_of_life_at,
           d.last_seen_at, ei.warranty_start, ei.warranty_end, ei.sources
    FROM asset_node n
    JOIN device d ON d.id = n.id
    JOIN organization o ON o.id = n.organization_id AND o.archived_at IS NULL AND o.deleted_at IS NULL
    LEFT JOIN site s ON s.id = n.site_id AND s.deleted_at IS NULL
    LEFT JOIN LATERAL (
      SELECT min(e.profile -> 'warranty' ->> 'startsAt') AS warranty_start,
             max(e.profile -> 'warranty' ->> 'endsAt') AS warranty_end,
             array_agg(DISTINCT c.provider::text) FILTER (WHERE c.provider IS NOT NULL) AS sources
      FROM external_identity e
      LEFT JOIN integration_connection c ON c.id = e.connection_id
      WHERE e.node_id = n.id
    ) ei ON true
    WHERE n.node_type = 'device'
      AND n.archived_at IS NULL
      AND n.status NOT IN ('retired', 'decommissioned')
      ${opts.organizationId ? tx`AND n.organization_id = ${opts.organizationId}::uuid` : tx``}
    ORDER BY lower(o.name), lower(n.name)
  `;

  const today = opts.today ?? new Date();
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    organizationId: r.organization_id,
    organizationName: r.organization_name,
    siteName: r.site_name,
    deviceType: r.device_type,
    operatingSystem: r.operating_system,
    osVersion: r.os_version,
    manufacturer: r.manufacturer,
    model: r.model,
    serialNumber: r.serial_number,
    cpu: r.cpu,
    lastSeenAt: r.last_seen_at,
    sources: r.sources ?? [],
    lifecycle: assessDevice({
      deviceType: r.device_type,
      operatingSystem: r.operating_system,
      osVersion: r.os_version,
      cpu: r.cpu,
      purchasedAt: r.purchased_at,
      warrantyExpiresAt: r.warranty_expires_at,
      endOfLifeAt: r.end_of_life_at,
      reportedWarrantyStart: r.warranty_start,
      reportedWarrantyEnd: r.warranty_end,
    }, today),
  }));
}

// ---------------------------------------------------------------------------
// Counting
// ---------------------------------------------------------------------------

/** The counts shown as tiles, per client and overall. */
export const COUNTED = [
  'os_eol', 'os_soon', 'win11_cpu', 'hw_old', 'warranty_expired', 'warranty_soon',
] as const satisfies readonly IssueKey[];
export type CountedKey = (typeof COUNTED)[number];

export interface LifecycleCounts {
  devices: number;
  /** Devices with at least one danger or warning issue. */
  atRisk: number;
  byIssue: Record<IssueKey, number>;
  /** Windows 10 machines that could simply be upgraded. */
  win10Upgradable: number;
}

export interface ClientLifecycle extends LifecycleCounts {
  organizationId: string;
  organizationName: string;
}

const zero = (): Record<IssueKey, number> => ({
  os_eol: 0, os_soon: 0, win11_cpu: 0, hw_eol: 0, hw_old: 0, hw_aging: 0,
  warranty_expired: 0, warranty_soon: 0,
});

function add(counts: LifecycleCounts, device: LifecycleDevice) {
  counts.devices += 1;
  const { issues, os, win11Cpu } = device.lifecycle;
  if (severityRank(issues) <= 1) counts.atRisk += 1;
  for (const issue of issues) counts.byIssue[issue.key] += 1;
  if (os.isWindows10 && win11Cpu === 'yes') {
    counts.win10Upgradable += 1;
  }
}

export function summarise(devices: readonly LifecycleDevice[]): {
  total: LifecycleCounts;
  clients: ClientLifecycle[];
} {
  const total: LifecycleCounts = { devices: 0, atRisk: 0, byIssue: zero(), win10Upgradable: 0 };
  const byClient = new Map<string, ClientLifecycle>();
  for (const device of devices) {
    add(total, device);
    let client = byClient.get(device.organizationId);
    if (!client) {
      client = {
        organizationId: device.organizationId, organizationName: device.organizationName,
        devices: 0, atRisk: 0, byIssue: zero(), win10Upgradable: 0,
      };
      byClient.set(device.organizationId, client);
    }
    add(client, device);
  }
  const clients = [...byClient.values()].sort((a, b) =>
    b.byIssue.os_eol - a.byIssue.os_eol
    || b.atRisk - a.atRisk
    || a.organizationName.localeCompare(b.organizationName));
  return { total, clients };
}

// ---------------------------------------------------------------------------
// Filters (URL ?issue=)
// ---------------------------------------------------------------------------

export const ISSUE_FILTERS = [
  'risk', 'all', 'os_eol', 'os_soon', 'win11_cpu', 'win11_ok', 'hw_eol', 'hw_old', 'hw_aging',
  'warranty_expired', 'warranty_soon', 'os_unknown',
] as const;
export type IssueFilter = (typeof ISSUE_FILTERS)[number];

export const ISSUE_FILTER_LABELS: Record<IssueFilter, string> = {
  risk: 'Anything to act on',
  all: 'Every device',
  os_eol: 'OS out of support',
  os_soon: 'OS support ending within 6 months',
  win11_cpu: 'Windows 10 that can’t take Windows 11',
  win11_ok: 'Windows 10 ready to upgrade',
  hw_eol: 'Past its end-of-life date',
  hw_old: '5+ years old',
  hw_aging: '4–5 years old',
  warranty_expired: 'Warranty expired',
  warranty_soon: 'Warranty ending within 90 days',
  os_unknown: 'OS not recognised',
};

export function readIssueFilter(value: string | string[] | undefined): IssueFilter {
  const raw = Array.isArray(value) ? value[0] : value;
  return (ISSUE_FILTERS as readonly string[]).includes(raw ?? '') ? (raw as IssueFilter) : 'risk';
}

export function matchesFilter(device: LifecycleDevice, filter: IssueFilter): boolean {
  const { issues, os, win11Cpu } = device.lifecycle;
  switch (filter) {
    case 'all': return true;
    case 'risk': return issues.length > 0;
    case 'os_unknown': return os.status === 'unknown';
    case 'win11_ok': return os.isWindows10 && win11Cpu === 'yes';
    default: return issues.some((i) => i.key === filter);
  }
}

/** Worst first, then by client and name, which is how the page and CSV list them. */
export function sortForAction(devices: LifecycleDevice[]): LifecycleDevice[] {
  return [...devices].sort((a, b) =>
    severityRank(a.lifecycle.issues) - severityRank(b.lifecycle.issues)
    || a.organizationName.localeCompare(b.organizationName)
    || a.name.localeCompare(b.name));
}
