/**
 * Free disk space on the Helm server (1510).
 *
 * Every five minutes: measure the filesystems under this container's volumes
 * and root (see lib/system/disk.ts), record them, then for each tenant judge
 * every disk the worker and the backup service last measured against that
 * tenant's warning levels. When one is low, helm.note_host_disk() writes the
 * audit event host.disk_low (at most once a day while it lasts), and the
 * ordinary fan-out rings the bell and tells any subscribed channel.
 */
import { db, withTenant } from '../lib/db/client';
import {
  combineSources, lowDiskNotice, measureDisks, workerDiskPaths, worstLowDisk, type DiskSource,
} from '../lib/system/disk';
import type { Job, JobContext, JobResult } from './runtime';
import { describeError } from './runtime';

export function hostDiskJob(): Job {
  return {
    name: 'host.disk',
    everyMs: 5 * 60 * 1000,
    lockKey: 0x48_45_4c_4d_16,
    run: checkDisks,
  };
}

interface TenantRow {
  tenant_id: string;
  worker_actor_id: string;
  warn_percent: number;
  warn_gb: number;
  notify: boolean;
}

async function checkDisks(ctx: JobContext): Promise<JobResult> {
  const disks = await measureDisks(workerDiskPaths());
  const [size] = await db('worker')<{ bytes: string | null }[]>`
    SELECT pg_database_size(current_database())::text AS bytes
  `;
  const [recorded] = await db('worker')<{ sources: DiskSource[] }[]>`
    SELECT helm.record_host_disk('worker', ${db('worker').json(disks as never)}, ${size?.bytes ?? null}::bigint) AS sources
  `;
  const all = combineSources(recorded?.sources ?? []);

  const tenants = await db('worker')<TenantRow[]>`SELECT * FROM helm.host_disk_tenants()`;
  let raised = 0;
  for (const t of tenants) {
    const limits = { warnPercent: t.warn_percent, warnGb: t.warn_gb };
    const worst = worstLowDisk(all, limits);
    try {
      const sent = await withTenant(
        { tenantId: t.tenant_id, actorId: t.worker_actor_id, actorType: 'service_account' },
        async (tx) => {
          const [row] = await tx<{ sent: boolean }[]>`
            SELECT helm.note_host_disk(${worst ? tx.json(lowDiskNotice(worst, limits)) : null}::jsonb) AS sent
          `;
          return row?.sent ?? false;
        },
        { role: 'worker' },
      );
      if (sent) raised += 1;
    } catch (error) {
      ctx.log.warn('could not record low disk space', { tenant: t.tenant_id, ...describeError(error) });
    }
  }
  if (raised > 0) ctx.log.warn('low disk space', { tenants: raised });
  return { counts: { disks: disks.length, raised } };
}
