/**
 * Google Places API (New), Text Search (1480).
 *
 *   POST https://places.googleapis.com/v1/places:searchText
 *   X-Goog-Api-Key: <key>
 *   X-Goog-FieldMask: places.id,places.displayName,...
 *
 * THE FIELD MASK IS THE BILL. Google charges each request at the highest tier
 * any requested field belongs to. Everything asked for by default (name,
 * formatted address, address components, location link, time zone) is the
 * "Text Search Pro" tier; phone number and website are "Enterprise", dearer
 * and with a smaller free allowance, so they are only asked for when the
 * administrator turned "Include phone and website" on.
 *
 * ONLY THE SEARCH TEXT IS SENT. No client id, no other field of the client,
 * no location bias derived from anything Helm holds.
 */
import { clip, MAX_RESULTS, PlaceLookupError, type PlaceSuggestion } from './types';

const ENDPOINT = 'https://places.googleapis.com/v1/places:searchText';

const BASE_FIELDS = [
  'places.id',
  'places.displayName',
  'places.formattedAddress',
  'places.addressComponents',
  'places.googleMapsUri',
  'places.timeZone',
];
const CONTACT_FIELDS = ['places.nationalPhoneNumber', 'places.websiteUri'];

export interface GoogleComponent {
  longText?: string;
  shortText?: string;
  types?: string[];
}

export interface GooglePlace {
  id?: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  addressComponents?: GoogleComponent[];
  googleMapsUri?: string;
  timeZone?: { id?: string };
  nationalPhoneNumber?: string;
  websiteUri?: string;
}

/** One Google place in the form's shape. Exported for the unit tests. */
export function suggestionFromGoogle(place: GooglePlace): PlaceSuggestion {
  const parts = place.addressComponents ?? [];
  const find = (...types: string[]) => {
    for (const type of types) {
      const hit = parts.find((p) => p.types?.includes(type));
      if (hit) return hit;
    }
    return undefined;
  };
  const long = (...types: string[]) => find(...types)?.longText ?? '';
  const short = (...types: string[]) => find(...types)?.shortText ?? find(...types)?.longText ?? '';

  const street = [long('street_number'), short('route')].filter(Boolean).join(' ');
  const premise = long('premise');
  const subpremise = long('subpremise');
  // "Suite 200" as Google writes it can be a bare "200"; a bare number on a
  // line of its own reads as nothing, so it gets the usual word.
  const line2 = subpremise ? (/^[0-9A-Za-z-]+$/.test(subpremise) ? `Suite ${subpremise}` : subpremise) : '';

  return {
    provider: 'google',
    id: place.id ?? '',
    name: clip(place.displayName?.text, 200),
    formatted: place.formattedAddress ?? '',
    addressLine1: clip(street || premise, 200),
    addressLine2: clip(line2, 200),
    city: clip(long('locality', 'postal_town', 'sublocality', 'administrative_area_level_3'), 120),
    region: clip(short('administrative_area_level_1'), 120),
    postalCode: clip(long('postal_code'), 32),
    country: clip(short('country'), 2).toUpperCase(),
    timezone: clip(place.timeZone?.id, 64),
    phone: clip(place.nationalPhoneNumber, 40),
    website: clip(place.websiteUri, 300),
    mapsUrl: place.googleMapsUri ?? '',
  };
}

export async function searchGoogle(
  query: string,
  apiKey: string,
  options: { includeContact: boolean; timeoutMs?: number; fetchImpl?: typeof fetch },
): Promise<PlaceSuggestion[]> {
  const fields = options.includeContact ? [...BASE_FIELDS, ...CONTACT_FIELDS] : BASE_FIELDS;
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
        'x-goog-fieldmask': fields.join(','),
      },
      body: JSON.stringify({ textQuery: query, pageSize: MAX_RESULTS, languageCode: 'en' }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      redirect: 'error',
    });
  } catch {
    throw new PlaceLookupError('Google Maps did not answer', 'unreachable',
      'Check that this server can reach places.googleapis.com, then try again.');
  }

  if (!response.ok) {
    // Google's error body names the problem ("API key not valid", "Places API
    // (New) has not been used in project ..."). It never echoes the key.
    let detail = '';
    try {
      const body = (await response.json()) as { error?: { message?: string; status?: string } };
      detail = body.error?.message?.slice(0, 300) ?? '';
    } catch { /* not JSON */ }
    if (response.status === 429) {
      throw new PlaceLookupError('Google Maps refused: too many searches', 'quota',
        'The key has hit a quota set in Google Cloud. Raise it there, or wait a minute.');
    }
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      throw new PlaceLookupError(`Google Maps refused the key${detail ? `: ${detail}` : ''}`, 'unauthorized',
        'Check the key in Google Cloud: Places API (New) must be enabled for its project, billing must be on, '
        + 'and any key restriction must allow this server.');
    }
    throw new PlaceLookupError(`Google Maps answered ${response.status}${detail ? `: ${detail}` : ''}`, 'rejected');
  }

  const body = (await response.json()) as { places?: GooglePlace[] };
  return (body.places ?? []).slice(0, MAX_RESULTS).map(suggestionFromGoogle);
}
