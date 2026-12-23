/**
 * NetBox sync (1630): prefixes and VLANs as each client's networks.
 *
 * Which connections are due is helm.sync_due(…, 'netbox')'s answer, and each
 * run is opened with begin_sync_run and closed with finish_sync_run, like
 * SentinelOne's.
 *
 * WHAT THIS MUST NEVER DO, and where that is enforced:
 *
 *   OVERWRITE A PERSON'S EDIT. helm.upsert_netbox_network() writes a field
 *   only while it is empty or holds what the sync last wrote.
 *
 *   IMPORT INTO THE WRONG CLIENT. Only what belongs to a tenant a person
 *   mapped is imported. What has no tenant, of its own or through its site,
 *   is counted and named in the run, never guessed at.
 *
 *   DELETE DOCUMENTATION. A prefix gone from NetBox is marked, and only after
 *   a complete read (helm.mark_netbox_missing). The network stays.
 *
 *   SEND THE TOKEN ANYWHERE NEW. The address and certificate pin change only
 *   with the token (the trigger in 1630), and the token is revealed through
 *   the audited path with purpose 'integration'.
 */
import { withTenant, db } from '../lib/db/client';
import type { Job, JobContext, JobResult } from './runtime';
import { describeError } from './runtime';
import { getSecretService } from '../lib/services';
import {
  NetBoxError, listLocations, listPrefixes, listSites, listTenants, listVlanGroups, listVlans, readVersion,
  type NetBoxTarget,
} from '../lib/netbox/client';
import { planNetworks, siteRecord, tenantRecord, type Unassigned } from '../lib/netbox/networks';

interface DueRow {
  tenant_id: string;
  worker_actor_id: string;
  connection_id: string;
  provider: string;
  display_name: string;
}

type Actor = { tenantId: string; actorId: string; actorType: 'service_account' };

export function netBoxSyncJob(): Job {
  return {
    name: 'netbox.sync',
    // The granularity of "due", not the sync rate.
    everyMs: 60 * 1000,
    lockKey: 0x48_45_4c_4d_17,
    run: syncNetBox,
  };
}

async function syncNetBox(ctx: JobContext): Promise<JobResult> {
  const due = (await db('worker')<DueRow[]>`SELECT * FROM helm.sync_due(25, 'netbox')`)
    .filter((row) => row.provider === 'netbox');
  if (due.length === 0) return { idle: true };

  const totals = { connections: 0, failed: 0, created: 0, updated: 0, unchanged: 0, skipped: 0 };

  for (const row of due) {
    if (ctx.stopping()) break;
    const actor: Actor = { tenantId: row.tenant_id, actorId: row.worker_actor_id, actorType: 'service_account' };
    const log = ctx.log.child({ tenant: row.tenant_id, connection: row.display_name });

    const runId = await withTenant(
      actor,
      async (tx) => {
        const [opened] = await tx<{ begin_sync_run: string | null }[]>`
          SELECT helm.begin_sync_run(${row.connection_id}::uuid, 'schedule')
        `;
        return opened?.begin_sync_run ?? null;
      },
      { role: 'worker' },
    );
    // Another worker has it. Normal, not a failure.
    if (!runId) continue;

    try {
      const counts = await syncOne(row.connection_id, actor, log);
      totals.connections += 1;
      totals.created += counts.created;
      totals.updated += counts.updated;
      totals.unchanged += counts.unchanged;
      totals.skipped += counts.skipped;

      await withTenant(
        actor,
        async (tx) => tx`
          SELECT helm.finish_sync_run(
            ${runId}::uuid,
            ${counts.failed > 0 ? 'partial' : 'success'}::sync_run_status,
            ${counts.seen}, ${counts.created}, ${counts.updated}, ${counts.skipped}, ${counts.failed},
            NULL,
            ${counts.failed > 0 ? `${counts.failed} network(s) could not be saved: ${counts.firstError}` : null},
            ${tx.json({
              unchanged: counts.unchanged, version: counts.version, containers: counts.containers,
              not_mapped: counts.notMapped, unassigned: counts.unassigned as never,
              missing: counts.missing, locations_updated: counts.locationsUpdated,
            })})
        `,
        { role: 'worker' },
      );
      log.info('synced', { ...counts, unassigned: counts.unassigned.count });
    } catch (error) {
      totals.failed += 1;
      const message = error instanceof NetBoxError
        ? `${error.message}${error.remedy ? ` — ${error.remedy}` : ''}`
        : String(describeError(error).error ?? 'sync failed');
      log.warn('sync failed', { kind: error instanceof NetBoxError ? error.kind : 'unknown', ...describeError(error) });

      await withTenant(
        actor,
        async (tx) => tx`
          SELECT helm.finish_sync_run(${runId}::uuid, 'failed'::sync_run_status,
                                      0, 0, 0, 0, 0, NULL, ${message})
        `,
        { role: 'worker' },
      ).catch((recordError) => {
        log.error('could not record the failure', describeError(recordError));
      });
    }
  }

  return { counts: totals, idle: totals.connections === 0 && totals.failed === 0 };
}

interface SyncCounts {
  /** Prefixes and VLANs NetBox listed. */
  seen: number;
  created: number;
  updated: number;
  unchanged: number;
  /** Containers, and anything whose tenant is not imported or not known. */
  skipped: number;
  failed: number;
  firstError: string | null;
  version: string;
  containers: number;
  notMapped: number;
  unassigned: Unassigned;
  /** Linked networks NetBox no longer has. Null when the read was not complete enough to say. */
  missing: number | null;
  locationsUpdated: number;
}

async function syncOne(connectionId: string, actor: Actor, log: JobContext['log']): Promise<SyncCounts> {
  const connection = await withTenant(
    actor,
    async (tx) => {
      const [found] = await tx<{ base_url: string; token_id: string | null; tls_sha256: string | null }[]>`
        SELECT base_url, credential_secret_ids ->> 'api_token' AS token_id, config ->> 'tls_sha256' AS tls_sha256
        FROM integration_connection WHERE id = ${connectionId}::uuid
      `;
      return found;
    },
    { role: 'worker' },
  );
  if (!connection?.token_id) {
    throw new NetBoxError('the connection has no API token', 'unauthorized',
      'Save one under Administration → Integrations → NetBox.');
  }

  const revealed = await getSecretService().reveal(actor, connection.token_id, {
    purpose: 'integration',
    role: 'worker',
    reason: 'NetBox sync',
  });

  const read = await (async () => {
    try {
      const target: NetBoxTarget = {
        baseUrl: connection.base_url,
        // Lives for the requests below and is disposed in the finally.
        token: revealed.value.expose(),
        pinnedSha256: connection.tls_sha256,
      };
      // One at a time: NetBox is often a small box, and nobody is waiting.
      return {
        version: await readVersion(target),
        tenants: await listTenants(target),
        sites: await listSites(target),
        locations: await listLocations(target),
        vlanGroups: await listVlanGroups(target),
        prefixes: await listPrefixes(target),
        vlans: await listVlans(target),
      };
    } finally {
      revealed.value.dispose();
    }
  })();

  const { clients, locationsUpdated } = await withTenant(
    actor,
    async (tx) => {
      await tx`
        SELECT helm.record_netbox_lists(
          ${connectionId}::uuid, ${tx.json(read.tenants.items.map(tenantRecord) as never)},
          ${tx.json(read.sites.items.map(siteRecord) as never)})
      `;
      const [refreshed] = await tx<{ n: number }[]>`SELECT helm.refresh_netbox_locations(${connectionId}::uuid) AS n`;
      const rows = await tx<{ nb_tenant_id: string; organization_id: string }[]>`
        SELECT t.nb_tenant_id, t.organization_id FROM netbox_tenant t
        JOIN organization o ON o.id = t.organization_id
        WHERE t.connection_id = ${connectionId}::uuid AND o.archived_at IS NULL AND o.deleted_at IS NULL
      `;
      return {
        clients: new Map(rows.map((r) => [r.nb_tenant_id, r.organization_id])),
        locationsUpdated: refreshed?.n ?? 0,
      };
    },
    { role: 'worker' },
  );

  const plan = planNetworks({
    sites: read.sites.items,
    locations: read.locations.items,
    vlanGroups: read.vlanGroups.items,
    prefixes: read.prefixes.items,
    vlans: read.vlans.items,
  }, clients);

  const counts: SyncCounts = {
    seen: read.prefixes.items.length + read.vlans.items.length,
    created: 0, updated: 0, unchanged: 0,
    skipped: plan.containers + plan.notMapped + plan.unassigned.count,
    failed: 0, firstError: null,
    version: read.version, containers: plan.containers, notMapped: plan.notMapped,
    unassigned: plan.unassigned, missing: null, locationsUpdated,
  };

  // Prefixes come first in the plan, so a VLAN's own entry is taken over by
  // its new prefix before anything else could claim it.
  for (const network of plan.networks) {
    try {
      // One transaction each, so one bad record cannot undo the rest.
      const outcome = await withTenant(
        actor,
        async (tx) => {
          const [result] = await tx<{ outcome: 'created' | 'updated' | 'unchanged' }[]>`
            SELECT outcome FROM helm.upsert_netbox_network(
              ${connectionId}::uuid, ${clients.get(network.nbTenantId)!}::uuid, ${network.kind},
              ${network.externalId}, ${network.vlanExternalId}, ${network.nbSiteId}, ${network.name},
              ${tx.json(network.values)}, ${tx.json(network.profile as never)})
          `;
          return result?.outcome ?? 'unchanged';
        },
        { role: 'worker' },
      );
      counts[outcome] += 1;
    } catch (error) {
      counts.failed += 1;
      const described = describeError(error);
      counts.firstError ??= `${network.name}: ${String(described.error ?? 'failed')}`;
      log.warn('network not saved', { kind: network.kind, id: network.externalId, ...described });
    }
  }

  if (read.prefixes.complete && read.vlans.complete) {
    counts.missing = await withTenant(
      actor,
      async (tx) => {
        let missing = 0;
        for (const [kind, items] of [['prefix', read.prefixes.items], ['vlan', read.vlans.items]] as const) {
          const [marked] = await tx<{ n: number }[]>`
            SELECT helm.mark_netbox_missing(${connectionId}::uuid, ${kind}, ${items.map((i) => String(i.id))}::text[]) AS n
          `;
          missing += marked?.n ?? 0;
        }
        return missing;
      },
      { role: 'worker' },
    );
  }

  return counts;
}
