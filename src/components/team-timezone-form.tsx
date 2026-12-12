'use client';

/**
 * The team default time zone (Administration → General).
 *
 * Every date in Helm is shown in this zone for anybody who has not picked
 * their own under Personal → Profile. Saved on the tenant row (1580), which
 * the database checks against the zones it knows, and gated on tenant:write
 * by both the route and the RLS policy.
 */
import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { CheckCircle2, Loader2 } from 'lucide-react';
import { Button } from './ui/button';
import { FieldHint, Label, Select } from './ui/field';
import { apiFetch } from '@/lib/ui/api';

export function TeamTimezoneForm({
  current,
  timezones,
}: {
  current: string;
  timezones: string[];
}) {
  const router = useRouter();
  const [zone, setZone] = useState(current);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setDone(false);
    try {
      const result = await apiFetch('/api/tenant', { method: 'PATCH', json: { timezone: zone } });
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setDone(true);
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="max-w-xl space-y-2">
      <div className="space-y-1.5">
        <Label htmlFor="team-timezone">Team time zone</Label>
        <Select
          id="team-timezone"
          value={zone}
          onChange={(e) => { setZone(e.target.value); setDone(false); }}
          aria-describedby="team-timezone-hint"
        >
          {/* A zone the list does not carry (an alias set by hand) still shows. */}
          {!timezones.includes(zone) && <option value={zone}>{zone.replace(/_/g, ' ')}</option>}
          {timezones.map((name) => (
            <option key={name} value={name}>
              {name.replace(/_/g, ' ')}
            </option>
          ))}
        </Select>
        <FieldHint id="team-timezone-hint">
          Dates and times across Helm are shown in this zone for everybody who has not chosen their
          own under Personal &rarr; Profile.
        </FieldHint>
      </div>
      <div className="flex items-center gap-3">
        <Button type="submit" size="sm" disabled={busy || zone === current}>
          {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
          Save
        </Button>
        {done && (
          <span className="flex items-center gap-1 text-sm text-ok" role="status">
            <CheckCircle2 className="size-4" aria-hidden /> Saved
          </span>
        )}
      </div>
      {error && (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
