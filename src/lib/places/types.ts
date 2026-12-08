/**
 * A place an address lookup found (1480), in the shape a location form takes.
 *
 * Every field is a SUGGESTION. Nothing here is saved by the lookup: it fills
 * the form, and a person reads it and presses Save.
 */
export type PlaceProvider = 'google' | 'osm';

export interface PlaceSuggestion {
  provider: PlaceProvider;
  /** The provider's own id for the place, for React keys and nothing else. */
  id: string;
  /** The business or place name, as the provider has it. */
  name: string;
  /** The whole address on one line, as the provider wrote it. */
  formatted: string;
  addressLine1: string;
  addressLine2: string;
  city: string;
  region: string;
  postalCode: string;
  /** Two-letter ISO code, upper case, or '' when the provider gave none. */
  country: string;
  /** IANA zone (America/New_York). Google only; '' otherwise. */
  timezone: string;
  /** Only when the administrator asked Google for contact fields. */
  phone: string;
  website: string;
  /** A link to the place on the provider's map, to check it is the right one. */
  mapsUrl: string;
}

export class PlaceLookupError extends Error {
  readonly kind: 'not_configured' | 'unauthorized' | 'quota' | 'unreachable' | 'rejected';
  readonly remedy: string | null;

  constructor(message: string, kind: PlaceLookupError['kind'], remedy: string | null = null) {
    super(message);
    this.name = 'PlaceLookupError';
    this.kind = kind;
    this.remedy = remedy;
  }
}

/** How many places one search returns at most. */
export const MAX_RESULTS = 8;

/** Bounds on the search text, here and in the route's schema. */
export const QUERY_MAX = 200;

/** Fit a value to the location form's own limits (src/app/api/sites/route.ts). */
export const clip = (value: string | null | undefined, max: number): string =>
  (value ?? '').trim().slice(0, max);
