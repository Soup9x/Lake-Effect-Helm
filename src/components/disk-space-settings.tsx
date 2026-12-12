'use client';

/**
 * Administration → Disk space (1510): below how much free space the server
 * counts as low, and whether to say so.
 */
import Link from 'next/link';
import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from './ui/button';
import { Input, Label } from './ui/field';
import { apiFetch, type Feedback } from '@/lib/ui/api';

export interface DiskSettingValues {
  warnPercent: number;
  warnGb: number;
  notify: boolean;
}

export function DiskSpaceSettingsForm({ initial, canManage }: { initial: DiskSettingValues; canManage: boolean }) {
  const router = useRouter();
  const [percent, setPercent] = useState(String(initial.warnPercent));
  const [gb, setGb] = useState(String(initial.warnGb));
  const [notify, setNotify] = useState(initial.notify);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [busy, startTransition] = useTransition();

  const p = Number(percent);
  const g = Number(gb);
  const valid = Number.isInteger(p) && p >= 0 && p <= 50 && Number.isInteger(g) && g >= 0 && g <= 10000;
  const changed = p !== initial.warnPercent || g !== initial.warnGb || notify !== initial.notify;

  const save = () => {
    setFeedback(null);
    startTransition(async () => {
      const result = await apiFetch('/api/tenant/disk-space', {
        method: 'PUT', json: { warnPercent: p, warnGb: g, notify },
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
    <div className="space-y-4 text-sm">
      <div className="flex flex-wrap items-end gap-4">
        <div className="space-y-1">
          <Label htmlFor="disk-percent">Warn below</Label>
          <div className="flex items-center gap-2">
            <Input id="disk-percent" type="number" min={0} max={50} className="w-20" value={percent}
              disabled={!canManage} onChange={(e) => setPercent(e.target.value)} />
            <span className="text-ink-muted">% free</span>
          </div>
        </div>
        <div className="space-y-1">
          <Label htmlFor="disk-gb">or below</Label>
          <div className="flex items-center gap-2">
            <Input id="disk-gb" type="number" min={0} max={10000} className="w-24" value={gb}
              disabled={!canManage} onChange={(e) => setGb(e.target.value)} />
            <span className="text-ink-muted">GB free</span>
          </div>
        </div>
      </div>
      <label className="flex max-w-xl items-start gap-2">
        <input type="checkbox" className="mt-1" checked={notify} disabled={!canManage}
          onChange={(e) => setNotify(e.target.checked)} />
        <span>
          Send a notification when space runs low
          <span className="block text-xs text-ink-faint">
            Once a day while it lasts. It goes to the bell of people who turned on &ldquo;The machinery needs looking
            at&rdquo;, and to any channel subscribed to &ldquo;Server low on disk space&rdquo; under{' '}
            <Link href="/settings/notifications" className="text-brand hover:underline">Email &amp; notifications</Link>.
            The watchdog reports it too. Under 3% or 1 GB always counts as almost full.
          </span>
        </span>
      </label>
      <div className="flex items-center gap-3">
        {canManage ? (
          <Button size="sm" variant="primary" disabled={busy || !valid || !changed} onClick={save}>Save</Button>
        ) : (
          <p className="text-xs text-ink-faint">Requires tenant settings access.</p>
        )}
        {!valid && <p className="text-danger">Pick 0–50 percent and 0–10000 GB (0 turns that test off).</p>}
        {feedback && (
          <p className={feedback.ok ? 'text-ok' : 'text-danger'} role="status">{feedback.message}</p>
        )}
      </div>
    </div>
  );
}
