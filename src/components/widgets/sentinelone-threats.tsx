import Link from 'next/link';
import { ExternalLink, ShieldAlert, ShieldCheck } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { formatDateTime, humanise } from '@/lib/ui/format';
import {
  sentinelOneAgentUrl, sentinelOneConsoleUrl, sentinelOneThreatUrl,
} from '@/lib/sentinelone/links';
import type { SentinelOneOverview, SentinelOneTotals } from '@/lib/workspace/dashboard-data';

/**
 * SentinelOne threat overview (1360): five counts, the clients they come from,
 * the open threats and the machines that need a look. Renders what it was
 * handed, like every widget.
 *
 * Not set up (no connection, nothing synced): a hint pointing at the settings
 * page for those who can see it, and a plain sentence for those who cannot.
 */

const TILES: { key: keyof SentinelOneTotals; label: string; tone: 'danger' | 'warning' }[] = [
  { key: 'threats', label: 'Active threats', tone: 'danger' },
  { key: 'infected', label: 'Infected devices', tone: 'danger' },
  { key: 'isolated', label: 'Isolated', tone: 'warning' },
  { key: 'offline', label: 'Offline 7+ days', tone: 'warning' },
  { key: 'unhealthy', label: 'Unhealthy agents', tone: 'warning' },
];

function mitigationTone(status: string | null): BadgeTone {
  if (status === 'mitigated' || status === 'marked_as_benign') return 'ok';
  if (status === 'not_mitigated' || status === 'active') return 'danger';
  return 'warning';
}

function ConsoleLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 text-xs text-brand hover:underline"
    >
      {children} <ExternalLink className="size-3" aria-hidden />
    </a>
  );
}

export function SentinelOneThreatsWidget({
  overview, canConfigure,
}: {
  overview: SentinelOneOverview;
  /** Whether this person can see Administration → Integrations. */
  canConfigure: boolean;
}) {
  const { connection, totals, clients, threats, threatTotal, devices, deviceTotal } = overview;
  const consoleUrl = connection ? sentinelOneConsoleUrl(connection.baseUrl) : null;
  const problems = totals.threats + totals.infected + totals.isolated;
  const nothingSynced = totals.agents === 0 && totals.threats === 0;

  return (
    <Card className="h-full">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <CardTitle className="flex items-center gap-2">
          <ShieldAlert className="size-4 text-ink-faint" aria-hidden /> SentinelOne threats
        </CardTitle>
        <div className="flex items-center gap-3">
          {!nothingSynced && (
            <Badge tone={totals.threats > 0 || totals.infected > 0 ? 'danger' : problems > 0 ? 'warning' : 'ok'}>
              {totals.threats > 0
                ? `${totals.threats} open threat${totals.threats === 1 ? '' : 's'}`
                : problems > 0 ? 'Needs a look' : 'No open threats'}
            </Badge>
          )}
          {consoleUrl && <ConsoleLink href={consoleUrl}>Open in SentinelOne</ConsoleLink>}
        </div>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {nothingSynced ? (
          <NotSetUp connection={connection} canConfigure={canConfigure} />
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              {TILES.map((tile) => {
                const value = totals[tile.key];
                return (
                  <div
                    key={tile.key}
                    className="rounded-md border border-border bg-surface-sunken/50 px-3 py-2"
                  >
                    <div
                      className={`text-xl font-semibold tabular-nums ${
                        value === 0 ? 'text-ink-muted' : tile.tone === 'danger' ? 'text-danger' : 'text-sev-warning'
                      }`}
                    >
                      {value}
                    </div>
                    <div className="text-xs text-ink-muted">{tile.label}</div>
                  </div>
                );
              })}
            </div>

            {problems === 0 && totals.offline === 0 && totals.unhealthy === 0 && (
              <p className="text-ink-faint">
                <ShieldCheck className="mr-1 inline size-4 text-ok" aria-hidden />
                All {totals.agents} agent{totals.agents === 1 ? '' : 's'} protected: no open threats, nothing
                isolated, offline or unhealthy.
              </p>
            )}

            {threats.length > 0 && (
              <section>
                <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-faint">
                  Open threats
                </h3>
                <ul className="divide-y divide-border">
                  {threats.map((t) => {
                    const threatUrl = t.consoleUrl ? sentinelOneThreatUrl(t.consoleUrl, t.id) : null;
                    return (
                      <li key={t.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
                        <div className="min-w-0 flex-1 basis-56">
                          <div className="truncate font-medium text-ink" title={t.name}>{t.name}</div>
                          <div className="truncate text-xs text-ink-faint">
                            {t.nodeId ? (
                              <Link href={`/assets/${t.nodeId}`} className="hover:text-brand">
                                {t.computerName ?? 'Device'}
                              </Link>
                            ) : (
                              t.computerName ?? 'Unknown device'
                            )}
                            {' · '}
                            <Link href={`/organizations/${t.organizationId}`} className="hover:text-brand">
                              {t.organizationName}
                            </Link>
                            {t.identifiedAt && ` · ${formatDateTime(t.identifiedAt)}`}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-1">
                          {t.classification && <Badge tone="neutral">{t.classification}</Badge>}
                          {t.confidenceLevel && (
                            <Badge tone={t.confidenceLevel === 'malicious' ? 'danger' : 'warning'}>
                              {humanise(t.confidenceLevel)}
                            </Badge>
                          )}
                          {t.mitigationStatus && (
                            <Badge tone={mitigationTone(t.mitigationStatus)}>{humanise(t.mitigationStatus)}</Badge>
                          )}
                          {threatUrl && <ConsoleLink href={threatUrl}>Open</ConsoleLink>}
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {threatTotal > threats.length && (
                  <p className="pt-1 text-xs text-ink-faint">
                    {threatTotal - threats.length} more open threat{threatTotal - threats.length === 1 ? '' : 's'}
                    {consoleUrl && (
                      <>
                        {' '}in <ConsoleLink href={consoleUrl}>SentinelOne</ConsoleLink>
                      </>
                    )}
                  </p>
                )}
              </section>
            )}

            {clients.length > 0 && (
              <section>
                <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-faint">By client</h3>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead className="text-xs text-ink-faint">
                      <tr>
                        <th className="py-1 pr-3 font-medium">Client</th>
                        <th className="py-1 pr-3 text-right font-medium">Agents</th>
                        <th className="py-1 pr-3 text-right font-medium">Threats</th>
                        <th className="py-1 pr-3 text-right font-medium">Infected</th>
                        <th className="py-1 pr-3 text-right font-medium">Isolated</th>
                        <th className="py-1 pr-3 text-right font-medium">Offline</th>
                        <th className="py-1 text-right font-medium">Unhealthy</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {clients.slice(0, 10).map((c) => (
                        <tr key={c.organizationId}>
                          <td className="max-w-48 truncate py-1 pr-3">
                            <Link href={`/organizations/${c.organizationId}`} className="text-ink hover:text-brand">
                              {c.organizationName}
                            </Link>
                          </td>
                          <td className="py-1 pr-3 text-right tabular-nums text-ink-muted">{c.agents}</td>
                          <Count value={c.threats} tone="danger" />
                          <Count value={c.infected} tone="danger" />
                          <Count value={c.isolated} tone="warning" />
                          <Count value={c.offline} tone="warning" />
                          <Count value={c.unhealthy} tone="warning" last />
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {clients.length > 10 && (
                  <p className="pt-1 text-xs text-ink-faint">{clients.length - 10} more clients, all clear or lower.</p>
                )}
              </section>
            )}

            {devices.length > 0 && (
              <section>
                <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-faint">
                  Devices to look at
                </h3>
                <ul className="divide-y divide-border">
                  {devices.map((d) => {
                    const agentUrl = connection ? sentinelOneAgentUrl(connection.baseUrl, d.agentId) : null;
                    return (
                      <li key={d.nodeId} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
                        <div className="min-w-0 flex-1 basis-48">
                          <Link href={`/assets/${d.nodeId}`} className="block truncate font-medium text-ink hover:text-brand">
                            {d.name}
                          </Link>
                          <div className="truncate text-xs text-ink-faint">
                            <Link href={`/organizations/${d.organizationId}`} className="hover:text-brand">
                              {d.organizationName}
                            </Link>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-1">
                          {d.issues.map((issue) => (
                            <Badge key={issue} tone={/threat|^Infected|^Isolated/.test(issue) ? 'danger' : 'warning'}>
                              {issue}
                            </Badge>
                          ))}
                          {agentUrl && <ConsoleLink href={agentUrl}>Open</ConsoleLink>}
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {deviceTotal > devices.length && (
                  <p className="pt-1 text-xs">
                    <Link href="/global/assets" className="text-brand hover:underline">
                      {deviceTotal - devices.length} more devices
                    </Link>
                  </p>
                )}
              </section>
            )}

            {connection?.lastSuccessAt && (
              <p className="text-xs text-ink-faint">Last synced {formatDateTime(connection.lastSuccessAt)}</p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function Count({ value, tone, last }: { value: number; tone: 'danger' | 'warning'; last?: boolean }) {
  return (
    <td
      className={`py-1 ${last ? '' : 'pr-3'} text-right tabular-nums ${
        value === 0 ? 'text-ink-faint' : tone === 'danger' ? 'font-semibold text-danger' : 'font-medium text-sev-warning'
      }`}
    >
      {value}
    </td>
  );
}

function NotSetUp({
  connection, canConfigure,
}: {
  connection: SentinelOneOverview['connection'];
  canConfigure: boolean;
}) {
  if (!connection) {
    return canConfigure ? (
      <p className="text-ink-faint">
        SentinelOne isn&rsquo;t connected yet.{' '}
        <Link href="/settings/integrations#sentinelone" className="text-brand hover:underline">
          Administration → Integrations → SentinelOne
        </Link>{' '}
        sets it up with your console address and an API token, then you choose which sites belong to which
        client.
      </p>
    ) : (
      <p className="text-ink-faint">No SentinelOne agents are documented for the clients you can see.</p>
    );
  }
  if (connection.mappedSites === 0) {
    return (
      <p className="text-ink-faint">
        SentinelOne is connected, but no site is mapped to a client yet.{' '}
        <Link href="/settings/integrations#sentinelone" className="text-brand hover:underline">
          Choose which client each site belongs to
        </Link>{' '}
        and the next sync brings its agents and threats in.
      </p>
    );
  }
  return (
    <p className="text-ink-faint">
      {connection.syncEnabled
        ? 'SentinelOne is connected and mapped; agents and threats appear after the next sync.'
        : 'SentinelOne sync is paused, so no agents have been brought in.'}
    </p>
  );
}
