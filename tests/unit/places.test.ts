/**
 * Address lookup (1480): what Google and OpenStreetMap answer, read into the
 * location form's fields, and what each is asked.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { searchGoogle, suggestionFromGoogle } from '../../src/lib/places/google';
import { searchNominatim, suggestionFromNominatim } from '../../src/lib/places/osm';
import { PlaceLookupError } from '../../src/lib/places/types';

const GOOGLE_PLACE = {
  id: 'ChIJ-baker-lowell',
  displayName: { text: 'Baker Buick GMC of Lowell', languageCode: 'en' },
  formattedAddress: '1500 W Main St Suite 3, Lowell, OH 45744, USA',
  addressComponents: [
    { longText: '1500', shortText: '1500', types: ['street_number'] },
    { longText: 'West Main Street', shortText: 'W Main St', types: ['route'] },
    { longText: '3', shortText: '3', types: ['subpremise'] },
    { longText: 'Lowell', shortText: 'Lowell', types: ['locality', 'political'] },
    { longText: 'Washington County', shortText: 'Washington County', types: ['administrative_area_level_2', 'political'] },
    { longText: 'Ohio', shortText: 'OH', types: ['administrative_area_level_1', 'political'] },
    { longText: 'United States', shortText: 'US', types: ['country', 'political'] },
    { longText: '45744', shortText: '45744', types: ['postal_code'] },
  ],
  googleMapsUri: 'https://maps.google.com/?cid=1',
  timeZone: { id: 'America/New_York' },
  nationalPhoneNumber: '(740) 555-0100',
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a Google place', () => {
  it('fills street, suite, city, state code, postal code, country and time zone', () => {
    expect(suggestionFromGoogle(GOOGLE_PLACE)).toEqual({
      provider: 'google',
      id: 'ChIJ-baker-lowell',
      name: 'Baker Buick GMC of Lowell',
      formatted: '1500 W Main St Suite 3, Lowell, OH 45744, USA',
      addressLine1: '1500 W Main St',
      addressLine2: 'Suite 3',
      city: 'Lowell',
      region: 'OH',
      postalCode: '45744',
      country: 'US',
      timezone: 'America/New_York',
      phone: '(740) 555-0100',
      website: '',
      mapsUrl: 'https://maps.google.com/?cid=1',
    });
  });

  it('copes with a place that has almost nothing', () => {
    const s = suggestionFromGoogle({ id: 'x', displayName: { text: 'Somewhere' } });
    expect(s.addressLine1).toBe('');
    expect(s.country).toBe('');
    expect(s.name).toBe('Somewhere');
  });

  it('uses postal_town where there is no locality (the UK)', () => {
    const s = suggestionFromGoogle({
      addressComponents: [{ longText: 'Reading', types: ['postal_town'] }],
    });
    expect(s.city).toBe('Reading');
  });
});

describe('asking Google', () => {
  it('sends only the search text, and asks for contact fields only when told to', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ places: [GOOGLE_PLACE] }), { status: 200 });
    }) as unknown as typeof fetch;

    const results = await searchGoogle('Baker Buick GMC Lowell', 'AIzaTESTKEY0000000000', { includeContact: false, fetchImpl });
    expect(results).toHaveLength(1);
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(calls[0]!.url).toBe('https://places.googleapis.com/v1/places:searchText');
    expect(headers['x-goog-api-key']).toBe('AIzaTESTKEY0000000000');
    expect(headers['x-goog-fieldmask']).not.toContain('nationalPhoneNumber');
    expect(headers['x-goog-fieldmask']).toContain('places.timeZone');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ textQuery: 'Baker Buick GMC Lowell', pageSize: 8, languageCode: 'en' });

    await searchGoogle('x y', 'AIzaTESTKEY0000000000', { includeContact: true, fetchImpl });
    expect((calls[1]!.init.headers as Record<string, string>)['x-goog-fieldmask']).toContain('places.nationalPhoneNumber');
  });

  it('says a refused key is the key, with what to check', async () => {
    const fetchImpl = (async () => new Response(
      JSON.stringify({ error: { message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }),
      { status: 400 },
    )) as unknown as typeof fetch;
    const error = await searchGoogle('x y', 'bad', { includeContact: false, fetchImpl }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PlaceLookupError);
    expect((error as PlaceLookupError).kind).toBe('unauthorized');
    expect((error as PlaceLookupError).message).toContain('API key not valid');
    expect((error as PlaceLookupError).remedy).toContain('Places API (New)');
  });

  it('says an unreachable Google is unreachable', async () => {
    const fetchImpl = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    const error = await searchGoogle('x y', 'k', { includeContact: false, fetchImpl }).catch((e: unknown) => e);
    expect((error as PlaceLookupError).kind).toBe('unreachable');
  });
});

describe('an OpenStreetMap result', () => {
  it('fills the form, with the state as its code', () => {
    const s = suggestionFromNominatim({
      place_id: 123,
      osm_type: 'node',
      osm_id: 456,
      name: 'Baker Auto',
      display_name: 'Baker Auto, 100, Main Street, Granville, Licking County, Ohio, 43023, United States',
      address: {
        house_number: '100', road: 'Main Street', village: 'Granville', state: 'Ohio',
        'ISO3166-2-lvl4': 'US-OH', postcode: '43023', country_code: 'us',
      },
    });
    expect(s).toMatchObject({
      provider: 'osm', name: 'Baker Auto', addressLine1: '100 Main Street', city: 'Granville',
      region: 'OH', postalCode: '43023', country: 'US', timezone: '',
      mapsUrl: 'https://www.openstreetmap.org/node/456',
    });
  });
});

describe('asking OpenStreetMap', () => {
  it('names the product, never a person, and waits a second between searches', async () => {
    const seen: { at: number; ua: string; url: string }[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      seen.push({ at: Date.now(), ua: ((init?.headers ?? {}) as Record<string, string>)['user-agent']!, url: String(url) });
      return new Response('[]', { status: 200 });
    }) as unknown as typeof fetch;

    await Promise.all([searchNominatim('a b', { fetchImpl }), searchNominatim('c d', { fetchImpl })]);
    expect(seen).toHaveLength(2);
    expect(seen[0]!.ua).toBe('havron-helm/1 (+address-lookup)');
    expect(seen[1]!.at - seen[0]!.at).toBeGreaterThanOrEqual(1000);
    expect(new URL(seen[0]!.url).searchParams.get('q')).toBe('a b');
  });
});
