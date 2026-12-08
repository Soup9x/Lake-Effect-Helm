/**
 * Device check-ins (1500), through the real SentinelOne sync against a stub
 * console, the real routes and the database functions.
 *
 *   REINSTALL     a new agent for the same machine takes over its device;
 *                 the old agent, still listed, is skipped rather than made
 *                 into a second device.
 *   DECOMMISSION  an agent the console decommissioned is marked on its device.
 *   NOT CHECKING  each agent's own last check-in against the threshold, which
 *                 an administrator sets; "ignore until it checks in again"
 *                 lapses by itself.
 *   DUPLICATES    same serial or hostname within a client; Merge moves the
 *                 links and archives the other; the sync does not bring the
 *                 merged-away agent back; "not a duplicate" hides the pair.
 *   LOCATION      a public IP that belongs to another location, or to none;
 *                 nothing moves until a person does it.
 *   CLIENT        a SentinelOne site remapped to another client is pointed out.
 *   BELL          newly quiet devices ring once.
 *   AUTHORITY     a client's own admin cannot merge or change the threshold.
 */
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { useSessionResolver, type SessionUser } from '../../src/lib/auth/session';
import { resetServices, setKekProvider } from '../../src/lib/services';
import { withTenant } from '../../src/lib/db/client';
import {
  IDS, buildHarness, connectPools, disconnectPools, resetDatabase, superuserSql, type Harness,
} from './harness';
import { PUT as putS1 } from '../../src/app/api/integrations/sentinelone/route';
import { PUT as putSites } from '../../src/app/api/integrations/sentinelone/sites/route';
import { PUT as putSetting } from '../../src/app/api/integrations/device-checkins/route';
import { GET as getChecks, POST as postChecks } from '../../src/app/api/devices/[deviceId]/checks/route';
import { POST as merge } from '../../src/app/api/devices/merge/route';
import { PATCH as patchDevice } from '../../src/app/api/devices/[deviceId]/route';
import { sentinelOneSyncJob } from '../../src/workers/sentinelone-sync';
import { deviceCheckinNoticesJob } from '../../src/workers/device-checkins';
import { useSentinelOneTransport, type SentinelOneRequest } from '../../src/lib/sentinelone/client';
import type { JobContext, JobLogger } from '../../src/workers/runtime';
import {
  checkinCells, findDuplicates, listStaleDevices, type DeviceChecks,
} from '../../src/lib/devices/checkins';
import { listDevicesNeedingAttention } from '../../src/lib/workspace/dashboard-data';

let h: Harness;
let currentUser: SessionUser | null = null;
const asAdmin = () => { currentUser = { id: IDS.admin1, email: 'admin@northwind.test' }; };
const asAcmeAdmin = () => { currentUser = { id: IDS.acmeAdmin, email: 'admin@acme.test' }; };

const TOKEN = 'eyJraWQiOiJzZW50aW5lbG9uZS10b2tlbi10aGF0LW11c3QtbmV2ZXItYXBwZWFy';
const ACME_SITE = '1700000000000000001';
const GLOBEX_SITE = '1700000000000000002';
const SITES = [
  { id: ACME_SITE, name: 'Default site', accountId: '900', accountName: 'Acme Corp', state: 'active' },
  { id: GLOBEX_SITE, name: 'Default site', accountId: '901', accountName: 'Globex', state: 'active' },
];

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

const s1 = { agents: [] as Record<string, unknown>[] };

function stubTransport(url: string, request: SentinelOneRequest) {
  const u = new URL(url);
  if (request.headers.authorization !== `ApiToken ${TOKEN}`) return { status: 401, body: '{}' };
  if (u.pathname === '/web/api/v2.1/users/api-token-details') {
    return { status: 200, body: JSON.stringify({ data: { expiresAt: '2027-11-01T00:00:00Z' } }) };
  }
  if (u.pathname === '/web/api/v2.1/sites') {
    return { status: 200, body: JSON.stringify({ data: { sites: SITES }, pagination: { nextCursor: null } }) };
  }
  if (u.pathname === '/web/api/v2.1/agents') {
    const ids = (u.searchParams.get('siteIds') ?? '').split(',');
    return {
      status: 200,
      body: JSON.stringify({ data: s1.agents.filter((a) => ids.includes(String(a.siteId))), pagination: { nextCursor: null } }),
    };
  }
  if (u.pathname === '/web/api/v2.1/threats') {
    return { status: 200, body: JSON.stringify({ data: [], pagination: { nextCursor: null } }) };
  }
  return { status: 404, body: '{}' };
}

const req = (method: string, path: string, payload?: unknown) =>
  new NextRequest(new Request(`https://helm.test${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  }));
const withId = (deviceId: string) => ({ params: Promise.resolve({ deviceId }) });

const quiet: JobLogger = {
  debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => quiet,
};
const ctx: JobContext = { log: quiet, stopping: () => false };

async function su<T>(fn: (sql: ReturnType<typeof superuserSql>) => Promise<T>): Promise<T> {
  const sql = superuserSql();
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function runSync() {
  await su((sql) => sql`UPDATE integration_connection SET last_sync_at = NULL WHERE provider = 'sentinelone'`);
  return (await sentinelOneSyncJob().run(ctx)).counts ?? {};
}

async function setUp() {
  asAdmin();
  expect((await putS1(req('PUT', '/api/integrations/sentinelone', {
    consoleUrl: 'usea1-msp.sentinelone.net', apiToken: TOKEN, syncEnabled: true, intervalMinutes: 60,
  }))).status).toBe(200);
  expect((await putSites(req('PUT', '/api/integrations/sentinelone/sites', {
    mappings: [{ siteId: ACME_SITE, organizationId: IDS.orgAcme }, { siteId: GLOBEX_SITE, organizationId: IDS.orgGlobex }],
  }))).status).toBe(200);
}

const agent = (over: Record<string, unknown>) => ({
  siteId: ACME_SITE,
  osName: 'Windows 11 Pro',
  machineType: 'desktop',
  isActive: true,
  lastActiveDate: daysAgo(0),
  registeredAt: daysAgo(400),
  ...over,
});

const s1Devices = () => su((sql) => sql<{ id: string; name: string; external_id: string; archived: boolean; organization_id: string }[]>`
  SELECT n.id, n.name, ei.external_id, n.archived_at IS NOT NULL AS archived, n.organization_id
  FROM external_identity ei JOIN asset_node n ON n.id = ei.node_id
  WHERE ei.external_type = 'sentinelone_agent'
  ORDER BY ei.external_id
`);

const checksOf = async (id: string) => {
  asAdmin();
  const response = await getChecks(req('GET', `/api/devices/${id}/checks`), withId(id));
  expect(response.status).toBe(200);
  return (await response.json()) as DeviceChecks;
};

beforeAll(async () => {
  resetDatabase();
  connectPools();
  h = buildHarness();
  resetServices();
  setKekProvider(h.kek);
  useSessionResolver(async () => currentUser);
  await h.keys.provision(IDS.tenant1, IDS.admin1, { reason: 'device check-in tests' });
  useSentinelOneTransport(async (url, request) => stubTransport(url, request), async () => {});
}, 180_000);

afterEach(async () => {
  currentUser = null;
  s1.agents = [];
  await su(async (sql) => {
    await sql`DELETE FROM asset_node WHERE id IN (
      SELECT node_id FROM external_identity WHERE external_type = 'sentinelone_agent'
      UNION SELECT node_id FROM external_identity_superseded)`;
    await sql`DELETE FROM asset_node WHERE name LIKE 'Hand %'`;
    await sql`DELETE FROM integration_connection WHERE provider = 'sentinelone'`;
    await sql`DELETE FROM site WHERE name LIKE 'Test %'`;
    await sql`DELETE FROM device_checkin_setting`;
    await sql`DELETE FROM user_notification WHERE dedupe_key LIKE 'checkins:%'`;
  });
});

afterAll(async () => {
  useSentinelOneTransport(null);
  await disconnectPools();
});

describe('a reinstalled SentinelOne agent', () => {
  it('takes over its device instead of making a second one', async () => {
    await setUp();
    s1.agents = [agent({ id: '31', computerName: 'ACME-PC-01', serialNumber: 'PC01SER', lastActiveDate: daysAgo(3) })];
    await runSync();
    const [before] = await s1Devices();
    expect(before?.external_id).toBe('31');

    // Reinstalled two days ago: new id, same serial; the old agent stays listed, offline.
    s1.agents = [
      agent({ id: '31', computerName: 'ACME-PC-01', serialNumber: 'PC01SER', lastActiveDate: daysAgo(3), isActive: false }),
      agent({ id: '32', computerName: 'ACME-PC-01', serialNumber: 'PC01SER', registeredAt: daysAgo(2), lastActiveDate: daysAgo(0) }),
    ];
    const counts = await runSync();
    expect(counts.created).toBe(0);
    const after = await s1Devices();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: before?.id, external_id: '32' });

    const checks = await checksOf(before!.id);
    expect(checks.superseded).toEqual([expect.objectContaining({ provider: 'sentinelone', externalId: '31', reason: 'reinstall' })]);
    expect(checks.agents).toEqual([expect.objectContaining({ externalId: '32', stale: false })]);

    // And again: the old agent is skipped for good.
    await runSync();
    expect(await s1Devices()).toHaveLength(1);
    const [audit] = await su((sql) => sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM audit_log WHERE action = 'device.agent_reinstalled'`);
    expect(audit?.n).toBe(1);
  });

  it('leaves two live agents with one serial as two devices, flagged as likely duplicates', async () => {
    await setUp();
    s1.agents = [
      agent({ id: '41', computerName: 'CLONE-A', serialNumber: 'VMSER', registeredAt: daysAgo(30) }),
      agent({ id: '42', computerName: 'CLONE-B', serialNumber: 'VMSER', registeredAt: daysAgo(10) }),
    ];
    await runSync();
    const rows = await s1Devices();
    expect(rows).toHaveLength(2);
    const pairs = await withTenant({ tenantId: IDS.tenant1, actorId: IDS.admin1, actorType: 'user' },
      (tx) => findDuplicates(tx, { organizationId: IDS.orgAcme }));
    expect(pairs).toEqual([expect.objectContaining({ reason: 'serial', value: 'VMSER' })]);
  });
});

describe('not checking in', () => {
  it('flags each agent on its own last check-in, at the threshold an administrator sets', async () => {
    await setUp();
    s1.agents = [
      agent({ id: '51', computerName: 'ACME-QUIET', serialNumber: 'Q1', lastActiveDate: daysAgo(20) }),
      agent({ id: '52', computerName: 'ACME-FINE', serialNumber: 'F1', lastActiveDate: daysAgo(1) }),
      agent({ id: '53', computerName: 'ACME-GONE', serialNumber: 'G1', lastActiveDate: daysAgo(2) }),
    ];
    await runSync();
    // Decommissioned in the console afterwards.
    s1.agents = [s1.agents[0]!, s1.agents[1]!, { ...s1.agents[2]!, isDecommissioned: true }];
    await runSync();

    const admin = { tenantId: IDS.tenant1, actorId: IDS.admin1, actorType: 'user' as const };
    const stale = await withTenant(admin, (tx) => listStaleDevices(tx));
    expect(stale.map((d) => d.name).sort()).toEqual(['ACME-GONE', 'ACME-QUIET']);
    expect(stale.find((d) => d.name === 'ACME-GONE')?.agents[0]?.retiredAt).toBeTruthy();

    const cells = await withTenant(admin, (tx) => checkinCells(tx, IDS.orgAcme));
    const byName = new Map((await s1Devices()).map((d) => [d.name, d.id]));
    expect(cells.get(byName.get('ACME-QUIET')!)).toBe('Not seen in 20 days');
    expect(cells.get(byName.get('ACME-FINE')!)).toBe('Yesterday');
    expect(cells.get(byName.get('ACME-GONE')!)).toBe('Decommissioned');

    const attention = await withTenant(admin, (tx) => listDevicesNeedingAttention(tx));
    expect(attention.rows.find((r) => r.name === 'ACME-QUIET')?.issues).toContain('Not seen in 14+ days');
    expect(attention.rows.find((r) => r.name === 'ACME-GONE')?.issues).toContain('Decommissioned in SentinelOne');

    // A longer threshold: twenty days quiet is fine at thirty.
    asAdmin();
    expect((await putSetting(req('PUT', '/api/integrations/device-checkins', { staleAfterDays: 30, notify: false }))).status).toBe(200);
    const later = await withTenant(admin, (tx) => listStaleDevices(tx));
    expect(later.map((d) => d.name)).toEqual(['ACME-GONE']);
  });

  it('"ignore until it checks in again" lapses once it does', async () => {
    await setUp();
    s1.agents = [agent({ id: '61', computerName: 'ACME-SEASONAL', serialNumber: 'S1', lastActiveDate: daysAgo(40) })];
    await runSync();
    const [device] = await s1Devices();
    const checks = await checksOf(device!.id);
    expect(checks.staleKey).toMatch(/^stale:/);

    asAdmin();
    const dismissed = await postChecks(req('POST', '', { action: 'dismiss', key: checks.staleKey }), withId(device!.id));
    expect(dismissed.status).toBe(200);
    const admin = { tenantId: IDS.tenant1, actorId: IDS.admin1, actorType: 'user' as const };
    expect(await withTenant(admin, (tx) => listStaleDevices(tx))).toHaveLength(0);

    // It checks in once, then goes quiet again: flagged afresh.
    s1.agents = [agent({ id: '61', computerName: 'ACME-SEASONAL', serialNumber: 'S1', lastActiveDate: daysAgo(16) })];
    await runSync();
    expect((await withTenant(admin, (tx) => listStaleDevices(tx))).map((d) => d.name)).toEqual(['ACME-SEASONAL']);
  });

  it('rings the bell once for devices that went quiet since the last pass', async () => {
    await setUp();
    asAdmin();
    await putSetting(req('PUT', '/api/integrations/device-checkins', { staleAfterDays: 14, notify: true }));
    await su((sql) => sql`
      INSERT INTO user_notification_preference (tenant_id, user_id, kinds)
      VALUES (${IDS.tenant1}, ${IDS.admin1}, '["operations"]'::jsonb)
      ON CONFLICT (tenant_id, user_id) DO UPDATE SET kinds = EXCLUDED.kinds`);
    // Crossed the threshold an hour ago, after the bell was switched on a day ago.
    await su((sql) => sql`UPDATE device_checkin_setting SET notified_through = now() - interval '1 day'`);
    s1.agents = [agent({ id: '71', computerName: 'ACME-DARK', serialNumber: 'D1', lastActiveDate: new Date(Date.now() - 14 * 86_400_000 - 3_600_000).toISOString() })];
    await runSync();

    expect((await deviceCheckinNoticesJob().run(ctx)).counts?.raised).toBe(1);
    const rows = await su((sql) => sql<{ subject: string; href: string }[]>`
      SELECT subject, href FROM user_notification WHERE dedupe_key LIKE 'checkins:%'`);
    expect(rows).toEqual([{ subject: 'ACME-DARK stopped checking in', href: '/global/checkins' }]);
    expect((await deviceCheckinNoticesJob().run(ctx)).counts?.raised).toBe(0);
  });
});

describe('merging likely duplicates', () => {
  it('moves the links, archives the other, and keeps the merged-away agent from coming back', async () => {
    await setUp();
    // A reinstall from before 1500: two devices, one quiet, same hostname.
    s1.agents = [
      agent({ id: '81', computerName: 'ACME-RECEP', serialNumber: 'R1', lastActiveDate: daysAgo(1) }),
      agent({ id: '82', computerName: 'acme-recep', serialNumber: 'R2', lastActiveDate: daysAgo(30) }),
    ];
    await runSync();
    const all = await s1Devices();
    const live = all.find((d) => d.external_id === '81')!;
    const old = all.find((d) => d.external_id === '82')!;
    expect((await checksOf(old.id)).duplicates).toEqual([
      expect.objectContaining({ otherId: live.id, reason: 'hostname' }),
    ]);

    asAcmeAdmin();
    expect((await merge(req('POST', '/api/devices/merge', { keep: old.id, other: live.id }))).status).toBe(403);

    asAdmin();
    const response = await merge(req('POST', '/api/devices/merge', { keep: old.id, other: live.id }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ kept: old.id, archived: live.id, moved: 1, superseded: 1 });

    // The kept device now follows the live agent; the quiet one is superseded.
    const after = await s1Devices();
    expect(after).toEqual([expect.objectContaining({ id: old.id, external_id: '81', archived: false })]);
    const [archived] = await su((sql) => sql<{ archived: boolean }[]>`
      SELECT archived_at IS NOT NULL AS archived FROM asset_node WHERE id = ${live.id}`);
    expect(archived?.archived).toBe(true);

    await runSync();
    expect(await s1Devices()).toHaveLength(1);
  });

  it('"not a duplicate" hides the pair from both devices', async () => {
    await setUp();
    s1.agents = [
      agent({ id: '91', computerName: 'TWIN', serialNumber: 'T1' }),
      agent({ id: '92', computerName: 'twin', serialNumber: 'T2' }),
    ];
    await runSync();
    const [a, b] = await s1Devices();
    expect((await checksOf(a!.id)).duplicates).toHaveLength(1);
    asAdmin();
    expect((await postChecks(req('POST', '', { action: 'dismiss', key: `duplicate:${b!.id}` }), withId(a!.id))).status).toBe(200);
    expect((await checksOf(a!.id)).duplicates).toHaveLength(0);
    expect((await checksOf(b!.id)).duplicates).toHaveLength(0);
  });
});

describe('where a device is', () => {
  it('suggests the location its public IP belongs to, and moves it only when asked', async () => {
    await setUp();
    const [main, branch] = await su((sql) => sql<{ id: string }[]>`
      INSERT INTO site (tenant_id, organization_id, name, public_ips) VALUES
        (${IDS.tenant1}, ${IDS.orgAcme}, 'Test Main', ARRAY['198.51.100.10']::inet[]),
        (${IDS.tenant1}, ${IDS.orgAcme}, 'Test Branch', ARRAY['203.0.113.0/29']::inet[])
      RETURNING id`);
    s1.agents = [
      agent({ id: '101', computerName: 'ACME-MOVED', serialNumber: 'M1', externalIp: '203.0.113.5' }),
      agent({ id: '102', computerName: 'ACME-NEWISP', serialNumber: 'M2', externalIp: '192.0.2.77' }),
    ];
    await runSync();
    const byName = new Map((await s1Devices()).map((d) => [d.name, d.id]));
    const moved = byName.get('ACME-MOVED')!;
    const newIsp = byName.get('ACME-NEWISP')!;
    await su((sql) => sql`UPDATE asset_node SET site_id = ${main!.id} WHERE id IN (${moved}, ${newIsp})`);

    const a = await checksOf(moved);
    expect(a.location).toMatchObject({ kind: 'other_location', siteId: branch!.id, currentSiteId: main!.id, publicIp: '203.0.113.5' });
    const b = await checksOf(newIsp);
    expect(b.location).toMatchObject({ kind: 'unknown_ip', currentSiteId: main!.id, publicIp: '192.0.2.77' });

    // Still where it was: nothing moved on its own.
    const [still] = await su((sql) => sql<{ site_id: string }[]>`SELECT site_id FROM asset_node WHERE id = ${moved}`);
    expect(still?.site_id).toBe(main!.id);

    asAdmin();
    expect((await patchDevice(req('PATCH', '', { siteId: branch!.id }), withId(moved))).status).toBe(200);
    expect((await checksOf(moved)).location).toBeNull();
  });

  it('points out a SentinelOne site that now maps to another client', async () => {
    await setUp();
    s1.agents = [agent({ id: '111', computerName: 'ACME-SOLD', serialNumber: 'X1' })];
    await runSync();
    const [device] = await s1Devices();
    asAdmin();
    await putSites(req('PUT', '/api/integrations/sentinelone/sites', {
      mappings: [{ siteId: ACME_SITE, organizationId: IDS.orgGlobex }],
    }));
    await runSync();
    expect((await s1Devices())[0]?.organization_id).toBe(IDS.orgAcme);
    expect((await checksOf(device!.id)).client).toMatchObject({ organizationId: IDS.orgGlobex });
  });
});

describe('authority', () => {
  it('only tenant administrators change the threshold', async () => {
    asAcmeAdmin();
    expect((await putSetting(req('PUT', '/api/integrations/device-checkins', { staleAfterDays: 5, notify: false }))).status).toBe(403);
  });
});
