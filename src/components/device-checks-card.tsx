'use client';

/**
 * A device's check-ins and what Helm noticed about it (1500): each agent's
 * last check-in, agents it replaced, likely duplicates with Merge, and
 * whether its public IP says it is somewhere other than where it is filed.
 *
 * Nothing changes until a person presses a button here, and every button is
 * something they could do elsewhere (edit the location, add a public IP to a
 * location, archive a device), except Merge, which moves integration links.
 */
import Link from 'next/link';
import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Activity } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from './ui/card';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { apiFetch, type Feedback } from '@/lib/ui/api';
import { formatDate, formatDateTime } from '@/lib/ui/format';
import { PROVIDER_LABEL, type DeviceChecks, type DuplicateHint } from '@/lib/devices/checkins';

function ago(days: number | null): string {
  if (days === null) return 'never reported';
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  return `${days} days ago`;
}

export function DeviceChecksCard({ nodeId, name, organizationId, checks, canWrite, canMerge }: {
  nodeId: string;
  name: string;
  organizationId: string;
  checks: DeviceChecks;
  canWrite: boolean;
  /** Merge moves integration links, which needs a tenant-wide seat. */
  canMerge: boolean;
}) {
  const router = useRouter();
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [busy, startTransition] = useTransition();
  const [confirming, setConfirming] = useState<string | null>(null);

  const call = (url: string, json: unknown, method: 'POST' | 'PATCH' = 'POST', done?: string, goTo?: string) => {
    setFeedback(null);
    startTransition(async () => {
      const result = await apiFetch(url, { method, json });
      if (!result.ok) {
        setFeedback({ ok: false, message: result.message });
        return;
      }
      setConfirming(null);
      if (done) setFeedback({ ok: true, message: done });
      if (goTo) router.push(goTo);
      else router.refresh();
    });
  };
  const dismiss = (key: string, done: string) =>
    call(`/api/devices/${nodeId}/checks`, { action: 'dismiss', key }, 'POST', done);

  const stale = checks.agents.filter((a) => a.stale);
  const showStale = stale.length > 0 && !checks.staleDismissed;
  const { location, client } = checks;

  return (
    <Card id="check-ins">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Activity className="size-4 text-ink-muted" aria-hidden />
          Check-ins
          {showStale && <Badge tone="warning">Not checking in</Badge>}
          {checks.duplicates.length > 0 && <Badge tone="warning">Possible duplicate</Badge>}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {checks.agents.length > 0 ? (
          <ul className="space-y-1.5">
            {checks.agents.map((a) => (
              <li key={`${a.provider}:${a.externalId}`} className="flex flex-wrap items-center gap-2">
                <span className="w-28 shrink-0 text-ink-muted">{PROVIDER_LABEL[a.provider]}</span>
                {a.retiredAt ? (
                  <Badge tone="danger">
                    {a.provider === 'sentinelone' ? 'Decommissioned in SentinelOne' : 'Removed from Action1'}
                  </Badge>
                ) : a.stale ? (
                  <Badge tone="warning">Not seen in {a.daysQuiet} days</Badge>
                ) : (
                  <Badge tone={a.lastSeenAt ? 'ok' : 'neutral'}>{a.lastSeenAt ? 'Checking in' : 'Not reported yet'}</Badge>
                )}
                {a.lastSeenAt && (
                  <span className="text-ink-muted" title={formatDateTime(a.lastSeenAt)}>
                    last check-in {ago(a.daysQuiet)}
                  </span>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-ink-muted">No agent reports this device.</p>
        )}

        {showStale && (
          <div className="rounded-md border border-sev-warning/30 bg-sev-warning/5 p-3">
            <p>
              {stale.length === checks.agents.length
                ? `Nothing has heard from this device in ${checks.staleAfterDays}+ days.`
                : `${stale.map((a) => PROVIDER_LABEL[a.provider]).join(' and ')} stopped hearing from it, but ${
                    checks.agents.filter((a) => !a.stale).map((a) => PROVIDER_LABEL[a.provider]).join(' and ')
                  } still does: the agent may be broken or uninstalled.`}
              {' '}If it was retired, archive it. If it is off on purpose, ignore this until it checks in again.
            </p>
            {canWrite && checks.staleKey && (
              <div className="mt-2 flex flex-wrap gap-2">
                <Button size="sm" variant="secondary" disabled={busy}
                  onClick={() => dismiss(checks.staleKey as string, 'Ignored until it checks in again.')}>
                  Ignore until it checks in again
                </Button>
              </div>
            )}
          </div>
        )}
        {stale.length > 0 && checks.staleDismissed && (
          <p className="text-ink-muted">Ignored until it checks in again.</p>
        )}

        {checks.duplicates.map((d) => (
          <DuplicateBlock
            key={d.otherId}
            nodeId={nodeId}
            name={name}
            dup={d}
            busy={busy}
            canWrite={canWrite}
            canMerge={canMerge}
            confirming={confirming}
            setConfirming={setConfirming}
            onMerge={(keep, other) => call('/api/devices/merge', { keep, other }, 'POST',
              'Merged. The other device is archived.', keep === nodeId ? undefined : `/assets/${keep}`)}
            onDismiss={() => dismiss(`duplicate:${d.otherId}`, 'Marked as not a duplicate.')}
          />
        ))}

        {location && location.kind === 'other_location' && location.siteId && (
          <div className="rounded-md border border-border p-3">
            <p>
              Its agents report the public IP <span className="font-mono">{location.publicIp}</span>, which
              belongs to <strong>{location.siteName}</strong>.{' '}
              {location.currentSiteName
                ? <>It is filed under <strong>{location.currentSiteName}</strong>.</>
                : <>It has no location yet.</>}
              {' '}Helm does not move it on its own.
            </p>
            {canWrite && (
              <div className="mt-2 flex flex-wrap gap-2">
                <Button size="sm" variant="secondary" disabled={busy}
                  onClick={() => call(`/api/devices/${nodeId}`, { siteId: location.siteId }, 'PATCH',
                    `Moved to ${location.siteName}.`)}>
                  {location.currentSiteName ? `Move to ${location.siteName}` : `Set location to ${location.siteName}`}
                </Button>
                <Button size="sm" variant="ghost" disabled={busy}
                  onClick={() => dismiss(`location:${location.siteId}`, 'Left where it is.')}>
                  Leave it where it is
                </Button>
              </div>
            )}
          </div>
        )}

        {location && location.kind === 'unknown_ip' && location.currentSiteId && (
          <div className="rounded-md border border-border p-3">
            <p>
              Its agents report the public IP <span className="font-mono">{location.publicIp}</span>, which isn’t
              one of <strong>{location.currentSiteName}</strong>’s public IPs (or any other location’s). If the
              office changed internet provider, add it to the location.
            </p>
            {canWrite && (
              <div className="mt-2 flex flex-wrap gap-2">
                <Button size="sm" variant="secondary" disabled={busy}
                  onClick={() => call(`/api/organizations/${organizationId}/network-sketch`,
                    { action: 'add_public_ip', siteId: location.currentSiteId, ip: location.publicIp }, 'POST',
                    `Added ${location.publicIp} to ${location.currentSiteName}.`)}>
                  Add {location.publicIp} to {location.currentSiteName}
                </Button>
                <Button size="sm" variant="ghost" disabled={busy}
                  onClick={() => dismiss(`location:ip:${location.publicIp}`, 'Dismissed.')}>
                  Dismiss
                </Button>
              </div>
            )}
          </div>
        )}

        {client && (
          <div className="rounded-md border border-border p-3">
            <p>
              Its SentinelOne site now maps to{' '}
              <Link className="text-brand hover:underline" href={`/organizations/${client.organizationId}`}>
                {client.organizationName}
              </Link>
              , not this client. SentinelOne keeps updating it here. If the machine changed hands, document it
              under the other client and archive this one; if the site mapping is wrong, fix it under{' '}
              <Link className="text-brand hover:underline" href="/settings/integrations#sentinelone">
                Integrations → SentinelOne
              </Link>.
            </p>
            {canWrite && (
              <div className="mt-2">
                <Button size="sm" variant="ghost" disabled={busy}
                  onClick={() => dismiss(`client:${client.organizationId}`, 'Dismissed.')}>
                  Dismiss
                </Button>
              </div>
            )}
          </div>
        )}

        {checks.superseded.length > 0 && (
          <div>
            <p className="text-ink-muted">Agents this device replaced:</p>
            <ul className="mt-1 space-y-0.5 text-ink-muted">
              {checks.superseded.map((s) => (
                <li key={`${s.provider}:${s.externalId}`}>
                  {PROVIDER_LABEL[s.provider]} agent <span className="font-mono">{s.externalId}</span>
                  {' '}({s.reason === 'reinstall' ? 'reinstalled' : 'merged'} {formatDate(s.supersededAt)}
                  {s.lastSeenAt ? `, last check-in ${formatDate(s.lastSeenAt)}` : ''})
                </li>
              ))}
            </ul>
          </div>
        )}

        {feedback && (
          <p className={feedback.ok ? 'text-sm text-ok' : 'text-sm text-danger'} role="status">{feedback.message}</p>
        )}
      </CardContent>
    </Card>
  );
}

function DuplicateBlock({ nodeId, name, dup, busy, canWrite, canMerge, confirming, setConfirming, onMerge, onDismiss }: {
  nodeId: string;
  name: string;
  dup: DuplicateHint;
  busy: boolean;
  canWrite: boolean;
  canMerge: boolean;
  confirming: string | null;
  setConfirming: (v: string | null) => void;
  onMerge: (keep: string, other: string) => void;
  onDismiss: () => void;
}) {
  const keepHere = `${dup.otherId}:here`;
  const keepThere = `${dup.otherId}:there`;
  return (
    <div className="rounded-md border border-sev-warning/30 bg-sev-warning/5 p-3">
      <p>
        Possibly the same machine as{' '}
        <Link className="font-medium text-brand hover:underline" href={`/assets/${dup.otherId}`}>{dup.otherName}</Link>
        : {dup.reason === 'serial' ? 'same serial number' : 'same hostname'}{' '}
        <span className="font-mono">{dup.value}</span>. That one was added {formatDate(dup.otherCreatedAt)}
        {dup.otherLastSeenAt ? `, last check-in ${formatDate(dup.otherLastSeenAt)}` : ', no check-ins'}
        {dup.otherAgents > 0 ? `, ${dup.otherAgents} integration ${dup.otherAgents === 1 ? 'link' : 'links'}` : ''}.
      </p>
      {canWrite && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {canMerge && confirming !== keepHere && confirming !== keepThere && (
            <>
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => setConfirming(keepHere)}>
                Keep this one, merge the other in
              </Button>
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => setConfirming(keepThere)}>
                Keep {dup.otherName}, merge this in
              </Button>
            </>
          )}
          {(confirming === keepHere || confirming === keepThere) && (
            <>
              <span>
                {confirming === keepHere
                  ? `Move ${dup.otherName}’s integration links here and archive it?`
                  : `Move this device’s integration links to ${dup.otherName} and archive ${name}?`}
                {' '}Notes and documents on the archived one stay with it.
              </span>
              <Button size="sm" variant="primary" disabled={busy}
                onClick={() => confirming === keepHere ? onMerge(nodeId, dup.otherId) : onMerge(dup.otherId, nodeId)}>
                Merge
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(null)}>Cancel</Button>
            </>
          )}
          <Button size="sm" variant="ghost" disabled={busy} onClick={onDismiss}>Not a duplicate</Button>
        </div>
      )}
    </div>
  );
}
