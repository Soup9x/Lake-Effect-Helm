'use client';

/**
 * The network sketch on a client's Networks page: per location, the public
 * IPs, LAN ranges and gateways the client's machines report, each with what
 * Helm already has and a way to accept it, keep Helm's own, or say "not this
 * one". Plus "Draft a diagram" for the location.
 *
 * Everything is a suggestion until somebody presses a button; the buttons
 * write ordinary Network entries, location public IPs and diagrams.
 */
import { useMemo, useState, useTransition } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Radar, Workflow } from 'lucide-react';
import { FoldCard } from './fold-card';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { apiFetch, type Feedback } from '@/lib/ui/api';
import type { Sketch, SketchLocation, SketchSubnet } from '@/lib/network-sketch/infer';

interface SiteOption { id: string; name: string }

export function NetworkSketch({ organizationId, sketch, sites, canWrite }: {
  organizationId: string;
  sketch: Sketch;
  sites: SiteOption[];
  canWrite: boolean;
}) {
  const here = sketch.locations.filter((l) => !l.remote);
  const remote = sketch.locations.filter((l) => l.remote);
  if (sketch.locations.length === 0) return null;

  // Folded by default, like the Integrations cards, so the Networks list is
  // what the page opens on; the header still says whether anything is waiting.
  const open = sketch.locations.flatMap((l) => l.subnets)
    .filter((sub) => !sub.dismissed && sub.status !== 'recorded').length;
  const summary = [
    `${here.length} ${here.length === 1 ? 'location' : 'locations'}`,
    remote.length > 0 ? `${remote.length} seen from elsewhere` : null,
    open > 0 ? `${open} ${open === 1 ? 'range' : 'ranges'} to review` : 'nothing new to review',
  ].filter(Boolean).join(' · ');

  return (
    <div className="mb-4">
      <FoldCard
        id="network-sketch"
        title={
          <>
            <Radar className="size-4 text-brand" aria-hidden />
            Network sketch
          </>
        }
        badge={<Badge tone="brand">Suggested</Badge>}
        summary={summary}
        contentClassName="space-y-6"
      >
        <p className="text-sm text-ink-muted">
          Worked out from what this client&rsquo;s machines report to SentinelOne, NinjaOne and Action1:
          which public IP each location is behind, and the LAN ranges and gateways inside it.
          Nothing is saved until you add it.
        </p>
        {here.map((location) => (
          <LocationBlock key={location.key} organizationId={organizationId} location={location} sites={sites} canWrite={canWrite} />
        ))}
        {remote.length > 0 && (
          <details className="rounded-md border border-border p-3">
            <summary className="cursor-pointer text-sm text-ink-muted">
              Seen from elsewhere: {remote.length} {remote.length === 1 ? 'address' : 'addresses'} with only a laptop or two behind
              {remote.length === 1 ? ' it' : ' each'} (probably someone working remotely)
            </summary>
            <div className="mt-4 space-y-6">
              {remote.map((location) => (
                <LocationBlock key={location.key} organizationId={organizationId} location={location} sites={sites} canWrite={canWrite} />
              ))}
            </div>
          </details>
        )}
        <p className="text-xs text-ink-faint">
          Ranges are a best guess: agents report addresses without a subnet mask, so each range is the /24 around its
          gateway, widened only as far as its machines need. VLAN numbers and switches are not reported.
          {sketch.withGateway === 0 && ' No machine has reported its gateway yet: SentinelOne sends gateways from its next sync.'}
          {sketch.skipped.stale > 0 && ` ${sketch.skipped.stale} machine${sketch.skipped.stale === 1 ? '' : 's'} not seen for 30 days ${sketch.skipped.stale === 1 ? 'is' : 'are'} left out.`}
        </p>
      </FoldCard>
    </div>
  );
}

function LocationBlock({ organizationId, location, sites, canWrite }: {
  organizationId: string;
  location: SketchLocation;
  sites: SiteOption[];
  canWrite: boolean;
}) {
  const router = useRouter();
  const [siteId, setSiteId] = useState<string>(location.site?.id ?? '');
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [busy, startTransition] = useTransition();
  const [showDismissed, setShowDismissed] = useState(false);
  const siteName = sites.find((s) => s.id === siteId)?.name ?? null;

  const act = (json: Record<string, unknown>, done?: (value: Record<string, unknown>) => void) => {
    setFeedback(null);
    startTransition(async () => {
      const result = await apiFetch<Record<string, unknown>>(`/api/organizations/${organizationId}/network-sketch`, { json });
      if (!result.ok) {
        setFeedback({ ok: false, message: result.message });
        return;
      }
      if (done) done(result.value);
      else router.refresh();
    });
  };

  const subnets = location.subnets.filter((s) => showDismissed || !s.dismissed);
  const dismissedCount = location.subnets.filter((s) => s.dismissed).length + location.publicIps.filter((p) => p.dismissed).length;
  const mainIp = location.publicIps[0]?.ip;
  const title = location.site?.name ?? (mainIp ? `Behind ${mainIp}` : 'No public IP reported');

  return (
    <section className="space-y-3" aria-label={title}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-base font-semibold text-ink">{title}</h3>
          <Badge>{location.deviceCount} {location.deviceCount === 1 ? 'machine' : 'machines'}</Badge>
          {location.site?.reason === 'public_ip' && <Badge tone="ok">Matched by public IP</Badge>}
          {location.site?.reason === 'devices' && <Badge tone="info">Where these machines are filed</Badge>}
          {location.domains.slice(0, 2).map((d) => (
            <Badge key={d.name} tone="neutral">Domain {d.name}</Badge>
          ))}
        </div>
        {canWrite && (
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-sm text-ink-muted">
              Location
              <select
                className="h-8 rounded-md border border-border-strong bg-surface-raised px-2 text-sm text-ink"
                value={siteId}
                onChange={(e) => setSiteId(e.target.value)}
              >
                <option value="">Not chosen</option>
                {sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </label>
            <Button
              size="sm"
              disabled={busy || location.subnets.length === 0}
              onClick={() => act(
                { action: 'draft_diagram', locationKey: location.key, siteId: siteId || null },
                (v) => router.push(`/diagrams/${String(v.diagramId)}`),
              )}
            >
              <Workflow aria-hidden /> Draft a diagram
            </Button>
          </div>
        )}
      </div>

      {location.publicIps.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-ink-muted">Public IP{location.publicIps.length === 1 ? '' : 's'}</span>
          {location.publicIps.filter((p) => showDismissed || !p.dismissed).map((p) => (
            <span key={p.ip} className="inline-flex flex-wrap items-center gap-1 rounded-md border border-border px-2 py-1">
              <span className="font-mono text-xs">{p.ip}</span>
              <span className="text-xs text-ink-faint">· {p.deviceCount}</span>
              {p.recordedAt ? (
                <Badge tone="ok">On {p.recordedAt.siteName}</Badge>
              ) : p.dismissed ? (
                canWrite && <Button size="sm" variant="link" className="h-6 px-1" disabled={busy} onClick={() => act({ action: 'restore', key: p.key })}>Restore</Button>
              ) : canWrite && (
                <>
                  <Button size="sm" variant="ghost" className="h-6 px-2" disabled={busy || !siteId}
                    title={siteId ? undefined : 'Choose the location first'}
                    onClick={() => act({ action: 'add_public_ip', siteId, ip: p.ip })}>
                    {siteName ? `Add to ${siteName}` : 'Add to location'}
                  </Button>
                  <Button size="sm" variant="ghost" className="h-6 px-2" disabled={busy}
                    onClick={() => act({ action: 'dismiss', key: p.key })}>
                    Not this one
                  </Button>
                </>
              )}
            </span>
          ))}
        </div>
      )}

      {subnets.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[40rem] text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-ink-muted">
                <th className="py-2 pr-3 font-medium">LAN range</th>
                <th className="py-2 pr-3 font-medium">Gateway</th>
                <th className="py-2 pr-3 font-medium">Machines</th>
                <th className="py-2 pr-3 font-medium">In Helm</th>
                {canWrite && <th className="py-2 font-medium"><span className="sr-only">Actions</span></th>}
              </tr>
            </thead>
            <tbody>
              {subnets.map((s) => (
                <SubnetRow key={s.key} subnet={s} canWrite={canWrite} busy={busy} siteName={siteName}
                  onAdd={() => act({ action: 'add_subnet', cidr: s.cidr, gateway: s.gateway, siteId: siteId || null })}
                  onDismiss={() => act({ action: 'dismiss', key: s.key })}
                  onRestore={() => act({ action: 'restore', key: s.key })}
                  onUseGateway={() => s.existing && s.gateway && act({ action: 'use_gateway', networkId: s.existing.id, gateway: s.gateway })}
                  onKeepMine={() => s.existing && s.gateway && act({ action: 'dismiss', key: `gateway:${s.existing.id}:${s.gateway}` })}
                />
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="text-sm text-ink-muted">No LAN addresses reported for these machines.</p>
      )}

      {dismissedCount > 0 && (
        <Button size="sm" variant="link" className="h-6 px-0" onClick={() => setShowDismissed((v) => !v)}>
          {showDismissed ? 'Hide dismissed' : `Show ${dismissedCount} dismissed`}
        </Button>
      )}
      {feedback && <p className={feedback.ok ? 'text-sm text-ok' : 'text-sm text-danger'} role="status">{feedback.message}</p>}
    </section>
  );
}

function SubnetRow({ subnet: s, canWrite, busy, siteName, onAdd, onDismiss, onRestore, onUseGateway, onKeepMine }: {
  subnet: SketchSubnet;
  canWrite: boolean;
  busy: boolean;
  siteName: string | null;
  onAdd: () => void;
  onDismiss: () => void;
  onRestore: () => void;
  onUseGateway: () => void;
  onKeepMine: () => void;
}) {
  const examples = useMemo(
    () => [...s.servers, ...s.sample].slice(0, 4).map((m) => m.name).join(', '),
    [s.servers, s.sample],
  );
  return (
    <tr className={`border-b border-border align-top last:border-0 ${s.dismissed ? 'opacity-60' : ''}`}>
      <td className="py-2 pr-3 font-mono text-xs">{s.cidr}</td>
      <td className="py-2 pr-3 font-mono text-xs">{s.gateway ?? <span className="font-sans text-ink-faint">not reported</span>}</td>
      <td className="py-2 pr-3">
        {s.deviceCount}
        {s.servers.length > 0 && <Badge tone="info" className="ml-2">{s.servers.length} server{s.servers.length === 1 ? '' : 's'}</Badge>}
        {examples && <div className="text-xs text-ink-faint">e.g. {examples}</div>}
      </td>
      <td className="py-2 pr-3">
        {s.status === 'recorded' && s.existing && (
          <Badge tone="ok"><Link href={`/assets/${s.existing.id}`} className="hover:underline">{s.existing.name}</Link></Badge>
        )}
        {s.status === 'differs' && s.existing && (
          <div className="space-y-1">
            <Badge tone="warning"><Link href={`/assets/${s.existing.id}`} className="hover:underline">{s.existing.name}</Link></Badge>
            <div className="text-xs text-ink-muted">
              Helm says gateway <span className="font-mono">{s.existing.gateway ?? 'none'}</span>; machines use{' '}
              <span className="font-mono">{s.gateway}</span>
            </div>
          </div>
        )}
        {s.status === 'overlaps' && s.existing && (
          <span className="text-xs text-ink-muted">
            Overlaps <Link href={`/assets/${s.existing.id}`} className="text-brand hover:underline">{s.existing.name}</Link>{' '}
            (<span className="font-mono">{s.existing.cidr}</span>)
          </span>
        )}
        {s.status === 'new' && !s.dismissed && <Badge tone="brand">Not recorded</Badge>}
        {s.dismissed && <Badge>Dismissed</Badge>}
      </td>
      {canWrite && (
        <td className="py-2 text-right">
          <div className="flex flex-wrap justify-end gap-1">
            {s.dismissed ? (
              <Button size="sm" variant="ghost" disabled={busy} onClick={onRestore}>Restore</Button>
            ) : s.status === 'differs' ? (
              <>
                <Button size="sm" disabled={busy} onClick={onUseGateway}>Use SentinelOne&rsquo;s</Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={onKeepMine}>Keep mine</Button>
              </>
            ) : s.status === 'new' || s.status === 'overlaps' ? (
              <>
                <Button size="sm" disabled={busy} onClick={onAdd} title={siteName ? `Adds a Network entry at ${siteName}` : 'Adds a Network entry'}>
                  Add as network
                </Button>
                {s.status === 'new' && <Button size="sm" variant="ghost" disabled={busy} onClick={onDismiss}>Not this one</Button>}
              </>
            ) : null}
          </div>
        </td>
      )}
    </tr>
  );
}
