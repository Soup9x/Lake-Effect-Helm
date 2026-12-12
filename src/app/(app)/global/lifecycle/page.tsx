import Link from 'next/link';
import { Download, HardDrive } from 'lucide-react';
import { isUuid } from '@/lib/ids';
import { withTenant } from '@/lib/db/client';
import { actorOf, getServerIdentity } from '@/lib/auth/server-identity';
import { PageBody, PageHeader } from '@/components/app-shell';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { LifecycleFilters } from '@/components/lifecycle-filters';
import { providerLabel } from '@/lib/workspace/dashboard-data';
import { humanise } from '@/lib/ui/format';
import { cn } from '@/lib/ui/cn';
import type { IssueTone, OsStatus } from '@/lib/lifecycle/classify';
import { HARDWARE } from '@/lib/lifecycle/eol-table';
import {
  COUNTED, ISSUE_FILTERS, ISSUE_FILTER_LABELS, loadLifecycleDevices, matchesFilter,
  readIssueFilter, sortForAction, summarise, type CountedKey, type IssueFilter, type LifecycleDevice,
} from '@/lib/lifecycle/queries';

export const dynamic = 'force-dynamic';

/** How many rows the page renders; the CSV has every one. */
const PAGE_ROWS = 500;

const TILE_TONE: Record<CountedKey, 'danger' | 'warning'> = {
  os_eol: 'danger', os_soon: 'warning', win11_cpu: 'warning', hw_old: 'warning',
  warranty_expired: 'warning', warranty_soon: 'warning',
};

const TILE_LABEL: Record<CountedKey, string> = {
  os_eol: 'OS out of support',
  os_soon: 'OS ending in 6 months',
  win11_cpu: 'Can’t take Windows 11',
  hw_old: `${HARDWARE.oldYears}+ years old`,
  warranty_expired: 'Warranty expired',
  warranty_soon: 'Warranty ending in 90 days',
};

const OS_TONE: Record<OsStatus, BadgeTone> = {
  eol: 'danger', soon: 'warning', ok: 'ok', unknown: 'neutral', none: 'neutral',
};
const OS_WORD: Record<OsStatus, string> = {
  eol: 'Out of support', soon: 'Ending soon', ok: 'Supported', unknown: 'Not recognised', none: '',
};
const ISSUE_TONE: Record<IssueTone, BadgeTone> = { danger: 'danger', warning: 'warning', notice: 'notice' };

/**
 * Device lifecycle: which machines run an OS that no longer gets security
 * updates, which Windows 10 machines can be upgraded and which need
 * replacing, how old the hardware is and when warranties run out.
 *
 * Built only from what Helm already holds: the OS and processor each
 * integration (SentinelOne, Action1, NinjaOne, Proxmox) wrote onto the
 * device, the purchase, warranty and end-of-life dates on the device, and
 * the warranty dates NinjaOne reported. The end-of-support dates are a table
 * in src/lib/lifecycle/eol-table.ts.
 */
export default async function LifecyclePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const identity = await getServerIdentity();
  const params = await searchParams;
  const rawClient = Array.isArray(params.client) ? params.client[0] : params.client;
  const client = rawClient && isUuid(rawClient) ? rawClient : null;
  const filter = readIssueFilter(params.issue);

  const { devices, clients } = await withTenant(actorOf(identity), async (tx) => {
    const [devices, clients] = await Promise.all([
      loadLifecycleDevices(tx, { organizationId: client }),
      tx<{ id: string; name: string }[]>`
        SELECT id, name FROM organization
        WHERE archived_at IS NULL AND deleted_at IS NULL
        ORDER BY lower(name)
      `,
    ]);
    return { devices, clients };
  });

  const { total, clients: perClient } = summarise(devices);
  const shown = sortForAction(devices.filter((d) => matchesFilter(d, filter)));
  const clientName = client ? clients.find((c) => c.id === client)?.name : null;

  /*
   * A count links to the list it counts. Once narrowed, the list is drawn
   * straight under the tiles (it used to sit below the By client table, a
   * screen or more down on a real tenant, so a click on a tile looked dead).
   * Links from further down the page, and from the dashboard widget and a
   * client's card, also jump to it with #devices.
   */
  const href = (next: { issue?: IssueFilter; client?: string | null; jump?: boolean }) => {
    const query = new URLSearchParams();
    const c = next.client === undefined ? client : next.client;
    if (c) query.set('client', c);
    const i = next.issue ?? filter;
    if (i !== 'risk') query.set('issue', i);
    const s = query.toString();
    const hash = next.jump ? '#devices' : '';
    return `${s ? `/global/lifecycle?${s}` : '/global/lifecycle'}${hash}`;
  };
  // A count was clicked: the list comes first, and the client table below it
  // keeps only the clients that have some of what is being looked at.
  const narrowed = filter !== 'risk' && filter !== 'all';
  const clientRows = narrowed && (COUNTED as readonly string[]).includes(filter)
    ? perClient.filter((row) => row.byIssue[filter as CountedKey] > 0)
    : perClient;
  const csvQuery = new URLSearchParams();
  if (client) csvQuery.set('client', client);
  if (filter !== 'risk') csvQuery.set('issue', filter);

  const counts: Partial<Record<IssueFilter, number>> = {
    risk: devices.filter((d) => d.lifecycle.issues.length > 0).length,
    all: devices.length,
    win11_ok: devices.filter((d) => matchesFilter(d, 'win11_ok')).length,
    os_unknown: devices.filter((d) => matchesFilter(d, 'os_unknown')).length,
    ...Object.fromEntries(Object.entries(total.byIssue)),
  };
  const windows10 = devices.filter((d) => d.lifecycle.os.isWindows10);
  const win10Replace = total.byIssue.win11_cpu;

  const listCard = (
    <Card id="devices" className="scroll-mt-16">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <CardTitle>
          {ISSUE_FILTER_LABELS[filter]}
          <span className="ml-2 text-sm font-normal text-ink-faint">{shown.length}</span>
          {clientName && <span className="ml-2 text-sm font-normal text-ink-muted">at {clientName}</span>}
          {(narrowed || client) && (
            <Link href={href({ issue: 'risk', client: null })}
              className="ml-3 text-xs font-normal text-brand hover:underline">
              Clear filter
            </Link>
          )}
        </CardTitle>
        <LifecycleFilters
          clients={clients}
          issues={ISSUE_FILTERS.map((value) => ({
            value, label: ISSUE_FILTER_LABELS[value],
            ...(counts[value] !== undefined ? { count: counts[value] } : {}),
          }))}
        />
      </CardHeader>
      <CardContent className="p-0">
        {shown.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-10 text-center">
            <HardDrive className="size-6 text-ink-faint" aria-hidden />
            <p className="text-sm text-ink-muted">
              {devices.length === 0
                ? 'No devices documented yet. They appear here once an integration syncs them or someone adds one.'
                : 'Nothing matches. Choose “Every device” to see them all.'}
            </p>
          </div>
        ) : (
          <DeviceTable devices={shown.slice(0, PAGE_ROWS)} showClient={!client} />
        )}
        {shown.length > PAGE_ROWS && (
          <p className="border-t border-border px-4 py-2 text-xs text-ink-faint">
            Showing the first {PAGE_ROWS} of {shown.length}. Download the CSV for all of them.
          </p>
        )}
      </CardContent>
    </Card>
  );
  const byClientCard = !client && clientRows.length > (narrowed ? 0 : 1) && (
      <Card>
        <CardHeader><CardTitle>{narrowed ? `By client: ${ISSUE_FILTER_LABELS[filter]}` : 'By client'}</CardTitle></CardHeader>
        <CardContent className="overflow-x-auto p-0">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-xs uppercase tracking-wide text-ink-faint">
                <th className="px-4 py-2 text-left font-medium">Client</th>
                <th className="px-3 py-2 text-right font-medium">Devices</th>
                {COUNTED.map((key) => (
                  <th key={key} className="px-3 py-2 text-right font-medium">{TILE_LABEL[key]}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {clientRows.map((row) => (
                <tr key={row.organizationId} className="border-b border-border last:border-0 hover:bg-surface-sunken">
                  <td className="px-4 py-2">
                    <Link href={href({ client: row.organizationId, jump: true })} className="text-ink hover:underline">
                      {row.organizationName}
                    </Link>
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-ink-muted">{row.devices}</td>
                  {COUNTED.map((key) => {
                    const n = row.byIssue[key];
                    return (
                      <td key={key} className="px-3 py-2 text-right tabular-nums">
                        {n === 0 ? <span className="text-ink-faint">0</span> : (
                          <Link
                            href={href({ client: row.organizationId, issue: key, jump: true })}
                            className={cn('font-medium hover:underline',
                              TILE_TONE[key] === 'danger' ? 'text-danger' : 'text-sev-warning')}
                          >
                            {n}
                          </Link>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </CardContent>
      </Card>
    );

  return (
    <>
      <PageHeader
        title="Device lifecycle"
        trail={[{ label: 'Global', href: '/global' }]}
        description={clientName
          ? `${clientName}: ${total.devices} device${total.devices === 1 ? '' : 's'}, ${total.atRisk} to act on.`
          : `${total.devices} device${total.devices === 1 ? '' : 's'} across ${perClient.length} client${perClient.length === 1 ? '' : 's'}, ${total.atRisk} to act on.`}
        actions={
          <a
            href={`/api/lifecycle/export${csvQuery.size ? `?${csvQuery}` : ''}`}
            className="inline-flex h-9 items-center gap-2 rounded-md bg-action-secondary px-4 text-sm font-medium text-on-action-secondary hover:bg-action-secondary-hover"
          >
            <Download className="size-4" aria-hidden /> Download CSV
          </a>
        }
      />
      <PageBody>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          {COUNTED.map((key) => {
            const value = total.byIssue[key];
            const active = filter === key;
            return (
              <Link
                key={key}
                href={href({ issue: active ? 'risk' : key })}
                className={cn(
                  'rounded-[--radius-card] border bg-surface px-4 py-3 transition-colors hover:border-border-strong',
                  active ? 'border-brand ring-1 ring-brand' : 'border-border',
                )}
              >
                <div className={cn('text-2xl font-semibold tabular-nums',
                  value === 0 ? 'text-ink-muted' : TILE_TONE[key] === 'danger' ? 'text-danger' : 'text-sev-warning')}>
                  {value}
                </div>
                <div className="text-xs text-ink-muted">{TILE_LABEL[key]}</div>
              </Link>
            );
          })}
        </div>

        {windows10.length > 0 && (
          <Card>
            <CardContent className="flex flex-wrap items-center gap-x-6 gap-y-2 py-3 text-sm">
              <span className="font-medium text-ink">
                {windows10.length} Windows 10 machine{windows10.length === 1 ? '' : 's'}
              </span>
              <Link href={href({ issue: 'win11_ok' })} className="text-ink-muted hover:text-brand">
                <strong className="tabular-nums text-ok">{total.win10Upgradable}</strong> can likely upgrade to Windows 11
              </Link>
              <Link href={href({ issue: 'win11_cpu' })} className="text-ink-muted hover:text-brand">
                <strong className="tabular-nums text-sev-warning">{win10Replace}</strong> likely need replacing
              </Link>
              <span className="text-ink-faint">
                {windows10.length - total.win10Upgradable - win10Replace} with no processor reported
              </span>
            </CardContent>
          </Card>
        )}

        {narrowed ? <>{listCard}{byClientCard}</> : <>{byClientCard}{listCard}</>}

        <p className="text-xs text-ink-faint">
          Support dates are Microsoft’s, Canonical’s, Debian’s and Proxmox’s published end dates, checked
          7 December 2026. Apple publishes none, so macOS dates are marked estimated. Windows 10 paid
          Extended Security Updates are not counted. Hardware age comes from the purchase date, or the
          warranty start an integration reported; the Windows 11 processor check reads the model number
          and is a guide, not Microsoft’s full list.
        </p>
      </PageBody>
    </>
  );
}

function DeviceTable({ devices, showClient }: { devices: LifecycleDevice[]; showClient: boolean }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-xs uppercase tracking-wide text-ink-faint">
            <th className="px-4 py-2 text-left font-medium">Device</th>
            {showClient && <th className="px-3 py-2 text-left font-medium">Client</th>}
            <th className="px-3 py-2 text-left font-medium">Operating system</th>
            <th className="px-3 py-2 text-left font-medium">Hardware</th>
            <th className="px-3 py-2 text-left font-medium">Warranty</th>
            <th className="px-3 py-2 text-left font-medium">Suggested action</th>
          </tr>
        </thead>
        <tbody>
          {devices.map((d) => {
            const l = d.lifecycle;
            const hardware = [d.manufacturer, d.model].filter(Boolean).join(' ');
            return (
              <tr key={d.id} className="border-b border-border align-top last:border-0 hover:bg-surface-sunken">
                <td className="px-4 py-2">
                  <Link href={`/assets/${d.id}`} className="font-medium text-ink hover:underline">{d.name}</Link>
                  <div className="text-xs text-ink-faint">
                    {[humanise(d.deviceType), d.siteName, d.sources.map(providerLabel).join(', ')]
                      .filter(Boolean).join(' · ')}
                  </div>
                </td>
                {showClient && (
                  <td className="px-3 py-2">
                    <Link href={`/organizations/${d.organizationId}`} className="text-ink-muted hover:underline">
                      {d.organizationName}
                    </Link>
                  </td>
                )}
                <td className="px-3 py-2">
                  {l.os.status === 'none' ? <span className="text-ink-faint">Not recorded</span> : (
                    <>
                      <div className="text-ink">{l.os.label}</div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-ink-faint">
                        <Badge tone={OS_TONE[l.os.status]}>{OS_WORD[l.os.status]}</Badge>
                        {l.os.endsOn && (
                          <span>
                            {l.os.status === 'eol' ? 'ended' : 'ends'} {l.os.endsOn}
                            {l.os.estimated ? ' (est.)' : ''}
                          </span>
                        )}
                      </div>
                      {l.os.status === 'unknown' && (d.operatingSystem || d.osVersion) && (
                        <div className="text-xs text-ink-faint">
                          Reported: {[d.operatingSystem, d.osVersion].filter(Boolean).join(' ')}
                        </div>
                      )}
                    </>
                  )}
                </td>
                <td className="px-3 py-2">
                  <div className="text-ink-muted">{hardware || <span className="text-ink-faint">—</span>}</div>
                  <div className="text-xs text-ink-faint">
                    {l.ageYears !== null ? `${l.ageYears} yr${l.ageYears === 1 ? '' : 's'} old (from ${l.ageFrom})` : ''}
                    {l.win11Cpu === 'no' && <span className="block text-sev-warning">CPU likely too old for Windows 11</span>}
                    {l.win11Cpu === 'yes' && <span className="block">CPU supports Windows 11</span>}
                  </div>
                </td>
                <td className="px-3 py-2 whitespace-nowrap">
                  {l.warrantyEnds ? (
                    <>
                      <div className={cn(l.warrantyDays !== null && l.warrantyDays < 0 ? 'text-ink-faint' : 'text-ink-muted')}>
                        {l.warrantyEnds}
                      </div>
                      <div className="text-xs text-ink-faint">
                        {l.warrantyDays !== null && l.warrantyDays < 0 ? 'expired' : `${l.warrantyDays} days left`}
                        {l.warrantyFrom === 'integration' ? ' · from NinjaOne' : ''}
                      </div>
                    </>
                  ) : <span className="text-ink-faint">—</span>}
                </td>
                <td className="px-3 py-2">
                  <div className="flex flex-wrap gap-1">
                    {l.issues.map((issue) => (
                      <Badge key={issue.key} tone={ISSUE_TONE[issue.tone]}>{issue.text}</Badge>
                    ))}
                  </div>
                  {l.advice && <div className="mt-1 text-xs text-ink-muted">{l.advice}</div>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
