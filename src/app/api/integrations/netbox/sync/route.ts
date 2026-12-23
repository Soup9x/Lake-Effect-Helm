import { tenantRoute } from '@/lib/api/handler';
import { ApiError } from '@/lib/api/errors';

/**
 * "Sync now" (1630): makes the connection due and records a queued run; the
 * worker runs it within a minute rather than inside this request.
 */
export const POST = tenantRoute(
  async ({ tx }) => {
    const [row] = await tx<{ queued: boolean }[]>`SELECT helm.request_netbox_sync() AS queued`;
    if (!row?.queued) throw ApiError.invalid('NetBox is not set up, or syncing is turned off');
    return { queued: true };
  },
  { permissions: ['integration:network:manage'] },
);

export const dynamic = 'force-dynamic';
