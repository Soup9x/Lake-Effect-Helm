'use client';

/**
 * NetBox (1630): the connection, which client each NetBox tenant imports to,
 * which location each of their sites is, and how the last few runs went.
 *
 * In the order it has to happen: save the address and token (tried against
 * NetBox before anything is stored, which also fetches the tenants and sites),
 * choose a client for each tenant, then a location for each site of those
 * tenants. Networks import without a location until theirs is chosen.
 */
import { useCallback, useState, type FormEvent, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { ChevronDown, ChevronRight, Loader2, Network, RefreshCw, ShieldCheck } from 'lucide-react';
import { Button } from './ui/button';
import { FoldCard } from './fold-card';
import { RecentRunsTable } from './sync-runs-table';
import { FieldHint, Input, Label, Select } from './ui/field';
import { Badge, type BadgeTone } from './ui/badge';
import { Pager, usePage } from './ui/pager';
import { Table, TableBody, TableCell, TableEmpty, TableHead, TableHeader, TableRow } from './ui/table';
import { formatDateTime } from '@/lib/ui/format';
import { apiFetch, type Feedback } from '@/lib/ui/api';
import type { CertificateInfo } from '@/lib/net/pinned-https';
import type { NetBoxSettings, NetBoxSiteRow, NetBoxTenantRow } from '@/lib/netbox/queries';
import { SyncWaitingNotice } from './sync-waiting-notice';
import { SyncActivity, isOpenRun, useLiveSync } from './sync-activity';

const STATUS: Record<string, { label: string; tone: BadgeTone }> = {
  configured: { label: 'Waiting for first sync', tone: 'neutral' },
  active: { label: 'Syncing', tone: 'ok' },
  degraded: { label: 'Failing', tone: 'warning' },
  error: { label: 'Failing repeatedly', tone: 'danger' },
  disabled: { label: 'Off', tone: 'neutral' },
};

const NEW = 'new';
const NONE = 'none';
const PAGE_SIZE = 15;

type Filter = 'all' | 'undecided' | 'chosen' | 'excluded';

/** One thing in NetBox to match with something in Helm. */
interface MatchRow {
  id: string;
  name: string;
  /** Under the name, in small type. */
  detail: string | null;
  /** The middle column. */
  aside: ReactNode;
  /** What is saved: an id, NONE, or '' when nobody has decided. */
  saved: string;
  standing: Exclude<Filter, 'all'>;
  badge?: ReactNode;
  /** What the select offers besides NEW and NONE. */
  options: { id: string; name: string }[];
  savedName: string | null;
}

/** A list of NetBox things and the Helm record chosen for each, saved together. */
function MatchList({
  title, noun, asideHead, choiceHead, chosenWord, noneLabel, newLabel, empty, rows, canManage, canCreate, autofill, warnFor, onSave, onDirty,
}: {
  title: string;
  noun: string;
  asideHead: string;
  choiceHead: string;
  chosenWord: string;
  noneLabel: string;
  newLabel: (row: MatchRow) => string;
  empty: string;
  rows: MatchRow[];
  canManage: boolean;
  canCreate: boolean;
  autofill: { label: string; valueFor: (row: MatchRow) => string } | null;
  warnFor?: (value: string) => ReactNode;
  onSave: (changed: { id: string; value: string | null }[]) => Promise<Feedback>;
  onDirty: (dirty: boolean) => void;
}) {
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [open, setOpen] = useState(() => rows.some((r) => r.standing === 'undecided'));
  const [filter, setFilter] = useState<Filter>(() => (rows.some((r) => r.standing === 'undecided') ? 'undecided' : 'all'));
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const choiceOf = (row: MatchRow) => draft[row.id] ?? row.saved;
  const changed = rows.filter((r) => choiceOf(r) !== r.saved && choiceOf(r) !== '');
  const counts = { all: rows.length, undecided: 0, chosen: 0, excluded: 0 };
  for (const row of rows) counts[row.standing] += 1;
  const q = query.trim().toLowerCase();
  const shown = rows
    .filter((r) => filter === 'all' || r.standing === filter)
    .filter((r) => !q || [r.name, r.detail, r.savedName].some((s) => s?.toLowerCase().includes(q)));
  const page = usePage(shown, PAGE_SIZE);

  function change(next: Record<string, string>) {
    setDraft(next);
    onDirty(rows.some((r) => (next[r.id] ?? r.saved) !== r.saved));
  }

  async function save() {
    setBusy(true);
    setFeedback(null);
    try {
      const result = await onSave(changed.map((r) => ({ id: r.id, value: choiceOf(r) === NONE ? null : choiceOf(r) })));
      setFeedback(result);
      if (result?.ok) change({});
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-ink">
          <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)}
            className="-ml-1 inline-flex items-center gap-1 rounded px-1 hover:bg-surface-sunken">
            {open ? <ChevronDown className="size-4 text-ink-faint" aria-hidden /> : <ChevronRight className="size-4 text-ink-faint" aria-hidden />}
            {title}
            <span className="ml-1 text-xs font-normal text-ink-faint">
              {counts.chosen} of {counts.all} {chosenWord}
              {counts.undecided > 0 && ` · ${counts.undecided} not decided`}
            </span>
          </button>
        </h3>
        {canManage && open && (
          <div className="flex items-center gap-2">
            {autofill && counts.undecided > 0 && (
              <Button variant="secondary" size="sm" disabled={busy}
                // Only what nobody has decided: a "no" somebody chose stays one.
                onClick={() => change({
                  ...draft,
                  ...Object.fromEntries(shown.filter((r) => choiceOf(r) === '').map((r) => [r.id, autofill.valueFor(r)])),
                })}>
                {autofill.label}
              </Button>
            )}
            {changed.length > 0 && (
              <Button variant="primary" size="sm" onClick={save} disabled={busy}>
                {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
                Save {changed.length} {changed.length === 1 ? 'choice' : 'choices'}
              </Button>
            )}
          </div>
        )}
      </div>
      {feedback && (
        <p role={feedback.ok ? undefined : 'alert'} className={feedback.ok ? 'text-sm text-ok' : 'text-sm text-danger'}>
          {feedback.message}
        </p>
      )}
      {open && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Select aria-label={`Show ${noun}`} className="w-auto" value={filter}
              onChange={(e) => { setFilter(e.target.value as Filter); page.setPage(0); }}>
              <option value="all">All ({counts.all})</option>
              <option value="undecided">Not decided ({counts.undecided})</option>
              <option value="chosen">Matched ({counts.chosen})</option>
              <option value="excluded">{noneLabel} ({counts.excluded})</option>
            </Select>
            <Input type="search" aria-label={`Search ${noun}`} placeholder="Search" className="w-64 max-w-full"
              value={query} onChange={(e) => { setQuery(e.target.value); page.setPage(0); }} />
          </div>
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>NetBox {noun.replace(/s$/, '')}</TableHead>
                <TableHead>{asideHead}</TableHead>
                <TableHead>{choiceHead}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.length === 0 && <TableEmpty colSpan={3}>{empty}</TableEmpty>}
              {rows.length > 0 && shown.length === 0 && <TableEmpty colSpan={3}>No {noun} match.</TableEmpty>}
              {page.rows.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="font-medium">
                    {row.name}
                    {row.standing === 'undecided' && <Badge tone="brand" className="ml-2">Not decided</Badge>}
                    {row.badge}
                    {warnFor?.(choiceOf(row))}
                    {row.detail && <span className="block text-xs font-normal text-ink-faint">{row.detail}</span>}
                  </TableCell>
                  <TableCell className="text-ink-muted">{row.aside}</TableCell>
                  <TableCell>
                    {canManage ? (
                      <Select aria-label={`${choiceHead} for ${row.name}`} className="min-w-44" value={choiceOf(row)}
                        onChange={(e) => change({ ...draft, [row.id]: e.target.value })}>
                        {row.saved === '' && <option value="">Not decided</option>}
                        <option value={NONE}>{noneLabel}</option>
                        {canCreate && <option value={NEW}>{newLabel(row)}</option>}
                        {row.options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                      </Select>
                    ) : (
                      <span className={row.savedName ? 'text-ink' : 'text-ink-faint'}>{row.savedName ?? noneLabel}</span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <Pager {...page} noun={noun} />
        </>
      )}
    </section>
  );
}

const colons = (sha: string) => sha.toUpperCase().replace(/(..)(?=.)/g, '$1:');
const normalise = (raw: string) => raw.replace(/[\s:]/g, '').toLowerCase();
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

const tenantStanding = (t: NetBoxTenantRow) =>
  (t.organizationId && !t.organizationArchived ? 'chosen' : t.organizationId || t.excludedAt ? 'excluded' : 'undecided');
const siteStanding = (s: NetBoxSiteRow) => (s.siteId ? 'chosen' : s.excludedAt ? 'excluded' : 'undecided');

export function NetBoxSettingsCard({
  initial, organizations: organizationOptions, canManage, canCreateClients, internalOrganizationId,
}: {
  initial: NetBoxSettings;
  organizations: { id: string; name: string }[];
  canManage: boolean;
  canCreateClients: boolean;
  internalOrganizationId: string | null;
}) {
  const router = useRouter();
  const [settings, setSettings] = useState(initial);
  const connection = settings.connection;

  const [baseUrl, setBaseUrl] = useState(connection?.baseUrl ?? '');
  const [apiToken, setApiToken] = useState('');
  const [pin, setPin] = useState(connection?.tlsSha256 ?? '');
  const [syncEnabled, setSyncEnabled] = useState(connection?.syncEnabled ?? true);
  const [interval, setIntervalMinutes] = useState(String(connection?.intervalMinutes ?? 60));
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [remedy, setRemedy] = useState<string | null>(null);
  const [certificate, setCertificate] = useState<CertificateInfo | null>(null);
  const [certBusy, setCertBusy] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [dirty, setDirty] = useState({ tenants: false, sites: false });

  const pinned = normalise(pin);
  const tokenNeeded = !connection || connection.baseUrl !== baseUrl.trim().replace(/\/+$/, '')
    || (connection.tlsSha256 ?? '') !== pinned;

  function refuse(result: { message: string; details?: Record<string, unknown> }) {
    setFeedback({ ok: false, message: result.message });
    const hint = result.details?.remedy;
    setRemedy(typeof hint === 'string' ? hint : null);
  }

  async function fetchCertificate() {
    setCertBusy(true);
    setFeedback(null);
    setRemedy(null);
    setCertificate(null);
    try {
      const result = await apiFetch<{ certificate: CertificateInfo }>('/api/integrations/netbox/certificate', {
        method: 'POST', json: { baseUrl: baseUrl.trim() },
      });
      if (result.ok) setCertificate(result.value.certificate);
      else refuse(result);
    } finally {
      setCertBusy(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setFeedback(null);
    setRemedy(null);
    try {
      const result = await apiFetch<NetBoxSettings & { tested?: { version: string; tenants: number; sites: number; notReadable: string[] } }>(
        '/api/integrations/netbox', {
          method: 'PUT',
          json: {
            baseUrl: baseUrl.trim(),
            ...(apiToken.trim() ? { apiToken: apiToken.trim() } : {}),
            tlsSha256: pinned || null,
            syncEnabled,
            intervalMinutes: Number(interval),
          },
        });
      if (!result.ok) {
        refuse(result);
        return;
      }
      setSettings(result.value);
      setBaseUrl(result.value.connection?.baseUrl ?? '');
      setApiToken('');
      setCertificate(null);
      const tested = result.value.tested;
      setFeedback({
        ok: true,
        message: tested
          ? `Saved. NetBox ${tested.version} answered with ${tested.tenants} ${tested.tenants === 1 ? 'tenant' : 'tenants'} and ${tested.sites} ${tested.sites === 1 ? 'site' : 'sites'}. Choose a client for each tenant below.${tested.notReadable.length > 0 ? ` This token can’t read ${tested.notReadable.join(', ')}: give its user permission to view them in NetBox to import those too.` : ''}`
          : 'Saved.',
      });
      router.refresh();
    } finally {
      setSaving(false);
    }
  }

  async function disconnect() {
    if (!window.confirm('Disconnect NetBox? The networks and locations it made stay in Helm. The client and location choices below are forgotten.')) return;
    setSaving(true);
    try {
      const result = await apiFetch<NetBoxSettings>('/api/integrations/netbox', { method: 'DELETE' });
      if (!result.ok) {
        refuse(result);
        return;
      }
      setSettings(result.value);
      setBaseUrl('');
      setPin('');
      setRemedy(null);
      setFeedback({ ok: true, message: 'Disconnected.' });
      router.refresh();
    } finally {
      setSaving(false);
    }
  }

  async function saveMatches(path: 'tenants' | 'sites', mappings: Record<string, string | null>[], message: string): Promise<Feedback> {
    const result = await apiFetch<NetBoxSettings>(`/api/integrations/netbox/${path}`, { method: 'PUT', json: { mappings } });
    if (!result.ok) return { ok: false, message: result.message };
    setSettings(result.value);
    router.refresh();
    return { ok: true, message };
  }

  /** Runs, health and the worker's heartbeat again; not the lists, which may be mid-edit. */
  const refreshRuns = useCallback(async () => {
    const result = await apiFetch<NetBoxSettings>('/api/integrations/netbox');
    if (!result.ok) return;
    const { connection: c, runs, worker, unassigned } = result.value;
    setSettings((s) => ({ ...s, connection: c, runs, worker, unassigned }));
  }, []);
  const open = settings.runs.some((r) => isOpenRun(r.status));
  useLiveSync(open, refreshRuns);

  async function syncNow() {
    setSyncBusy(true);
    setSyncError(null);
    try {
      const result = await apiFetch('/api/integrations/netbox/sync', { method: 'POST' });
      if (result.ok) await refreshRuns();
      else setSyncError(result.message);
    } finally {
      setSyncBusy(false);
    }
  }

  // A client made by the last save is matched before the page's list has it.
  const organizations = [
    ...organizationOptions,
    ...settings.tenants
      .filter((t) => t.organizationId && t.organizationName)
      .map((t) => ({ id: t.organizationId!, name: t.organizationName! })),
  ].filter((o, i, all) => all.findIndex((x) => x.id === o.id) === i);
  const clientOptions = organizations.map((o) => ({
    id: o.id, name: o.id === internalOrganizationId ? `${o.name} (your own organization)` : o.name,
  }));

  const tenantRows: MatchRow[] = settings.tenants.map((t) => ({
    id: t.id,
    name: t.name,
    detail: t.groupName,
    aside: t.prefixCount ?? '—',
    saved: t.organizationId ?? (t.excludedAt ? NONE : ''),
    standing: tenantStanding(t),
    badge: t.organizationArchived && <Badge tone="neutral" className="ml-2">Client archived</Badge>,
    options: clientOptions,
    savedName: t.organizationName,
  }));
  const siteRows: MatchRow[] = settings.sites.map((s) => ({
    id: s.id,
    name: s.name,
    detail: s.address,
    aside: s.organizationName,
    saved: s.siteId ?? (s.excludedAt ? NONE : ''),
    standing: siteStanding(s),
    options: [
      ...settings.locations.filter((l) => l.organizationId === s.organizationId),
      // Archived since: still what is saved, so still an option.
      ...(s.siteId && !settings.locations.some((l) => l.id === s.siteId)
        ? [{ id: s.siteId, name: `${s.siteName ?? 'A location'} (archived)` }] : []),
    ],
    savedName: s.siteName,
  }));

  const status = connection ? STATUS[connection.status] ?? { label: connection.status, tone: 'neutral' as BadgeTone } : null;
  const linked = connection ? `${connection.networkCount} ${connection.networkCount === 1 ? 'network' : 'networks'}${connection.circuitCount > 0 ? ` and ${connection.circuitCount} ${connection.circuitCount === 1 ? 'circuit' : 'circuits'}` : ''} linked` : '';
  const synced = connection?.lastSuccessAt ? `last synced ${formatDateTime(connection.lastSuccessAt)}` : 'not synced yet';

  return (
    <FoldCard
      id="netbox"
      title={<><Network className="size-4 text-ink-faint" aria-hidden /> NetBox</>}
      badge={status && <Badge tone={status.tone}>{status.label}</Badge>}
      summary={connection ? `${linked} · ${synced}` : 'Not set up'}
      contentClassName="space-y-6"
    >
      <div className="max-w-3xl space-y-1 text-sm">
        <p className="text-ink-muted">
          Imports the prefixes and VLANs in NetBox as networks of the client you choose for each NetBox
          tenant, at the location you choose for each site, and lists the IP addresses in each. Circuits
          become the client&rsquo;s ISP circuits, and their providers its vendors. What is already
          documented is linked rather than doubled. Notes, gateways, DHCP and DNS are yours, and so is
          any field somebody edits here. Helm only reads: nothing is written to NetBox, and what is
          deleted there is marked here, not removed.
        </p>
        {connection && (
          <p className="text-ink-faint">
            {linked} · {synced}{connection.syncEnabled ? ` · every ${connection.intervalMinutes} minutes` : ''}
            {connection.missingCount > 0 && ` · ${connection.missingCount} no longer in NetBox`}
          </p>
        )}
      </div>

      {connection?.lastError && (
        <p role="alert" className="max-w-3xl rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-sm text-danger">
          {connection.lastError}
          {connection.consecutiveFailures > 1 && (
            <span className="block text-xs">{connection.consecutiveFailures} failures in a row, so retries are backing off.</span>
          )}
        </p>
      )}

      {canManage ? (
        <form onSubmit={save} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <Label htmlFor="nb-url">NetBox address</Label>
              <Input id="nb-url" type="text" inputMode="url" autoComplete="off" required
                placeholder="https://netbox.example.com" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
              <FieldHint>As this server reaches it, over https. NetBox 4.2 or newer.</FieldHint>
            </div>
            <div>
              <Label htmlFor="nb-interval">Sync every (minutes)</Label>
              <Input id="nb-interval" type="number" inputMode="numeric" min={15} max={1440} required
                value={interval} onChange={(e) => setIntervalMinutes(e.target.value)} />
              <FieldHint>15 to 1440.</FieldHint>
            </div>
            <div className="sm:col-span-2">
              <Label htmlFor="nb-token">API token</Label>
              <Input id="nb-token" type="password" autoComplete="new-password" required={tokenNeeded}
                placeholder={!tokenNeeded ? 'Stored — leave blank to keep it' : undefined}
                value={apiToken} onChange={(e) => setApiToken(e.target.value)} />
              <FieldHint>
                {connection && tokenNeeded
                  ? 'Needed again because the address or certificate changed.'
                  : 'Paste the whole token, including nbt_ if it starts with that. Turn off “Write enabled” when you make it. Kept in the vault, in your own organization.'}
              </FieldHint>
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="nb-pin">Trusted certificate (SHA-256 fingerprint)</Label>
            <div className="flex flex-wrap gap-2">
              <Input id="nb-pin" className="min-w-0 flex-1 font-mono text-xs" autoComplete="off"
                placeholder="Blank: trust certificates this server's CAs vouch for"
                value={pin} onChange={(e) => setPin(e.target.value)} />
              <Button type="button" variant="secondary" size="sm" onClick={fetchCertificate} disabled={certBusy || !baseUrl.trim()}>
                {certBusy && <Loader2 className="size-4 animate-spin" aria-hidden />}
                Fetch from server
              </Button>
            </div>
            <FieldHint>Only for a self-signed certificate: Helm then trusts that one and no other.</FieldHint>
            {certificate && (
              <div className="space-y-1 rounded-md border border-border bg-surface-sunken px-3 py-2 text-xs">
                <p className="text-ink">
                  {certificate.subject} · issued by {certificate.issuer}
                  {certificate.selfSigned && <Badge tone="neutral" className="ml-2">Self-signed</Badge>}
                  {certificate.trusted && <Badge tone="ok" className="ml-2">Trusted by this server</Badge>}
                </p>
                <p className="break-all font-mono text-ink-muted">{colons(certificate.sha256)}</p>
                <p className="text-ink-faint">Valid until {certificate.validTo}</p>
                {certificate.trusted && !pinned ? (
                  <p className="text-ink-faint">Nothing to do: this server already trusts it.</p>
                ) : (
                  <>
                    <Button type="button" variant="secondary" size="sm" disabled={pinned === certificate.sha256}
                      onClick={() => setPin(certificate.sha256)}>
                      <ShieldCheck className="size-4" aria-hidden />
                      {pinned === certificate.sha256 ? 'Trusted' : 'Trust this certificate'}
                    </Button>
                    <p className="text-ink-faint">
                      Compare it with the certificate on your NetBox server first: a different fingerprint
                      means something else is answering at this address.
                    </p>
                  </>
                )}
              </div>
            )}
          </div>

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

          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="primary" size="sm" disabled={saving}>
              {saving && <Loader2 className="size-4 animate-spin" aria-hidden />}
              {apiToken.trim() ? 'Save and test' : 'Save'}
            </Button>
            {connection && (
              <Button type="button" variant="ghost" size="sm" onClick={disconnect} disabled={saving}>Disconnect</Button>
            )}
          </div>
        </form>
      ) : (
        <p className="text-xs text-ink-faint">Changing this requires network integration access.</p>
      )}

      {connection && (
        <>
          <MatchList
            title="Tenants" noun="tenants" asideHead="Prefixes" choiceHead="Client" chosenWord="imported"
            noneLabel="Don’t import" newLabel={(r) => `New client: ${r.name}`}
            empty="NetBox has no tenants. Add one per client there and give it to their sites, prefixes and VLANs."
            rows={tenantRows} canManage={canManage} canCreate={canCreateClients}
            autofill={{
              label: 'Match by name',
              valueFor: (r) => organizations.find((o) => same(o.name, r.name))?.id ?? '',
            }}
            warnFor={(value) => internalOrganizationId && value === internalOrganizationId && (
              <Badge tone="warning" className="ml-2" title="Only your own networks belong here, never a client's">Your own organization</Badge>
            )}
            onDirty={(d) => setDirty((s) => ({ ...s, tenants: d }))}
            onSave={(changed) => saveMatches('tenants',
              changed.map((c) => ({ tenantId: c.id, organizationId: c.value })), 'Saved. Now check their sites below, then sync.')}
          />

          {settings.sites.length > 0 && (
            <MatchList
              title="Sites" noun="sites" asideHead="Client" choiceHead="Location" chosenWord="matched"
              noneLabel="No location" newLabel={(r) => `New location: ${r.name}`}
              empty="" rows={siteRows} canManage={canManage} canCreate
              autofill={{
                label: 'Match by name, or new',
                valueFor: (r) => r.options.find((o) => same(o.name, r.name))?.id ?? NEW,
              }}
              onDirty={(d) => setDirty((s) => ({ ...s, sites: d }))}
              onSave={(changed) => saveMatches('sites',
                changed.map((c) => ({ siteId: c.id, locationId: c.value })), 'Saved. Networks move there on the next sync.')}
            />
          )}

          {canManage && (
            <div className="space-y-2">
              <Button variant="secondary" size="sm" onClick={syncNow}
                disabled={syncBusy || open || !connection.syncEnabled || dirty.tenants || dirty.sites}
                title={open ? 'A sync is already waiting or running'
                  : dirty.tenants || dirty.sites ? 'Save your choices first' : undefined}>
                {syncBusy || open ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <RefreshCw className="size-4" aria-hidden />}
                {open ? 'Syncing…' : 'Sync now'}
              </Button>
              {syncError && <p role="alert" className="text-sm text-danger">{syncError}</p>}
            </div>
          )}

          {settings.unassigned.count > 0 && (
            <div className="max-w-3xl rounded-md border border-warning/30 bg-warning/5 px-3 py-2 text-sm text-ink">
              <p>
                {settings.unassigned.count} {settings.unassigned.count === 1 ? 'thing has' : 'things have'} no
                tenant in NetBox, and no site with one, so Helm can&rsquo;t tell which client to import to.
                Set a tenant there and the next sync imports it.
              </p>
              <p className="mt-1 break-words text-xs text-ink-muted">
                {settings.unassigned.examples.join(', ')}
                {settings.unassigned.count > settings.unassigned.examples.length
                  && ` and ${settings.unassigned.count - settings.unassigned.examples.length} more`}
              </p>
            </div>
          )}

          <SyncActivity runs={settings.runs} />
          <SyncWaitingNotice worker={settings.worker} jobName="netbox.sync" runs={settings.runs} label="NetBox"
            canRestart={canManage} onRestarted={() => void refreshRuns()} />
        </>
      )}

      <RecentRunsTable runs={settings.runs} />
    </FoldCard>
  );
}
