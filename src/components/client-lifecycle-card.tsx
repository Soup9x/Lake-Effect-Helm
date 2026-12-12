import Link from 'next/link';
import { HardDrive } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { HARDWARE } from '@/lib/lifecycle/eol-table';
import type { LifecycleCounts } from '@/lib/lifecycle/queries';

/**
 * One client's device lifecycle on its overview page: how many machines are
 * on an out-of-support OS, how many Windows 10 machines can upgrade and how
 * many need replacing, old hardware and warranties. Each count opens Global →
 * Device lifecycle filtered to this client. Shown only when the client has
 * devices.
 */
export function ClientLifecycleCard({
  organizationId, counts, windows10,
}: {
  organizationId: string;
  counts: LifecycleCounts;
  windows10: number;
}) {
  const base = `/global/lifecycle?client=${organizationId}`;
  const rows: { issue: string; label: string; value: number; tone: BadgeTone }[] = [
    { issue: 'os_eol', label: 'OS out of support', value: counts.byIssue.os_eol, tone: 'danger' },
    { issue: 'os_soon', label: 'OS support ending within 6 months', value: counts.byIssue.os_soon, tone: 'warning' },
    { issue: 'win11_ok', label: 'Windows 10, can likely upgrade', value: counts.win10Upgradable, tone: 'ok' },
    { issue: 'win11_cpu', label: 'Windows 10, likely needs replacing', value: counts.byIssue.win11_cpu, tone: 'warning' },
    { issue: 'hw_old', label: `${HARDWARE.oldYears}+ years old`, value: counts.byIssue.hw_old, tone: 'warning' },
    { issue: 'warranty_soon', label: 'Warranty ending within 90 days', value: counts.byIssue.warranty_soon, tone: 'warning' },
    { issue: 'warranty_expired', label: 'Warranty expired', value: counts.byIssue.warranty_expired, tone: 'notice' },
  ];
  const visible = rows.filter((r) => r.value > 0);

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-3">
        <CardTitle className="flex items-center gap-2">
          <HardDrive className="size-4 text-ink-faint" aria-hidden /> Device lifecycle
        </CardTitle>
        <Link href={`${base}&issue=all#devices`} className="text-xs text-brand hover:underline">
          All {counts.devices} device{counts.devices === 1 ? '' : 's'}
        </Link>
      </CardHeader>
      <CardContent className="text-sm">
        {visible.length === 0 ? (
          <p className="text-ink-faint">
            Every documented device runs a supported OS, and nothing is old or out of warranty.
          </p>
        ) : (
          <ul className="flex flex-wrap gap-2">
            {visible.map((r) => (
              <li key={r.issue}>
                <Link href={`${base}&issue=${r.issue}#devices`}>
                  <Badge tone={r.tone} className="hover:brightness-95">
                    <span className="font-semibold tabular-nums">{r.value}</span> {r.label}
                  </Badge>
                </Link>
              </li>
            ))}
          </ul>
        )}
        {windows10 > 0 && counts.byIssue.os_eol > 0 && (
          <p className="mt-2 text-xs text-ink-faint">
            Windows 10 stopped getting security updates on 14 October 2025 unless the machine is enrolled in
            paid Extended Security Updates.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
