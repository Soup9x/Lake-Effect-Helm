import { z } from 'zod';
import { tenantRoute } from '@/lib/api/handler';
import { ApiError } from '@/lib/api/errors';
import {
  loadLifecycleDevices, matchesFilter, readIssueFilter, sortForAction,
} from '@/lib/lifecycle/queries';
import { lifecycleCsv } from '@/lib/lifecycle/csv';

/**
 * GET /api/lifecycle/export?client=<id>&issue=<filter> — the Lifecycle page's
 * list as CSV, every row (the page shows the first 500). RLS scopes it like
 * the page, so a client-side user downloads only their own devices.
 */
export const GET = tenantRoute(async ({ tx, request }) => {
  const url = new URL(request.url);
  const client = url.searchParams.get('client') || null;
  if (client && !z.guid().safeParse(client).success) throw ApiError.invalid('invalid client');
  const filter = readIssueFilter(url.searchParams.get('issue') ?? undefined);

  const devices = sortForAction(
    (await loadLifecycleDevices(tx, { organizationId: client })).filter((d) => matchesFilter(d, filter)),
  );
  const day = new Date().toISOString().slice(0, 10);
  return new Response(lifecycleCsv(devices), {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="helm-device-lifecycle-${day}.csv"`,
      'cache-control': 'no-store',
    },
  });
});
