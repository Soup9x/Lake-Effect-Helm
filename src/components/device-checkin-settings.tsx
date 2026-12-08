'use client';

/**
 * Administration → Integrations → Device check-ins (1500): after how many days
 * a quiet agent is flagged, and whether the bell says so.
 */
import Link from 'next/link';
import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Activity } from 'lucide-react';
import { FoldCard } from './fold-card';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Input, Label } from './ui/field';
import { apiFetch, type Feedback } from '@/lib/ui/api';
import type { CheckinSetting } from '@/lib/devices/checkins';

export function DeviceCheckinSettingsCard({ initial, canManage }: { initial: CheckinSetting; canManage: boolean }) {
  const router = useRouter();
  const [days, setDays] = useState(String(initial.staleAfterDays));
  const [notify, setNotify] = useState(initial.notify);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [busy, startTransition] = useTransition();

  const n = Number(days);
  const valid = Number.isInteger(n) && n >= 1 && n <= 365;
  const changed = n !== initial.staleAfterDays || notify !== initial.notify;

  const save = () => {
    setFeedback(null);
    startTransition(async () => {
      const result = await apiFetch('/api/integrations/device-checkins', {
        method: 'PUT', json: { staleAfterDays: n, notify },
      });
      if (!result.ok) {
        setFeedback({ ok: false, message: result.message });
        return;
      }
      setFeedback({ ok: true, message: 'Saved.' });
      router.refresh();
    });
  };

  return (
    <FoldCard
      id="device-checkins"
      title={<><Activity className="size-4 text-ink-faint" aria-hidden /> Device check-ins</>}
      badge={<Badge tone="neutral">{initial.staleAfterDays} days</Badge>}
      summary={<>
        Flags devices whose SentinelOne or Action1 agent hasn&rsquo;t checked in for {initial.staleAfterDays}+ days.{' '}
        <Link href="/global/checkins" className="text-brand hover:underline">Open Device check-ins</Link>
      </>}
      contentClassName="space-y-4 text-sm"
    >
      <p className="max-w-2xl text-ink-muted">
        Each agent is judged on its own last check-in, so a SentinelOne agent that died on a PC Action1 still
        hears from is flagged too. Agents the console decommissioned are flagged straight away. Devices are
        never archived or moved on their own.
      </p>
      <div className="flex flex-wrap items-end gap-4">
        <div className="space-y-1">
          <Label htmlFor="checkin-days">Not checking in after</Label>
          <div className="flex items-center gap-2">
            <Input id="checkin-days" type="number" min={1} max={365} className="w-24" value={days}
              disabled={!canManage} onChange={(e) => setDays(e.target.value)} />
            <span className="text-ink-muted">days</span>
          </div>
        </div>
        <label className="flex max-w-md items-start gap-2">
          <input type="checkbox" className="mt-1" checked={notify} disabled={!canManage}
            onChange={(e) => setNotify(e.target.checked)} />
          <span>
            Tell people in the bell when devices stop checking in
            <span className="block text-xs text-ink-faint">
              Hourly, one notice per batch, to people who turned on &ldquo;The machinery needs looking at&rdquo;
              in their notification settings.
            </span>
          </span>
        </label>
        {canManage ? (
          <Button size="sm" variant="primary" disabled={busy || !valid || !changed} onClick={save}>Save</Button>
        ) : (
          <p className="text-xs text-ink-faint">Requires tenant settings access.</p>
        )}
      </div>
      {!valid && <p className="text-danger">Pick between 1 and 365 days.</p>}
      {feedback && (
        <p className={feedback.ok ? 'text-ok' : 'text-danger'} role="status">{feedback.message}</p>
      )}
    </FoldCard>
  );
}
