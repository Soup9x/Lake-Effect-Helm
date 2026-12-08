import { z } from 'zod';
import { readJson, tenantRoute } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { getSecretService } from '@/lib/services';
import { searchGoogle } from '@/lib/places/google';
import { readPlaceLookupSettings } from '@/lib/places/settings';
import { PlaceLookupError } from '@/lib/places/types';

/**
 * Address lookup settings (1480): Administration → Integrations → Address lookup.
 *
 * GATED ON tenant:write, here and again inside helm.set_place_lookup().
 *
 * A NEW GOOGLE KEY IS TRIED BEFORE IT IS SAVED, with one search for a
 * landmark (never a client's name), so a key that Google refuses is reported
 * on the card instead of on the first technician's search.
 *
 * THE KEY GOES INTO `secret` in the MSP's own organisation, as an API key
 * every technician (Tier 1 and up) may open for a search through the audited
 * path. A trigger in 1480 refuses any other home.
 */

/** tier1's rank: the lowest role that looks up addresses (asset:write). */
const LOOKUP_ROLE_RANK = 40;
/** A search for a place that exists everywhere Google does, to try a key. */
const TEST_QUERY = 'Statue of Liberty';

const schema = z.object({
  googleEnabled: z.boolean(),
  /** Absent keeps the stored key. */
  apiKey: z.string().trim().min(20).max(200).regex(/^[A-Za-z0-9_-]+$/, 'that does not look like a Google API key').optional(),
  removeKey: z.boolean().default(false),
  includeContact: z.boolean().default(false),
  osmEnabled: z.boolean(),
});

export const GET = tenantRoute(async ({ tx }) => readPlaceLookupSettings(tx));

export const PUT = tenantRoute(
  async ({ tx, request, session }) => {
    const body = await readJson(request, (raw) => {
      const result = schema.safeParse(raw);
      if (!result.success) {
        throw ApiError.invalid('invalid address lookup settings', { issues: zodIssues(result.error) });
      }
      return result.data;
    });

    const current = await readPlaceLookupSettings(tx);
    const keyAfter = body.removeKey ? false : body.apiKey !== undefined || current.googleKeySet;
    if (body.googleEnabled && !keyAfter) {
      throw ApiError.invalid('a Google API key is needed to turn Google lookups on');
    }

    let secretId: string | null = null;
    if (body.apiKey !== undefined && !body.removeKey) {
      try {
        await searchGoogle(TEST_QUERY, body.apiKey, { includeContact: false });
      } catch (error) {
        if (error instanceof PlaceLookupError) {
          throw ApiError.invalid(`${error.message}. Nothing was saved.`, {
            kind: error.kind,
            ...(error.remedy ? { remedy: error.remedy } : {}),
          });
        }
        throw error;
      }

      const [internal] = await tx<{ id: string }[]>`
        SELECT id FROM organization WHERE is_msp_internal AND deleted_at IS NULL LIMIT 1
      `;
      if (!internal) {
        throw ApiError.invalid('this MSP has no internal organisation to keep the key in', {
          remedy: 'Mark your own organisation as the MSP\'s on the server; see docs/deployment/on-premises.md §6.',
        });
      }
      const created = await getSecretService().createInTransaction(
        tx,
        { tenantId: session.tenantId, actorId: session.actorId, actorType: session.actorType },
        {
          organizationId: internal.id,
          kind: 'api_key',
          label: 'Google Maps API key (address lookup)',
          sensitivity: 'standard',
          minRoleRank: Math.min(session.roleRank, LOOKUP_ROLE_RANK),
          requiresReason: false,
        },
        body.apiKey,
      );
      secretId = created.secretId;
    }

    await tx`
      SELECT helm.set_place_lookup(
        ${body.googleEnabled}, ${secretId}::uuid, ${body.removeKey}, ${body.includeContact}, ${body.osmEnabled})
    `;

    return {
      ...(await readPlaceLookupSettings(tx)),
      ...(secretId ? { tested: true } : {}),
    };
  },
  { permissions: ['tenant:write'] },
);

export const dynamic = 'force-dynamic';
