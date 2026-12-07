/**
 * The network sketch (1450), through the real route and RLS.
 *
 *   SUGGESTS    machines' SentinelOne profiles become ranges and public IPs.
 *   ACCEPTS     Add as network / Add to location / Use SentinelOne's write
 *               ordinary records.
 *   REMEMBERS   Not this one stays dismissed; Restore brings it back.
 *   DRAWS       Draft a diagram creates boxes and lines.
 *   SCOPED      a client-side user sees no sketch and cannot act.
 */
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { useSessionResolver, type SessionUser } from '../../src/lib/auth/session';
import { resetServices, setKekProvider } from '../../src/lib/services';
import {
  IDS, buildHarness, connectPools, disconnectPools, resetDatabase, superuserSql, type Harness,
} from './harness';
import { GET as getSketch, POST as postSketch } from '../../src/app/api/organizations/[organizationId]/network-sketch/route';
import type { Sketch } from '../../src/lib/network-sketch/infer';

let h: Harness;
let currentUser: SessionUser | null = null;
const asAdmin = () => { currentUser = { id: IDS.admin1, email: 'admin@northwind.test' }; };
const asAcmeViewer = () => { currentUser = { id: IDS.acmeViewer, email: 'viewer@acme.test' }; };

const url = `http://helm.test/api/organizations/${IDS.orgAcme}/network-sketch`;
const params = { params: Promise.resolve({ organizationId: IDS.orgAcme }) };
const read = async () => {
  const res = await getSketch(new NextRequest(url), params);
  return { status: res.status, body: (await res.json()) as { sketch: Sketch; sites: { id: string; name: string }[] } };
};
const act = async (json: unknown) => {
  const res = await postSketch(new NextRequest(url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(json),
  }), params);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

const SITE = '1c000000-0000-0000-0000-0000000000a1';

beforeAll(async () => {
  resetDatabase();
  connectPools();
  h = buildHarness();
  resetServices();
  setKekProvider(h.kek);
  useSessionResolver(async () => currentUser);
  await h.keys.provision(IDS.tenant1, IDS.admin1, { reason: 'test provisioning' });

  const sql = superuserSql();
  const [conn] = await sql<{ id: string }[]>`
    INSERT INTO integration_connection (tenant_id, provider, display_name, base_url)
    VALUES (${IDS.tenant1}, 'sentinelone', 'SentinelOne', 'https://usea1-msp.sentinelone.net')
    RETURNING id
  `;
  await sql`INSERT INTO site (id, tenant_id, organization_id, name) VALUES (${SITE}, ${IDS.tenant1}, ${IDS.orgAcme}, 'Acme Buffalo')`;
  const machines = [
    { name: 'ACME-PC-01', type: 'workstation', ip: '192.168.10.21', gw: '192.168.10.1' },
    { name: 'ACME-PC-02', type: 'workstation', ip: '192.168.10.22', gw: '192.168.10.1' },
    { name: 'ACME-DC01', type: 'server', ip: '192.168.20.5', gw: '192.168.20.1' },
  ];
  for (const [i, m] of machines.entries()) {
    const id = `1e000000-0000-0000-0000-00000000000${i + 1}`;
    await sql`INSERT INTO asset_node (id, tenant_id, organization_id, node_type, name)
              VALUES (${id}, ${IDS.tenant1}, ${IDS.orgAcme}, 'device', ${m.name})`;
    await sql`INSERT INTO device (id, tenant_id, node_type, device_type, last_seen_at)
              VALUES (${id}, ${IDS.tenant1}, 'device', ${m.type}::device_type, now())`;
    await sql`INSERT INTO external_identity (tenant_id, connection_id, node_id, external_id, external_type, profile)
              VALUES (${IDS.tenant1}, ${conn!.id}, ${id}, ${`agent-${i}`}, 'sentinelone_agent',
                      ${sql.json({ publicIp: '203.0.113.5', domain: 'ACME', interfaces: [{ name: 'Ethernet', ips: [m.ip], gateway: m.gw }] })})`;
  }
  await sql.end();
}, 120_000);

afterEach(() => { currentUser = null; });
afterAll(async () => { await disconnectPools(); });

describe('network sketch', () => {
  it('suggests the public IP and both ranges', async () => {
    asAdmin();
    const { status, body } = await read();
    expect(status).toBe(200);
    const loc = body.sketch.locations.find((l) => l.key === 'wan:203.0.113.5');
    expect(loc?.deviceCount).toBe(3);
    expect(loc?.subnets.map((s) => [s.cidr, s.gateway, s.status])).toEqual([
      ['192.168.10.0/24', '192.168.10.1', 'new'],
      ['192.168.20.0/24', '192.168.20.1', 'new'],
    ]);
    expect(loc?.domains).toEqual([{ name: 'acme', deviceCount: 3 }]);
  });

  it('adds a range as a Network entry and the public IP to the location', async () => {
    asAdmin();
    const added = await act({ action: 'add_subnet', cidr: '192.168.10.0/24', gateway: '192.168.10.1', siteId: SITE });
    expect(added.status).toBe(200);
    expect(await act({ action: 'add_public_ip', siteId: SITE, ip: '203.0.113.5' })).toMatchObject({ status: 200 });

    const { body } = await read();
    const loc = body.sketch.locations[0]!;
    expect(loc.site).toEqual({ id: SITE, name: 'Acme Buffalo', reason: 'public_ip' });
    expect(loc.subnets[0]).toMatchObject({ cidr: '192.168.10.0/24', status: 'recorded' });

    const sql = superuserSql();
    const [net] = await sql<{ cidr: string; gateway: string; site_id: string }[]>`
      SELECT net.cidr::text, host(net.gateway) AS gateway, n.site_id FROM network net JOIN asset_node n ON n.id = net.id
      WHERE net.id = ${String(added.body.networkId)}`;
    expect(net).toEqual({ cidr: '192.168.10.0/24', gateway: '192.168.10.1', site_id: SITE });
    await sql.end();
  });

  it('refuses a gateway outside the range and a public range', async () => {
    asAdmin();
    expect((await act({ action: 'add_subnet', cidr: '192.168.30.0/24', gateway: '192.168.31.1' })).status).toBe(400);
    expect((await act({ action: 'add_subnet', cidr: '8.8.8.0/24' })).status).toBe(400);
  });

  it('remembers Not this one, and Restore undoes it', async () => {
    asAdmin();
    expect((await act({ action: 'dismiss', key: 'subnet:192.168.20.0/24' })).status).toBe(200);
    expect((await act({ action: 'dismiss', key: 'subnet:10.9.9.0/24' })).status).toBe(400);
    let { body } = await read();
    expect(body.sketch.locations[0]!.subnets.find((s) => s.cidr === '192.168.20.0/24')!.dismissed).toBe(true);
    await act({ action: 'restore', key: 'subnet:192.168.20.0/24' });
    ({ body } = await read());
    expect(body.sketch.locations[0]!.subnets.find((s) => s.cidr === '192.168.20.0/24')!.dismissed).toBe(false);
  });

  it('drafts a diagram with boxes and lines', async () => {
    asAdmin();
    const { status, body } = await act({ action: 'draft_diagram', locationKey: 'wan:203.0.113.5' });
    expect(status).toBe(200);
    const sql = superuserSql();
    const [d] = await sql<{ name: string; site_id: string; boxes: number; lines: number }[]>`
      SELECT d.name, d.site_id,
             (SELECT count(*)::int FROM topology_node t WHERE t.diagram_id = d.id) AS boxes,
             (SELECT count(*)::int FROM topology_link l WHERE l.diagram_id = d.id) AS lines
      FROM network_diagram d WHERE d.id = ${String(body.diagramId)}`;
    await sql.end();
    // Internet, one firewall, two ranges, the server on the second.
    expect(d).toEqual({ name: 'Acme Buffalo (from SentinelOne)', site_id: SITE, boxes: 5, lines: 4 });
  });

  it('shows a client-side user nothing and lets them do nothing', async () => {
    asAcmeViewer();
    const { body } = await read();
    expect(body.sketch.locations).toEqual([]);
    expect((await act({ action: 'add_public_ip', siteId: SITE, ip: '203.0.113.9' })).status).toBe(403);
  });
});
