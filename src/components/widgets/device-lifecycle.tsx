import Link from 'next/link';
import { HardDrive } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/ui/cn';
import { HARDWARE } from '@/lib/lifecycle/eol-table';
import type { ClientLifecycle, LifecycleCounts } from '@/lib/lifecycle/queries';

/**
 * Device lifecycle (1460): the Global → Device lifecycle page in one card.
 * Counts across every client, the Windows 10 split, and the clients with the
 * most to do. Renders what it was handed, like every widget.
 */

const TILES = [
  { key: 'os_eol', label: 'OS out of support', tone: 'danger' },
  { key: 'os_soon', label: 'OS ending in 6 months', tone: 'warning' },
  { key: 'win11_cpu', label: 'Can’t take Windows 11', tone: 'warning' },
  { key: 'hw_old', label: `${HARDWARE.oldYears}+ years old`, tone: 'warning' },
  { key: 'warranty_soon', label: 'Warranty ending in 90 days', tone: 'warning' },
] as const;

export function DeviceLifecycleWidget({
  total, clients, windows10,
}: {
  total: LifecycleCounts;
  clients: ClientLifecycle[];
  windows10: number;
}) {
  const top = clients.filter((c) => c.atRisk > 0).slice(0, 6);
  return (
    <Card className="h-full">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <CardTitle className="flex items-center gap-2">
          <HardDrive className="size-4 text-ink-faint" aria-hidden /> Device lifecycle
        </CardTitle>
        <div className="flex items-center gap-3">
          {total.devices > 0 && (
            <Badge tone={total.byIssue.os_eol > 0 ? 'danger' : total.atRisk > 0 ? 'warning' : 'ok'}>
              {total.atRisk > 0 ? `${total.atRisk} to act on` : 'Nothing to act on'}
            </Badge>
          )}
          <Link href="/global/lifecycle" className="text-xs text-brand hover:underline">Open</Link>
        </div>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {total.devices === 0 ? (
          <p className="text-ink-faint">No devices documented yet.</p>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              {TILES.map((tile) => {
                const value = total.byIssue[tile.key];
                return (
                  <Link
                    key={tile.key}
                    href={`/global/lifecycle?issue=${tile.key}#devices`}
                    className="rounded-md border border-border bg-surface-sunken/50 px-3 py-2 hover:border-border-strong"
                  >
                    <div className={cn('text-xl font-semibold tabular-nums',
                      value === 0 ? 'text-ink-muted' : tile.tone === 'danger' ? 'text-danger' : 'text-sev-warning')}>
                      {value}
                    </div>
                    <div className="text-xs text-ink-muted">{tile.label}</div>
                  </Link>
                );
              })}
            </div>

            {windows10 > 0 && (
              <p className="text-ink-muted">
                {windows10} Windows 10 machine{windows10 === 1 ? '' : 's'}:{' '}
                <Link href="/global/lifecycle?issue=win11_ok#devices" className="hover:text-brand">
                  <strong className="text-ok">{total.win10Upgradable}</strong> can likely upgrade
                </Link>
                ,{' '}
                <Link href="/global/lifecycle?issue=win11_cpu#devices" className="hover:text-brand">
                  <strong className="text-sev-warning">{total.byIssue.win11_cpu}</strong> likely need replacing
                </Link>
                .
              </p>
            )}

            {top.length > 0 && (
              <section>
                <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-faint">
                  Clients with the most to do
                </h3>
                <ul className="divide-y divide-border">
                  {top.map((c) => (
                    <li key={c.organizationId} className="flex items-center gap-3 py-1.5">
                      <Link
                        href={`/global/lifecycle?client=${c.organizationId}`}
                        className="min-w-0 flex-1 truncate text-ink hover:text-brand"
                      >
                        {c.organizationName}
                      </Link>
                      {c.byIssue.os_eol > 0 && (
                        <Link href={`/global/lifecycle?client=${c.organizationId}&issue=os_eol#devices`}>
                          <Badge tone="danger" className="hover:brightness-95">{c.byIssue.os_eol} OS out of support</Badge>
                        </Link>
                      )}
                      <span className="shrink-0 text-xs text-ink-faint tabular-nums">
                        {c.atRisk} of {c.devices}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
