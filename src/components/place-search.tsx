'use client';

/**
 * Looking a business up by name to fill in its address (1480).
 *
 * One panel used three ways: inside the location form ("Find address", pick
 * one, it fills the fields), inside the new-client form (pick one, it becomes
 * the client's primary location when the client is created), and in "Find
 * locations" on a client's Locations (tick several, add them).
 *
 * NOTHING HERE SAVES. Every pick goes back to a form that a person reads and
 * submits. The results say where they came from and link to the map, because
 * "Baker Auto" may be three dealerships and only a person knows which.
 */
import { useEffect, useRef, useState } from 'react';
import { ExternalLink, Loader2, MapPin, Search } from 'lucide-react';
import { Button } from './ui/button';
import { Input } from './ui/field';
import { apiFetch } from '@/lib/ui/api';
import type { PlaceProvider, PlaceSuggestion } from '@/lib/places/types';

export type { PlaceSuggestion } from '@/lib/places/types';

export const PROVIDER_LABEL: Record<PlaceProvider, string> = {
  google: 'Google Maps',
  osm: 'OpenStreetMap',
};

interface SearchAnswer {
  query: string;
  source: PlaceProvider | null;
  results: PlaceSuggestion[];
  notices: string[];
}

export interface PlaceSearchProps {
  /** Searched by name when the box is left empty, and the first search is of it. */
  organizationId?: string | undefined;
  /** What the box starts with. Without it the first search uses the client's name. */
  initialQuery?: string | undefined;
  /** A location's name, added to the client's name for the first search. */
  siteName?: string | undefined;
  /** Search as soon as the panel opens. Only ever after a click that opened it. */
  searchOnOpen?: boolean;
  /** One pick (the form modes). */
  onPick?: (place: PlaceSuggestion) => void;
  pickLabel?: string;
  /** Several picks (Find locations): which ids are ticked, and toggling one. */
  selected?: ReadonlySet<string>;
  onToggle?: (place: PlaceSuggestion) => void;
  /** Results already added, shown as such so they are not added twice. */
  disabledIds?: ReadonlySet<string>;
}

export function PlaceSearch({
  organizationId,
  initialQuery = '',
  siteName,
  searchOnOpen = false,
  onPick,
  pickLabel = 'Use this',
  selected,
  onToggle,
  disabledIds,
}: PlaceSearchProps) {
  const [query, setQuery] = useState(initialQuery);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; remedy: string | null } | null>(null);
  const [answer, setAnswer] = useState<SearchAnswer | null>(null);
  const started = useRef(false);

  async function search() {
    setBusy(true);
    setError(null);
    try {
      const result = await apiFetch<SearchAnswer>('/api/places/search', {
        method: 'POST',
        json: {
          ...(query.trim() ? { query: query.trim() } : {}),
          ...(organizationId ? { organizationId } : {}),
          ...(siteName?.trim() ? { siteName: siteName.trim() } : {}),
        },
      });
      if (!result.ok) {
        const remedy = typeof result.details?.remedy === 'string' ? result.details.remedy : null;
        setError({ message: result.message, remedy });
        setAnswer(null);
        return;
      }
      setAnswer(result.value);
      if (!query.trim()) setQuery(result.value.query);
    } finally {
      setBusy(false);
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once, when the panel opens.
  useEffect(() => {
    if (searchOnOpen && !started.current) {
      started.current = true;
      void search();
    }
  }, []);

  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        <Input
          aria-label="Business name or address"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            // Inside a form, Enter would submit the form; here it searches.
            if (e.key === 'Enter') {
              e.preventDefault();
              if (!busy) void search();
            }
          }}
          placeholder={organizationId ? 'The client’s name' : 'Business name, town'}
          maxLength={200}
        />
        <Button type="button" variant="secondary" onClick={() => void search()} disabled={busy} className="shrink-0 gap-2">
          {busy ? <Loader2 className="animate-spin" /> : <Search />}
          Search
        </Button>
      </div>
      <p className="text-xs text-ink-faint">
        Add the town for a business with several locations, like “Baker Buick GMC Lowell”. Only what is in this
        box is sent to the map service.
      </p>

      {error && (
        <div role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm">
          <p className="text-danger">{error.message}</p>
          {error.remedy && <p className="mt-1 text-ink-muted">{error.remedy}</p>}
        </div>
      )}

      {answer && (
        <div className="space-y-2">
          {answer.notices.map((n) => (
            <p key={n} className="text-xs text-ink-muted">{n}</p>
          ))}
          {answer.results.length === 0 ? (
            <p className="text-sm text-ink-muted">
              Nothing found for “{answer.query}”. Try the town or street as well as the name.
            </p>
          ) : (
            <>
              <p className="text-xs text-ink-faint">
                {answer.results.length} {answer.results.length === 1 ? 'place' : 'places'} from{' '}
                {answer.source ? PROVIDER_LABEL[answer.source] : 'the map'}. Check it is the right one before you use it.
              </p>
              <ul className="max-h-80 space-y-2 overflow-y-auto pr-1">
                {answer.results.map((place) => {
                  const key = `${place.provider}:${place.id}`;
                  const added = disabledIds?.has(key) ?? false;
                  const ticked = selected?.has(key) ?? false;
                  return (
                    <li
                      key={key}
                      className={`flex items-start gap-3 rounded-md border p-3 ${
                        ticked ? 'border-brand bg-brand-tint' : 'border-border bg-surface-raised'
                      }`}
                    >
                      {onToggle ? (
                        <input
                          type="checkbox"
                          className="mt-1 size-4 rounded border-border-strong"
                          aria-label={`Add ${place.name}`}
                          checked={ticked}
                          disabled={added}
                          onChange={() => onToggle(place)}
                        />
                      ) : (
                        <MapPin className="mt-0.5 size-4 shrink-0 text-ink-faint" aria-hidden />
                      )}
                      <div className="min-w-0 flex-1 text-sm">
                        <p className="font-medium text-ink">{place.name || '(no name)'}</p>
                        <p className="text-ink-muted">{place.formatted || 'No street address given'}</p>
                        <p className="mt-1 flex flex-wrap gap-x-3 text-xs text-ink-faint">
                          {place.timezone && <span>{place.timezone}</span>}
                          {place.phone && <span>{place.phone}</span>}
                          {place.mapsUrl && (
                            <a href={place.mapsUrl} target="_blank" rel="noreferrer noopener"
                              className="inline-flex items-center gap-1 text-brand hover:underline">
                              See on the map <ExternalLink className="size-3" aria-hidden />
                            </a>
                          )}
                          {added && <span className="text-ok">Added</span>}
                        </p>
                      </div>
                      {onPick && (
                        <Button type="button" size="sm" variant="primary" onClick={() => onPick(place)} className="shrink-0">
                          {pickLabel}
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** The fields of a location form a place fills: only the address ones, plus time zone. */
export function addressFromPlace(place: PlaceSuggestion) {
  return {
    addressLine1: place.addressLine1,
    addressLine2: place.addressLine2,
    city: place.city,
    region: place.region,
    postalCode: place.postalCode,
    country: place.country || 'US',
    timezone: place.timezone,
  };
}
