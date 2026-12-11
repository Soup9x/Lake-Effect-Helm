/**
 * Free space on the Helm server's disks (1510), as bars. Renders what it is
 * handed; shared by Administration → Disk space and the dashboard widget.
 */
import { Badge } from './ui/badge';
import { cn } from '@/lib/ui/cn';
import {
  combineSources, diskName, diskState, DISK_STALE_MS, formatBytes, freePercent,
  type DiskState, type HostDiskView,
} from '@/lib/system/disk';

const BAR: Record<DiskState, string> = {
  ok: 'bg-ok',
  low: 'bg-sev-warning',
  critical: 'bg-danger',
};

const STATE_BADGE: Record<DiskState, { text: string; tone: 'ok' | 'warning' | 'danger' }> = {
  ok: { text: 'Plenty of room', tone: 'ok' },
  low: { text: 'Low', tone: 'warning' },
  critical: { text: 'Almost full', tone: 'danger' },
};

export function minutesAgo(now: string, then: string): string {
  const m = Math.max(0, Math.round((Date.parse(now) - Date.parse(then)) / 60_000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'} ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} hour${h === 1 ? '' : 's'} ago`;
  return `${Math.round(h / 24)} days ago`;
}

export function DiskSpaceList({ view, compact = false }: { view: HostDiskView; compact?: boolean }) {
  const disks = combineSources(view.sources);
  const worker = view.sources.find((s) => s.source === 'worker');
  const backup = view.sources.find((s) => s.source === 'backup');
  const latest = view.sources.map((s) => s.measuredAt).sort().at(-1);
  const stale = latest ? Date.parse(view.now) - Date.parse(latest) > DISK_STALE_MS : false;

  if (disks.length === 0) {
    return (
      <p className="text-sm text-ink-muted">
        Not measured yet. Helm&rsquo;s background worker measures the server&rsquo;s disks every five minutes once
        this version is running. If nothing appears after that, check that the worker is running.
      </p>
    );
  }

  return (
    <div className={cn('space-y-4', compact && 'space-y-3')}>
      <ul className={cn('space-y-4', compact && 'space-y-3')}>
        {disks.map((disk) => {
          const state = diskState(disk, view.setting);
          const used = disk.totalBytes > 0 ? Math.min(100, (disk.usedBytes / disk.totalBytes) * 100) : 0;
          const pct = freePercent(disk);
          return (
            <li key={disk.key} className="space-y-1.5">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <span className="font-medium text-ink">{diskName(disk)}</span>
                <span className="flex items-center gap-2 text-sm text-ink-muted">
                  <span>
                    <strong className="font-semibold text-ink">{formatBytes(disk.freeBytes)}</strong> free of{' '}
                    {formatBytes(disk.totalBytes)} ({pct.toFixed(pct < 10 ? 1 : 0)}%)
                  </span>
                  {(!compact || state !== 'ok') && (
                    <Badge tone={STATE_BADGE[state].tone}>{STATE_BADGE[state].text}</Badge>
                  )}
                </span>
              </div>
              {/* The figures above say it in words; the bar is for the eye. */}
              <div className="h-2.5 overflow-hidden rounded-full bg-surface-sunken" aria-hidden>
                <div className={cn('h-full rounded-full', BAR[state])} style={{ width: `${used}%` }} />
              </div>
            </li>
          );
        })}
      </ul>
      <p className={cn('text-xs', stale ? 'text-sev-warning' : 'text-ink-faint')}>
        {latest ? `Measured ${minutesAgo(view.now, latest)}` : null}
        {stale ? ' — out of date; is the worker running?' : null}
        {!compact && worker?.databaseBytes ? ` · The database itself is ${formatBytes(worker.databaseBytes)}` : null}
        {!compact && !backup ? ' · The backups folder appears once the backup service runs this version.' : null}
      </p>
    </div>
  );
}
