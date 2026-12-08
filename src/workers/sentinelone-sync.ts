/**
 * SentinelOne agent sync (1340), Action1's sync (1160) for SentinelOne.
 *
 * Which connections are due is helm.sync_due(…, 'sentinelone')'s answer, and
 * each run is opened with begin_sync_run (which takes over a queued Sync now
 * and closes a run cut short, 1260/1310) and closed with finish_sync_run.
 *
 * WHAT THIS MUST NEVER DO, and where that is enforced:
 *
 *   OVERWRITE A PERSON'S EDIT. helm.upsert_sentinelone_device() names only the
 *   observed columns in its UPDATE, and skips any a person has changed since
 *   the sync last wrote it.
 *
 *   IMPORT INTO THE WRONG CLIENT. Only the agents of sites a person has mapped
 *   to a client are even fetched. Unmapped is skipped, and so is a client
 *   somebody archived.
 *
 *   DELETE DOCUMENTATION. An agent gone from SentinelOne, or decommissioned
 *   there, stays in Helm; its last-seen time stops moving, which says so.
 *
 *   FAIL A RUN OVER THREATS. The unresolved threats (1360) are read after
 *   the agents; if SentinelOne refuses them the run is partial, says why, and
 *   the last list Helm had is kept rather than emptied.
 *
 *   SEND THE TOKEN ANYWHERE BUT SENTINELONE. The connection's address is held
 *   to *.sentinelone.net by a trigger, and the token is revealed through the
 *   audited path with purpose 'integration', one audit row per run.
 */
import { withTenant, db } from '../lib/db/client';
import type { Job, JobContext, JobResult } from './runtime';
import { describeError } from './runtime';
import { getSecretService } from '../lib/services';
import {
  SentinelOneError, listAgents, listSites, listThreats, type SentinelOneAgent, type SentinelOneTarget,
} from '../lib/sentinelone/client';
import { isRetired, mapAgent, mapProfile, mapThreat, type ThreatRecord } from '../lib/sentinelone/devices';
import { siteRecord, type SiteRecord } from '../lib/sentinelone/sites';

interface DueRow {
  tenant_id: string;
  worker_actor_id: string;
  connection_id: string;
  provider: string;
  display_name: string;
}

type Actor = { tenantId: string; actorId: string; actorType: 'service_account' };

export function sentinelOneSyncJob(): Job {
  return {
    name: 'sentinelone.sync',
    // The granularity of "due", not the sync rate: each connection's own
    // interval decides that, in sync_due().
    everyMs: 60 * 1000,
    lockKey: 0x48_45_4c_4d_14,
    run: syncSentinelOne,
  };
}

async function syncSentinelOne(ctx: JobContext): Promise<JobResult> {
  const due = (await db('worker')<DueRow[]>`SELECT * FROM helm.sync_due(25, 'sentinelone')`)
    .filter((row) => row.provider === 'sentinelone');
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
            ${counts.failed > 0 || counts.threatsError ? 'partial' : 'success'}::sync_run_status,
            ${counts.seen}, ${counts.created}, ${counts.updated}, ${counts.skipped}, ${counts.failed},
            NULL,
            ${runWarning(counts)},
            ${tx.json({
              unchanged: counts.unchanged, sites: counts.sites, mapped_sites: counts.mappedSites,
              retired: counts.retired, threats: counts.threats,
              reinstalled: counts.reinstalled, superseded: counts.superseded,
            })})
        `,
        { role: 'worker' },
      );
      log.info('synced', { ...counts });
    } catch (error) {
      totals.failed += 1;
      const message = error instanceof SentinelOneError
        ? `${error.message}${error.remedy ? ` — ${error.remedy}` : ''}`
        : String(describeError(error).error ?? 'sync failed');
      log.warn('sync failed', { kind: error instanceof SentinelOneError ? error.kind : 'unknown', ...describeError(error) });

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
  seen: number;
  created: number;
  updated: number;
  unchanged: number;
  /** Agents of a site nobody mapped, or decommissioned. */
  skipped: number;
  failed: number;
  sites: number;
  mappedSites: number;
  retired: number;
  /** Agents recognised as a reinstall of a linked one (1500). */
  reinstalled: number;
  /** Agents replaced on their device, skipped (1500). */
  superseded: number;
  firstError: string | null;
  /** Unresolved threats stored, or null when they could not be read. */
  threats: number | null;
  threatsError: string | null;
}

function runWarning(counts: SyncCounts): string | null {
  const parts = [
    counts.failed > 0 ? `${counts.failed} agent(s) could not be saved: ${counts.firstError}` : null,
    counts.threatsError ? `Threats could not be read: ${counts.threatsError}` : null,
  ].filter((p): p is string => p !== null);
  return parts.length > 0 ? parts.join(' · ') : null;
}

async function mappedSites(connectionId: string, actor: Actor): Promise<Map<string, string>> {
  return withTenant(
    actor,
    async (tx) => {
      const rows = await tx<{ s1_site_id: string; organization_id: string }[]>`
        SELECT s.s1_site_id, s.organization_id FROM sentinelone_site s
        JOIN organization o ON o.id = s.organization_id
        WHERE s.connection_id = ${connectionId}::uuid
          AND o.archived_at IS NULL AND o.deleted_at IS NULL
      `;
      return new Map(rows.map((r) => [r.s1_site_id, r.organization_id]));
    },
    { role: 'worker' },
  );
}

async function syncOne(connectionId: string, actor: Actor, log: JobContext['log']): Promise<SyncCounts> {
  const connection = await withTenant(
    actor,
    async (tx) => {
      const [found] = await tx<{ base_url: string; token_id: string | null }[]>`
        SELECT base_url, credential_secret_ids ->> 'api_token' AS token_id
        FROM integration_connection WHERE id = ${connectionId}::uuid
      `;
      return found;
    },
    { role: 'worker' },
  );
  if (!connection?.token_id) {
    throw new SentinelOneError('the connection has no API token', 'unauthorized',
      'Save one under Administration → Integrations → SentinelOne.');
  }

  const revealed = await getSecretService().reveal(actor, connection.token_id, {
    purpose: 'integration',
    role: 'worker',
    reason: 'SentinelOne agent sync',
  });

  let sites: SiteRecord[];
  let agents: SentinelOneAgent[] = [];
  let threats: ThreatRecord[] | null = [];
  let threatsError: string | null = null;
  let mapping: Map<string, string>;
  try {
    const target: SentinelOneTarget = {
      baseUrl: connection.base_url,
      // Lives for the requests below and is disposed in the finally.
      apiToken: revealed.value.expose(),
      // A run is unattended: wait out a console that is briefly away.
      retryPassingFailures: true,
    };
    sites = (await listSites(target)).map(siteRecord);

    await withTenant(
      actor,
      async (tx) => tx`SELECT helm.record_sentinelone_sites(${connectionId}::uuid, ${tx.json(sites as never)})`,
      { role: 'worker' },
    );
    mapping = await mappedSites(connectionId, actor);

    // Only the mapped sites' agents are fetched: nobody else's machines are
    // even read.
    const known = new Set(sites.map((s) => s.id));
    const wanted = [...mapping.keys()].filter((id) => known.has(id));
    if (wanted.length > 0) {
      agents = await listAgents(target, wanted);
      // Best effort: the agents are the sync; threats are what it adds.
      try {
        threats = (await listThreats(target, wanted)).map(mapThreat);
      } catch (error) {
        threats = null;
        threatsError = error instanceof SentinelOneError
          ? `${error.message}${error.remedy ? ` — ${error.remedy}` : ''}`
          : String(describeError(error).error ?? 'failed');
        log.warn('threats not read', describeError(error));
      }
    }
  } finally {
    revealed.value.dispose();
  }

  const counts: SyncCounts = {
    seen: agents.length, created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0,
    sites: sites.length, mappedSites: mapping.size, retired: 0, reinstalled: 0, superseded: 0, firstError: null,
    threats: null, threatsError,
  };

  for (const agent of agents) {
    const mapped = mapAgent(agent);
    const organizationId = mapped.siteId ? mapping.get(mapped.siteId) : undefined;
    if (!organizationId || isRetired(agent)) {
      if (isRetired(agent)) {
        counts.retired += 1;
        // Say so on the device it was linked to, if any (1500), so the device
        // reads "decommissioned in SentinelOne" rather than just going quiet.
        await withTenant(
          actor,
          async (tx) => tx`SELECT helm.mark_agent_retired(${connectionId}::uuid, 'sentinelone_agent', ${mapped.externalId})`,
          { role: 'worker' },
        ).catch((error) => log.warn('could not mark agent retired', describeError(error)));
      }
      counts.skipped += 1;
      continue;
    }

    try {
      // One transaction per agent, so one bad record cannot undo the rest.
      const profile = { ...mapProfile(agent), helmClientId: organizationId };
      const outcome = await withTenant(
        actor,
        async (tx) => {
          // A reinstalled agent takes over its device's link; the agent it
          // replaced is skipped from then on (1500).
          const [claim] = await tx<{ claim: string }[]>`
            SELECT helm.claim_agent(
              ${connectionId}::uuid, 'sentinelone_agent', ${organizationId}::uuid, ${mapped.externalId},
              ${(mapped.values.serial_number as string | undefined) ?? null},
              ${profile.lastActiveAt ?? null}::timestamptz, ${profile.registeredAt ?? null}::timestamptz) AS claim
          `;
          if (claim?.claim === 'superseded') return 'superseded' as const;
          const [result] = await tx<{ outcome: 'created' | 'updated' | 'unchanged' }[]>`
            SELECT outcome FROM helm.upsert_sentinelone_device(
              ${connectionId}::uuid, ${organizationId}::uuid, ${mapped.externalId},
              ${mapped.sha256}, ${mapped.name}, ${mapped.deviceType}::device_type,
              ${tx.json(mapped.values)}, ${tx.json(profile as never)})
          `;
          if (claim?.claim === 'reinstalled') counts.reinstalled += 1;
          return result?.outcome ?? 'unchanged';
        },
        { role: 'worker' },
      );
      if (outcome === 'superseded') {
        counts.superseded += 1;
        counts.skipped += 1;
      } else {
        counts[outcome] += 1;
      }
    } catch (error) {
      counts.failed += 1;
      const described = describeError(error);
      counts.firstError ??= `${mapped.name}: ${String(described.error ?? 'failed')}`;
      log.warn('agent not saved', { agent: mapped.externalId, ...described });
    }
  }

  // After the agents, so a threat's machine is already documented when the
  // dashboard joins the two. Kept as it was when the threats were not read.
  if (threats) {
    const list = threats;
    counts.threats = await withTenant(
      actor,
      async (tx) => {
        const [stored] = await tx<{ record_sentinelone_threats: number }[]>`
          SELECT helm.record_sentinelone_threats(${connectionId}::uuid, ${tx.json(list as never)})
        `;
        return stored?.record_sentinelone_threats ?? 0;
      },
      { role: 'worker' },
    );
  }

  return counts;
}
