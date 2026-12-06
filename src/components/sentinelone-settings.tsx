'use client';

/**
 * SentinelOne (1340): the connection, which client each SentinelOne site
 * imports to, and how the last few runs went.
 *
 * Three steps, in the order they have to happen: save the console address and
 * API token (tried against SentinelOne before anything is stored, which also
 * fetches the site list), choose a client for each site, then sync.
 *
 * "New client" maps a site to a client named after it (or after its account,
 * when the site is the account's only one or a "Default site"), created on
 * save if Helm has none yet.
 *
 * The list folds away once every site is decided, filters by where each
 * stands, searches by site, account or client, and pages 15 at a time
 * (ui/pager), as NinjaOne's and Action1's do.
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { ChevronDown, ChevronRight, Loader2, RefreshCw, ShieldAlert } from 'lucide-react';
import { Button } from './ui/button';
import { Card, CardContent, CardHeader, CardTitle } from './ui/card';
import { FieldHint, Input, Label, Select } from './ui/field';
import { Badge, type BadgeTone } from './ui/badge';
import { Pager, usePage } from './ui/pager';
import { Table, TableBody, TableCell, TableEmpty, TableHead, TableHeader, TableRow } from './ui/table';
import { formatDateTime } from '@/lib/ui/format';
import { apiFetch, type Feedback } from '@/lib/ui/api';
import type { SentinelOneSettings } from '@/lib/sentinelone/queries';
import { clientNameForSite } from '@/lib/sentinelone/sites';
import { SyncWaitingNotice } from './sync-waiting-notice';
import { RetireIntegrationSection } from './retire-integration';

interface OrganizationOption {
  id: string;
  name: string;
}

const STATUS: Record<string, { label: string; tone: BadgeTone }> = {
  configured: { label: 'Waiting for first sync', tone: 'neutral' },
  active: { label: 'Syncing', tone: 'ok' },
  degraded: { label: 'Failing', tone: 'warning' },
  error: { label: 'Failing repeatedly', tone: 'danger' },
  disabled: { label: 'Off', tone: 'neutral' },
};

type OrgFilter = 'all' | 'undecided' | 'importing' | 'excluded';
type OrgSort = 'account' | 'name' | 'devices';

/** Where a site stands, by what is saved rather than what is being edited. */
function standingOf(org: SentinelOneSettings['sites'][number]): Exclude<OrgFilter, 'all'> {
  if (org.organizationId && !org.organizationArchived) return 'importing';
  return org.organizationId || org.excludedAt ? 'excluded' : 'undecided';
}

const RUN_TONE: Record<string, BadgeTone> = {
  success: 'ok', partial: 'warning', failed: 'danger', running: 'brand', queued: 'neutral', cancelled: 'neutral',
};

/** The mapping value that asks for a client named like the site. */
const NEW_CLIENT = 'new';
const DONT_IMPORT = 'none';
const ORG_PAGE_SIZE = 15;

export function SentinelOneSettingsCard({
  initial, organizations: organizationOptions, canManage, canCreateClients, internalOrganizationId,
}: {
  initial: SentinelOneSettings;
  organizations: OrganizationOption[];
  canManage: boolean;
  canCreateClients: boolean;
  internalOrganizationId: string | null;
}) {
  const router = useRouter();
  const [settings, setSettings] = useState(initial);
  const connection = settings.connection;

  const [consoleUrl, setConsoleUrl] = useState<string>(connection?.baseUrl ?? '');
  const [apiToken, setApiToken] = useState('');
  const [syncEnabled, setSyncEnabled] = useState(connection?.syncEnabled ?? true);
  const [interval, setIntervalMinutes] = useState(String(connection?.intervalMinutes ?? 60));
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [remedy, setRemedy] = useState<string | null>(null);

  // '' is nobody has decided; DONT_IMPORT is somebody chose not to.
  const mappingOf = (s: SentinelOneSettings) =>
    Object.fromEntries(s.sites.map((o) =>
      [o.siteId, o.organizationId ?? (o.excludedAt ? DONT_IMPORT : '')]));
  const [mapping, setMapping] = useState<Record<string, string>>(mappingOf(initial));
  const [mappingBusy, setMappingBusy] = useState(false);
  const [mappingFeedback, setMappingFeedback] = useState<Feedback>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [orgFilter, setOrgFilter] = useState<OrgFilter>(() =>
    initial.sites.some((o) => standingOf(o) === 'undecided') ? 'undecided' : 'all');
  const [orgQuery, setOrgQuery] = useState('');
  const [orgSort, setOrgSort] = useState<OrgSort>('account');
  // A long list is folded away once every site has been decided, so
  // the card is not mostly a table nobody needs to look at again.
  const [orgsOpen, setOrgsOpen] = useState(() =>
    initial.sites.some((o) => standingOf(o) === 'undecided'));

  // Clients created by the last save are mapped before the page's list is
  // refreshed; without them a select would show a value it has no option for.
  const organizations = [
    ...organizationOptions,
    ...settings.sites
      .filter((o) => o.organizationId && o.organizationName
        && !organizationOptions.some((opt) => opt.id === o.organizationId))
      .map((o) => ({ id: o.organizationId!, name: o.organizationName! })),
  ].filter((o, i, all) => all.findIndex((x) => x.id === o.id) === i);

  const savedMapping = mappingOf(settings);
  const mappingDirty = Object.keys(mapping).some((k) => mapping[k] !== savedMapping[k]);

  function adopt(next: SentinelOneSettings) {
    setSettings(next);
    setMapping(mappingOf(next));
    if (next.sites.some((o) => standingOf(o) === 'undecided')) setOrgsOpen(true);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setFeedback(null);
    setRemedy(null);
    try {
      const result = await apiFetch<SentinelOneSettings & { tested?: { sites: number } }>('/api/integrations/sentinelone', {
        method: 'PUT',
        json: {
          consoleUrl: consoleUrl.trim(),
          ...(apiToken.trim() ? { apiToken: apiToken.trim() } : {}),
          syncEnabled,
          intervalMinutes: Number(interval),
        },
      });
      if (!result.ok) {
        setFeedback({ ok: false, message: result.message });
        const hint = result.details?.remedy;
        setRemedy(typeof hint === 'string' ? hint : null);
        return;
      }
      adopt(result.value);
      setApiToken('');
      const tested = result.value.tested;
      setFeedback({
        ok: true,
        message: tested
          ? `Saved. SentinelOne answered and listed ${tested.sites} ${tested.sites === 1 ? 'site' : 'sites'} — choose a client for each below.`
          : 'Saved.',
      });
      router.refresh();
    } finally {
      setSaving(false);
    }
  }

  async function saveMapping() {
    setMappingBusy(true);
    setMappingFeedback(null);
    try {
      const changed = Object.keys(mapping)
        .filter((k) => mapping[k] !== savedMapping[k])
        .map((k) => ({ siteId: k, organizationId: mapping[k] === DONT_IMPORT ? null : mapping[k] || null }));
      const result = await apiFetch<SentinelOneSettings>('/api/integrations/sentinelone/sites', {
        method: 'PUT',
        json: { mappings: changed },
      });
      if (!result.ok) {
        setMappingFeedback({ ok: false, message: result.message });
        return;
      }
      adopt(result.value);
      setMappingFeedback({ ok: true, message: 'Saved. Agents import on the next sync.' });
      if (changed.some((c) => c.organizationId === NEW_CLIENT)) router.refresh();
    } finally {
      setMappingBusy(false);
    }
  }

  /**
   * Every site shown that nobody has decided on, or that imports to the
   * MSP's own. Not one somebody chose not to import: that is a decision, and
   * this would quietly undo it — or recreate a client they deleted.
   */
  function newClientForEach() {
    const target = new Set(shownOrgs.map((o) => o.siteId));
    setMapping((m) => Object.fromEntries(Object.entries(m).map(([k, v]) =>
      [k, target.has(k) && (v === '' || v === internalOrganizationId) ? NEW_CLIENT : v])));
  }

  /** Runs, health and the worker's heartbeat again; not the organisations, which may be mid-edit. */
  const refreshRuns = useCallback(async () => {
    const result = await apiFetch<SentinelOneSettings>('/api/integrations/sentinelone');
    if (!result.ok) return;
    setSettings((s) => ({ ...s, connection: result.value.connection, runs: result.value.runs, worker: result.value.worker }));
  }, []);

  // While a run is queued or running, keep the table current: every 10 seconds, for at most 20 minutes.
  const open = settings.runs.some((r) => r.status === 'queued' || r.status === 'running');
  useEffect(() => {
    if (!open) return;
    let polls = 0;
    const timer = setInterval(() => {
      polls += 1;
      if (polls > 120) clearInterval(timer);
      void refreshRuns();
    }, 10_000);
    return () => clearInterval(timer);
  }, [open, refreshRuns]);

  async function syncNow() {
    setSyncBusy(true);
    setMappingFeedback(null);
    try {
      const result = await apiFetch('/api/integrations/sentinelone/sync', { method: 'POST' });
      setMappingFeedback(result.ok
        ? { ok: true, message: 'Queued. It is listed under Recent runs and starts within a minute.' }
        : { ok: false, message: result.message });
      if (result.ok) await refreshRuns();
    } finally {
      setSyncBusy(false);
    }
  }

  const status = connection ? STATUS[connection.status] ?? { label: connection.status, tone: 'neutral' as BadgeTone } : null;
  const counts = { all: settings.sites.length, undecided: 0, importing: 0, excluded: 0 };
  for (const org of settings.sites) counts[standingOf(org)] += 1;
  const query = orgQuery.trim().toLowerCase();
  const shownOrgs = settings.sites
    .filter((o) => orgFilter === 'all' || standingOf(o) === orgFilter)
    .filter((o) => !query || o.name.toLowerCase().includes(query)
      || (o.accountName ?? '').toLowerCase().includes(query)
      || (o.organizationName ?? '').toLowerCase().includes(query))
    .sort((a, b) => orgSort === 'devices'
      ? (b.deviceCount ?? -1) - (a.deviceCount ?? -1) || a.name.localeCompare(b.name)
      : orgSort === 'account'
        ? (a.accountName ?? '').localeCompare(b.accountName ?? '') || a.name.localeCompare(b.name)
        : a.name.localeCompare(b.name));
  const orgPage = usePage(shownOrgs, ORG_PAGE_SIZE);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ShieldAlert className="size-4 text-ink-faint" aria-hidden /> SentinelOne
          {status && <Badge tone={status.tone}>{status.label}</Badge>}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="max-w-3xl space-y-1 text-sm">
          <p className="text-ink-muted">
            Imports the machines SentinelOne protects as configurations of the client you choose for
            each SentinelOne site, and keeps their hostname, operating system, hardware, address and
            last-active time current. Agent version and health, threats, network isolation, protection
            mode and last user show on the device. A machine already documented, by hand, NinjaOne or
            Action1, is linked by serial number or hostname rather than doubled. Names, notes, status,
            site and contact are yours, and so is any field somebody edits by hand. Nothing is written
            to SentinelOne, and an agent removed or decommissioned there stays documented here.
          </p>
          {connection && (
            <p className="text-ink-faint">
              {connection.deviceCount} {connection.deviceCount === 1 ? 'agent' : 'agents'} linked
              {connection.lastSuccessAt ? ` · last synced ${formatDateTime(connection.lastSuccessAt)}` : ' · not synced yet'}
              {connection.syncEnabled ? ` · every ${connection.intervalMinutes} minutes` : ''}
            </p>
          )}
        </div>

        {connection?.tokenExpiresAt && (() => {
          const days = Math.floor((Date.parse(connection.tokenExpiresAt) - Date.now()) / 86_400_000);
          if (days > 14) return null;
          return (
            <p role="alert" className="max-w-3xl rounded-md border border-warning/30 bg-warning/5 px-3 py-2 text-sm text-ink">
              {days < 0
                ? `The API token expired on ${formatDateTime(connection.tokenExpiresAt)}. `
                : `The API token expires on ${formatDateTime(connection.tokenExpiresAt)}. `}
              Make a new one in SentinelOne and paste it below, or syncing stops.
            </p>
          );
        })()}

        {connection?.lastError && (
          <p role="alert" className="max-w-3xl rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-sm text-danger">
            {connection.lastError}
            {connection.consecutiveFailures > 1 && (
              <span className="block text-xs">
                {connection.consecutiveFailures} failures in a row, so retries are backing off.
              </span>
            )}
          </p>
        )}

        {canManage ? (
          <form onSubmit={save} className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <Label htmlFor="s1-console">Console address</Label>
                <Input id="s1-console" type="text" inputMode="url" autoComplete="off" required
                  placeholder="https://usea1-yourmsp.sentinelone.net"
                  value={consoleUrl} onChange={(e) => setConsoleUrl(e.target.value)} />
                <FieldHint>The address you sign in to SentinelOne at. Only the host is kept.</FieldHint>
              </div>
              <div>
                <Label htmlFor="s1-interval">Sync every (minutes)</Label>
                <Input id="s1-interval" type="number" inputMode="numeric" min={15} max={1440} required
                  value={interval} onChange={(e) => setIntervalMinutes(e.target.value)} />
                <FieldHint>15 to 1440.</FieldHint>
              </div>
              <div className="sm:col-span-2">
                <Label htmlFor="s1-token">API token</Label>
                <Input id="s1-token" type="password" autoComplete="new-password"
                  required={!connection?.tokenSet}
                  placeholder={connection?.tokenSet ? 'Stored — leave blank to keep it' : undefined}
                  value={apiToken} onChange={(e) => setApiToken(e.target.value)} />
                <FieldHint>
                  Kept in the vault like any credential, in your own organization.
                  {connection?.tokenExpiresAt && ` The stored token expires on ${formatDateTime(connection.tokenExpiresAt)}.`}
                </FieldHint>
              </div>
            </div>
            <FieldHint className="max-w-3xl">
              In SentinelOne, under Settings → Users → Service Users, add a service user with the
              Viewer role on every account Helm should see, give it an expiry you are happy with, and
              copy its API token. A console user&rsquo;s own token works too, but lasts 30 days.
            </FieldHint>
            <label className="flex items-center gap-2 text-sm text-ink">
              <input type="checkbox" checked={syncEnabled} onChange={(e) => setSyncEnabled(e.target.checked)}
                className="size-4 rounded border-border-strong" />
              Sync on a schedule
            </label>

            {feedback && (
              <p role={feedback.ok ? undefined : 'alert'} className={feedback.ok ? 'text-sm text-ok' : 'text-sm text-danger'}>
                {feedback.message}
                {remedy && <span className="block text-xs text-ink-muted">{remedy}</span>}
              </p>
            )}

            <Button type="submit" variant="primary" size="sm" disabled={saving}>
              {saving && <Loader2 className="size-4 animate-spin" aria-hidden />}
              {apiToken.trim() ? 'Save and test' : 'Save'}
            </Button>
          </form>
        ) : (
          <p className="text-xs text-ink-faint">Changing this requires RMM integration access.</p>
        )}

        {connection && (
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-medium text-ink">
                <button type="button" aria-expanded={orgsOpen} onClick={() => setOrgsOpen((o) => !o)}
                  className="-ml-1 inline-flex items-center gap-1 rounded px-1 hover:bg-surface-sunken">
                  {orgsOpen
                    ? <ChevronDown className="size-4 text-ink-faint" aria-hidden />
                    : <ChevronRight className="size-4 text-ink-faint" aria-hidden />}
                  Sites
                  <span className="ml-1 text-xs font-normal text-ink-faint">
                    {counts.importing} of {counts.all} imported
                    {counts.undecided > 0 && ` · ${counts.undecided} not decided`}
                  </span>
                </button>
              </h3>
              {canManage && (
                <div className="flex items-center gap-2">
                  {canCreateClients && orgsOpen && (
                    <Button variant="secondary" size="sm" onClick={newClientForEach} disabled={mappingBusy}>
                      New client for each
                    </Button>
                  )}
                  {mappingDirty && (
                    <Button variant="primary" size="sm" onClick={saveMapping} disabled={mappingBusy}>
                      {mappingBusy && <Loader2 className="size-4 animate-spin" aria-hidden />}
                      Save clients
                    </Button>
                  )}
                  <Button variant="secondary" size="sm" onClick={syncNow}
                    disabled={syncBusy || !connection.syncEnabled || mappingDirty}>
                    {syncBusy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <RefreshCw className="size-4" aria-hidden />}
                    Sync now
                  </Button>
                </div>
              )}
            </div>
            {mappingFeedback && (
              <p role={mappingFeedback.ok ? undefined : 'alert'} className={mappingFeedback.ok ? 'text-sm text-ok' : 'text-sm text-danger'}>
                {mappingFeedback.message}
              </p>
            )}
            {orgsOpen && (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <Select aria-label="Show" className="w-auto" value={orgFilter}
                    onChange={(e) => { setOrgFilter(e.target.value as OrgFilter); orgPage.setPage(0); }}>
                    <option value="all">All ({counts.all})</option>
                    <option value="undecided">Not decided ({counts.undecided})</option>
                    <option value="importing">Importing ({counts.importing})</option>
                    <option value="excluded">Not importing ({counts.excluded})</option>
                  </Select>
                  <Input type="search" aria-label="Search sites" placeholder="Search site, account or client"
                    className="w-64 max-w-full" value={orgQuery} onChange={(e) => { setOrgQuery(e.target.value); orgPage.setPage(0); }} />
                  <Select aria-label="Sort by" className="w-auto" value={orgSort}
                    onChange={(e) => { setOrgSort(e.target.value as OrgSort); orgPage.setPage(0); }}>
                    <option value="account">Sort by account</option>
                    <option value="name">Sort by site</option>
                    <option value="devices">Sort by agents</option>
                  </Select>
                </div>
                <Table>
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead>SentinelOne site</TableHead>
                      <TableHead className="text-right">Agents</TableHead>
                      <TableHead>Imports to</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {settings.sites.length === 0 && (
                      <TableEmpty colSpan={3}>None yet. They are listed when the connection is saved and on every sync.</TableEmpty>
                    )}
                    {settings.sites.length > 0 && shownOrgs.length === 0 && (
                      <TableEmpty colSpan={3}>No sites match.</TableEmpty>
                    )}
                    {orgPage.rows.map((org) => (
                      <TableRow key={org.siteId}>
                        <TableCell className="font-medium">
                          {org.name}
                          {org.state && org.state !== 'active' && <Badge tone="warning" className="ml-2">{org.state}</Badge>}
                          {standingOf(org) === 'undecided' && <Badge tone="brand" className="ml-2">Not decided</Badge>}
                          {org.organizationArchived && <Badge tone="neutral" className="ml-2">Client archived</Badge>}
                          {internalOrganizationId && mapping[org.siteId] === internalOrganizationId && (
                            <Badge tone="warning" className="ml-2" title="Only your own machines belong here, never a client's">
                              Your own organization
                            </Badge>
                          )}
                          {org.accountName && <span className="block text-xs font-normal text-ink-faint">{org.accountName}</span>}
                        </TableCell>
                        <TableCell className="text-right tabular-nums text-ink-muted">{org.deviceCount ?? '—'}</TableCell>
                        <TableCell>
                          {canManage ? (
                            <Select aria-label={`Client for ${org.name}`} value={mapping[org.siteId] ?? ''}
                              onChange={(e) => setMapping((m) => ({ ...m, [org.siteId]: e.target.value }))}>
                              {(mapping[org.siteId] ?? '') === '' && <option value="">Not decided</option>}
                              <option value={DONT_IMPORT}>Don&rsquo;t import</option>
                              {canCreateClients && <option value={NEW_CLIENT}>New client: {clientNameForSite(org, settings.sites)}</option>}
                              {organizations.map((o) => (
                                <option key={o.id} value={o.id}>
                                  {o.name}{o.id === internalOrganizationId ? ' (your own organization)' : ''}
                                </option>
                              ))}
                            </Select>
                          ) : (
                            <span className={org.organizationName ? 'text-ink' : 'text-ink-faint'}>
                              {org.organizationName ?? 'Not imported'}
                            </span>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                <Pager {...orgPage} noun="sites" />
              </>
            )}
          </section>
        )}

        {connection && (
          <SyncWaitingNotice worker={settings.worker} jobName="sentinelone.sync" runs={settings.runs} label="SentinelOne" />
        )}

        {settings.runs.length > 0 && (
          <section className="space-y-2">
            <h3 className="text-sm font-medium text-ink">Recent runs</h3>
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead>Started</TableHead>
                  <TableHead>Result</TableHead>
                  <TableHead className="text-right">Seen</TableHead>
                  <TableHead className="text-right">New</TableHead>
                  <TableHead className="text-right">Updated</TableHead>
                  <TableHead className="text-right">Not imported</TableHead>
                  <TableHead className="text-right">Failed</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {settings.runs.map((run) => (
                  <TableRow key={run.id}>
                    <TableCell className="text-ink-muted">
                      {run.startedAt ? formatDateTime(run.startedAt)
                        : run.requestedAt ? `Asked ${formatDateTime(run.requestedAt)}` : '—'}
                    </TableCell>
                    <TableCell>
                      <Badge tone={RUN_TONE[run.status] ?? 'neutral'}>{run.status === 'queued' ? 'waiting to start' : run.status}</Badge>
                      {run.error && <span className="mt-1 block max-w-md text-xs text-ink-muted">{run.error}</span>}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{run.seen}</TableCell>
                    <TableCell className="text-right tabular-nums">{run.created}</TableCell>
                    <TableCell className="text-right tabular-nums">{run.updated}</TableCell>
                    <TableCell className="text-right tabular-nums">{run.skipped}</TableCell>
                    <TableCell className="text-right tabular-nums">{run.failed}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </section>
        )}

        {connection && canManage && <RetireIntegrationSection provider="sentinelone" label="SentinelOne" />}
      </CardContent>
    </Card>
  );
}
