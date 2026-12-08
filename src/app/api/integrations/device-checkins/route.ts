import { z } from 'zod';
import { readJson, tenantRoute } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { readCheckinSetting } from '@/lib/devices/checkins';

const schema = z.object({
  staleAfterDays: z.number().int().min(1).max(365),
  notify: z.boolean(),
});

/** Device check-in settings (1500): when an agent counts as quiet, and the bell. */
export const GET = tenantRoute(async ({ tx }) => readCheckinSetting(tx));

export const PUT = tenantRoute(
  async ({ tx, request }) => {
    const body = await readJson(request, (raw) => {
      const result = schema.safeParse(raw);
      if (!result.success) throw ApiError.invalid('invalid check-in settings', { issues: zodIssues(result.error) });
      return result.data;
    });
    await tx`SELECT helm.set_device_checkin_setting(${body.staleAfterDays}::int, ${body.notify})`;
    return readCheckinSetting(tx);
  },
  { permissions: ['tenant:write'] },
);

export const dynamic = 'force-dynamic';
