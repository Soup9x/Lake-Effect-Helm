/**
 * NetBox sync (1630, 1640): prefixes and VLANs as each client's networks, with
 * the addresses in them, and circuits as their ISP circuits.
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
  NetBoxError, listAddresses, listCircuits, listIfAllowed, listLocations, listPrefixes, listProviders, listRanges,
  listSites, listTenants, listVlanGroups, listVlans, readVersion,
  type NetBoxTarget,
} from '../lib/netbox/client';
import { AddressIndex } from '../lib/netbox/addresses';
import { addressRecord, planCircuits } from '../lib/netbox/circuits';
import { EXAMPLES, planNetworks, siteRecord, tenantRecord, type Unassigned } from '../lib/netbox/networks';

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
      const problems = [
        ...(counts.failed > 0 ? [`${counts.failed} of the records could not be saved: ${counts.firstError}.`] : []),
        ...(counts.notReadable.length > 0
          ? [`The token may not read ${listed(counts.notReadable)}, so those were left as they were. Give its user permission to view them in NetBox.`] : []),
      ];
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
            ${problems.length > 0 ? 'partial' : 'success'}::sync_run_status,
            ${counts.seen}, ${counts.created}, ${counts.updated}, ${counts.skipped}, ${counts.failed},
            NULL,
            ${problems.length > 0 ? problems.join(' ') : null},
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

const listed = (words: string[]) =>
  (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} or ${words.at(-1)}`);

interface SyncCounts {
  /** Prefixes, VLANs and circuits NetBox listed. */
  seen: number;
  created: number;
  updated: number;
  unchanged: number;
  /** Containers, circuits not in service, and anything whose tenant is not imported or not known. */
  skipped: number;
  failed: number;
  firstError: string | null;
  version: string;
  containers: number;
  notMapped: number;
  unassigned: Unassigned;
  /** What the token has no permission for, in words. */
  notReadable: string[];
  /** Linked records NetBox no longer has. What was not read completely is not judged. */
  missing: number;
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
        addresses: await listIfAllowed(listAddresses(target)),
        ranges: await listIfAllowed(listRanges(target)),
        circuits: await listIfAllowed(listCircuits(target)),
        providers: await listIfAllowed(listProviders(target)),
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

  const circuitPlan = planCircuits({
    sites: read.sites.items, locations: read.locations.items, circuits: read.circuits?.items ?? [],
  }, clients);

  const counts: SyncCounts = {
    seen: read.prefixes.items.length + read.vlans.items.length + (read.circuits?.items.length ?? 0),
    created: 0, updated: 0, unchanged: 0,
    skipped: plan.containers + plan.notMapped + plan.unassigned.count
      + circuitPlan.notMapped + circuitPlan.unassigned.count,
    failed: 0, firstError: null,
    version: read.version, containers: plan.containers, notMapped: plan.notMapped + circuitPlan.notMapped,
    unassigned: {
      count: plan.unassigned.count + circuitPlan.unassigned.count,
      examples: [...plan.unassigned.examples, ...circuitPlan.unassigned.examples].slice(0, EXAMPLES),
    },
    notReadable: [
      ...(read.addresses ? [] : ['IP addresses']), ...(read.ranges ? [] : ['IP ranges']),
      ...(read.circuits ? [] : ['circuits']), ...(read.providers ? [] : ['providers']),
    ],
    missing: 0, locationsUpdated,
  };
  const failed = (what: string, id: string, error: unknown) => {
    counts.failed += 1;
    const described = describeError(error);
    counts.firstError ??= `${what}: ${String(described.error ?? 'failed')}`;
    log.warn('record not saved', { what, id, ...described });
  };

  // A list is replaced whole, so with half of it unreadable or changing under
  // the read, what Helm has stays.
  const inside = read.addresses?.complete && read.ranges?.complete
    ? new AddressIndex([
      ...read.addresses.items.map((row) => ({ kind: 'address' as const, row })),
      ...read.ranges.items.map((row) => ({ kind: 'range' as const, row })),
    ], (item) => (item.kind === 'address'
      ? { vrf: item.row.vrf?.id ?? null, first: item.row.address ?? '', last: item.row.address ?? '' }
      : { vrf: item.row.vrf?.id ?? null, first: item.row.start_address ?? '', last: item.row.end_address ?? '' }))
    : null;

  // Prefixes come first in the plan, so a VLAN's own entry is taken over by
  // its new prefix before anything else could claim it.
  for (const network of plan.networks) {
    const organizationId = clients.get(network.nbTenantId)!;
    try {
      // One transaction each, so one bad record cannot undo the rest.
      const outcome = await withTenant(
        actor,
        async (tx) => {
          const [result] = await tx<{ outcome: 'created' | 'updated' | 'unchanged' }[]>`
            SELECT outcome FROM helm.upsert_netbox_network(
              ${connectionId}::uuid, ${organizationId}::uuid, ${network.kind},
              ${network.externalId}, ${network.vlanExternalId}, ${network.nbSiteId}, ${network.name},
              ${tx.json(network.values)}, ${tx.json(network.profile as never)})
          `;
          if (inside && network.kind === 'prefix') {
            const rows = inside.within(network.vrfId, network.values.cidr ?? '')
              .map((item) => addressRecord(item, organizationId, clients));
            await tx`
              SELECT helm.record_netbox_addresses(${connectionId}::uuid, ${network.externalId}, ${tx.json(rows as never)})
            `;
          }
          return result?.outcome ?? 'unchanged';
        },
        { role: 'worker' },
      );
      counts[outcome] += 1;
    } catch (error) {
      failed(network.name, network.externalId, error);
    }
  }

  // Each client's vendor for a provider, once, before the circuits that name it.
  const vendors = new Map<string, string | null>();
  const descriptions = new Map(read.providers?.items.map((p) => [String(p.id), p.description?.trim()]));
  const vendorOf = async (organizationId: string, provider: { id: string; name: string }): Promise<string | null> => {
    const key = `${provider.id}@${organizationId}`;
    const known = vendors.get(key);
    if (known !== undefined) return known;
    const description = descriptions.get(provider.id);
    try {
      const vendor = await withTenant(
        actor,
        async (tx) => {
          const [result] = await tx<{ node_id: string; outcome: 'created' | 'updated' | 'unchanged' }[]>`
            SELECT node_id, outcome FROM helm.upsert_netbox_vendor(
              ${connectionId}::uuid, ${organizationId}::uuid, ${provider.id}, ${provider.name},
              ${tx.json({ kind: 'provider', id: provider.id, provider: provider.name, ...(description ? { description } : {}) })})
          `;
          return result!;
        },
        { role: 'worker' },
      );
      counts[vendor.outcome] += 1;
      vendors.set(key, vendor.node_id);
      return vendor.node_id;
    } catch (error) {
      failed(provider.name, provider.id, error);
      vendors.set(key, null);
      return null;
    }
  };

  for (const circuit of circuitPlan.circuits) {
    const organizationId = clients.get(circuit.nbTenantId)!;
    try {
      const vendorId = circuit.create && circuit.provider ? await vendorOf(organizationId, circuit.provider) : null;
      const outcome = await withTenant(
        actor,
        async (tx) => {
          const [result] = await tx<{ outcome: 'created' | 'updated' | 'unchanged' | 'skipped' }[]>`
            SELECT outcome FROM helm.upsert_netbox_circuit(
              ${connectionId}::uuid, ${organizationId}::uuid, ${circuit.externalId}, ${vendorId}::uuid,
              ${circuit.nbSiteId}, ${circuit.create}, ${circuit.name},
              ${tx.json(circuit.values)}, ${tx.json(circuit.profile as never)})
          `;
          return result?.outcome ?? 'unchanged';
        },
        { role: 'worker' },
      );
      counts[outcome] += 1;
    } catch (error) {
      failed(circuit.name, circuit.externalId, error);
    }
  }

  // Prefixes and VLANs together: a VLAN's entry can become its prefix's.
  const judged = [
    ...(read.prefixes.complete && read.vlans.complete
      ? [['prefix', read.prefixes.items], ['vlan', read.vlans.items]] as const : []),
    ...(read.circuits?.complete ? [['circuit', read.circuits.items]] as const : []),
    ...(read.providers?.complete ? [['provider', read.providers.items]] as const : []),
  ];
  counts.missing = await withTenant(
    actor,
    async (tx) => {
      let missing = 0;
      for (const [kind, items] of judged) {
        const [marked] = await tx<{ n: number }[]>`
          SELECT helm.mark_netbox_missing(${connectionId}::uuid, ${kind}, ${items.map((i) => String(i.id))}::text[]) AS n
        `;
        missing += marked?.n ?? 0;
      }
      return missing;
    },
    { role: 'worker' },
  );

  return counts;
}
