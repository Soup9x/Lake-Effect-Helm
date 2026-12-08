import Link from 'next/link';
import { isUuid } from '@/lib/ids';
import { withTenant } from '@/lib/db/client';
import { actorOf, getServerIdentity } from '@/lib/auth/server-identity';
import { EmptyState, PageBody, PageHeader } from '@/components/app-shell';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { CheckinFilters } from '@/components/checkin-filters';
import { formatDate, formatDateTime } from '@/lib/ui/format';
import { cn } from '@/lib/ui/cn';
import {
  PROVIDER_LABEL, findClientHints, findDuplicates, findLocationHints, listStaleDevices, readCheckinSetting,
} from '@/lib/devices/checkins';

export const dynamic = 'force-dynamic';

const SECTIONS = ['stale', 'duplicates', 'location', 'client'] as const;
type Section = (typeof SECTIONS)[number];
const SECTION_LABEL: Record<Section, string> = {
  stale: 'Not checking in',
  duplicates: 'Possible duplicates',
  location: 'Location to check',
  client: 'Mapped to another client',
};

function daysAgoText(days: number): string {
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  return `${days} days ago`;
}

const th = 'px-3 py-2 text-left font-medium';
const td = 'px-3 py-2 align-top';

/**
 * Device check-ins (1500), across clients: devices whose agents went quiet or
 * were decommissioned, devices that look like the same machine twice, and
 * devices whose public IP or SentinelOne site says they are somewhere other
 * than where they are filed. Each row links to the device, where the Check-ins
 * card has the buttons (Merge, Move, Ignore).
 */
export default async function CheckinsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const identity = await getServerIdentity();
  const params = await searchParams;
  const rawClient = Array.isArray(params.client) ? params.client[0] : params.client;
  const client = rawClient && isUuid(rawClient) ? rawClient : null;
  const rawShow = Array.isArray(params.show) ? params.show[0] : params.show;
  const show = (SECTIONS as readonly string[]).includes(rawShow ?? '') ? (rawShow as Section) : null;

  const data = await withTenant(actorOf(identity), async (tx) => {
    const setting = await readCheckinSetting(tx);
    const stale = await listStaleDevices(tx, { organizationId: client });
    const duplicates = await findDuplicates(tx, { organizationId: client });
    const location = await findLocationHints(tx, { organizationId: client });
    const clientHints = await findClientHints(tx, { organizationId: client });
    const clients = await tx<{ id: string; name: string }[]>`
      SELECT id, name FROM organization
      WHERE archived_at IS NULL AND deleted_at IS NULL
      ORDER BY lower(name)
    `;
    return { setting, stale, duplicates, location, clientHints, clients };
  });

  const counts: Record<Section, number> = {
    stale: data.stale.length,
    duplicates: data.duplicates.length,
    location: data.location.length,
    client: data.clientHints.length,
  };
  const visible = (s: Section) => show === null || show === s;
  const nothing = SECTIONS.every((s) => counts[s] === 0);
  const clientName = client ? data.clients.find((c) => c.id === client)?.name : null;
  const now = Date.now();

  return (
    <>
      <PageHeader
        title="Device check-ins"
        trail={[{ label: 'Global', href: '/global' }]}
        description={`${clientName ? `${clientName}: ` : ''}Agents quiet for ${data.setting.staleAfterDays}+ days, likely duplicates, and devices that look like they are somewhere else. Nothing moves on its own.`}
      />
      <PageBody>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {SECTIONS.map((s) => {
            const active = show === s;
            const query = new URLSearchParams();
            if (client) query.set('client', client);
            if (!active) query.set('show', s);
            return (
              <Link
                key={s}
                href={`/global/checkins${query.size ? `?${query}` : ''}`}
                className={cn(
                  'rounded-[--radius-card] border bg-surface px-4 py-3 transition-colors hover:border-border-strong',
                  active ? 'border-brand ring-1 ring-brand' : 'border-border',
                )}
              >
                <div className={cn('text-2xl font-semibold tabular-nums',
                  counts[s] === 0 ? 'text-ink-muted' : 'text-sev-warning')}>
                  {counts[s]}
                </div>
                <div className="text-xs text-ink-muted">{SECTION_LABEL[s]}</div>
              </Link>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <CheckinFilters
            clients={data.clients}
            sections={SECTIONS.map((s) => ({ value: s, label: SECTION_LABEL[s], count: counts[s] }))}
          />
          <Link href="/settings/integrations#device-checkins" className="text-sm text-brand hover:underline">
            Change the {data.setting.staleAfterDays}-day threshold
          </Link>
        </div>

        {nothing && (
          <EmptyState
            title="Nothing to look at"
            description="Every agent has checked in recently, no two devices share a serial number or hostname, and every device's public IP matches its location."
          />
        )}

        {visible('stale') && counts.stale > 0 && (
          <Card>
            <CardHeader><CardTitle>Not checking in</CardTitle></CardHeader>
            <CardContent className="overflow-x-auto p-0">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-xs uppercase tracking-wide text-ink-faint">
                    <th className={th}>Device</th>
                    <th className={th}>Client</th>
                    <th className={th}>Agents</th>
                    <th className={th}>What it means</th>
                  </tr>
                </thead>
                <tbody>
                  {data.stale.map((d) => (
                    <tr key={d.nodeId} className="border-b border-border last:border-0 hover:bg-surface-sunken">
                      <td className={td}>
                        <Link href={`/assets/${d.nodeId}#check-ins`} className="font-medium text-ink hover:underline">{d.name}</Link>
                        <div className="text-xs text-ink-muted">{d.deviceType.replace(/_/g, ' ')}{d.siteName ? ` · ${d.siteName}` : ''}</div>
                      </td>
                      <td className={td}>
                        <Link href={`/organizations/${d.organizationId}`} className="text-ink-muted hover:underline">{d.organizationName}</Link>
                      </td>
                      <td className={td}>
                        <ul className="space-y-1">
                          {d.agents.map((a) => (
                            <li key={`${a.provider}:${a.externalId}`} className="flex flex-wrap items-center gap-2">
                              <span className="w-24 text-ink-muted">{PROVIDER_LABEL[a.provider]}</span>
                              {a.retiredAt ? (
                                <Badge tone="danger">{a.provider === 'sentinelone' ? 'Decommissioned' : 'Removed'}</Badge>
                              ) : a.stale ? (
                                <Badge tone="warning">{a.daysQuiet} days</Badge>
                              ) : (
                                <Badge tone="ok">OK</Badge>
                              )}
                              {a.lastSeenAt && (
                                <span className="text-xs text-ink-faint" title={formatDateTime(a.lastSeenAt)}>{formatDate(a.lastSeenAt)}</span>
                              )}
                            </li>
                          ))}
                        </ul>
                      </td>
                      <td className={cn(td, 'text-ink-muted')}>
                        {d.agents.some((a) => a.retiredAt)
                          ? 'Removed in the console. Archive it if the machine is gone.'
                          : d.allQuiet
                            ? 'Nothing hears from it. Off, retired, or offline for a long time.'
                            : 'One agent stopped while another still hears from it: the agent may be broken or uninstalled.'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </CardContent>
          </Card>
        )}

        {visible('duplicates') && counts.duplicates > 0 && (
          <Card>
            <CardHeader><CardTitle>Possible duplicates</CardTitle></CardHeader>
            <CardContent className="overflow-x-auto p-0">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-xs uppercase tracking-wide text-ink-faint">
                    <th className={th}>Client</th>
                    <th className={th}>Device</th>
                    <th className={th}>And</th>
                    <th className={th}>Why</th>
                  </tr>
                </thead>
                <tbody>
                  {data.duplicates.map((p) => (
                    <tr key={`${p.aId}:${p.bId}`} className="border-b border-border last:border-0 hover:bg-surface-sunken">
                      <td className={cn(td, 'text-ink-muted')}>{p.organizationName}</td>
                      {([['a', p.aId, p.aName, p.aLastSeenAt, p.aCreatedAt], ['b', p.bId, p.bName, p.bLastSeenAt, p.bCreatedAt]] as const).map(([k, id, name, seen, created]) => (
                        <td key={k} className={td}>
                          <Link href={`/assets/${id}#check-ins`} className="font-medium text-ink hover:underline">{name}</Link>
                          <div className="text-xs text-ink-muted">
                            added {formatDate(created)}{seen ? ` · last check-in ${daysAgoText(Math.floor((now - Date.parse(seen)) / 86_400_000))}` : ' · no check-ins'}
                          </div>
                        </td>
                      ))}
                      <td className={td}>
                        {p.reason === 'serial' ? 'Same serial number' : 'Same hostname'}{' '}
                        <span className="font-mono text-xs text-ink-muted">{p.value}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="border-t border-border px-3 py-2 text-xs text-ink-muted">
                Open either device to Merge (its integration links move to the one you keep, and the other is archived) or mark it Not a duplicate.
              </p>
            </CardContent>
          </Card>
        )}

        {visible('location') && counts.location > 0 && (
          <Card>
            <CardHeader><CardTitle>Location to check</CardTitle></CardHeader>
            <CardContent className="overflow-x-auto p-0">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-xs uppercase tracking-wide text-ink-faint">
                    <th className={th}>Device</th>
                    <th className={th}>Client</th>
                    <th className={th}>Filed under</th>
                    <th className={th}>Public IP</th>
                    <th className={th}>Suggests</th>
                  </tr>
                </thead>
                <tbody>
                  {data.location.map((l) => (
                    <tr key={l.nodeId} className="border-b border-border last:border-0 hover:bg-surface-sunken">
                      <td className={td}>
                        <Link href={`/assets/${l.nodeId}#check-ins`} className="font-medium text-ink hover:underline">{l.name}</Link>
                      </td>
                      <td className={cn(td, 'text-ink-muted')}>{l.organizationName}</td>
                      <td className={td}>{l.hint.currentSiteName ?? <span className="text-ink-faint">No location</span>}</td>
                      <td className={cn(td, 'font-mono text-xs')}>{l.hint.publicIp}</td>
                      <td className={td}>
                        {l.hint.kind === 'other_location'
                          ? <>Belongs to <strong>{l.hint.siteName}</strong></>
                          : <span className="text-ink-muted">Not on any location. New internet provider?</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </CardContent>
          </Card>
        )}

        {visible('client') && counts.client > 0 && (
          <Card>
            <CardHeader><CardTitle>Mapped to another client</CardTitle></CardHeader>
            <CardContent className="overflow-x-auto p-0">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-xs uppercase tracking-wide text-ink-faint">
                    <th className={th}>Device</th>
                    <th className={th}>Documented under</th>
                    <th className={th}>SentinelOne site maps to</th>
                  </tr>
                </thead>
                <tbody>
                  {data.clientHints.map((c) => (
                    <tr key={c.nodeId} className="border-b border-border last:border-0 hover:bg-surface-sunken">
                      <td className={td}>
                        <Link href={`/assets/${c.nodeId}#check-ins`} className="font-medium text-ink hover:underline">{c.name}</Link>
                      </td>
                      <td className={cn(td, 'text-ink-muted')}>{c.organizationName}</td>
                      <td className={td}>{c.hint.organizationName}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </CardContent>
          </Card>
        )}
      </PageBody>
    </>
  );
}
