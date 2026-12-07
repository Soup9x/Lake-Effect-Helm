'use client';

/**
 * Live sync status for the integration cards.
 *
 * "Sync now" used to answer "Queued", put "waiting to start" in Recent runs,
 * and leave a person refreshing the page to find out whether anything was
 * happening, and pressing Sync now again in case it was not. Now, while a run
 * is waiting or running, the card says so with a spinner and a clock that
 * moves, re-reads itself every few seconds until the run ends, and keeps
 * Sync now pressed in.
 */
import { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';

/** A run that has not ended: asked for and waiting, or under way. */
export function isOpenRun(status: string | null | undefined): boolean {
  return status === 'queued' || status === 'running';
}

export interface OpenRunLike {
  readonly status: string;
  readonly requestedAt?: string | null;
  readonly startedAt: string | null;
}

/** How often the card re-reads itself while a run is open. */
export const LIVE_POLL_MS = 5_000;
/** Stop re-reading after this long, in case a tab is left open on a stuck run. */
const LIVE_POLL_LIMIT_MS = 2 * 60 * 60 * 1000;

/**
 * Calls `refresh` every few seconds while `open`, and once more when the tab
 * comes back into view. The last call after `open` turns false is what shows
 * the finished run, so nothing more is needed for that.
 */
export function useLiveSync(open: boolean, refresh: () => Promise<unknown>): void {
  const latest = useRef(refresh);
  useEffect(() => { latest.current = refresh; }, [refresh]);

  useEffect(() => {
    if (!open) return;
    const startedAt = Date.now();
    let busy = false;
    const poll = () => {
      if (busy || document.visibilityState === 'hidden') return;
      if (Date.now() - startedAt > LIVE_POLL_LIMIT_MS) return;
      busy = true;
      void latest.current().finally(() => { busy = false; });
    };
    const timer = setInterval(poll, LIVE_POLL_MS);
    const onVisible = () => { if (document.visibilityState === 'visible') poll(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [open]);
}

/**
 * The time now, moving once a second while `active`. Null until the page is
 * running in the browser, so the server's render and the browser's first one
 * say the same thing (a clock read on both does not).
 */
function useNow(active: boolean): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** "8 s", "2 min 05 s", "1 h 04 min". */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total} s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes} min ${String(total % 60).padStart(2, '0')} s`;
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min`;
}

/** What the open run is doing, in words, or null when none is open. */
export function describeOpenRun(
  run: OpenRunLike | undefined, now: number | null,
): { headline: string; detail: string } | null {
  if (!run || !isOpenRun(run.status)) return null;
  if (run.status === 'running') {
    const since = run.startedAt && now !== null ? Date.parse(run.startedAt) : NaN;
    return {
      headline: Number.isNaN(since) || now === null ? 'Syncing now' : `Syncing now · ${formatElapsed(now - since)}`,
      detail: 'Helm’s worker is reading and saving. This updates by itself when it finishes.',
    };
  }
  const asked = run.requestedAt && now !== null ? Date.parse(run.requestedAt) : NaN;
  return {
    headline: Number.isNaN(asked) || now === null ? 'Waiting to start' : `Waiting to start · asked ${formatElapsed(now - asked)} ago`,
    detail: 'Helm’s worker picks it up within a minute or so. No need to press Sync now again.',
  };
}

/**
 * The spinner line above Recent runs. `runs` newest first, as the cards hold
 * them; shows the first open one.
 */
export function SyncActivity({ runs, label }: { runs: readonly OpenRunLike[]; label?: string | null | undefined }) {
  const run = runs.find((r) => isOpenRun(r.status));
  const now = useNow(run !== undefined);
  const said = describeOpenRun(run, now);
  if (!said) return null;
  return (
    <div role="status" aria-live="polite"
      className="flex items-start gap-3 rounded-md border border-brand/30 bg-brand/5 p-3 text-sm">
      <Loader2 className="mt-0.5 size-4 shrink-0 animate-spin text-brand" aria-hidden />
      <div>
        <p className="font-medium tabular-nums text-ink">{label ? `${label}: ${said.headline}` : said.headline}</p>
        <p className="text-ink-muted">{said.detail}</p>
      </div>
    </div>
  );
}
