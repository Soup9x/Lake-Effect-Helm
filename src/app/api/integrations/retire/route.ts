import { z } from 'zod';
import { readJson, tenantRoute } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { RETIRABLE_PROVIDERS, type RetirePreview, type RetireResult } from '@/lib/integrations/retire';

/**
 * Retire NinjaOne, Action1 or SentinelOne (1370).
 *
 * GET ?provider= says what retiring would do and changes nothing. POST does
 * it, with the provider's name typed back as `confirm`. Both are gated on
 * integration:rmm:manage here and again inside the database functions.
 */
const provider = z.enum(RETIRABLE_PROVIDERS);

export const GET = tenantRoute(
  async ({ tx, request }) => {
    const parsed = provider.safeParse(new URL(request.url).searchParams.get('provider'));
    if (!parsed.success) throw ApiError.invalid('provider is one of ninja_one, action1, sentinelone');
    const [row] = await tx<{ preview: RetirePreview }[]>`
      SELECT helm.preview_retire_integration(${parsed.data}) AS preview
    `;
    return row!.preview;
  },
  { permissions: ['integration:rmm:manage'] },
);

const schema = z.object({
  provider,
  confirm: z.string().trim().min(1).max(100),
});

export const POST = tenantRoute(
  async ({ tx, request }) => {
    const body = await readJson(request, (raw) => {
      const result = schema.safeParse(raw);
      if (!result.success) throw ApiError.invalid('invalid request', { issues: zodIssues(result.error) });
      return result.data;
    });
    const [row] = await tx<{ result: RetireResult }[]>`
      SELECT helm.retire_integration(${body.provider}, ${body.confirm}) AS result
    `;
    return row!.result;
  },
  { permissions: ['integration:rmm:manage'] },
);

export const dynamic = 'force-dynamic';
