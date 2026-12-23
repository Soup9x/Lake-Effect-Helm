/**
 * NetBox sync (1630, 1640), through the real routes, the real worker and a stub
 * NetBox serving a self-signed certificate over real TLS.
 *
 *   AUTHORITY     integration:network:manage, and nothing less.
 *   NOTHING BAD   a token, address, version or permission that does not work
 *                 is not saved.
 *   CONTAINMENT   the address and pin only change with the token.
 *   IMPORT        only tenants a person mapped, to that client, at the location
 *                 a person chose.
 *   PRESERVATION  a field somebody edited stays as they left it.
 *   ADOPTION      a network already documented is linked, not doubled.
 *   GONE          marked, never removed, and only after a complete read.
 */
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { useSessionResolver, type SessionUser } from '../../src/lib/auth/session';
import { resetServices, setKekProvider } from '../../src/lib/services';
import {
  IDS, buildHarness, connectPools, disconnectPools, resetDatabase, superuserSql, type Harness,
} from './harness';
import { DELETE as disconnect, GET as getNetBox, PUT as putNetBox } from '../../src/app/api/integrations/netbox/route';
import { PUT as putTenants } from '../../src/app/api/integrations/netbox/tenants/route';
import { PUT as putSites } from '../../src/app/api/integrations/netbox/sites/route';
import { POST as syncNow } from '../../src/app/api/integrations/netbox/sync/route';
import { POST as postCertificate } from '../../src/app/api/integrations/netbox/certificate/route';
import { withTenant } from '../../src/lib/db/client';
import { netBoxSyncJob } from '../../src/workers/netbox-sync';
import { readNetBoxAddresses, type NetBoxAddressList, type NetBoxSettings } from '../../src/lib/netbox/queries';
import type { JobContext, JobLogger } from '../../src/workers/runtime';
import { FakeNetBox } from '../support/fake-netbox';

let h: Harness;
let nb: FakeNetBox;
let other: FakeNetBox;
let currentUser: SessionUser | null = null;
const as = (id: string, email: string) => { currentUser = { id, email }; };
const asAdmin = () => as(IDS.admin1, 'admin@northwind.test');

const TOKEN = 'nbt_4F9DAouzURLb.zjebxBPzICiPbWz0Wtx0fTL7bCKXKGTYhNzkgC2S';
const ACME = { id: 1, name: 'NB Acme' };
const GLOBEX = { id: 2, name: 'NB Globex' };
const PREFIXES = '/api/ipam/prefixes/';
const VLANS = '/api/ipam/vlans/';
const ADDRESSES = '/api/ipam/ip-addresses/';
const RANGES = '/api/ipam/ip-ranges/';
const CIRCUITS = '/api/circuits/circuits/';
const PROVIDERS = '/api/circuits/providers/';

const req = (method: string, path: string, payload?: unknown) =>
  new NextRequest(new Request(`https://helm.test${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  }));
const json = async <T = Record<string, unknown>>(response: Response) => (await response.json()) as T;

const body = (over: Record<string, unknown> = {}) => ({
  baseUrl: nb.url, apiToken: TOKEN, tlsSha256: nb.sha256, syncEnabled: true, intervalMinutes: 60, ...over,
});
const save = (over: Record<string, unknown> = {}) => putNetBox(req('PUT', '/api/integrations/netbox', body(over)));

function stock() {
  nb.lists.set('/api/tenancy/tenants/', [
    { ...ACME, group: { id: 9, name: 'Clients' }, prefix_count: 2 }, { ...GLOBEX, group: null, prefix_count: 1 },
  ]);
  nb.lists.set('/api/dcim/sites/', [
    { id: 10, name: 'NB Head office', tenant: ACME, physical_address: '1 Main St\nBuffalo' },
    { id: 12, name: 'NB Globex site', tenant: GLOBEX, physical_address: '' },
  ]);
  nb.lists.set(PREFIXES, [
    { id: 1, prefix: '172.30.10.0/24', tenant: ACME, status: { value: 'active', label: 'Active' },
      vlan: { id: 7, vid: 310, name: 'NB Servers' }, role: { id: 1, name: 'Servers' },
      scope_type: 'dcim.site', scope_id: 10, description: 'Server LAN' },
    { id: 2, prefix: '172.30.0.0/16', tenant: ACME, status: { value: 'container', label: 'Container' } },
    { id: 3, prefix: '172.31.0.0/24', tenant: GLOBEX, status: { value: 'active', label: 'Active' } },
    { id: 4, prefix: '172.29.0.0/24', tenant: null, status: { value: 'active', label: 'Active' } },
  ]);
  nb.lists.set(VLANS, [
    { id: 7, vid: 310, name: 'NB Servers', tenant: ACME },
    { id: 8, vid: 320, name: 'NB Guest', tenant: ACME, status: { value: 'active', label: 'Active' } },
  ]);
}

async function runSync(): Promise<Record<string, number>> {
  const log: JobLogger = { debug() {}, info() {}, warn() {}, error() {}, child: () => log };
  const ctx: JobContext = { log, stopping: () => false };
  await su((sql) => sql`UPDATE integration_connection SET last_sync_at = NULL WHERE provider = 'netbox'`);
  return (await netBoxSyncJob().run(ctx)).counts ?? {};
}

async function su<T>(fn: (sql: ReturnType<typeof superuserSql>) => Promise<T>): Promise<T> {
  const sql = superuserSql();
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const mapTenant = (tenantId: string, organizationId: string | null) =>
  putTenants(req('PUT', '/x', { mappings: [{ tenantId, organizationId }] }));
const mapSite = (siteId: string, locationId: string | null) =>
  putSites(req('PUT', '/x', { mappings: [{ siteId, locationId }] }));
const settings = async () => json<NetBoxSettings>(await getNetBox(req('GET', '/x')));

/** Connected, with Acme's tenant importing to Acme. */
async function connect() {
  stock();
  asAdmin();
  expect((await save()).status).toBe(200);
  expect((await mapTenant('1', IDS.orgAcme)).status).toBe(200);
}

interface Net {
  id: string; name: string; organization_id: string; site: string | null; cidr: string | null; vlan_id: number | null;
  kind: string; purpose: string | null; external_type: string; external_id: string; profile: Record<string, unknown>;
}
const networks = () => su((sql) => sql<Net[]>`
  SELECT n.id, n.name, n.organization_id, s.name AS site, w.cidr::text AS cidr, w.vlan_id, w.kind::text AS kind,
         w.purpose, ei.external_type, ei.external_id, ei.profile
  FROM external_identity ei JOIN asset_node n ON n.id = ei.node_id JOIN network w ON w.id = n.id
  LEFT JOIN site s ON s.id = n.site_id
  WHERE ei.external_type LIKE 'netbox\\_%' ORDER BY ei.external_type, ei.external_id`);

const ACTIVE = { value: 'active', label: 'Active' };
function stockAddresses() {
  nb.lists.set(ADDRESSES, [
    { id: 1, address: '172.30.10.5/24', tenant: ACME, status: ACTIVE, dns_name: 'srv1.nb.test', description: 'File server',
      assigned_object: { id: 1, name: 'eth0', device: { id: 1, name: 'srv1' } } },
    { id: 2, address: '172.30.10.6/24', tenant: GLOBEX, status: { value: 'reserved', label: 'Reserved' } },
    // Another VRF, and another network.
    { id: 3, address: '172.30.10.7/24', vrf: { id: 9, name: 'lab' }, status: ACTIVE },
    { id: 4, address: '172.31.0.9/24', status: ACTIVE },
  ]);
  nb.lists.set(RANGES, [{ id: 1, start_address: '172.30.10.100/24', end_address: '172.30.10.199/24', status: ACTIVE, role: { id: 1, name: 'DHCP' } }]);
}
const circuit = (over: Record<string, unknown> = {}) => ({
  id: 1, cid: 'NB-100', provider: { id: 5, name: 'NB Fiber Co' }, provider_account: { id: 1, name: 'Main', account: 'A-77' },
  type: { id: 1, name: 'Internet' }, status: ACTIVE, tenant: ACME, install_date: '2025-02-01', termination_date: null,
  commit_rate: 500000, description: '', termination_z: null,
  termination_a: { id: 1, termination_type: 'dcim.site', termination_id: 10, port_speed: 1000000, upstream_speed: 50000 }, ...over,
});
function stockCircuits(...circuits: ReturnType<typeof circuit>[]) {
  nb.lists.set(PROVIDERS, [{ id: 5, name: 'NB Fiber Co', description: 'Call the NOC' }]);
  nb.lists.set(CIRCUITS, circuits.length > 0 ? circuits : [circuit()]);
}

const addressesOf = (nbPrefixId: string) => su(async (sql) => {
  const [i] = await sql<{ id: string; prefix: string }[]>`
    SELECT id, profile ->> 'prefix' AS prefix FROM external_identity WHERE external_type = 'netbox_prefix' AND external_id = ${nbPrefixId}`;
  return readNetBoxAddresses(sql as never, i!.id, i!.prefix) as Promise<NetBoxAddressList>;
});

interface Line {
  id: string; name: string; organization_id: string; site: string | null; circuit_id: string; service_type: string | null;
  account_number: string | null; download_mbps: number | null; upload_mbps: number | null; support_phone: string | null;
  vendor: string | null; vendor_org: string | null; profile: Record<string, unknown>;
}
const circuits = () => su((sql) => sql<Line[]>`
  SELECT n.id, n.name, n.organization_id, s.name AS site, i.circuit_id, i.service_type, i.account_number,
         i.download_mbps, i.upload_mbps, i.support_phone, v.name AS vendor, v.organization_id AS vendor_org, ei.profile
  FROM external_identity ei JOIN asset_node n ON n.id = ei.node_id JOIN isp_circuit i ON i.id = n.id
  LEFT JOIN site s ON s.id = n.site_id LEFT JOIN asset_node v ON v.id = i.vendor_id
  WHERE ei.external_type = 'netbox_circuit' ORDER BY ei.external_id`);

async function handMade(name: string, cidr: string | null, vlanId: number | null = null): Promise<string> {
  return su(async (sql) => {
    const [n] = await sql<{ id: string }[]>`
      INSERT INTO asset_node (tenant_id, organization_id, node_type, name, status)
      VALUES (${IDS.tenant1}, ${IDS.orgAcme}, 'network', ${name}, 'active') RETURNING id`;
    await sql`INSERT INTO network (id, tenant_id, node_type, kind, cidr, vlan_id)
              VALUES (${n!.id}, ${IDS.tenant1}, 'network', 'subnet', ${cidr}, ${vlanId})`;
    return n!.id;
  });
}

beforeAll(async () => {
  resetDatabase();
  connectPools();
  h = buildHarness();
  resetServices();
  setKekProvider(h.kek);
  useSessionResolver(async () => currentUser);
  await h.keys.provision(IDS.tenant1, IDS.admin1, { reason: 'netbox tests' });
  nb = await FakeNetBox.start(`Bearer ${TOKEN}`);
  other = await FakeNetBox.start(`Bearer ${TOKEN}`);
}, 180_000);

afterEach(async () => {
  currentUser = null;
  nb.reset();
  other.reset();
  await su(async (sql) => {
    await sql`DELETE FROM asset_node WHERE id IN (SELECT node_id FROM external_identity WHERE external_type LIKE 'netbox\\_%')`;
    await sql`DELETE FROM asset_node WHERE name LIKE 'Hand %'`;
    await sql`DELETE FROM integration_connection WHERE provider = 'netbox'`;
    await sql`DELETE FROM site WHERE name LIKE 'NB %' OR name LIKE 'Hand %'`;
    await sql`DELETE FROM organization WHERE name LIKE 'NB %'`;
  });
});

afterAll(async () => {
  nb?.stop();
  other?.stop();
  useSessionResolver(null as never);
  await disconnectPools();
});

describe('connecting', () => {
  it('needs integration:network:manage', async () => {
    stock();
    as(IDS.tech1, 'tech@northwind.test');
    expect((await save()).status).toBe(403);
    expect((await postCertificate(req('POST', '/x', { baseUrl: nb.url }))).status).toBe(403);
    expect(nb.requests).toHaveLength(0);
  });

  it('tries the token, lists tenants and sites, and never returns the token', async () => {
    stock();
    asAdmin();
    const response = await save();
    expect(response.status).toBe(200);
    const raw = await response.text();
    expect(raw).not.toContain('zjebxBPz');
    const saved = JSON.parse(raw) as NetBoxSettings & { tested: unknown };
    expect(saved.tested).toEqual({ version: '4.7.8', tenants: 2, sites: 2, notReadable: [] });
    expect(saved.tenants.map((t) => [t.name, t.groupName, t.organizationId, t.excludedAt]))
      .toEqual([['NB Acme', 'Clients', null, null], ['NB Globex', null, null, null]]);
    // No tenant is mapped, so there is no client to offer locations of.
    expect(saved.sites).toEqual([]);
    expect(nb.requests.every((r) => r.method === 'GET')).toBe(true);
  });

  it.each([
    ['a bad token', () => {}, { apiToken: 'nbt_wrongwrongwr.wrongwrongwrongwrong' }, /refused the API token: .*Invalid v2 token/],
    ['an old NetBox', () => { nb.version = '4.1.11'; }, {}, /NetBox 4\.1\.11; Helm reads 4\.2/],
    ['a missing permission', () => { nb.refuse.add(PREFIXES); }, {}, /may not read \/api\/ipam\/prefixes\//],
    ['an untrusted certificate', () => {}, { tlsSha256: null }, /certificate is not trusted/],
    ['another certificate', () => {}, { tlsSha256: 'a'.repeat(64) }, /does not match/],
  ])('saves nothing with %s', async (_name, prepare, over, message) => {
    stock();
    prepare();
    asAdmin();
    const response = await save(over);
    expect(response.status).toBe(400);
    expect(JSON.stringify(await json(response))).toMatch(message);
    expect((await settings()).connection).toBeNull();
  });

  it('asks for the token again when the address or certificate changes, in the route and in the database', async () => {
    await connect();
    const moved = await save({ apiToken: undefined, baseUrl: other.url, tlsSha256: other.sha256 });
    expect(moved.status).toBe(400);
    expect(other.authorizations).toHaveLength(0);
    await expect(su((sql) => sql`UPDATE integration_connection SET base_url = ${other.url} WHERE provider = 'netbox'`))
      .rejects.toThrow(/changes only with its token/);
    // The interval alone needs no token, and nothing is sent.
    nb.requests.length = 0;
    expect((await save({ apiToken: undefined, intervalMinutes: 120 })).status).toBe(200);
    expect(nb.requests).toHaveLength(0);
  });
});

describe('importing', () => {
  it('imports only a mapped tenant, to its client, and names what has no tenant', async () => {
    await connect();
    expect(await runSync()).toMatchObject({ created: 2, failed: 0 });
    const rows = await networks();
    expect(rows).toMatchObject([
      { name: 'NB Servers', cidr: '172.30.10.0/24', vlan_id: 310, kind: 'vlan', purpose: 'Servers', site: null,
        external_type: 'netbox_prefix', organization_id: IDS.orgAcme },
      { name: 'NB Guest', cidr: null, vlan_id: 320, kind: 'vlan', external_type: 'netbox_vlan' },
    ]);
    expect(rows[0]!.profile).toMatchObject({ status: 'Active', site: 'NB Head office', description: 'Server LAN' });
    const after = await settings();
    expect(after.unassigned).toEqual({ count: 1, examples: ['172.29.0.0/24'] });
    expect(after.runs[0]).toMatchObject({ status: 'success', seen: 6, created: 2, skipped: 3 });
    expect(await runSync()).toMatchObject({ created: 0, updated: 0, unchanged: 2 });
  });

  it('puts networks at a location once a person says which it is', async () => {
    await connect();
    await runSync();
    const [site] = (await settings()).sites;
    expect(site).toMatchObject({ id: '10', name: 'NB Head office', address: '1 Main St, Buffalo', siteId: null });
    expect((await mapSite('10', 'new')).status).toBe(200);
    await runSync();
    expect((await networks())[0]!.site).toBe('NB Head office');

    // The location follows NetBox until somebody renames it here.
    nb.lists.get('/api/dcim/sites/')![0]!.name = 'NB Main office';
    await runSync();
    expect((await networks())[0]!.site).toBe('NB Main office');
    await su((sql) => sql`UPDATE site SET name = 'Hand named' WHERE name = 'NB Main office'`);
    nb.lists.get('/api/dcim/sites/')![0]!.name = 'NB Third name';
    await runSync();
    expect((await networks())[0]!.site).toBe('Hand named');
  });

  it('refuses a location of another client, and forgets the match when the tenant moves', async () => {
    await connect();
    const [foreign] = await su((sql) => sql<{ id: string }[]>`
      INSERT INTO site (tenant_id, organization_id, name) VALUES (${IDS.tenant1}, ${IDS.orgGlobex}, 'NB Foreign') RETURNING id`);
    expect((await mapSite('10', foreign!.id)).status).toBe(400);
    await mapSite('10', 'new');
    await runSync();
    await mapTenant('1', IDS.orgGlobex);
    expect((await settings()).sites[0]).toMatchObject({ siteId: null, excludedAt: null, organizationId: IDS.orgGlobex });
    // Globex gets its own; Acme's stay as Acme's documentation.
    expect(await runSync()).toMatchObject({ created: 2 });
    expect((await networks()).every((n) => n.organization_id === IDS.orgGlobex && n.site === null)).toBe(true);
    const [acme] = await su((sql) => sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM asset_node WHERE organization_id = ${IDS.orgAcme} AND name IN ('NB Servers', 'NB Guest')`);
    expect(acme!.n).toBe(2);
    await su((sql) => sql`DELETE FROM asset_node WHERE name IN ('NB Servers', 'NB Guest')`);
  });

  it('makes a client named like the tenant, and remembers "Don\'t import"', async () => {
    await connect();
    expect((await mapTenant('2', 'new')).status).toBe(200);
    expect((await mapTenant('1', null)).status).toBe(200);
    const after = await settings();
    expect(after.tenants.find((t) => t.id === '2')!.organizationName).toBe('NB Globex');
    expect(after.tenants.find((t) => t.id === '1')).toMatchObject({ organizationId: null, excludedAt: expect.any(String) });
    await runSync();
    expect((await networks()).map((n) => n.cidr)).toEqual(['172.31.0.0/24']);
  });

  it('reads every page, however small NetBox makes them, and only from the saved address', async () => {
    await connect();
    nb.maxPageSize = 2;
    await runSync();
    expect((await settings()).runs[0]).toMatchObject({ status: 'success', seen: 6 });
  });

  it('runs from Sync now, and says why when NetBox refuses', async () => {
    await connect();
    expect((await syncNow(req('POST', '/x'))).status).toBe(200);
    expect((await settings()).runs[0]).toMatchObject({ status: 'queued' });
    nb.refuse.add(VLANS);
    await runSync();
    const after = await settings();
    expect(after.runs[0]!.status).toBe('failed');
    expect(after.connection!.lastError).toMatch(/may not read \/api\/ipam\/vlans\/.*permission to view/);
  });
});

describe('what people wrote', () => {
  it('stays, field by field, while the rest follows NetBox', async () => {
    await connect();
    await runSync();
    const [server] = await networks();
    await su((sql) => sql`UPDATE network SET purpose = 'Mine' WHERE id = ${server!.id}`);
    const prefix = nb.lists.get(PREFIXES)![0]!;
    prefix.role = { id: 2, name: 'Storage' };
    prefix.prefix = '172.30.11.0/24';
    expect(await runSync()).toMatchObject({ updated: 1 });
    expect((await networks())[0]).toMatchObject({ purpose: 'Mine', cidr: '172.30.11.0/24' });
  });

  it('keeps the subnet when a typed gateway would fall outside the new one', async () => {
    await connect();
    await runSync();
    const [server] = await networks();
    await su((sql) => sql`UPDATE network SET gateway = '172.30.10.1' WHERE id = ${server!.id}`);
    nb.lists.get(PREFIXES)![0]!.prefix = '172.30.99.0/24';
    expect(await runSync()).toMatchObject({ failed: 0 });
    const [after] = await networks();
    expect(after!.cidr).toBe('172.30.10.0/24');
    expect(after!.profile.prefix).toBe('172.30.99.0/24');
  });

  it('is linked, not doubled, by subnet or by the number of a VLAN without one', async () => {
    await connect();
    const lan = await handMade('Hand LAN', '172.30.10.0/24');
    const guest = await handMade('Hand guest', null, 320);
    expect(await runSync()).toMatchObject({ created: 0 });
    const rows = await networks();
    expect(rows.map((n) => [n.id, n.name])).toEqual([[lan, 'Hand LAN'], [guest, 'Hand guest']]);
    // What was empty is filled in; the kind somebody chose is not changed.
    expect(rows[0]).toMatchObject({ vlan_id: 310, kind: 'subnet' });
  });

  it('gives a VLAN\'s own entry to the first prefix put on it', async () => {
    await connect();
    await runSync();
    const guest = (await networks()).find((n) => n.name === 'NB Guest')!;
    nb.lists.get(PREFIXES)!.push({ id: 5, prefix: '172.30.20.0/24', tenant: ACME, vlan: { id: 8, vid: 320, name: 'NB Guest' } });
    expect(await runSync()).toMatchObject({ created: 0, updated: 1 });
    const after = await networks();
    expect(after).toHaveLength(2);
    expect(after.find((n) => n.external_id === '5')).toMatchObject({ id: guest.id, cidr: '172.30.20.0/24' });
  });
});

describe('addresses', () => {
  it('are listed on their network, with how full it is', async () => {
    await connect();
    stockAddresses();
    await runSync();
    const list = await addressesOf('1');
    expect(list.rows).toEqual([
      { id: '1', first: '172.30.10.5', last: null, status: 'Active', role: null, dnsName: 'srv1.nb.test',
        assignedTo: 'srv1 · eth0', description: 'File server', otherTenant: null },
      { id: '2', first: '172.30.10.6', last: null, status: 'Reserved', role: null, dnsName: null,
        assignedTo: null, description: null, otherTenant: 'NB Globex' },
      { id: '1', first: '172.30.10.100', last: '172.30.10.199', status: 'Active', role: 'DHCP', dnsName: null,
        assignedTo: null, description: null, otherTenant: null },
    ]);
    expect(list.usage).toEqual({ usable: 254, used: 2, inRanges: 100, free: 152 });
  });

  it('follow NetBox, and stay when it may not be asked', async () => {
    await connect();
    stockAddresses();
    await runSync();
    nb.lists.get(ADDRESSES)!.shift();
    nb.lists.get(ADDRESSES)![0]!.description = 'Printer';
    await runSync();
    expect((await addressesOf('1')).rows.map((r) => [r.first, r.description])).toEqual([['172.30.10.6', 'Printer'], ['172.30.10.100', null]]);

    nb.lists.set(ADDRESSES, []);
    nb.refuse.add(RANGES);
    await runSync();
    expect((await addressesOf('1')).rows).toHaveLength(2);
    expect((await settings()).runs[0]).toMatchObject({ status: 'partial', error: expect.stringMatching(/may not read IP ranges, so/) });
  });

  it('are the MSP\'s own people\'s to read, and go with the link', async () => {
    await connect();
    stockAddresses();
    await runSync();
    const seen = (user: string) => withTenant({ tenantId: IDS.tenant1, actorId: user, actorType: 'user' },
      async (tx) => (await tx`SELECT 1 FROM netbox_address`).length);
    expect(await seen(IDS.admin1)).toBe(3);
    expect(await seen(IDS.acmeAdmin)).toBe(0);
    const ids = (await networks()).map((n) => n.id);
    asAdmin();
    await disconnect(req('DELETE', '/x'));
    expect(await seen(IDS.admin1)).toBe(0);
    await su((sql) => sql`DELETE FROM asset_node WHERE id = ANY(${ids})`);
  });
});

describe('circuits', () => {
  it('become the client\'s ISP circuit, at their location, with the provider as their vendor', async () => {
    await connect();
    stockCircuits();
    await mapSite('10', 'new');
    expect(await runSync()).toMatchObject({ created: 4, failed: 0 });
    expect(await circuits()).toMatchObject([{
      name: 'NB Fiber Co NB-100', organization_id: IDS.orgAcme, site: 'NB Head office', circuit_id: 'NB-100',
      service_type: 'Internet', account_number: 'A-77', download_mbps: 1000, upload_mbps: 50, support_phone: null,
      vendor: 'NB Fiber Co', vendor_org: IDS.orgAcme,
      profile: { status: 'Active', committed: '500 Mbps', installed: '2025-02-01' },
    }]);
    expect((await settings()).connection).toMatchObject({ networkCount: 2, circuitCount: 1 });
    expect(await runSync()).toMatchObject({ created: 0, updated: 0, unchanged: 4 });
  });

  it('give each client a vendor of its own', async () => {
    await connect();
    await mapTenant('2', IDS.orgGlobex);
    stockCircuits(circuit(), circuit({ id: 2, cid: 'NB-200', tenant: GLOBEX, termination_a: null }));
    await runSync();
    expect((await circuits()).map((c) => [c.organization_id, c.vendor, c.vendor_org]))
      .toEqual([[IDS.orgAcme, 'NB Fiber Co', IDS.orgAcme], [IDS.orgGlobex, 'NB Fiber Co', IDS.orgGlobex]]);
  });

  it('link what is already documented, and leave what people wrote', async () => {
    await connect();
    stockCircuits();
    const [vendor, line] = await su(async (sql) => {
      const add = async (type: string, name: string) => (await sql<{ id: string }[]>`
        INSERT INTO asset_node (tenant_id, organization_id, node_type, name, status)
        VALUES (${IDS.tenant1}, ${IDS.orgAcme}, ${type}::node_type, ${name}, 'active') RETURNING id`)[0]!.id;
      const v = await add('vendor', 'nb fiber co');
      await sql`INSERT INTO vendor (id, tenant_id) VALUES (${v}, ${IDS.tenant1})`;
      const c = await add('isp_circuit', 'Hand fiber');
      await sql`INSERT INTO isp_circuit (id, tenant_id, circuit_id, download_mbps, support_phone)
                VALUES (${c}, ${IDS.tenant1}, 'nb-100', 940, '555-0100')`;
      return [v, c];
    });
    expect(await runSync()).toMatchObject({ created: 2 });
    expect(await circuits()).toMatchObject([{
      id: line, name: 'Hand fiber', circuit_id: 'nb-100', download_mbps: 940, upload_mbps: 50, support_phone: '555-0100', vendor: 'nb fiber co',
    }]);
    const [linked] = await su((sql) => sql<{ node_id: string }[]>`SELECT node_id FROM external_identity WHERE external_type = 'netbox_provider'`);
    expect(linked!.node_id).toBe(vendor);
  });

  it('are not made before or after they are in service, and a linked one is marked when gone', async () => {
    await connect();
    stockCircuits(circuit(), circuit({ id: 2, cid: 'NB-200', status: { value: 'planned', label: 'Planned' } }));
    await runSync();
    expect((await circuits()).map((c) => c.circuit_id)).toEqual(['NB-100']);

    nb.lists.set(CIRCUITS, [circuit({ status: { value: 'decommissioned', label: 'Decommissioned' } })]);
    await runSync();
    expect((await circuits())[0]!.profile).toMatchObject({ status: 'Decommissioned' });

    nb.lists.set(CIRCUITS, []);
    nb.lists.set(PROVIDERS, []);
    await runSync();
    expect((await circuits())[0]!.profile.missingSince).toEqual(expect.any(String));
    expect((await settings()).connection!.missingCount).toBe(2);
  });

  it('do not stop the networks when the token may not read them', async () => {
    stock();
    for (const path of [ADDRESSES, RANGES, CIRCUITS, PROVIDERS]) nb.refuse.add(path);
    asAdmin();
    const saved = await json<{ tested: { notReadable: string[] } }>(await save());
    expect(saved.tested.notReadable).toEqual(['IP addresses', 'IP ranges', 'circuits', 'providers']);
    await mapTenant('1', IDS.orgAcme);
    expect(await runSync()).toMatchObject({ created: 2, failed: 0 });
    const [run] = (await settings()).runs;
    expect(run).toMatchObject({ status: 'partial', error: expect.stringMatching(/IP addresses, IP ranges, circuits or providers/) });
  });
});

describe('gone from NetBox', () => {
  it('is marked and kept, and unmarked when it comes back', async () => {
    await connect();
    await runSync();
    const [gone] = nb.lists.get(PREFIXES)!.splice(0, 1);
    nb.lists.set(VLANS, nb.lists.get(VLANS)!.filter((v) => v.id !== 7));
    await runSync();
    expect((await networks())[0]!.profile.missingSince).toEqual(expect.any(String));
    expect((await settings()).connection).toMatchObject({ networkCount: 2, missingCount: 1 });
    nb.lists.get(PREFIXES)!.push(gone!);
    await runSync();
    expect((await networks())[0]!.profile.missingSince).toBeUndefined();
  });

  it('is not decided from a list that changed while it was read', async () => {
    await connect();
    await runSync();
    nb.maxPageSize = 2;
    let dropped = false;
    nb.onList = (path) => {
      if (path !== PREFIXES || dropped) return;
      dropped = true;
      // Everything shifts up by one, so page two misses id 3.
      nb.lists.get(PREFIXES)!.splice(1, 1);
    };
    await runSync();
    expect((await settings()).connection!.missingCount).toBe(0);
  });
});

describe('disconnecting', () => {
  it('keeps the networks and forgets the links', async () => {
    await connect();
    await runSync();
    const ids = (await networks()).map((n) => n.id);
    expect((await disconnect(req('DELETE', '/x'))).status).toBe(200);
    expect(await networks()).toEqual([]);
    const [left] = await su((sql) => sql<{ n: number }[]>`SELECT count(*)::int AS n FROM asset_node WHERE id = ANY(${ids})`);
    expect(left!.n).toBe(2);
    await su((sql) => sql`DELETE FROM asset_node WHERE id = ANY(${ids})`);
    expect((await settings()).connection).toBeNull();
  });
});
