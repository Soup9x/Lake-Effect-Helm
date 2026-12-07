/**
 * What the network sketch is built from, for one client, read under RLS.
 *
 * Profiles live on external_identity, which only tenant-wide roles can read
 * (0200). A client-side user therefore gets machines without public IPs or
 * gateways, which is to say an empty sketch, and the page shows nothing.
 */
import type { HelmTx as Tx } from '@/lib/db/client';
import { buildSketch, type Sketch, type SketchDevice, type SketchInterface } from './infer';

const SOURCE: Record<string, string> = {
  sentinelone_agent: 'sentinelone',
  ninja_device: 'ninjaone',
  action1_device: 'action1',
};

interface ProfileLike {
  publicIp?: unknown;
  domain?: unknown;
  interfaces?: unknown;
}

function interfacesOf(raw: unknown): SketchInterface[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((i): SketchInterface[] => {
    if (!i || typeof i !== 'object') return [];
    const r = i as Record<string, unknown>;
    const ips = Array.isArray(r.ips) ? r.ips.filter((a): a is string => typeof a === 'string') : [];
    if (ips.length === 0) return [];
    return [{
      ips,
      ...(typeof r.name === 'string' ? { name: r.name } : {}),
      ...(typeof r.gateway === 'string' ? { gateway: r.gateway } : {}),
      ...(typeof r.gatewayMac === 'string' ? { gatewayMac: r.gatewayMac } : {}),
    }];
  });
}

export interface SketchSiteOption {
  id: string;
  name: string;
}

export async function readNetworkSketch(tx: Tx, organizationId: string): Promise<{ sketch: Sketch; sites: SketchSiteOption[] }> {
  const rows = await tx<{
    id: string; name: string; site_id: string | null; device_type: string;
    last_seen_at: Date | null; primary_ip: string | null;
    profiles: { type: string; profile: ProfileLike }[];
  }[]>`
    SELECT n.id, n.name, n.site_id, d.device_type::text AS device_type, d.last_seen_at,
           host(d.primary_ip) AS primary_ip,
           coalesce(jsonb_agg(jsonb_build_object('type', ei.external_type, 'profile', ei.profile))
                      FILTER (WHERE ei.profile IS NOT NULL), '[]'::jsonb) AS profiles
    FROM asset_node n
    JOIN device d ON d.id = n.id
    LEFT JOIN external_identity ei ON ei.node_id = n.id
    WHERE n.organization_id = ${organizationId}::uuid
      AND n.node_type = 'device'
      AND n.archived_at IS NULL
    GROUP BY n.id, d.id
    LIMIT 5000
  `;

  const devices: SketchDevice[] = rows.map((r) => {
    const profiles = Array.isArray(r.profiles) ? r.profiles : [];
    // SentinelOne first: its public IP and domain are the agent's own view.
    profiles.sort((a, b) => Number(b.type === 'sentinelone_agent') - Number(a.type === 'sentinelone_agent'));
    const publicIps = profiles.map((p) => p.profile.publicIp).filter((v): v is string => typeof v === 'string');
    const domain = profiles.map((p) => p.profile.domain).find((v): v is string => typeof v === 'string') ?? null;
    return {
      id: r.id,
      name: r.name,
      siteId: r.site_id,
      deviceType: r.device_type,
      lastSeenAt: r.last_seen_at?.toISOString() ?? null,
      primaryIp: r.primary_ip,
      publicIps,
      domain,
      interfaces: profiles.flatMap((p) => interfacesOf(p.profile.interfaces)),
      sources: [...new Set(profiles.map((p) => SOURCE[p.type]).filter((s): s is string => !!s))],
    };
  });

  const sites = await tx<{ id: string; name: string; public_ips: string[] | null }[]>`
    SELECT id, name, public_ips::text[] AS public_ips
    FROM site
    WHERE organization_id = ${organizationId}::uuid AND deleted_at IS NULL AND archived_at IS NULL
    ORDER BY is_primary DESC, name
  `;
  const networks = await tx<{ id: string; name: string; cidr: string | null; gateway: string | null; site_id: string | null }[]>`
    SELECT n.id, n.name, net.cidr::text AS cidr, host(net.gateway) AS gateway, n.site_id
    FROM asset_node n
    JOIN network net ON net.id = n.id
    WHERE n.organization_id = ${organizationId}::uuid AND n.archived_at IS NULL
  `;
  const dismissed = await tx<{ key: string }[]>`
    SELECT key FROM network_sketch_dismissal WHERE organization_id = ${organizationId}::uuid
  `;

  const sketch = buildSketch({
    devices,
    sites: sites.map((s) => ({ id: s.id, name: s.name, publicIps: s.public_ips ?? [] })),
    networks: networks.map((n) => ({ id: n.id, name: n.name, cidr: n.cidr, gateway: n.gateway, siteId: n.site_id })),
    dismissed: dismissed.map((d) => d.key),
  });
  return { sketch, sites: sites.map((s) => ({ id: s.id, name: s.name })) };
}
