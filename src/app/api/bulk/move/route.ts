import { z } from 'zod';
import { readJson, tenantRoute } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { MAX_SELECTION, bulkMoveDocuments } from '@/lib/bulk/service';
import { auditBulk, clientsOf } from '@/lib/bulk/audit';

const schema = z.object({
  /** Folders, uploaded files and written documents, in any mix. */
  ids: z.array(z.guid()).min(1).max(MAX_SELECTION),
  /** The destination folder; `null` is the top level of the client's Documents. */
  folderId: z.guid().nullable(),
});

/**
 * POST /api/bulk/move — move a Documents selection into one folder.
 *
 * Behind drag and drop, Cut and Paste, and Move to… on the Documents list. One
 * item or five hundred, it is one transaction: if any of them cannot go (a name
 * already taken there, a folder dropped into its own subfolder, a folder of
 * another client) nothing moves, and the refusal says which rule it was.
 */
export const POST = tenantRoute(
  async ({ tx, request }) => {
    const body = await readJson(request, (raw) => {
      const result = schema.safeParse(raw);
      if (!result.success) {
        throw ApiError.invalid('invalid move request', { issues: zodIssues(result.error) });
      }
      return result.data;
    });

    const outcome = await bulkMoveDocuments(tx, body.ids, body.folderId);

    await auditBulk(tx, {
      action: 'bulk.move',
      target: 'document',
      clients: await clientsOf(tx, 'document', outcome.affected),
      metadata: { count: outcome.affected.length, ids: outcome.affected, folderId: body.folderId },
    });

    return { affected: outcome.affected.length, ids: outcome.affected };
  },
  // The same permission as moving one file or folder through its own PATCH.
  { permissions: ['asset:write'] },
);

export const dynamic = 'force-dynamic';
