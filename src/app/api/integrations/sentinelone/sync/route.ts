import { tenantRoute } from '@/lib/api/handler';
import { ApiError } from '@/lib/api/errors';

/**
 * "Sync now" (1340): makes the connection due and records a queued run; the
 * worker runs it within a minute rather than inside this request.
 */
export const POST = tenantRoute(
  async ({ tx }) => {
    const [row] = await tx<{ request_sentinelone_sync: boolean }[]>`SELECT helm.request_sentinelone_sync()`;
    if (!row?.request_sentinelone_sync) {
      throw ApiError.invalid('SentinelOne is not set up, or syncing is turned off');
    }
    return { queued: true };
  },
  { permissions: ['integration:rmm:manage'] },
);

export const dynamic = 'force-dynamic';
