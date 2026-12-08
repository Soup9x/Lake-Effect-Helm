/**
 * The bell for devices that stopped checking in (1500).
 *
 * Hourly, across tenants, through the SECURITY DEFINER sweep: for tenants that
 * turned it on under Integrations → Device check-ins, devices whose newest
 * agent crossed the threshold since the last pass become one bell row per
 * pass, for people who get "The machinery needs looking at". Each device is
 * announced once; the sweep records how far it has looked.
 */
import { db } from '../lib/db/client';
import type { Job, JobContext, JobResult } from './runtime';

export function deviceCheckinNoticesJob(): Job {
  return {
    name: 'devices.checkin_notices',
    everyMs: 60 * 60 * 1000,
    lockKey: 0x48_45_4c_4d_15,
    run: raiseNotices,
  };
}

async function raiseNotices(ctx: JobContext): Promise<JobResult> {
  const [row] = await db('worker')<{ raised: number }[]>`
    SELECT helm.raise_device_checkin_notices() AS raised
  `;
  const raised = Number(row?.raised ?? 0);
  if (raised > 0) ctx.log.info('raised', { notifications: raised });
  return { counts: { raised }, idle: raised === 0 };
}
