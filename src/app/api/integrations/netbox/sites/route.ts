import { z } from 'zod';
import { readJson, tenantRoute } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { readNetBoxSettings } from '@/lib/netbox/queries';

/**
 * Which location each NetBox site is (1630). Null is "No location": its
 * networks import without one. 'new' makes a location of that name in the
 * site's client; its name and address then follow NetBox until edited here.
 */
const schema = z.object({
  mappings: z.array(z.object({
    siteId: z.string().trim().min(1).max(100),
    locationId: z.union([z.guid(), z.literal('new')]).nullable(),
  })).min(1).max(1000),
});

export const PUT = tenantRoute(
  async ({ tx, request, identity }) => {
    const body = await readJson(request, (raw) => {
      const result = schema.safeParse(raw);
      if (!result.success) throw ApiError.invalid('invalid site mapping', { issues: zodIssues(result.error) });
      return result.data;
    });

    const current = await readNetBoxSettings(tx);
    if (!current.connection) throw ApiError.notFound('NetBox is not set up');

    for (const mapping of body.mappings) {
      const site = current.sites.find((s) => s.id === mapping.siteId);
      if (!site) throw ApiError.notFound(`no NetBox site ${mapping.siteId} belongs to an imported tenant`);

      let locationId = mapping.locationId;
      if (locationId === 'new') {
        const [created] = await tx<{ id: string }[]>`
          INSERT INTO site (tenant_id, organization_id, name, address_line1, created_by, updated_by)
          VALUES (${identity.tenantId}::uuid, ${site.organizationId}::uuid, ${site.name}, ${site.address},
                  ${identity.actorId}::uuid, ${identity.actorId}::uuid)
          RETURNING id
        `;
        if (!created) throw ApiError.conflict(`a location for ${site.name} could not be created`);
        locationId = created.id;
      } else if (locationId !== null
          && !current.locations.some((l) => l.id === locationId && l.organizationId === site.organizationId)) {
        throw ApiError.invalid(`that location is not one of ${site.organizationName}'s`);
      }
      await tx`
        SELECT helm.map_netbox_site(
          ${current.connection.id}::uuid, ${site.id}, ${locationId}::uuid, ${mapping.locationId === 'new'})
      `;
    }

    return readNetBoxSettings(tx);
  },
  { permissions: ['integration:network:manage'] },
);

export const dynamic = 'force-dynamic';
