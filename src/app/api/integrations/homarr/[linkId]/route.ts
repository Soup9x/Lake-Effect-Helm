import { z } from 'zod';
import { tenantRoute } from '@/lib/api/handler';
import { ApiError } from '@/lib/api/errors';
import { deleteBoardLink, listBoardLinks, revokeBoardLink } from '@/lib/homarr/board';

/**
 * Revoke a Homarr board link (1240): the page stops working at once.
 * With ?permanently=1, delete a link that is already revoked (1380), so it
 * leaves the list. The database refuses to delete a live one.
 */
const idSchema = z.guid();

export const DELETE = tenantRoute(
  async ({ tx, params, request }) => {
    const id = idSchema.safeParse(params.linkId);
    if (!id.success) throw ApiError.notFound('there is no such link');
    if (new URL(request.url).searchParams.get('permanently') === '1') {
      await deleteBoardLink(tx, id.data);
    } else {
      await revokeBoardLink(tx, id.data);
    }
    return { links: await listBoardLinks(tx) };
  },
  { permissions: ['tenant:write'] },
);

export const dynamic = 'force-dynamic';
