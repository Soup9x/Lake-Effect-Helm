/**
 * What NetBox's prefixes and VLANs are in Helm (1630). Pure: the worker
 * fetches, this decides, helm.upsert_netbox_network() writes.
 *
 * WHOSE IT IS. An object's own tenant, else its site's. A site comes from the
 * scope: the site itself, or the site a location is in. A region or a site
 * group is not one place, so it gives neither a site nor a tenant.
 */
import type {
  NetBoxLocation, NetBoxPrefix, NetBoxSite, NetBoxTenant, NetBoxVlan, NetBoxVlanGroup,
} from './client';

export interface TenantRecord { id: string; name: string | null; group: string | null; prefixCount: number | null }
export interface SiteRecord { id: string; name: string | null; tenantId: string | null; address: string | null }

/** Shown read-only on the record, and rewritten every run. */
export interface NetBoxProfile {
  kind: 'prefix' | 'vlan' | 'circuit' | 'provider';
  id: string;
  prefix?: string;
  status?: string;
  role?: string;
  vrf?: string;
  vlan?: string;
  site?: string;
  description?: string;
  provider?: string;
  circuitId?: string;
  circuitType?: string;
  account?: string;
  committed?: string;
  crossConnect?: string;
  /** Dates, as NetBox gives them: YYYY-MM-DD. */
  installed?: string;
  terminates?: string;
  /** Set by helm.mark_netbox_missing() when NetBox no longer has it. */
  missingSince?: string;
}

export interface MappedNetwork {
  kind: 'prefix' | 'vlan';
  externalId: string;
  vlanExternalId: string | null;
  nbTenantId: string;
  nbSiteId: string | null;
  name: string;
  /** A prefix's VRF, which decides what addresses are in it. */
  vrfId: number | null;
  values: { cidr?: string; vlan_id?: number; kind: 'subnet' | 'vlan'; purpose?: string };
  profile: NetBoxProfile;
}

/** Things with no tenant of their own or through a site, for a person to fix in NetBox. */
export interface Unassigned { count: number; examples: string[] }

export interface NetworkPlan {
  networks: MappedNetwork[];
  unassigned: Unassigned;
  /** Prefixes with status "container". */
  containers: number;
  /** Prefixes and VLANs of a tenant nobody mapped, or that is not imported. */
  notMapped: number;
}

export const EXAMPLES = 10;
export const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
export const nameOf = (r: { name?: string; display?: string } | null | undefined) => text(r?.name) ?? text(r?.display);

export function tenantRecord(t: NetBoxTenant): TenantRecord {
  return {
    id: String(t.id),
    name: text(t.name) ?? null,
    group: nameOf(t.group) ?? null,
    prefixCount: typeof t.prefix_count === 'number' && t.prefix_count >= 0 ? t.prefix_count : null,
  };
}

export function siteRecord(s: NetBoxSite): SiteRecord {
  return {
    id: String(s.id),
    name: text(s.name) ?? null,
    tenantId: s.tenant ? String(s.tenant.id) : null,
    // Free text over several lines in NetBox; one line in Helm.
    address: text(s.physical_address)?.split(/\r?\n/).map((l) => l.trim().replace(/,$/, '')).filter(Boolean).join(', ') ?? null,
  };
}

/** Which site a scope is in, and whose a thing is: its own tenant's, else its site's. */
export function placer(read: { sites: readonly NetBoxSite[]; locations: readonly NetBoxLocation[] }) {
  const sites = new Map(read.sites.map((s) => [s.id, s]));
  const locations = new Map(read.locations.map((l) => [l.id, l.site?.id]));
  return {
    sites,
    siteOfScope(type: string | null | undefined, id: number | null | undefined): number | undefined {
      if (typeof id !== 'number') return undefined;
      if (type === 'dcim.site') return id;
      if (type === 'dcim.location') return locations.get(id);
      return undefined;
    },
    tenantOf(own: { id: number } | null | undefined, site: number | undefined): string | null {
      const id = own?.id ?? (site === undefined ? undefined : sites.get(site)?.tenant?.id);
      return id === undefined ? null : String(id);
    },
  };
}

export function planNetworks(
  read: {
    sites: readonly NetBoxSite[];
    locations: readonly NetBoxLocation[];
    vlanGroups: readonly NetBoxVlanGroup[];
    prefixes: readonly NetBoxPrefix[];
    vlans: readonly NetBoxVlan[];
  },
  /** The NetBox tenants that import, and the client of each. */
  clients: ReadonlyMap<string, string>,
): NetworkPlan {
  const { sites, siteOfScope, tenantOf } = placer(read);
  const groups = new Map(read.vlanGroups.map((g) => [g.id, g]));

  const siteOfVlan = (v: NetBoxVlan): number | undefined => {
    if (v.site) return v.site.id;
    const group = v.group ? groups.get(v.group.id) : undefined;
    return group ? siteOfScope(group.scope_type, group.scope_id) : undefined;
  };

  const plan: NetworkPlan = { networks: [], unassigned: { count: 0, examples: [] }, containers: 0, notMapped: 0 };
  const unassigned = (label: string) => {
    plan.unassigned.count += 1;
    if (plan.unassigned.examples.length < EXAMPLES) plan.unassigned.examples.push(label);
  };

  const importing = read.prefixes.flatMap((p) => {
    const cidr = text(p.prefix);
    if (!cidr) return [];
    if (p.status?.value === 'container') {
      plan.containers += 1;
      return [];
    }
    const site = siteOfScope(p.scope_type, p.scope_id);
    const tenant = tenantOf(p.tenant, site);
    if (tenant === null) {
      unassigned(cidr);
      return [];
    }
    if (!clients.has(tenant)) {
      plan.notMapped += 1;
      return [];
    }
    return [{ p, cidr, site, tenant }];
  });

  // How many of a client's prefixes share a VLAN: their names need telling apart.
  const vlanUse = new Map<string, number>();
  const shareKey = (tenant: string, vlan: number) => `${clients.get(tenant)}:${vlan}`;
  for (const { p, tenant } of importing) {
    if (p.vlan) vlanUse.set(shareKey(tenant, p.vlan.id), (vlanUse.get(shareKey(tenant, p.vlan.id)) ?? 0) + 1);
  }

  for (const { p, cidr, site, tenant } of importing) {
    const vlanName = nameOf(p.vlan);
    const vrf = nameOf(p.vrf);
    const role = nameOf(p.role);
    const description = text(p.description);
    const bare = vrf ? `${cidr} (${vrf})` : cidr;
    const vid = p.vlan?.vid;
    const siteName = site === undefined ? undefined : nameOf(sites.get(site));
    const status = text(p.status?.label) ?? text(p.status?.value);
    plan.networks.push({
      kind: 'prefix',
      externalId: String(p.id),
      vlanExternalId: p.vlan ? String(p.vlan.id) : null,
      vrfId: p.vrf?.id ?? null,
      nbTenantId: tenant,
      nbSiteId: site === undefined ? null : String(site),
      name: vlanName
        ? (vlanUse.get(shareKey(tenant, p.vlan!.id)) ?? 0) > 1 ? `${vlanName} ${cidr}` : vlanName
        : description && description.length <= 80 ? description : bare,
      values: {
        cidr,
        kind: vid ? 'vlan' : 'subnet',
        ...(vid ? { vlan_id: vid } : {}),
        ...(role ? { purpose: role } : {}),
      },
      profile: {
        kind: 'prefix', id: String(p.id), prefix: cidr,
        ...(status ? { status } : {}),
        ...(role ? { role } : {}),
        ...(vrf ? { vrf } : {}),
        ...(p.vlan ? { vlan: [vlanName, vid ? `(${vid})` : null].filter(Boolean).join(' ') } : {}),
        ...(siteName ? { site: siteName } : {}),
        ...(description ? { description } : {}),
      },
    });
  }

  for (const v of read.vlans) {
    const label = `VLAN ${v.vid ?? '?'}${text(v.name) ? ` ${text(v.name)}` : ''}`;
    const site = siteOfVlan(v);
    const tenant = tenantOf(v.tenant, site);
    if (tenant === null) {
      // On a prefix that imports, it is documented there already.
      if (!importing.some(({ p }) => p.vlan?.id === v.id)) unassigned(label);
      continue;
    }
    if (!clients.has(tenant)) {
      plan.notMapped += 1;
      continue;
    }
    if (vlanUse.has(shareKey(tenant, v.id)) || !v.vid) continue;
    const role = nameOf(v.role);
    const siteName = site === undefined ? undefined : nameOf(sites.get(site));
    const description = text(v.description);
    const status = text(v.status?.label) ?? text(v.status?.value);
    plan.networks.push({
      kind: 'vlan',
      externalId: String(v.id),
      vlanExternalId: null,
      vrfId: null,
      nbTenantId: tenant,
      nbSiteId: site === undefined ? null : String(site),
      name: text(v.name) ?? `VLAN ${v.vid}`,
      values: { vlan_id: v.vid, kind: 'vlan', ...(role ? { purpose: role } : {}) },
      profile: {
        kind: 'vlan', id: String(v.id), vlan: [text(v.name), `(${v.vid})`].filter(Boolean).join(' '),
        ...(status ? { status } : {}),
        ...(role ? { role } : {}),
        ...(siteName ? { site: siteName } : {}),
        ...(description ? { description } : {}),
      },
    });
  }

  return plan;
}
