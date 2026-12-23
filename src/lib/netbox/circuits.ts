/**
 * What NetBox's circuits, and the addresses in a prefix, are in Helm (1640).
 * Pure, like networks.ts, and whose a circuit is follows the same rule.
 *
 * SPEEDS are the client's end of the circuit: the termination at one of their
 * sites. NetBox keeps them in kbps; port speed is downstream, and upstream only
 * when it differs. The committed rate is shown and not used as either.
 *
 * NetBox's termination date is when the line is to be disconnected, which is
 * not when a contract ends, so it is shown and never written as one.
 */
import type { NetBoxAddress, NetBoxCircuit, NetBoxLocation, NetBoxRange, NetBoxSite, NetBoxTermination } from './client';
import { EXAMPLES, nameOf, placer, text, type NetBoxProfile, type Unassigned } from './networks';

export interface MappedCircuit {
  externalId: string;
  nbTenantId: string;
  nbSiteId: string | null;
  provider: { id: string; name: string } | null;
  /** False for one planned or decommissioned: kept current if linked, never made. */
  create: boolean;
  name: string;
  values: {
    circuit_id?: string;
    service_type?: string;
    account_number?: string;
    download_mbps?: number;
    upload_mbps?: number;
  };
  profile: NetBoxProfile;
}

export interface CircuitPlan { circuits: MappedCircuit[]; unassigned: Unassigned; notMapped: number }

/** Whole Mbps, or nothing for a line slower than one. */
const mbps = (kbps: number | null | undefined) =>
  (typeof kbps === 'number' && kbps >= 1000 ? Math.round(kbps / 1000) : undefined);

const NOT_IN_SERVICE = new Set(['planned', 'decommissioned']);

export function planCircuits(
  read: { sites: readonly NetBoxSite[]; locations: readonly NetBoxLocation[]; circuits: readonly NetBoxCircuit[] },
  clients: ReadonlyMap<string, string>,
): CircuitPlan {
  const { sites, siteOfScope, tenantOf } = placer(read);
  const plan: CircuitPlan = { circuits: [], unassigned: { count: 0, examples: [] }, notMapped: 0 };

  for (const c of read.circuits) {
    const cid = text(c.cid);
    if (!cid) continue;
    const provider = c.provider && nameOf(c.provider) ? { id: String(c.provider.id), name: nameOf(c.provider)! } : null;
    const name = provider ? `${provider.name} ${cid}` : cid;

    const ends = [c.termination_a, c.termination_z]
      .filter((t): t is NetBoxTermination => !!t)
      .map((t) => ({ t, site: siteOfScope(t.termination_type, t.termination_id) }));
    const atSite = ends.filter((e) => e.site !== undefined);
    // Between two sites, the one that is the circuit's own tenant's.
    const end = atSite.find((e) => c.tenant && sites.get(e.site!)?.tenant?.id === c.tenant.id) ?? atSite[0] ?? ends[0];

    const tenant = tenantOf(c.tenant, end?.site);
    if (tenant === null) {
      plan.unassigned.count += 1;
      if (plan.unassigned.examples.length < EXAMPLES) plan.unassigned.examples.push(`Circuit ${name}`);
      continue;
    }
    if (!clients.has(tenant)) {
      plan.notMapped += 1;
      continue;
    }

    const type = nameOf(c.type);
    const account = text(c.provider_account?.account);
    const down = mbps(end?.t.port_speed);
    const up = mbps(end?.t.upstream_speed ?? end?.t.port_speed);
    const committed = mbps(c.commit_rate);
    const status = text(c.status?.label) ?? text(c.status?.value);
    const siteName = end?.site === undefined ? undefined : nameOf(sites.get(end.site));
    const crossConnect = text(end?.t.xconnect_id);
    const installed = text(c.install_date);
    const terminates = text(c.termination_date);
    const description = text(c.description);
    plan.circuits.push({
      externalId: String(c.id),
      nbTenantId: tenant,
      nbSiteId: end?.site === undefined ? null : String(end.site),
      provider,
      create: !NOT_IN_SERVICE.has(c.status?.value ?? ''),
      name,
      values: {
        circuit_id: cid,
        ...(type ? { service_type: type } : {}),
        ...(account ? { account_number: account } : {}),
        ...(down ? { download_mbps: down } : {}),
        ...(up ? { upload_mbps: up } : {}),
      },
      profile: {
        kind: 'circuit', id: String(c.id), circuitId: cid,
        ...(status ? { status } : {}),
        ...(provider ? { provider: provider.name } : {}),
        ...(account ? { account } : {}),
        ...(type ? { circuitType: type } : {}),
        ...(committed ? { committed: `${committed} Mbps` } : {}),
        ...(siteName ? { site: siteName } : {}),
        ...(crossConnect ? { crossConnect } : {}),
        ...(installed ? { installed } : {}),
        ...(terminates ? { terminates } : {}),
        ...(description ? { description } : {}),
      },
    });
  }
  return plan;
}

/** One row of helm.record_netbox_addresses(). */
export interface AddressRecord {
  kind: 'address' | 'range';
  id: string;
  first: string;
  last: string | null;
  status: string | null;
  role: string | null;
  dnsName: string | null;
  assignedTo: string | null;
  description: string | null;
  otherTenant: string | null;
}

const bare = (address: string | undefined) => text(address)?.split('/')[0] ?? '';

/**
 * An address or range as it is listed on a network of `organizationId`. One
 * that belongs to a tenant which is not that client's says whose it is.
 */
export function addressRecord(
  item: { kind: 'address'; row: NetBoxAddress } | { kind: 'range'; row: NetBoxRange },
  organizationId: string,
  clients: ReadonlyMap<string, string>,
): AddressRecord {
  const { row } = item;
  const other = row.tenant && clients.get(String(row.tenant.id)) !== organizationId
    ? nameOf(row.tenant) ?? `Tenant ${row.tenant.id}` : null;
  const common = {
    id: String(row.id),
    status: text(row.status?.label) ?? text(row.status?.value) ?? null,
    description: text(row.description) ?? null,
    otherTenant: other,
  };
  if (item.kind === 'range') {
    return {
      ...common, kind: 'range', first: bare(item.row.start_address), last: bare(item.row.end_address),
      role: nameOf(item.row.role) ?? null, dnsName: null, assignedTo: null,
    };
  }
  const on = item.row.assigned_object;
  const host = nameOf(on?.device) ?? nameOf(on?.virtual_machine);
  return {
    ...common, kind: 'address', first: bare(item.row.address), last: null,
    role: text(item.row.role?.label) ?? text(item.row.role?.value) ?? null,
    dnsName: text(item.row.dns_name) ?? null,
    assignedTo: [host, nameOf(on)].filter(Boolean).join(' · ') || null,
  };
}
