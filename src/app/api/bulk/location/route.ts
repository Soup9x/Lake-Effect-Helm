import { z } from 'zod';
import { readJson, tenantRoute } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { MAX_SELECTION, bulkSetLocation } from '@/lib/bulk/service';
import { auditBulk, clientsOf } from '@/lib/bulk/audit';

const schema = z.object({
  /** A client's entries (configurations, credentials, …) or its contacts. */
  target: z.enum(['node', 'contact']),
  ids: z.array(z.guid()).min(1).max(MAX_SELECTION),
  /** The location to point them at; `null` clears it ("No location"). */
  siteId: z.guid().nullable(),
});

/**
 * POST /api/bulk/location — point a selection at one of the client's locations.
 *
 * Behind "Move to location…" on a client's lists. All or nothing, under the
 * caller's RLS, and only within the location's own client: see
 * bulkSetLocation in lib/bulk/service.ts.
 */
export const POST = tenantRoute(
  async ({ tx, request, identity }) => {
    const body = await readJson(request, (raw) => {
      const result = schema.safeParse(raw);
      if (!result.success) {
        throw ApiError.invalid('invalid location request', { issues: zodIssues(result.error) });
      }
      return result.data;
    });

    const outcome = await bulkSetLocation(tx, body.target, body.ids, body.siteId, identity.actorId);

    await auditBulk(tx, {
      action: 'bulk.set_location',
      target: body.target,
      clients: await clientsOf(tx, body.target, outcome.affected),
      metadata: { count: outcome.affected.length, siteId: body.siteId, ids: outcome.affected },
    });

    return { affected: outcome.affected.length, ids: outcome.affected };
  },
  { permissions: ['asset:write'] },
);

export const dynamic = 'force-dynamic';
