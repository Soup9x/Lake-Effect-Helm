import { z } from 'zod';
import { readJson, tenantRoute } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { clientNamedLike } from '@/lib/integrations/client-for';
import { readNetBoxSettings } from '@/lib/netbox/queries';

/**
 * Which client each NetBox tenant imports to (1630). Null is "Don't import";
 * what was already imported stays, as the client's own documentation. 'new'
 * imports it to a client of the same name, created if Helm has none.
 */
const schema = z.object({
  mappings: z.array(z.object({
    tenantId: z.string().trim().min(1).max(100),
    organizationId: z.union([z.guid(), z.literal('new')]).nullable(),
  })).min(1).max(1000),
});

export const PUT = tenantRoute(
  async ({ tx, request, session, identity }) => {
    const body = await readJson(request, (raw) => {
      const result = schema.safeParse(raw);
      if (!result.success) throw ApiError.invalid('invalid tenant mapping', { issues: zodIssues(result.error) });
      return result.data;
    });

    const current = await readNetBoxSettings(tx);
    if (!current.connection) throw ApiError.notFound('NetBox is not set up');

    if (body.mappings.some((m) => m.organizationId === 'new') && !session.permissions.includes('organization:write')) {
      throw ApiError.forbidden('creating clients requires organization:write');
    }

    for (const mapping of body.mappings) {
      const tenant = current.tenants.find((t) => t.id === mapping.tenantId);
      if (!tenant) throw ApiError.notFound(`NetBox has no tenant ${mapping.tenantId}`);
      const organizationId = mapping.organizationId === 'new'
        ? await clientNamedLike(tx, identity, tenant.name, `netbox-${tenant.id}`)
        : mapping.organizationId;
      await tx`SELECT helm.map_netbox_tenant(${current.connection.id}::uuid, ${tenant.id}, ${organizationId}::uuid)`;
    }

    return readNetBoxSettings(tx);
  },
  { permissions: ['integration:network:manage'] },
);

export const dynamic = 'force-dynamic';
