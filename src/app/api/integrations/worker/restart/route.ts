import { tenantRoute } from '@/lib/api/handler';
import { readWorkerLiveness, readWorkerRestart } from '@/lib/integrations/worker-liveness';

/**
 * "Restart the worker" (1600). Records the request; the worker reads it on its
 * next heartbeat (every 15 seconds), exits, and Docker starts a fresh one.
 * helm.request_worker_restart() checks the permission: managing any
 * integration, or administering the tenant.
 */
export const POST = tenantRoute(async ({ tx }) => {
  const [row] = await tx<{ at: Date }[]>`SELECT helm.request_worker_restart() AS at`;
  return {
    requestedAt: row?.at.toISOString() ?? null,
    worker: await readWorkerLiveness(tx),
    restart: await readWorkerRestart(tx),
  };
});

/** The worker's state, for a card that is waiting on a restart. */
export const GET = tenantRoute(async ({ tx }) => ({
  worker: await readWorkerLiveness(tx),
  restart: await readWorkerRestart(tx),
}));

export const dynamic = 'force-dynamic';
