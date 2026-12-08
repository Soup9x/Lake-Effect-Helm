'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Building2, Loader2, MapPin, Plus, Search, X } from 'lucide-react';
import { Button } from './ui/button';
import { Modal } from './ui/modal';
import { FieldHint, Input, Label, Select, Textarea } from './ui/field';
import { apiFetch } from '@/lib/ui/api';
import { addressFromPlace, PlaceSearch, PROVIDER_LABEL, type PlaceSuggestion } from './place-search';
import { RELATIONSHIP_KEYS, RELATIONSHIPS } from '@/lib/ui/organization-relationship';

/**
 * Adding a client.
 *
 * The slug is derived from the name as you type, and stops deriving the moment
 * you edit it yourself. Slugs end up in URLs and in integration mappings, so
 * they outlive the name they came from — a client that rebrands keeps its slug
 * and every link to it keeps working. Deriving it silently on every later
 * keystroke would undo a deliberate choice.
 *
 * `router.refresh()` rather than local state: the list is a server component
 * reading through RLS, and re-fetching it is what proves the row is really
 * there and really visible to this actor. Optimistically appending a row would
 * show a client that a policy might not actually return.
 */
const STATUSES = [
  ['active', 'Active'],
  ['onboarding', 'Onboarding'],
  ['prospect', 'Prospect'],
  ['co_managed', 'Co-managed'],
  ['offboarding', 'Offboarding'],
  ['former', 'Former'],
] as const;

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
}

export function NewOrganizationForm() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [status, setStatus] = useState('active');
  // Not derived from status: a prospect that signs becomes a client by
  // changing both, deliberately (0600).
  const [relationship, setRelationship] = useState<string>('client');
  const [industry, setIndustry] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Address lookup (1480): an optional main location, made with the client.
  const [finding, setFinding] = useState(false);
  const [location, setLocation] = useState<PlaceSuggestion | null>(null);

  function reset() {
    setFinding(false);
    setLocation(null);
    setName('');
    setSlug('');
    setSlugTouched(false);
    setStatus('active');
    setRelationship('client');
    setIndustry('');
    setNotes('');
    setError(null);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);

    try {
      const result = await apiFetch<{ organization: { id: string } }>('/api/organizations', {
        json: {
          name: name.trim(),
          slug: slugTouched ? slug.trim() : slugify(name),
          status,
          relationship,
          ...(industry.trim() ? { industry: industry.trim() } : {}),
          ...(notes.trim() ? { notes: notes.trim() } : {}),
        },
      });

      if (!result.ok) {
        setError(result.message);
        return;
      }

      // The location a person picked and saw on this form. Created after the
      // client, because it needs the client's id; if it fails, the client is
      // still there and the message says to add the location by hand.
      if (location) {
        const site = await apiFetch('/api/sites', {
          method: 'POST',
          json: {
            organizationId: result.value.organization.id,
            name: (location.name || 'Main office').slice(0, 200),
            isPrimary: true,
            ...Object.fromEntries(
              Object.entries({ ...addressFromPlace(location), mainPhone: location.phone }).filter(([, v]) => v.trim() !== ''),
            ),
          },
        });
        if (!site.ok) {
          setError(`The client was created, but its location was not: ${site.message} Add it from the client's Locations.`);
          router.refresh();
          return;
        }
      }

      reset();
      setOpen(false);
      router.refresh();
    } finally {
      setBusy(false);
    }
  }


  return (
    <>
      <Button variant="primary" onClick={() => setOpen(true)} className="gap-2">
        <Plus />
        New client
      </Button>

      <Modal
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          // Every close discards: the X, the backdrop and Escape all land here,
          // and a half-filled form should not survive any of them.
          if (!next) { reset();
      setOpen(false); }
        }}
        title="New client"
        icon={Building2}
        size="lg"
      >
        <form onSubmit={submit} className="space-y-4">

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <Label htmlFor="org-name">Name</Label>
              <Input
                id="org-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Northwind Traders"
                required
                autoFocus
                maxLength={200}
              />
            </div>

            <div>
              <Label htmlFor="org-slug">Slug</Label>
              <Input
                id="org-slug"
                value={slugTouched ? slug : slugify(name)}
                onChange={(e) => {
                  setSlugTouched(true);
                  setSlug(e.target.value);
                }}
                placeholder="northwind"
                pattern="[a-z0-9][a-z0-9\-]{1,62}"
                required
              />
              <FieldHint>
                Used in URLs and integration mappings. It outlives a rename, so keep it stable.
              </FieldHint>
            </div>

            <div>
              <Label htmlFor="org-relationship">Type</Label>
              <Select
                id="org-relationship"
                value={relationship}
                onChange={(e) => setRelationship(e.target.value)}
              >
                {RELATIONSHIP_KEYS.map((key) => (
                  <option key={key} value={key}>
                    {RELATIONSHIPS[key].label}
                  </option>
                ))}
              </Select>
              <FieldHint>{RELATIONSHIPS[relationship as (typeof RELATIONSHIP_KEYS)[number]]?.hint}</FieldHint>
            </div>

            <div>
              <Label htmlFor="org-status">Status</Label>
              <Select id="org-status" value={status} onChange={(e) => setStatus(e.target.value)}>
                {STATUSES.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </Select>
            </div>

            <div>
              <Label htmlFor="org-industry">Industry</Label>
              <Input
                id="org-industry"
                value={industry}
                onChange={(e) => setIndustry(e.target.value)}
                placeholder="Optional"
                maxLength={120}
              />
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium text-ink">Main location</span>
              {!finding && !location && (
                <Button type="button" variant="ghost" size="sm" className="gap-1.5"
                  onClick={() => setFinding(true)} disabled={name.trim().length < 2}>
                  <Search />
                  Find address
                </Button>
              )}
            </div>
            {location ? (
              <div className="flex items-start gap-3 rounded-md border border-border bg-surface-raised p-3 text-sm">
                <MapPin className="mt-0.5 size-4 shrink-0 text-ink-faint" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-ink">{location.name}</p>
                  <p className="text-ink-muted">{location.formatted}</p>
                  <p className="mt-1 text-xs text-ink-faint">
                    From {PROVIDER_LABEL[location.provider]}. Added as the primary location when you create the client;
                    you can edit it afterwards.
                  </p>
                </div>
                <Button type="button" variant="ghost" size="icon" aria-label="Don't add this location"
                  onClick={() => setLocation(null)}>
                  <X />
                </Button>
              </div>
            ) : finding ? (
              <div className="rounded-md border border-border bg-surface-sunken p-3">
                <PlaceSearch
                  initialQuery={name.trim()}
                  searchOnOpen
                  pickLabel="Add this"
                  onPick={(place) => {
                    setLocation(place);
                    setFinding(false);
                  }}
                />
                <div className="mt-2 flex justify-end">
                  <Button type="button" variant="ghost" size="sm" onClick={() => setFinding(false)}>
                    Close
                  </Button>
                </div>
              </div>
            ) : (
              <FieldHint>Optional. Look the business up by name to add its address as the client&apos;s first location.</FieldHint>
            )}
          </div>

          <div>
            <Label htmlFor="org-notes">Notes</Label>
            <Textarea
              id="org-notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={3}
              maxLength={4000}
              placeholder="Optional. Anything the next person opening this would want to know."
            />
          </div>

          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}

          <div className="flex gap-2">
            <Button type="submit" variant="primary" disabled={busy || !name.trim()}>
              {busy && <Loader2 className="animate-spin" />}
              {busy ? 'Creating…' : 'Create client'}
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
