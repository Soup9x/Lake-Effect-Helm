import { z } from 'zod';
import { readJson, tenantRoute } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';

const schema = z.object({
  /** The device that stays. */
  keep: z.guid(),
  /** The device given up: its integration links move to `keep`, then it is archived. */
  other: z.guid(),
});

/**
 * POST /api/devices/merge — one machine documented twice becomes one.
 *
 * helm.merge_devices (1500) does the work and the checks: same client, both
 * live, asset:write across all clients. The device given up is archived, so
 * Restore brings it back (without the links that moved).
 */
export const POST = tenantRoute(
  async ({ tx, request }) => {
    const body = await readJson(request, (raw) => {
      const result = schema.safeParse(raw);
      if (!result.success) throw ApiError.invalid('invalid merge request', { issues: zodIssues(result.error) });
      return result.data;
    });
    if (body.keep === body.other) throw ApiError.invalid('pick two different devices');

    try {
      const [row] = await tx<{ result: { kept: string; archived: string; moved: number; superseded: number } }[]>`
        SELECT helm.merge_devices(${body.keep}::uuid, ${body.other}::uuid) AS result
      `;
      return row?.result ?? null;
    } catch (error) {
      const code = (error as { code?: string }).code;
      const message = (error as { message?: string }).message?.replace(/^helm: /, '') ?? 'could not merge';
      if (code === '23514') throw ApiError.invalid(message);
      if (code === 'P0002') throw ApiError.notFound(message);
      throw error;
    }
  },
  { permissions: ['asset:write'] },
);

export const dynamic = 'force-dynamic';
