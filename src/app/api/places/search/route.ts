import { z } from 'zod';
import { readJson, serviceRoute } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { withTenant } from '@/lib/db/client';
import { getSecretService } from '@/lib/services';
import { SecretAccessDeniedError } from '@/lib/secrets/errors';
import { searchGoogle } from '@/lib/places/google';
import { searchNominatim } from '@/lib/places/osm';
import { readGoogleKeySecretId, readPlaceLookupSettings } from '@/lib/places/settings';
import { PlaceLookupError, QUERY_MAX, type PlaceProvider, type PlaceSuggestion } from '@/lib/places/types';

/**
 * POST /api/places/search — find a business's address by name (1480).
 *
 *   { query?: string, organizationId?: uuid }
 *
 * With no query, the client's own name is searched, which is the common case:
 * "what is this client's address". The answer is SUGGESTIONS for the location
 * form. Nothing is written here; a person reads them, picks one, and saves.
 *
 * ONLY THE SEARCH TEXT LEAVES HELM. Not the client's id, not anything else
 * about it.
 *
 * Google first when it is on, then OpenStreetMap when that is on and Google
 * found nothing or failed. The Google key is opened as the person searching,
 * through the audited reveal path (one secret.revealed row per search,
 * reason "Address lookup"), and lives only for the one request.
 *
 * serviceRoute, not tenantRoute: the reveal opens its own transaction, and a
 * search can take seconds, neither of which should happen while holding one.
 */
const schema = z.object({
  query: z.string().trim().max(QUERY_MAX).optional(),
  organizationId: z.guid().optional(),
  /** A location's name, added to the client's name when there is no query ("Baker Auto" + "Lowell"). */
  siteName: z.string().trim().max(200).optional(),
});

/** The client's name, and the location's when it adds something. */
function defaultQuery(organizationName: string | null, siteName: string | undefined): string {
  const org = organizationName?.trim() ?? '';
  const site = siteName?.trim() ?? '';
  if (!site || org.toLowerCase().includes(site.toLowerCase())) return org;
  if (!org || site.toLowerCase().includes(org.toLowerCase())) return site;
  return `${org} ${site}`;
}

const NOT_SET_UP = 'An administrator can turn it on under Administration → Integrations → Address lookup.';

export const POST = serviceRoute(
  async ({ actor, request, session }) => {
    // The settings and the key belong to the MSP: a client's own staff, who
    // also hold asset:write for their own sites, are told so rather than told
    // it is "not set up".
    if (session.orgScope !== '*') {
      throw ApiError.forbidden('address lookup is for the MSP\'s own staff');
    }
    const body = await readJson(request, (raw) => {
      const result = schema.safeParse(raw);
      if (!result.success) throw ApiError.invalid('invalid search', { issues: zodIssues(result.error) });
      return result.data;
    });

    const { settings, keySecretId, organizationName } = await withTenant(actor, async (tx) => {
      const [settings, keySecretId] = await Promise.all([readPlaceLookupSettings(tx), readGoogleKeySecretId(tx)]);
      let organizationName: string | null = null;
      if (body.organizationId) {
        const [org] = await tx<{ name: string }[]>`
          SELECT name FROM organization WHERE id = ${body.organizationId}::uuid AND deleted_at IS NULL
        `;
        if (!org) throw ApiError.notFound('there is no such client');
        organizationName = org.name;
      }
      return { settings, keySecretId, organizationName };
    });

    const query = (body.query || defaultQuery(organizationName, body.siteName)).trim().slice(0, QUERY_MAX);
    if (query.length < 2) throw ApiError.invalid('type a business name or address to look up');

    const google = settings.googleEnabled && keySecretId !== null;
    if (!google && !settings.osmEnabled) {
      throw ApiError.invalid('address lookup is not set up', { kind: 'not_configured', remedy: NOT_SET_UP });
    }

    const notices: string[] = [];
    let results: PlaceSuggestion[] = [];
    let source: PlaceProvider | null = null;

    if (google) {
      try {
        const revealed = await getSecretService().reveal(actor, keySecretId, {
          purpose: 'integration',
          reason: 'Address lookup',
        });
        try {
          results = await searchGoogle(query, revealed.value.expose(), { includeContact: settings.googleIncludeContact });
          source = 'google';
        } finally {
          revealed.value.dispose();
        }
      } catch (error) {
        if (error instanceof SecretAccessDeniedError) {
          notices.push('Your role cannot use the Google Maps key, so Google was not asked.');
        } else if (error instanceof PlaceLookupError) {
          if (!settings.osmEnabled) {
            throw ApiError.invalid(error.message, { kind: error.kind, ...(error.remedy ? { remedy: error.remedy } : {}) });
          }
          notices.push(`${error.message}.`);
        } else {
          throw error;
        }
      }
    }

    if (results.length === 0 && settings.osmEnabled) {
      if (source === 'google') notices.push('Google found nothing, so OpenStreetMap was asked.');
      try {
        results = await searchNominatim(query);
        source = 'osm';
      } catch (error) {
        if (!(error instanceof PlaceLookupError)) throw error;
        if (!google) throw ApiError.invalid(error.message, { kind: error.kind, ...(error.remedy ? { remedy: error.remedy } : {}) });
        notices.push(`${error.message}.`);
      }
    }

    return { query, source, results, notices };
  },
  { permissions: ['asset:write'] },
);

export const dynamic = 'force-dynamic';
