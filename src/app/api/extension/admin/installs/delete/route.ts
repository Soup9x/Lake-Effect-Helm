import { z } from 'zod';
import { readJson, tenantRoute } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { deleteInactiveBrowsers } from '@/lib/extension/pairing';

const deleteSchema = z.object({ id: z.guid().nullable().optional() });

/**
 * POST /api/extension/admin/installs/delete — from Administration → Browser
 * extensions, delete removed and lapsed pairings for good (1410): the one
 * named by `id`, or every one in the tenant without one.
 *
 * user:write, from a session. A live pairing is refused (400): revoke it
 * first, so deleting is never what signs somebody's extension out.
 */
export const POST = tenantRoute(async ({ tx, request, identity }) => {
  if (identity.method === 'api_token') {
    throw ApiError.forbidden('delete a paired browser from a signed-in Helm tab');
  }
  const body = await readJson(request, (raw) => {
    const result = deleteSchema.safeParse(raw ?? {});
    if (!result.success) throw ApiError.invalid('not a paired browser id', { issues: zodIssues(result.error) });
    return result.data;
  });
  const deleted = await deleteInactiveBrowsers(tx, body.id ?? null);
  if (body.id && deleted === 0) throw ApiError.notFound('no such paired browser');
  return { deleted };
}, { permissions: ['user:write'] });

export const dynamic = 'force-dynamic';
