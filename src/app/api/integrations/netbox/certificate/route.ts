import { z } from 'zod';
import { readJson, tenantRoute } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { BASE_URL, NetBoxError, readCertificate } from '@/lib/netbox/client';

/**
 * The certificate a NetBox address presents (1630), so a person can compare it
 * with the one they installed and decide to trust it. Connects, reads the
 * certificate and hangs up: nothing is sent, so no credential is involved.
 */
const schema = z.object({
  baseUrl: z.string().trim()
    .transform((v) => v.replace(/\/+$/, ''))
    .pipe(z.string().regex(BASE_URL, 'an https address, like https://netbox.example.com')),
});

export const POST = tenantRoute(
  async ({ request }) => {
    const body = await readJson(request, (raw) => {
      const result = schema.safeParse(raw);
      if (!result.success) throw ApiError.invalid('invalid address', { issues: zodIssues(result.error) });
      return result.data;
    });
    try {
      return { certificate: await readCertificate(body.baseUrl) };
    } catch (error) {
      if (error instanceof NetBoxError) {
        throw ApiError.invalid(error.message, { kind: error.kind, ...(error.remedy ? { remedy: error.remedy } : {}) });
      }
      throw error;
    }
  },
  { permissions: ['integration:network:manage'] },
);

export const dynamic = 'force-dynamic';
