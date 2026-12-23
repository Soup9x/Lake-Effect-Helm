/**
 * What NetBox says about a network (1630), a circuit or a vendor (1640). Read-only: the sync rewrites it
 * every run. Says so when Helm's subnet is not NetBox's, which is what happens
 * when somebody edited it here, or a gateway typed here is outside the new one.
 */
import type { ReactNode } from 'react';
import Link from 'next/link';
import { ExternalLink } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from './ui/card';
import { Badge } from './ui/badge';
import { formatDateTime } from '@/lib/ui/format';
import type { NetBoxProfile } from '@/lib/netbox/networks';

export function NetBoxProfileCard({ profile, syncedAt, netBoxUrl, cidr, vendorId }: {
  profile: NetBoxProfile;
  syncedAt: string;
  netBoxUrl: string | null;
  /** The subnet in Helm. */
  cidr: string | null;
  /** A circuit's vendor in Helm. */
  vendorId?: string | null;
}) {
  const differs = profile.prefix !== undefined && cidr !== null && cidr.toLowerCase() !== profile.prefix.toLowerCase();
  const rows: [string, ReactNode][] = ([
    ['Status', profile.status && <Badge tone={profile.status === 'Active' ? 'ok' : 'neutral'}>{profile.status}</Badge>],
    ['Prefix', profile.prefix && (
      <>
        <span className="font-mono text-xs">{profile.prefix}</span>
        {differs && <Badge tone="warning" className="ml-2">Helm has {cidr}</Badge>}
      </>
    )],
    ['Provider', profile.provider && (vendorId
      ? <Link href={`/assets/${vendorId}`} className="text-brand hover:underline">{profile.provider}</Link>
      : profile.provider)],
    ['Circuit id', profile.circuitId],
    ['Type', profile.circuitType],
    ['Account', profile.account],
    ['Committed rate', profile.committed],
    ['VLAN', profile.vlan],
    ['Role', profile.role],
    ['VRF', profile.vrf],
    ['Site', profile.site],
    ['Cross-connect', profile.crossConnect],
    ['Installed', profile.installed],
    ['Terminates', profile.terminates],
    ['Description', profile.description],
  ] as [string, ReactNode][]).filter(([, value]) => value);

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between gap-2">
        <CardTitle>From NetBox</CardTitle>
        <div className="flex items-center gap-3 text-xs text-ink-faint">
          <span>As of {formatDateTime(syncedAt)}</span>
          {netBoxUrl && !profile.missingSince && (
            <a href={netBoxUrl} target="_blank" rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-brand hover:underline">
              Open in NetBox <ExternalLink className="size-3" aria-hidden />
            </a>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {profile.missingSince && (
          <p className="rounded-md border border-warning/30 bg-warning/5 px-3 py-2 text-ink">
            No longer in NetBox, first noticed {formatDateTime(profile.missingSince)}. Archive this record if it is gone.
          </p>
        )}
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
