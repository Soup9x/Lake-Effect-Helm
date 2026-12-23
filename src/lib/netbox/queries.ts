/**
 * What the NetBox settings card shows (1630): the connection without its
 * token, NetBox's tenants and the client each imports to, the sites of those
 * tenants and the location each is, and the last few runs. Read under RLS;
 * changing any of it is integration:network:manage.
 */
import type { HelmTx as Tx } from '@/lib/db/client';
import { usageOf, type Usage } from './addresses';
import { readWorkerLiveness, type WorkerLiveness } from '@/lib/integrations/worker-liveness';

export interface NetBoxConnection {
  id: string;
  baseUrl: string;
  tlsSha256: string | null;
  syncEnabled: boolean;
  intervalMinutes: number;
  status: string;
  lastSuccessAt: string | null;
  consecutiveFailures: number;
  lastError: string | null;
  networkCount: number;
  circuitCount: number;
  /** Linked records NetBox no longer has. */
  missingCount: number;
}

export interface NetBoxTenantRow {
  id: string;
  name: string;
  groupName: string | null;
  organizationId: string | null;
  organizationName: string | null;
  organizationArchived: boolean;
  excludedAt: string | null;
  prefixCount: number | null;
}

/** A site of a tenant that imports. Others have no client whose locations could be offered. */
export interface NetBoxSiteRow {
  id: string;
  name: string;
  address: string | null;
  organizationId: string;
  organizationName: string;
  siteId: string | null;
  siteName: string | null;
  excludedAt: string | null;
}

export interface NetBoxRun {
  id: string;
  status: string;
  trigger: string;
  requestedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  seen: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  error: string | null;
}

export interface NetBoxSettings {
  connection: NetBoxConnection | null;
  tenants: NetBoxTenantRow[];
  sites: NetBoxSiteRow[];
  /** The locations a site can be matched to, by client. */
  locations: { id: string; name: string; organizationId: string }[];
  runs: NetBoxRun[];
  /** What the last finished run could not place with any tenant. */
  unassigned: { count: number; examples: string[] };
  worker: WorkerLiveness | null;
}

const iso = (d: Date | null) => d?.toISOString() ?? null;

export async function readNetBoxSettings(tx: Tx): Promise<NetBoxSettings> {
  const [row] = await tx<{
    id: string; base_url: string; tls_sha256: string | null;
    sync_enabled: boolean; sync_interval_minutes: number; status: string;
    last_success_at: Date | null; consecutive_failures: number; last_error: string | null;
    network_count: number; circuit_count: number; missing_count: number;
  }[]>`
    SELECT c.id, c.base_url, c.config ->> 'tls_sha256' AS tls_sha256,
           c.sync_enabled, c.sync_interval_minutes, c.status::text AS status,
           c.last_success_at, c.consecutive_failures, c.last_error,
           (SELECT count(*)::int FROM external_identity ei
             WHERE ei.connection_id = c.id AND ei.external_type IN ('netbox_prefix', 'netbox_vlan')) AS network_count,
           (SELECT count(*)::int FROM external_identity ei
             WHERE ei.connection_id = c.id AND ei.external_type = 'netbox_circuit') AS circuit_count,
           (SELECT count(*)::int FROM external_identity ei
             WHERE ei.connection_id = c.id
               AND ei.profile ? 'missingSince') AS missing_count
    FROM integration_connection c
    WHERE c.provider = 'netbox'
    ORDER BY c.created_at LIMIT 1
  `;
  if (!row) {
    return { connection: null, tenants: [], sites: [], locations: [], runs: [], unassigned: { count: 0, examples: [] }, worker: null };
  }

  const [tenants, sites, locations, runs, [last], worker] = await Promise.all([
    tx<{
      nb_tenant_id: string; name: string; group_name: string | null; organization_id: string | null;
      organization_name: string | null; organization_archived: boolean; excluded_at: Date | null; prefix_count: number | null;
    }[]>`
      SELECT t.nb_tenant_id, t.name, t.group_name, t.organization_id, o.name AS organization_name,
             coalesce(o.archived_at IS NOT NULL, false) AS organization_archived, t.excluded_at, t.prefix_count
      FROM netbox_tenant t
      LEFT JOIN organization o ON o.id = t.organization_id
      WHERE t.connection_id = ${row.id}::uuid
      ORDER BY lower(t.name), t.nb_tenant_id
    `,
    tx<{
      nb_site_id: string; name: string; address: string | null; organization_id: string; organization_name: string;
      site_id: string | null; site_name: string | null; excluded_at: Date | null;
    }[]>`
      SELECT ns.nb_site_id, ns.name, ns.address, o.id AS organization_id, o.name AS organization_name,
             ns.site_id, s.name AS site_name, ns.excluded_at
      FROM netbox_site ns
      JOIN netbox_tenant t ON t.connection_id = ns.connection_id AND t.nb_tenant_id = ns.nb_tenant_id
      JOIN organization o ON o.id = t.organization_id AND o.archived_at IS NULL AND o.deleted_at IS NULL
      LEFT JOIN site s ON s.id = ns.site_id
      WHERE ns.connection_id = ${row.id}::uuid
      ORDER BY lower(o.name), lower(ns.name), ns.nb_site_id
    `,
    tx<{ id: string; name: string; organization_id: string }[]>`
      SELECT s.id, s.name, s.organization_id FROM site s
      WHERE s.deleted_at IS NULL AND s.archived_at IS NULL
        AND s.organization_id IN (SELECT organization_id FROM netbox_tenant WHERE connection_id = ${row.id}::uuid)
      ORDER BY lower(s.name)
    `,
    tx<{
      id: string; status: string; trigger_source: string;
      requested_at: Date | null; started_at: Date | null; finished_at: Date | null;
      records_seen: number; records_created: number; records_updated: number;
      records_skipped: number; records_failed: number; error_summary: string | null;
    }[]>`
      SELECT id, status::text AS status, trigger_source, requested_at, started_at, finished_at,
             records_seen, records_created, records_updated, records_skipped, records_failed, error_summary
      FROM integration_sync_run
      WHERE connection_id = ${row.id}::uuid
      ORDER BY coalesce(started_at, requested_at) DESC NULLS LAST LIMIT 5
    `,
    tx<{ unassigned: { count?: unknown; examples?: unknown } | null }[]>`
      SELECT details -> 'unassigned' AS unassigned
      FROM integration_sync_run
      WHERE connection_id = ${row.id}::uuid AND status IN ('success', 'partial')
      ORDER BY finished_at DESC NULLS LAST LIMIT 1
    `,
    readWorkerLiveness(tx),
  ]);

  return {
    connection: {
      id: row.id,
      baseUrl: row.base_url,
      tlsSha256: row.tls_sha256,
      syncEnabled: row.sync_enabled,
      intervalMinutes: row.sync_interval_minutes,
      status: row.status,
      lastSuccessAt: iso(row.last_success_at),
      consecutiveFailures: row.consecutive_failures,
      lastError: row.last_error,
      networkCount: row.network_count,
      circuitCount: row.circuit_count,
      missingCount: row.missing_count,
    },
    tenants: tenants.map((t) => ({
      id: t.nb_tenant_id,
      name: t.name,
      groupName: t.group_name,
      organizationId: t.organization_id,
      organizationName: t.organization_name,
      organizationArchived: t.organization_archived,
      excludedAt: iso(t.excluded_at),
      prefixCount: t.prefix_count,
    })),
    sites: sites.map((s) => ({
      id: s.nb_site_id,
      name: s.name,
      address: s.address,
      organizationId: s.organization_id,
      organizationName: s.organization_name,
      siteId: s.site_id,
      siteName: s.site_name,
      excludedAt: iso(s.excluded_at),
    })),
    locations: locations.map((l) => ({ id: l.id, name: l.name, organizationId: l.organization_id })),
    runs: runs.map((r) => ({
      id: r.id,
      status: r.status,
      trigger: r.trigger_source,
      requestedAt: iso(r.requested_at),
      startedAt: iso(r.started_at),
      finishedAt: iso(r.finished_at),
      seen: r.records_seen,
      created: r.records_created,
      updated: r.records_updated,
      skipped: r.records_skipped,
      failed: r.records_failed,
      error: r.error_summary,
    })),
    unassigned: {
      count: typeof last?.unassigned?.count === 'number' ? last.unassigned.count : 0,
      examples: Array.isArray(last?.unassigned?.examples)
        ? last.unassigned.examples.filter((e): e is string => typeof e === 'string') : [],
    },
    worker,
  };
}

/** What a network page sends to the browser; the usage counts all of them. */
const SHOWN = 2000;

export interface NetBoxAddressList {
  rows: {
    id: string; first: string; last: string | null; status: string | null; role: string | null;
    dnsName: string | null; assignedTo: string | null; description: string | null; otherTenant: string | null;
  }[];
  total: number;
  usage: Usage | null;
}

/** The addresses in one linked prefix (1640), in order, and how full it is. */
export async function readNetBoxAddresses(tx: Tx, identityId: string, prefix: string): Promise<NetBoxAddressList> {
  const all = await tx<{ first: string; last: string | null }[]>`
    SELECT host(first_ip) AS first, host(last_ip) AS last FROM netbox_address WHERE identity_id = ${identityId}::uuid
  `;
  const rows = await tx<NetBoxAddressList['rows']>`
    SELECT nb_id AS id, host(first_ip) AS first, host(last_ip) AS last, status, role, dns_name AS "dnsName",
           assigned_to AS "assignedTo", description, other_tenant AS "otherTenant"
    FROM netbox_address WHERE identity_id = ${identityId}::uuid
    ORDER BY first_ip, kind DESC, nb_id LIMIT ${SHOWN}
  `;
  return { rows: rows.map((r) => ({ ...r })), total: all.length, usage: usageOf(prefix, all) };
}
