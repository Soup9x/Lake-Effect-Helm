'use client';

/**
 * Administration → Integrations → Address lookup (1480).
 *
 * Google Places with an API key, and/or OpenStreetMap without one. Both off
 * until somebody turns them on: nothing leaves the network otherwise. The key
 * is written once and never shown again; the card only says whether one is
 * stored.
 */
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, MapPinned } from 'lucide-react';
import { FoldCard } from './fold-card';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { FieldHint, Input, Label } from './ui/field';
import { apiFetch, type Feedback } from '@/lib/ui/api';
import { formatDateTime } from '@/lib/ui/format';
import type { PlaceLookupSettings } from '@/lib/places/settings';

export function PlaceLookupSettingsCard({ initial, canManage }: { initial: PlaceLookupSettings; canManage: boolean }) {
  const router = useRouter();
  const [settings, setSettings] = useState(initial);
  const [googleEnabled, setGoogleEnabled] = useState(initial.googleEnabled);
  const [includeContact, setIncludeContact] = useState(initial.googleIncludeContact);
  const [osmEnabled, setOsmEnabled] = useState(initial.osmEnabled);
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const on = settings.googleEnabled || settings.osmEnabled;
  const summary = [
    settings.googleEnabled ? 'Google Maps' : null,
    settings.osmEnabled ? 'OpenStreetMap' : null,
  ].filter(Boolean).join(' and ') || 'Off';

  async function save(removeKey = false) {
    setBusy(true);
    setFeedback(null);
    try {
      const result = await apiFetch<PlaceLookupSettings & { tested?: boolean }>('/api/integrations/place-lookup', {
        method: 'PUT',
        json: {
          googleEnabled: removeKey ? false : googleEnabled,
          ...(apiKey.trim() && !removeKey ? { apiKey: apiKey.trim() } : {}),
          removeKey,
          includeContact,
          osmEnabled,
        },
      });
      if (!result.ok) {
        const remedy = typeof result.details?.remedy === 'string' ? ` ${result.details.remedy}` : '';
        setFeedback({ ok: false, message: `${result.message}${remedy}` });
        return;
      }
      setSettings(result.value);
      setGoogleEnabled(result.value.googleEnabled);
      setApiKey('');
      setFeedback({
        ok: true,
        message: result.value.tested ? 'Google answered a test search with the new key. Saved.'
          : removeKey ? 'The key is forgotten and Google lookups are off.' : 'Saved.',
      });
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  const keyNeeded = googleEnabled && !settings.googleKeySet && !apiKey.trim();

  return (
    <FoldCard
      id="address-lookup"
      title={<><MapPinned className="size-4 text-ink-faint" aria-hidden /> Address lookup</>}
      badge={on ? <Badge tone="ok">On</Badge> : <Badge tone="neutral">Off</Badge>}
      summary={summary}
      contentClassName="space-y-4 text-sm"
    >
      <p className="max-w-3xl text-ink-muted">
        Find a client&rsquo;s address by its business name, from a location&rsquo;s <em>Find address</em>, the new
        client form, or <em>Find locations</em> on a client&rsquo;s Locations. Results only fill the form: a person
        checks them and saves. Only the text in the search box is sent to the map service.
      </p>

      {canManage ? (
        <div className="max-w-2xl space-y-4">
          <fieldset className="space-y-3 rounded-md border border-border p-3">
            <legend className="px-1 font-medium text-ink">Google Maps</legend>
            <label className="flex items-center gap-2 text-ink">
              <input type="checkbox" className="size-4 rounded border-border-strong"
                checked={googleEnabled} onChange={(e) => setGoogleEnabled(e.target.checked)} />
              Look addresses up with Google Maps (best for business names)
            </label>
            <div>
              <Label htmlFor="place-google-key">API key</Label>
              <Input id="place-google-key" type="password" autoComplete="off" spellCheck={false} value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={settings.googleKeySet ? 'A key is stored. Type a new one to replace it.' : 'AIza…'} />
              <FieldHint>
                A Google Cloud key with <strong>Places API (New)</strong> enabled. It is tried once before it is saved,
                then kept with your other integration secrets. See the address lookup runbook for setup and cost.
              </FieldHint>
            </div>
            <label className="flex items-start gap-2 text-ink">
              <input type="checkbox" className="mt-0.5 size-4 rounded border-border-strong"
                checked={includeContact} onChange={(e) => setIncludeContact(e.target.checked)} />
              <span>
                Also fetch phone number and website
                <span className="block text-xs text-ink-faint">
                  Google bills these at its higher &ldquo;Enterprise&rdquo; rate, with a smaller free allowance.
                </span>
              </span>
            </label>
          </fieldset>

          <fieldset className="space-y-2 rounded-md border border-border p-3">
            <legend className="px-1 font-medium text-ink">OpenStreetMap</legend>
            <label className="flex items-start gap-2 text-ink">
              <input type="checkbox" className="mt-0.5 size-4 rounded border-border-strong"
                checked={osmEnabled} onChange={(e) => setOsmEnabled(e.target.checked)} />
              <span>
                Use OpenStreetMap when Google is off or finds nothing
                <span className="block text-xs text-ink-faint">
                  Free and needs no key, but often does not know a business by name. Limited to one search a second.
                </span>
              </span>
            </label>
          </fieldset>

          {feedback && (
            <p role={feedback.ok ? 'status' : 'alert'} className={feedback.ok ? 'text-ok' : 'text-danger'}>
              {feedback.message}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="primary" disabled={busy || keyNeeded} onClick={() => void save()}>
              {busy && <Loader2 className="animate-spin" />}
              Save
            </Button>
            {settings.googleKeySet && (
              <Button type="button" variant="ghost" disabled={busy} onClick={() => void save(true)}>
                Forget the Google key
              </Button>
            )}
            {keyNeeded && <span className="text-xs text-ink-faint">Paste a key to turn Google on.</span>}
          </div>
          {settings.updatedAt && (
            <p className="text-xs text-ink-faint">
              Last changed {formatDateTime(settings.updatedAt)}{settings.updatedByName ? ` by ${settings.updatedByName}` : ''}.
            </p>
          )}
        </div>
      ) : (
        <p className="text-xs text-ink-faint">{summary}. Changing it requires tenant settings access.</p>
      )}
    </FoldCard>
  );
}
