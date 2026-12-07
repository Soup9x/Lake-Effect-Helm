import { z } from 'zod';
import { tenantRoute } from '@/lib/api/handler';
import { ApiError } from '@/lib/api/errors';
import { deleteWatchdogToken, listWatchdogTokens, revokeWatchdogToken } from '@/lib/watchdog/status';

/**
 * Revoke a watchdog token (1440): the monitor using it gets 401 at once.
 * With ?permanently=1, delete a token that is already revoked, so it leaves
 * the list. The database refuses to delete a live one.
 */
const idSchema = z.guid();

export const DELETE = tenantRoute(
  async ({ tx, params, request }) => {
    const id = idSchema.safeParse(params.tokenId);
    if (!id.success) throw ApiError.notFound('there is no such token');
    if (new URL(request.url).searchParams.get('permanently') === '1') {
      await deleteWatchdogToken(tx, id.data);
    } else {
      await revokeWatchdogToken(tx, id.data);
    }
    return { tokens: await listWatchdogTokens(tx) };
  },
  { permissions: ['tenant:write'] },
);

export const dynamic = 'force-dynamic';
