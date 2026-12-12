import { z } from 'zod';
import { readJson, tenantRoute } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { readHostDisk } from '@/lib/system/disk';

const schema = z.object({
  warnPercent: z.number().int().min(0).max(50),
  warnGb: z.number().int().min(0).max(10000),
  notify: z.boolean(),
});

/**
 * Free disk space on the Helm server (1510): what was last measured, and when
 * to warn. Reading needs tenant:write or audit:read (the function refuses
 * anybody else); changing the levels needs tenant:write.
 */
export const GET = tenantRoute(async ({ tx }) => {
  const view = await readHostDisk(tx);
  if (!view) throw ApiError.forbidden('the server’s disk space is shown to administrators');
  return view;
});

export const PUT = tenantRoute(
  async ({ tx, request }) => {
    const body = await readJson(request, (raw) => {
      const result = schema.safeParse(raw);
      if (!result.success) throw ApiError.invalid('invalid disk space settings', { issues: zodIssues(result.error) });
      return result.data;
    });
    await tx`SELECT helm.set_host_disk_setting(${body.warnPercent}::int, ${body.warnGb}::int, ${body.notify})`;
    return readHostDisk(tx);
  },
  { permissions: ['tenant:write'] },
);

export const dynamic = 'force-dynamic';
