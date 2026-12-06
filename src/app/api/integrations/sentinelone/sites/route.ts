import { z } from 'zod';
import { readJson, tenantRoute } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { clientNamedLike } from '@/lib/integrations/client-for';
import { readSentinelOneSettings } from '@/lib/sentinelone/queries';
import { clientNameForSite } from '@/lib/sentinelone/sites';

/**
 * Which client each SentinelOne site imports to (1340). Null is "Don't
 * import"; what was already imported stays, as the client's own
 * documentation. 'new' imports it to a client named after the site (or its
 * account, for a lone or "Default site"), created if Helm has none.
 */
const schema = z.object({
  mappings: z.array(z.object({
    siteId: z.string().trim().min(1).max(100),
    organizationId: z.union([z.guid(), z.literal('new')]).nullable(),
  })).min(1).max(1000),
});

export const PUT = tenantRoute(
  async ({ tx, request, session, identity }) => {
    const body = await readJson(request, (raw) => {
      const result = schema.safeParse(raw);
      if (!result.success) throw ApiError.invalid('invalid site mapping', { issues: zodIssues(result.error) });
      return result.data;
    });

    const current = await readSentinelOneSettings(tx);
    if (!current.connection) throw ApiError.notFound('SentinelOne is not set up');

    if (body.mappings.some((m) => m.organizationId === 'new') && !session.permissions.includes('organization:write')) {
      throw ApiError.forbidden('creating clients requires organization:write');
    }

    for (const mapping of body.mappings) {
      let organizationId = mapping.organizationId;
      if (organizationId === 'new') {
        const site = current.sites.find((s) => s.siteId === mapping.siteId);
        if (!site) throw ApiError.notFound(`SentinelOne has no site ${mapping.siteId}`);
        organizationId = await clientNamedLike(
          tx, identity, clientNameForSite(site, current.sites), `s1-${site.siteId.slice(-8)}`);
      }

      const [row] = await tx<{ map_sentinelone_site: boolean }[]>`
        SELECT helm.map_sentinelone_site(
          ${current.connection.id}::uuid, ${mapping.siteId}, ${organizationId}::uuid)
      `;
      if (!row?.map_sentinelone_site) {
        throw ApiError.notFound(`SentinelOne has no site ${mapping.siteId}`);
      }
    }

    return readSentinelOneSettings(tx);
  },
  { permissions: ['integration:rmm:manage'] },
);

export const dynamic = 'force-dynamic';
