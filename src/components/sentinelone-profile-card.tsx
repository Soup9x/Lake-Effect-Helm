/**
 * What SentinelOne says about a machine beyond its own fields (1340): agent
 * version and health, threats, network isolation, protection mode, last user
 * and last active. Read-only — the sync rewrites it every run, like
 * NinjaOne's and Action1's cards.
 */
import type { ReactNode } from 'react';
import { ExternalLink } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from './ui/card';
import { Badge, type BadgeTone } from './ui/badge';
import { formatDateTime } from '@/lib/ui/format';
import type { SentinelOneProfile } from '@/lib/sentinelone/devices';

const NETWORK: Record<string, { label: string; tone: BadgeTone }> = {
  connected: { label: 'Connected', tone: 'ok' },
  disconnected: { label: 'Isolated from the network', tone: 'danger' },
  connecting: { label: 'Reconnecting to the network', tone: 'warning' },
  disconnecting: { label: 'Being isolated', tone: 'warning' },
};

const MODE: Record<string, string> = {
  protect: 'Protect (threats are stopped)',
  detect: 'Detect only (threats are reported, not stopped)',
};

const VULN: Record<string, { label: string; tone: BadgeTone }> = {
  up_to_date: { label: 'Applications up to date', tone: 'ok' },
  patch_required: { label: 'Application patches needed', tone: 'warning' },
};

const words = (value: string) => value.replace(/_/g, ' ');

export function SentinelOneProfileCard({ profile, syncedAt, sentinelOneUrl }: {
  profile: SentinelOneProfile;
  syncedAt: string;
  /** The agent in the SentinelOne console. */
  sentinelOneUrl: string | null;
}) {
  const rows: [string, ReactNode][] = [];
  const push = (label: string, value: ReactNode | undefined | null) => {
    if (value !== undefined && value !== null && value !== '') rows.push([label, value]);
  };

  // Threats first: it is the reason anybody opens this card.
  if (profile.infected !== undefined || profile.activeThreats !== undefined) {
    const threats = profile.activeThreats ?? 0;
    push('Threats', profile.infected || threats > 0 ? (
      <Badge tone="danger">{threats > 0 ? `${threats} active ${threats === 1 ? 'threat' : 'threats'}` : 'Infected'}</Badge>
    ) : <Badge tone="ok">None active</Badge>);
  }
  if (profile.online !== undefined || profile.agentVersion) {
    push('Agent', (
      <>
        {profile.online !== undefined && (
          <Badge tone={profile.online ? 'ok' : 'warning'}>{profile.online ? 'Online' : 'Offline'}</Badge>
        )}
        {profile.agentVersion && <span className="ml-2">{profile.agentVersion}</span>}
        {profile.agentUpToDate === false && <Badge tone="warning" className="ml-2">Out of date</Badge>}
        {profile.pendingUninstall && <Badge tone="warning" className="ml-2">Uninstall pending</Badge>}
      </>
    ));
  }
  if (profile.operationalState) {
    push('Health', <Badge tone="warning">{words(profile.operationalState)}</Badge>);
  }
  if (profile.userActionsNeeded?.length) {
    push('Needs', profile.userActionsNeeded.map((a) => (
      <Badge key={a} tone="warning" className="mr-1">{words(a)}</Badge>
    )));
  }
  push('Last active', profile.lastActiveAt && formatDateTime(profile.lastActiveAt));
  if (profile.networkStatus) {
    const n = NETWORK[profile.networkStatus];
    push('Network', n ? <Badge tone={n.tone}>{n.label}</Badge> : words(profile.networkStatus));
  }
  if (profile.mitigationMode) push('Policy', MODE[profile.mitigationMode] ?? profile.mitigationMode);
  if (profile.rebootRequired) push('Reboot', <Badge tone="warning">Needed to finish a threat fix</Badge>);
  push('Last logged-on user', profile.lastLoggedInUser);
  push('Last full scan', profile.lastScanAt
    ? `${formatDateTime(profile.lastScanAt)}${profile.scanStatus && profile.scanStatus !== 'finished' ? ` (${words(profile.scanStatus)})` : ''}`
    : profile.scanStatus && words(profile.scanStatus));
  if (profile.appsVulnerabilityStatus) {
    const v = VULN[profile.appsVulnerabilityStatus];
    if (v) push('Applications', <Badge tone={v.tone}>{v.label}</Badge>);
  }
  if (profile.firewallEnabled !== undefined) push('Firewall', profile.firewallEnabled ? 'On' : 'Off');
  if (profile.diskEncrypted !== undefined) push('Disk encryption', profile.diskEncrypted ? 'On' : 'Off');
  push('Model', profile.model);
  push('Type', [profile.machineType, profile.osArch].filter(Boolean).join(' · '));
  push('Domain', profile.domain);
  push('Public IP', profile.publicIp);
  if (profile.interfaces?.length) {
    push('Network cards', (
      <ul className="space-y-0.5">
        {profile.interfaces.map((i, n) => (
          <li key={`${i.name ?? ''}-${n}`}>
            {i.name && <span className="text-ink-muted">{i.name}: </span>}
            <span className="font-mono text-xs">{i.ips.join(', ')}</span>
            {i.gateway && <span className="text-ink-muted"> via gateway <span className="font-mono text-xs">{i.gateway}</span></span>}
          </li>
        ))}
      </ul>
    ));
  }
  push('In SentinelOne', [profile.accountName, profile.siteName, profile.groupName].filter(Boolean).join(' › '));

  if (rows.length === 0) return null;

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between gap-2">
        <CardTitle>From SentinelOne</CardTitle>
        <div className="flex items-center gap-3 text-xs text-ink-faint">
          <span>As of {formatDateTime(syncedAt)}</span>
          {sentinelOneUrl && (
            <a href={sentinelOneUrl} target="_blank" rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-brand hover:underline">
              Open in SentinelOne <ExternalLink className="size-3" aria-hidden />
            </a>
          )}
        </div>
      </CardHeader>
      <CardContent className="text-sm">
        <dl className="grid grid-cols-[minmax(0,10rem)_1fr] gap-x-4 gap-y-2">
          {rows.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-ink-muted">{label}</dt>
              <dd className="break-words text-ink">{value}</dd>
            </div>
          ))}
        </dl>
      </CardContent>
    </Card>
  );
}
