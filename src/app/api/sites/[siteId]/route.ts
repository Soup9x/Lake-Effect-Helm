import { z } from 'zod';
import { readJson, tenantRoute } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { publicIpsSchema } from '@/lib/sites/public-ips';

const patchSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    code: z.string().trim().max(40).nullable().optional(),
    isPrimary: z.boolean().optional(),
    addressLine1: z.string().trim().max(200).nullable().optional(),
    addressLine2: z.string().trim().max(200).nullable().optional(),
    city: z.string().trim().max(120).nullable().optional(),
    region: z.string().trim().max(120).nullable().optional(),
    postalCode: z.string().trim().max(32).nullable().optional(),
    country: z.string().trim().min(2).max(2).optional(),
    timezone: z.string().trim().max(64).nullable().optional(),
    mainPhone: z.string().trim().max(40).nullable().optional(),
    afterHoursPhone: z.string().trim().max(40).nullable().optional(),
    /** List the main number under "Who to call" on the client overview (1490). */
    phoneOnOverview: z.boolean().optional(),
    /** Informal context, bounded at 4000 characters by a CHECK in 0370. */
    notes: z.string().trim().max(4000).nullable().optional(),
    accessNotes: z.string().trim().max(4000).nullable().optional(),
    physicalSecurity: z.string().trim().max(4000).nullable().optional(),
    /** The whole list; an empty one clears it (0840). */
    publicIps: publicIpsSchema.nullable().optional(),
    /** Archive (true) or restore (false), as a contact is (0940). */
    archived: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'no fields to update' });

/**
 * PATCH /api/sites/[siteId] — rename or re-describe a location.
 *
 * Promoting a site to primary demotes the client's other sites in the same
 * transaction, exactly as creation does. Demoting one (`isPrimary: false`) is
 * allowed and deliberately leaves the client with no primary site: "which of
 * these is the head office" is a question the MSP answers, and refusing to
 * clear the flag would mean the only way to change the answer is to pick a new
 * one first.
 */
export const PATCH = tenantRoute(
  async ({ tx, request, identity, params }) => {
    const siteId = z.guid().safeParse(params.siteId);
    if (!siteId.success) throw ApiError.invalid('not a site id');

    const body = await readJson(request, (raw) => {
      const result = patchSchema.safeParse(raw);
      if (!result.success) {
        throw ApiError.invalid('invalid changes', {
          issues: zodIssues(result.error),
        });
      }
      return result.data;
    });

    if (body.isPrimary === true) {
      // Scoped to this site's own organization, read through RLS — so a site
      // the actor cannot reach demotes nothing.
      await tx`
        UPDATE site SET is_primary = false, updated_at = now(), updated_by = ${identity.actorId}::uuid
        WHERE organization_id = (SELECT organization_id FROM site WHERE id = ${siteId.data}::uuid)
          AND id <> ${siteId.data}::uuid
          AND is_primary
          AND deleted_at IS NULL
      `;
    }

    const [updated] = await tx<{ id: string; name: string; is_primary: boolean }[]>`
      UPDATE site SET
        name              = COALESCE(${body.name ?? null}, name),
        code              = ${body.code === undefined ? tx`code` : body.code},
        -- An archived location is nobody's head office: archiving clears the
        -- flag, so the client can name another without a conflict.
        is_primary        = ${body.archived === true
          ? false
          : tx`COALESCE(${body.isPrimary ?? null}, is_primary)`},
        address_line1     = ${body.addressLine1 === undefined ? tx`address_line1` : body.addressLine1},
        address_line2     = ${body.addressLine2 === undefined ? tx`address_line2` : body.addressLine2},
        city              = ${body.city === undefined ? tx`city` : body.city},
        region            = ${body.region === undefined ? tx`region` : body.region},
        postal_code       = ${body.postalCode === undefined ? tx`postal_code` : body.postalCode},
        country           = COALESCE(${body.country ? body.country.toUpperCase() : null}, country),
        timezone          = ${body.timezone === undefined ? tx`timezone` : body.timezone},
        main_phone        = ${body.mainPhone === undefined ? tx`main_phone` : body.mainPhone},
        after_hours_phone = ${body.afterHoursPhone === undefined ? tx`after_hours_phone` : body.afterHoursPhone},
        phone_on_overview = COALESCE(${body.phoneOnOverview ?? null}::boolean, phone_on_overview),
        notes             = ${body.notes === undefined ? tx`notes` : body.notes},
        access_notes      = ${body.accessNotes === undefined ? tx`access_notes` : body.accessNotes},
        physical_security = ${body.physicalSecurity === undefined ? tx`physical_security` : body.physicalSecurity},
        public_ips        = ${body.publicIps === undefined ? tx`public_ips` : tx`${body.publicIps ?? []}::inet[]`},
        archived_at       = ${body.archived === undefined
          ? tx`archived_at`
          : body.archived ? tx`coalesce(archived_at, now())` : tx`NULL`},
        updated_at        = now(),
        updated_by        = ${identity.actorId}::uuid
      WHERE id = ${siteId.data}::uuid AND deleted_at IS NULL
      RETURNING id, name, is_primary
    `;

    if (!updated) throw ApiError.invalid('no such site');

    return { site: { id: updated.id, name: updated.name, isPrimary: updated.is_primary } };
  },
  { permissions: ['asset:write'] },
);

/**
 * DELETE /api/sites/:id — this location is closed.
 *
 * A SOFT DELETE, like contacts and for the same reason: the row stays and
 * nothing shows it again. Offered only once the location is archived (0940);
 * archiving is the reversible step, this is the one that is not.
 *
 * WHAT HAPPENS TO WHAT WAS AT THIS SITE. Nothing is deleted with it. Every
 * reference to `site` is ON DELETE SET NULL, and a soft delete does not even
 * fire those — the assets, contacts and SOPs recorded here keep their rows and
 * keep pointing at a site that no longer appears, which reads in the interface
 * as "no site". That is the right outcome (a decommissioned building does not
 * un-document the switch that was in it) but it is a consequence worth stating,
 * so the counts come back in the response for the interface to report.
 */
export const DELETE = tenantRoute(
  async ({ tx, params, identity }) => {
    const siteId = z.guid().safeParse(params.siteId);
    if (!siteId.success) throw ApiError.invalid('siteId must be a UUID');

    // Counted BEFORE the update, and in the same transaction, so the number
    // reported is the number that was actually affected.
    const [counts] = await tx<{ assets: string; contacts: string }[]>`
      SELECT
        (SELECT count(*)::text FROM asset_node
          WHERE site_id = ${siteId.data}::uuid AND archived_at IS NULL) AS assets,
        (SELECT count(*)::text FROM contact
          WHERE site_id = ${siteId.data}::uuid AND deleted_at IS NULL) AS contacts
    `;

    // Archive first, then delete (0940) — the order contacts and documents
    // use, so a location is never removed by one click from the live list.
    const [current] = await tx<{ archived: boolean }[]>`
      SELECT archived_at IS NOT NULL AS archived FROM site
      WHERE id = ${siteId.data}::uuid AND deleted_at IS NULL
    `;
    if (!current) throw ApiError.notFound('no such site');
    if (!current.archived) throw ApiError.conflict('archive the location before deleting it');

    const [row] = await tx<{ id: string; name: string }[]>`
      UPDATE site
      SET deleted_at = now(), updated_at = now(), updated_by = ${identity.actorId}::uuid
      WHERE id = ${siteId.data}::uuid AND deleted_at IS NULL
      RETURNING id, name
    `;
    if (!row) throw ApiError.notFound('no such site');

    return {
      removed: row.id,
      name: row.name,
      orphaned: {
        assets: Number(counts?.assets ?? 0),
        contacts: Number(counts?.contacts ?? 0),
      },
    };
  },
  { permissions: ['asset:write'] },
);

export const dynamic = 'force-dynamic';
