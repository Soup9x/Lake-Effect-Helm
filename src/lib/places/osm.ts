/**
 * OpenStreetMap's Nominatim search, as the keyless fallback (1480).
 *
 * WEAK AT BUSINESS NAMES. OpenStreetMap knows a car dealership only if a
 * mapper added it, so "Baker Buick GMC of Lowell" may find nothing, or the
 * town. It is offered because it costs nothing and needs no key, and the card
 * says what it is.
 *
 * ITS USAGE POLICY (operations.osmfoundation.org/policies/nominatim) is kept:
 *   * at most one request a second, from this whole process (the queue below);
 *   * a User-Agent naming the application — the product's, never a person's
 *     or a client's;
 *   * no search-as-you-type: a search only runs when somebody presses Search.
 */
import { clip, MAX_RESULTS, PlaceLookupError, type PlaceSuggestion } from './types';

const ENDPOINT = 'https://nominatim.openstreetmap.org/search';
const USER_AGENT = 'havron-helm/1 (+address-lookup)';
const MIN_GAP_MS = 1100;

export interface NominatimResult {
  place_id?: number;
  osm_type?: string;
  osm_id?: number;
  name?: string;
  display_name?: string;
  address?: Record<string, string>;
}

/** One Nominatim result in the form's shape. Exported for the unit tests. */
export function suggestionFromNominatim(result: NominatimResult): PlaceSuggestion {
  const a = result.address ?? {};
  // "US-OH" → "OH". Nominatim gives the state's full name in `state`; the
  // ISO code is what the form's placeholder ("NY") asks for.
  const iso = a['ISO3166-2-lvl4'] ?? '';
  const region = iso.includes('-') ? iso.split('-')[1]! : a.state ?? '';
  const street = [a.house_number, a.road].filter(Boolean).join(' ');
  const osmType = result.osm_type ? `${result.osm_type}/${result.osm_id}` : '';
  return {
    provider: 'osm',
    id: String(result.place_id ?? osmType),
    name: clip(result.name || result.display_name?.split(',')[0], 200),
    formatted: result.display_name ?? '',
    addressLine1: clip(street, 200),
    addressLine2: '',
    city: clip(a.city ?? a.town ?? a.village ?? a.hamlet ?? a.municipality ?? '', 120),
    region: clip(region, 120),
    postalCode: clip(a.postcode, 32),
    country: clip(a.country_code, 2).toUpperCase(),
    timezone: '',
    phone: '',
    website: '',
    mapsUrl: osmType ? `https://www.openstreetmap.org/${osmType}` : '',
  };
}

// One search at a time, at least MIN_GAP_MS apart, across every request this
// process serves. A chain rather than a timer so concurrent callers queue.
let last: Promise<number> = Promise.resolve(0);
function turn(): Promise<void> {
  const mine = last.then(async (previous) => {
    const wait = previous + MIN_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    return Date.now();
  });
  last = mine.catch(() => Date.now());
  return mine.then(() => undefined);
}

export async function searchNominatim(
  query: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<PlaceSuggestion[]> {
  await turn();
  const url = new URL(ENDPOINT);
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('addressdetails', '1');
  url.searchParams.set('limit', String(MAX_RESULTS));

  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(url, {
      headers: { 'user-agent': USER_AGENT, accept: 'application/json', 'accept-language': 'en' },
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
  } catch {
    throw new PlaceLookupError('OpenStreetMap did not answer', 'unreachable',
      'Check that this server can reach nominatim.openstreetmap.org, then try again.');
  }
  if (response.status === 429 || response.status === 403) {
    throw new PlaceLookupError('OpenStreetMap is refusing searches from this server for now', 'quota',
      'Its free service limits how often it is asked. Wait a few minutes, or set up Google lookups.');
  }
  if (!response.ok) throw new PlaceLookupError(`OpenStreetMap answered ${response.status}`, 'rejected');

  const body = (await response.json()) as NominatimResult[];
  return (Array.isArray(body) ? body : []).slice(0, MAX_RESULTS).map(suggestionFromNominatim);
}
