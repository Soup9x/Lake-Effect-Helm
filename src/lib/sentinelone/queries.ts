/**
 * What the SentinelOne settings card shows (1340): the connection without its
 * token, SentinelOne's sites and the client each imports to, and the last few
 * runs. Read under RLS — any tenant-wide role may look; changing it
 * is integration:rmm:manage.
 */
import type { HelmTx as Tx } from '@/lib/db/client';
import { readWorkerLiveness, type WorkerLiveness } from '@/lib/integrations/worker-liveness';

export interface SentinelOneConnection {
  id: string;
  baseUrl: string;
  /** Whether a token is stored. Never the token. */
  tokenSet: boolean;
  /** When the stored token stops working, if SentinelOne said when it was saved. */
  tokenExpiresAt: string | null;
  syncEnabled: boolean;
  intervalMinutes: number;
  status: string;
  lastSyncAt: string | null;
  lastSuccessAt: string | null;
  consecutiveFailures: number;
  lastError: string | null;
  deviceCount: number;
}

export interface SentinelOneSiteRow {
  siteId: string;
  name: string;
  accountId: string | null;
  accountName: string | null;
  /** active, expired or deleted. */
  state: string | null;
  organizationId: string | null;
  organizationName: string | null;
  /** The client is archived, so nothing imports to it until it is restored. */
  organizationArchived: boolean;
  /** Somebody chose "Don't import", or deleted the client (1340). Null and unmapped: undecided. */
  excludedAt: string | null;
  deviceCount: number | null;
  seenAt: string;
}

export interface SentinelOneRun {
  id: string;
  status: string;
  trigger: string;
  /** When it was asked for: a Sync now is shown, as queued, before it starts (1310). */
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

export interface SentinelOneSettings {
  connection: SentinelOneConnection | null;
  sites: SentinelOneSiteRow[];
  runs: SentinelOneRun[];
  /** Helm's background worker, so the card can say why nothing is running (1310). */
  worker: WorkerLiveness | null;
}

const iso = (d: Date | null) => d?.toISOString() ?? null;

export async function readSentinelOneSettings(tx: Tx): Promise<SentinelOneSettings> {
  const [row] = await tx<{
    id: string; base_url: string; token_set: boolean; token_expires_at: string | null;
    sync_enabled: boolean; sync_interval_minutes: number; status: string;
    last_sync_at: Date | null; last_success_at: Date | null; consecutive_failures: number;
    last_error: string | null; device_count: number;
  }[]>`
    SELECT c.id, c.base_url,
           c.credential_secret_ids ? 'api_token' AS token_set,
           c.config ->> 'token_expires_at' AS token_expires_at,
           c.sync_enabled, c.sync_interval_minutes, c.status::text AS status,
           c.last_sync_at, c.last_success_at, c.consecutive_failures, c.last_error,
           (SELECT count(*)::int FROM external_identity ei
             WHERE ei.connection_id = c.id AND ei.external_type = 'sentinelone_agent') AS device_count
    FROM integration_connection c
    WHERE c.provider = 'sentinelone' AND c.organization_id IS NULL
    ORDER BY c.created_at LIMIT 1
  `;
  if (!row) return { connection: null, sites: [], runs: [], worker: null };

  const [sites, runs, worker] = await Promise.all([
    tx<{
      s1_site_id: string; name: string; s1_account_id: string | null; account_name: string | null;
      state: string | null; organization_id: string | null;
      organization_name: string | null; organization_archived: boolean; excluded_at: Date | null;
      device_count: number | null; seen_at: Date;
    }[]>`
      SELECT n.s1_site_id, n.name, n.s1_account_id, n.account_name, n.state,
             n.organization_id, o.name AS organization_name,
             coalesce(o.archived_at IS NOT NULL, false) AS organization_archived, n.excluded_at,
             n.device_count, n.seen_at
      FROM sentinelone_site n
      LEFT JOIN organization o ON o.id = n.organization_id
      WHERE n.connection_id = ${row.id}::uuid
      ORDER BY lower(coalesce(n.account_name, '')), lower(n.name), n.s1_site_id
    `,
    tx<{
      id: string; status: string; trigger_source: string;
      requested_at: Date | null; started_at: Date | null; finished_at: Date | null;
      records_seen: number; records_created: number; records_updated: number;
      records_skipped: number; records_failed: number; error_summary: string | null;
    }[]>`
      SELECT id, status::text AS status, trigger_source, requested_at, started_at, finished_at,
             records_seen, records_created, records_updated, records_skipped, records_failed,
             error_summary
      FROM integration_sync_run
      WHERE connection_id = ${row.id}::uuid
      ORDER BY coalesce(started_at, requested_at) DESC NULLS LAST LIMIT 5
    `,
    readWorkerLiveness(tx),
  ]);

  return {
    connection: {
      id: row.id,
      baseUrl: row.base_url,
      tokenSet: row.token_set,
      tokenExpiresAt: row.token_expires_at && !Number.isNaN(Date.parse(row.token_expires_at))
        ? new Date(row.token_expires_at).toISOString() : null,
      syncEnabled: row.sync_enabled,
      intervalMinutes: row.sync_interval_minutes,
      status: row.status,
      lastSyncAt: iso(row.last_sync_at),
      lastSuccessAt: iso(row.last_success_at),
      consecutiveFailures: row.consecutive_failures,
      lastError: row.last_error,
      deviceCount: row.device_count,
    },
    sites: sites.map((o) => ({
      siteId: o.s1_site_id,
      name: o.name,
      accountId: o.s1_account_id,
      accountName: o.account_name,
      state: o.state,
      organizationId: o.organization_id,
      organizationName: o.organization_name,
      organizationArchived: o.organization_archived,
      excludedAt: iso(o.excluded_at),
      deviceCount: o.device_count,
      seenAt: o.seen_at.toISOString(),
    })),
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
    worker,
  };
}
