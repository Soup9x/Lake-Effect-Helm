import { z } from 'zod';
import { readJson, tenantRoute } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { createWatchdogToken, listWatchdogTokens } from '@/lib/watchdog/status';

/**
 * Watchdog tokens (1440). Gated on tenant:write here and again in the
 * SECURITY DEFINER functions.
 *
 * The token is returned exactly once, in the response that creates it, and
 * never again: only its SHA-256 is stored.
 */
const schema = z.object({ name: z.string().trim().min(1).max(120) });

export const GET = tenantRoute(
  async ({ tx }) => ({ tokens: await listWatchdogTokens(tx) }),
  { permissions: ['tenant:write'] },
);

export const POST = tenantRoute(
  async ({ tx, request }) => {
    const body = await readJson(request, (raw) => {
      const result = schema.safeParse(raw);
      if (!result.success) throw ApiError.invalid('invalid watchdog token', { issues: zodIssues(result.error) });
      return result.data;
    });
    const created = await createWatchdogToken(tx, body.name);
    return { id: created.id, token: created.token, tokens: await listWatchdogTokens(tx) };
  },
  { permissions: ['tenant:write'] },
);

export const dynamic = 'force-dynamic';
