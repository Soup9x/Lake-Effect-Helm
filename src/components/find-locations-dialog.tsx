'use client';

/**
 * Find locations (1480): look a client up by name and add the places that
 * are really theirs as locations, several at once.
 *
 * For the client with more than one site — "Baker Auto of Granville" and
 * "Baker Buick GMC of Lowell" under one group. The search starts with the
 * client's name; each result is ticked by a person, never by a guess, and
 * only the ticked ones are added. Each becomes an ordinary location that can
 * be edited like any other.
 */
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, MapPin } from 'lucide-react';
import { Button } from './ui/button';
import { Modal } from './ui/modal';
import { addressFromPlace, PlaceSearch, type PlaceSuggestion } from './place-search';
import { apiFetch } from '@/lib/ui/api';

const keyOf = (p: PlaceSuggestion) => `${p.provider}:${p.id}`;

export function FindLocationsDialog({
  organizationId,
  open,
  onOpenChange,
}: {
  organizationId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const [selected, setSelected] = useState<Map<string, PlaceSuggestion>>(new Map());
  const [added, setAdded] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  function toggle(place: PlaceSuggestion) {
    setSelected((current) => {
      const next = new Map(current);
      if (next.has(keyOf(place))) next.delete(keyOf(place));
      else next.set(keyOf(place), place);
      return next;
    });
  }

  async function addSelected() {
    setBusy(true);
    setMessage(null);
    const done: string[] = [];
    const failed: string[] = [];
    try {
      for (const [key, place] of selected) {
        const result = await apiFetch('/api/sites', {
          method: 'POST',
          json: {
            organizationId,
            name: (place.name || place.city || 'Location').slice(0, 200),
            isPrimary: false,
            ...Object.fromEntries(
              Object.entries({ ...addressFromPlace(place), mainPhone: place.phone }).filter(([, v]) => v.trim() !== ''),
            ),
          },
        });
        if (result.ok) done.push(key);
        else failed.push(`${place.name}: ${result.message}`);
      }
      setAdded((a) => new Set([...a, ...done]));
      setSelected((s) => new Map([...s].filter(([k]) => !done.includes(k))));
      if (done.length > 0) router.refresh();
      setMessage(failed.length === 0
        ? { ok: true, text: `Added ${done.length} ${done.length === 1 ? 'location' : 'locations'}. Edit them from Locations to add codes, notes and access details.` }
        : { ok: false, text: `Added ${done.length}. Not added: ${failed.join('; ')}` });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) {
          setSelected(new Map());
          setAdded(new Set());
          setMessage(null);
        }
      }}
      title="Find locations"
      icon={MapPin}
      size="lg"
    >
      <div className="space-y-4">
        <p className="text-sm text-ink-muted">
          Searches the map for this client by name. Tick the places that are theirs and add them as locations.
          Nothing is added until you press Add.
        </p>
        <PlaceSearch
          organizationId={organizationId}
          searchOnOpen
          selected={new Set(selected.keys())}
          onToggle={toggle}
          disabledIds={added}
        />
        {message && (
          <p role={message.ok ? 'status' : 'alert'} className={`text-sm ${message.ok ? 'text-ok' : 'text-danger'}`}>
            {message.text}
          </p>
        )}
        <div className="flex gap-2">
          <Button type="button" variant="primary" disabled={busy || selected.size === 0} onClick={() => void addSelected()}>
            {busy && <Loader2 className="animate-spin" />}
            {selected.size === 0 ? 'Add locations' : `Add ${selected.size} ${selected.size === 1 ? 'location' : 'locations'}`}
          </Button>
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            Close
          </Button>
        </div>
      </div>
    </Modal>
  );
}
