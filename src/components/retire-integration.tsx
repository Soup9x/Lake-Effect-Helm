'use client';

/**
 * "Stop using NinjaOne" (1370), and the same for Action1 and SentinelOne.
 *
 * A section at the foot of the integration's card. The button opens a dialog
 * that first asks the server what retiring would do — how many devices are
 * shared with another integration and stay, how many only this one knew and
 * are archived — and only then offers the button, behind the integration's
 * name typed back. Nothing is changed until that last click.
 */
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { AlertTriangle, Archive, Loader2, PowerOff } from 'lucide-react';
import { Button } from './ui/button';
import { Input, Label } from './ui/field';
import { Modal } from './ui/modal';
import { apiFetch, type Feedback } from '@/lib/ui/api';
import { formatDateTime } from '@/lib/ui/format';
import type { RetirableProvider, RetirePreview, RetireResult } from '@/lib/integrations/retire';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function RetireIntegrationSection({ provider, label }: { provider: RetirableProvider; label: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<RetirePreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [typed, setTyped] = useState('');
  const [working, setWorking] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [done, setDone] = useState<RetireResult | null>(null);

  async function start() {
    setOpen(true);
    setTyped('');
    setFeedback(null);
    setPreview(null);
    setLoading(true);
    try {
      const result = await apiFetch<RetirePreview>(`/api/integrations/retire?provider=${provider}`);
      if (result.ok) setPreview(result.value);
      else setFeedback({ ok: false, message: result.message });
    } finally {
      setLoading(false);
    }
  }

  async function confirm(event: React.FormEvent) {
    event.preventDefault();
    setWorking(true);
    setFeedback(null);
    try {
      const result = await apiFetch<RetireResult>('/api/integrations/retire', {
        method: 'POST',
        json: { provider, confirm: typed.trim() },
      });
      if (!result.ok) {
        setFeedback({ ok: false, message: result.message });
        return;
      }
      setDone(result.value);
      setOpen(false);
      router.refresh();
    } finally {
      setWorking(false);
    }
  }

  if (done) {
    return (
      <section className="rounded-md border border-border bg-surface-sunken px-3 py-2 text-sm text-ink" role="status">
        {done.label} is retired. {plural(done.shared, 'shared device')} kept
        {done.fieldsHandedOver > 0 ? ` (${plural(done.fieldsHandedOver, 'field')} handed to the integration that stays)` : ''},
        {' '}{plural(done.archived, 'device')} only {done.label} knew archived.
      </section>
    );
  }

  const otherNeverSynced = preview?.otherIntegrations.filter((o) => !o.lastSuccessAt) ?? [];

  return (
    <section className="space-y-2 border-t border-border pt-4">
      <h3 className="text-sm font-medium text-ink">Stop using {label}</h3>
      <p className="max-w-3xl text-sm text-ink-muted">
        Removes {label} from Helm: its links, cards, client mapping and run history. Devices another
        integration also tracks stay as they are. Devices only {label} knew about are archived, so you can restore them.
        You see the numbers before anything changes.
      </p>
      <Button variant="secondary" size="sm" className="text-danger" onClick={() => void start()}>
        <PowerOff className="size-4" aria-hidden />
        Retire {label}…
      </Button>

      <Modal
        open={open}
        onOpenChange={(next) => { setOpen(next); if (!next) setTyped(''); }}
        title={`Retire ${label}?`}
        icon={PowerOff}
      >
        {loading && (
          <p className="flex items-center gap-2 text-sm text-ink-muted">
            <Loader2 className="size-4 animate-spin" aria-hidden /> Counting what this would change…
          </p>
        )}

        {preview && (
          <form className="space-y-4" onSubmit={(event) => void confirm(event)}>
            <ul className="space-y-1.5 text-sm text-ink">
              <li>
                <strong>{plural(preview.shared, 'device')}</strong> {preview.shared === 1 ? 'is' : 'are'} also
                tracked by {preview.sharedWith.map((s) => s.label).join(', ') || 'another integration'} and
                {preview.shared === 1 ? ' stays' : ' stay'}. Fields {label} filled in are handed over, so they keep updating.
              </li>
              <li>
                <strong>{plural(preview.toArchive, 'device')}</strong> only {label} knew about
                {preview.toArchive === 1 ? ' is' : ' are'} archived.
                {preview.archiveSample.length > 0 && (
                  <span className="mt-1 block text-xs text-ink-muted">
                    {preview.archiveSample.map((d) => `${d.name} (${d.client})`).join(', ')}
                    {preview.toArchive > preview.archiveSample.length ? ', …' : ''}
                  </span>
                )}
              </li>
              {preview.keptDocumentedByHand > 0 && (
                <li>
                  <strong>{plural(preview.keptDocumentedByHand, 'device')}</strong> somebody documented by hand
                  before {label} found {preview.keptDocumentedByHand === 1 ? 'it stays' : 'them stay'}.
                </li>
              )}
              <li>The {label} connection, its links and cards, client mapping, run history and stored API secret are removed.</li>
            </ul>

            {preview.running && (
              <p className="flex items-start gap-2 rounded-md border border-sev-warning/30 bg-sev-warning/5 px-3 py-2 text-sm text-ink">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-sev-warning" aria-hidden />
                A {label} sync is running. Wait for it to finish first.
              </p>
            )}
            {(preview.otherIntegrations.length > 0) && (
              <p className="flex items-start gap-2 rounded-md border border-border bg-surface-sunken px-3 py-2 text-sm text-ink">
                <Archive className="mt-0.5 size-4 shrink-0 text-ink-faint" aria-hidden />
                <span>
                  Run a sync of {preview.otherIntegrations.map((o) => o.label).join(' and ')} first, so it has claimed every
                  device it shares with {label}. {preview.otherIntegrations.map((o) =>
                    `${o.label} last synced ${o.lastSuccessAt ? formatDateTime(o.lastSuccessAt) : 'never'}.`).join(' ')}
                  {otherNeverSynced.length > 0 && ' Devices it has not claimed yet would be archived.'}
                </span>
              </p>
            )}

            <div>
              <Label htmlFor={`retire-${provider}`}>Type {label} to confirm</Label>
              <Input
                id={`retire-${provider}`}
                value={typed}
                autoFocus
                autoComplete="off"
                onChange={(e) => setTyped(e.target.value)}
                placeholder={label}
              />
            </div>
            {feedback && !feedback.ok && <p className="text-sm text-danger" role="alert">{feedback.message}</p>}
            <div className="flex justify-end gap-2 border-t border-border pt-3">
              <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)} disabled={working}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant="danger"
                size="sm"
                disabled={working || preview.running || typed.trim().toLowerCase() !== label.toLowerCase()}
              >
                {working && <Loader2 className="animate-spin" />}
                Retire {label}
              </Button>
            </div>
          </form>
        )}

        {!loading && !preview && feedback && (
          <p className="text-sm text-danger" role="alert">{feedback.message}</p>
        )}
      </Modal>
    </section>
  );
}
