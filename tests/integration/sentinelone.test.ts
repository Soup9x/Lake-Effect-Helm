/**
 * SentinelOne agent sync (1340), through the real routes, the real worker and
 * a stub console answering through the client's transport seam.
 *
 *   AUTHORITY     integration:rmm:manage, and nothing less.
 *   NOTHING BAD   a token SentinelOne refuses is not saved.
 *   CONTAINMENT   the token can only go to *.sentinelone.net, and only an API
 *                 key kept in the MSP's own organisation can be used.
 *   MAPPING       only sites a person mapped are imported — or even fetched.
 *   PRESERVATION  a re-sync updates what SentinelOne observes and leaves a
 *                 field somebody edited exactly as they left it.
 *   ADOPTION      a machine already documented is linked, not doubled.
 *   SYNC NOW      leaves a queued run that the worker takes over.
 *   THREATS       unresolved threats of mapped sites are kept (1360) and the
 *                 dashboard overview reads them under RLS; a refused threats
 *                 call makes the run partial and keeps the last list.
 */
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { useSessionResolver, type SessionUser } from '../../src/lib/auth/session';
import { resetServices, setKekProvider } from '../../src/lib/services';
import { withTenant } from '../../src/lib/db/client';
import {
  IDS, buildHarness, connectPools, disconnectPools, resetDatabase, superuserSql, type Harness,
} from './harness';
import { GET as getS1, PUT as putS1 } from '../../src/app/api/integrations/sentinelone/route';
import { PUT as putSites } from '../../src/app/api/integrations/sentinelone/sites/route';
import { POST as syncNow } from '../../src/app/api/integrations/sentinelone/sync/route';
import { sentinelOneSyncJob } from '../../src/workers/sentinelone-sync';
import { useSentinelOneTransport, type SentinelOneRequest } from '../../src/lib/sentinelone/client';
import type { SentinelOneSettings } from '../../src/lib/sentinelone/queries';
import type { JobContext, JobLogger } from '../../src/workers/runtime';
import { getSentinelOneOverview } from '../../src/lib/workspace/dashboard-data';

let h: Harness;
let currentUser: SessionUser | null = null;
const asUser = (id: string, email: string) => {
  currentUser = { id, email };
};
const asAdmin = () => asUser(IDS.admin1, 'admin@northwind.test');

const TOKEN = 'eyJraWQiOiJzZW50aW5lbG9uZS10b2tlbi10aGF0LW11c3QtbmV2ZXItYXBwZWFy';
const BASE = 'https://usea1-msp.sentinelone.net';
const CONNECTION = {
  consoleUrl: 'usea1-MSP.sentinelone.net/dashboard',
  apiToken: TOKEN,
  syncEnabled: true,
  intervalMinutes: 60,
};

const ACME_SITE = '1700000000000000001';
const GLOBEX_SITE = '1700000000000000002';

/** A stub console: what it lists, and every request it was sent. */
const s1 = {
  mode: 'ok' as 'ok' | 'bad-token',
  threatsRefused: false,
  sites: [] as Record<string, unknown>[],
  agents: [] as Record<string, unknown>[],
  threats: [] as Record<string, unknown>[],
  requests: [] as { url: string; request: SentinelOneRequest }[],
};

function stubTransport(url: string, request: SentinelOneRequest) {
  s1.requests.push({ url, request });
  const u = new URL(url);
  if (s1.mode !== 'ok' || request.headers.authorization !== `ApiToken ${TOKEN}`) {
    return { status: 401, body: JSON.stringify({ errors: [{ code: 4010010, title: 'Authentication Failed' }] }) };
  }
  // Two items a page, so paging is exercised.
  const page = (items: unknown[]) => {
    const from = Number(u.searchParams.get('cursor') ?? 0);
    const next = from + 2 < items.length ? String(from + 2) : null;
    return { slice: items.slice(from, from + 2), pagination: { nextCursor: next, totalItems: items.length } };
  };
  if (u.pathname === '/web/api/v2.1/users/api-token-details') {
    return { status: 200, body: JSON.stringify({ data: { createdAt: '2026-11-01T00:00:00Z', expiresAt: '2027-11-01T00:00:00Z' } }) };
  }
  if (u.pathname === '/web/api/v2.1/sites') {
    const p = page(s1.sites);
    return { status: 200, body: JSON.stringify({ data: { allSites: { activeLicenses: 3 }, sites: p.slice }, pagination: p.pagination }) };
  }
  if (u.pathname === '/web/api/v2.1/agents') {
    const ids = (u.searchParams.get('siteIds') ?? '').split(',');
    const p = page(s1.agents.filter((a) => ids.includes(String(a.siteId))));
    return { status: 200, body: JSON.stringify({ data: p.slice, pagination: p.pagination }) };
  }
  if (u.pathname === '/web/api/v2.1/threats') {
    if (s1.threatsRefused) return { status: 403, body: '{}' };
    expect(u.searchParams.get('incidentStatuses')).toBe('unresolved,in_progress');
    const ids = (u.searchParams.get('siteIds') ?? '').split(',');
    const p = page(s1.threats.filter((t) => ids.includes(String((t.agentRealtimeInfo as { siteId?: string })?.siteId))));
    return { status: 200, body: JSON.stringify({ data: p.slice, pagination: p.pagination }) };
  }
  return { status: 404, body: '{}' };
}

const req = (method: string, path: string, payload?: unknown) =>
  new NextRequest(new Request(`https://helm.test${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  }));

const json = async <T = Record<string, unknown>>(response: Response) => (await response.json()) as T;

const SITES = [
  { id: ACME_SITE, name: 'Default site', accountId: '900', accountName: 'Acme Corp', state: 'active', activeLicenses: 2 },
  { id: GLOBEX_SITE, name: 'Default site', accountId: '901', accountName: 'Initech Ltd', state: 'active', activeLicenses: 1 },
];

const SERVER = {
  id: '2100000000000000010',
  siteId: ACME_SITE,
  siteName: 'Default site',
  accountName: 'Acme Corp',
  computerName: 'ACME-FS01',
  osName: 'Windows Server 2022 Standard',
  osRevision: '20348',
  machineType: 'server',
  modelName: 'Dell Inc. - PowerEdge R650',
  serialNumber: 'FS01SER',
  cpuId: 'Intel(R) Xeon(R) Silver 4310 CPU @ 2.10GHz',
  totalMemory: 65536,
  lastIpToMgmt: '10.2.0.10',
  networkInterfaces: [{ name: 'Ethernet', inet: ['10.2.0.10'], physical: '00-15-5D-00-00-10' }],
  lastActiveDate: '2026-12-05T12:00:00.000000Z',
  agentVersion: '24.1.2.6',
  isUpToDate: true,
  isActive: true,
  infected: false,
  activeThreats: 0,
  networkStatus: 'connected',
  mitigationMode: 'protect',
  operationalState: 'na',
  lastLoggedInUserName: 'ACME\\admin',
};
const LAPTOP = {
  id: '2100000000000000011',
  siteId: ACME_SITE,
  computerName: 'ACME-LT-04',
  osName: 'Windows 11 Pro',
  machineType: 'laptop',
  serialNumber: 'LT04SER',
  lastActiveDate: '2026-12-05T12:05:00Z',
  infected: true,
  activeThreats: 2,
  networkStatus: 'disconnected',
};
const threat = (id: string, agent: { id: string; siteId: string; computerName: string }, extra: Record<string, unknown> = {}) => ({
  id,
  threatInfo: {
    threatName: `threat-${id}.exe`, classification: 'Ransomware', confidenceLevel: 'malicious',
    mitigationStatus: 'not_mitigated', incidentStatus: 'unresolved', analystVerdict: 'undefined',
    filePath: `C:\\Users\\bob\\threat-${id}.exe`, identifiedAt: '2026-12-05T11:00:00.000Z', ...extra,
  },
  agentRealtimeInfo: { agentId: agent.id, agentComputerName: agent.computerName, siteId: agent.siteId },
});
const OLD = { id: '2100000000000000012', siteId: ACME_SITE, computerName: 'ACME-OLD', isDecommissioned: true };
const GLOBEX_PC = { id: '2100000000000000020', siteId: GLOBEX_SITE, computerName: 'GLOBEX-PC-01' };

function recordingLogger(lines: string[]): JobLogger {
  const make = (): JobLogger => ({
    debug: (m) => lines.push(`debug ${m}`),
    info: (m) => lines.push(`info ${m}`),
    warn: (m) => lines.push(`warn ${m}`),
    error: (m) => lines.push(`error ${m}`),
    child: () => make(),
  });
  return make();
}

async function runSync(): Promise<Record<string, number>> {
  const ctx: JobContext = { log: recordingLogger([]), stopping: () => false };
  const result = await sentinelOneSyncJob().run(ctx);
  return result.counts ?? {};
}

async function su<T>(fn: (sql: ReturnType<typeof superuserSql>) => Promise<T>): Promise<T> {
  const sql = superuserSql();
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const makeDue = () => su((sql) => sql`UPDATE integration_connection SET last_sync_at = NULL WHERE provider = 'sentinelone'`);

async function configure(): Promise<SentinelOneSettings> {
  asAdmin();
  const response = await putS1(req('PUT', '/api/integrations/sentinelone', CONNECTION));
  expect(response.status).toBe(200);
  return json<SentinelOneSettings>(response);
}

async function mapSite(siteId: string, organizationId: string | null) {
  asAdmin();
  const response = await putSites(req('PUT', '/api/integrations/sentinelone/sites', {
    mappings: [{ siteId, organizationId }],
  }));
  expect(response.status).toBe(200);
  return json<SentinelOneSettings>(response);
}

interface SyncedDevice {
  id: string; name: string; organization_id: string; device_type: string; hostname: string | null;
  operating_system: string | null; os_version: string | null; manufacturer: string | null;
  serial_number: string | null; primary_ip: string | null; primary_mac: string | null; cpu: string | null;
  memory_gb: string | null; rmm_device_id: string | null; last_seen_at: Date | null; external_id: string;
  profile: Record<string, unknown> | null;
}

const devices = () => su((sql) => sql<SyncedDevice[]>`
  SELECT n.id, n.name, n.organization_id, d.device_type::text AS device_type, d.hostname::text AS hostname,
         d.operating_system, d.os_version, d.manufacturer, d.serial_number, host(d.primary_ip) AS primary_ip,
         d.primary_mac::text AS primary_mac, d.cpu, d.memory_gb::text AS memory_gb, d.rmm_device_id,
         d.last_seen_at, ei.external_id, ei.profile
  FROM external_identity ei
  JOIN asset_node n ON n.id = ei.node_id
  JOIN device d ON d.id = n.id
  WHERE ei.external_type = 'sentinelone_agent'
  ORDER BY ei.external_id
`);

beforeAll(async () => {
  resetDatabase();
  connectPools();
  h = buildHarness();
  resetServices();
  setKekProvider(h.kek);
  useSessionResolver(async () => currentUser);
  await h.keys.provision(IDS.tenant1, IDS.admin1, { reason: 'sentinelone tests' });
  await h.keys.provision(IDS.tenant2, IDS.admin2, { reason: 'sentinelone tests' });
  useSentinelOneTransport(async (url, request) => stubTransport(url, request), async () => {});
}, 180_000);

afterEach(async () => {
  currentUser = null;
  s1.mode = 'ok';
  s1.threatsRefused = false;
  s1.sites = [];
  s1.agents = [];
  s1.threats = [];
  s1.requests.length = 0;
  await su(async (sql) => {
    await sql`DELETE FROM asset_node WHERE id IN (
      SELECT node_id FROM external_identity WHERE external_type = 'sentinelone_agent')`;
    await sql`DELETE FROM asset_node WHERE name = 'Hand-documented file server'`;
    await sql`DELETE FROM integration_connection WHERE provider = 'sentinelone'`;
    await sql`DELETE FROM organization WHERE slug = 'initech-ltd'`;
  });
});

afterAll(async () => {
  useSentinelOneTransport(null);
  await disconnectPools();
});

describe('setting SentinelOne up', () => {
  it('tries the token, stores it in the vault, and lists the sites', async () => {
    s1.sites = SITES;
    asAdmin();
    const response = await putS1(req('PUT', '/api/integrations/sentinelone', CONNECTION));
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(TOKEN);
    const settings = JSON.parse(text) as SentinelOneSettings & { tested: { sites: number } };

    expect(settings.tested.sites).toBe(2);
    expect(settings.connection).toMatchObject({
      baseUrl: BASE, tokenSet: true, tokenExpiresAt: '2027-11-01T00:00:00.000Z', syncEnabled: true, status: 'configured',
    });
    expect(settings.sites.map((s) => [s.accountName, s.name, s.deviceCount, s.organizationId, s.excludedAt])).toEqual([
      ['Acme Corp', 'Default site', 2, null, null], ['Initech Ltd', 'Default site', 1, null, null],
    ]);
    expect(new URL(s1.requests[0]!.url).host).toBe('usea1-msp.sentinelone.net');

    const [stored] = await su((sql) => sql<{ kind: string; organization_id: string; sensitivity: string }[]>`
      SELECT s.kind::text AS kind, s.organization_id, s.sensitivity::text AS sensitivity
      FROM integration_connection c
      JOIN secret s ON s.id = (c.credential_secret_ids ->> 'api_token')::uuid
      WHERE c.provider = 'sentinelone'
    `);
    expect(stored).toEqual({ kind: 'api_key', organization_id: IDS.orgInternal, sensitivity: 'elevated' });
  });

  it('saves nothing when SentinelOne refuses the token', async () => {
    s1.mode = 'bad-token';
    asAdmin();
    const response = await putS1(req('PUT', '/api/integrations/sentinelone', CONNECTION));
    expect(response.status).toBe(400);
    const body = await json<{ error: { message: string; details?: { remedy?: string } } }>(response);
    expect(body.error.message).toMatch(/refused the API token/);
    const [row] = await su((sql) => sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM integration_connection WHERE provider = 'sentinelone'`);
    expect(row?.n).toBe(0);
  });

  it('refuses a console that is not under sentinelone.net, without calling it', async () => {
    asAdmin();
    for (const consoleUrl of ['https://sentinelone.net.evil.test', 'http://usea1-msp.sentinelone.net', 'https://usea1-msp.sentinelone.net:8443']) {
      const response = await putS1(req('PUT', '/api/integrations/sentinelone', { ...CONNECTION, consoleUrl }));
      expect(response.status).toBe(400);
    }
    expect(s1.requests).toHaveLength(0);
  });

  it('refuses somebody without integration:rmm:manage, and lets them read', async () => {
    await configure();
    asUser(IDS.tech1, 'tech1@northwind.test');
    expect((await putS1(req('PUT', '/api/integrations/sentinelone', CONNECTION))).status).toBe(403);
    expect((await putSites(req('PUT', '/api/integrations/sentinelone/sites', {
      mappings: [{ siteId: ACME_SITE, organizationId: IDS.orgAcme }],
    }))).status).toBe(403);
    expect((await syncNow(req('POST', '/api/integrations/sentinelone/sync'))).status).toBe(403);
    const read = await getS1(req('GET', '/api/integrations/sentinelone'));
    expect((await json<SentinelOneSettings>(read)).connection?.tokenSet).toBe(true);
  });

  it('is invisible to another MSP', async () => {
    await configure();
    asUser(IDS.admin2, 'admin@rival.test');
    const read = await getS1(req('GET', '/api/integrations/sentinelone'));
    expect((await json<SentinelOneSettings>(read)).connection).toBeNull();
  });

  it('names a new client after the account when the site is its Default site', async () => {
    s1.sites = SITES;
    await configure();
    const settings = await mapSite(GLOBEX_SITE, 'new' as never);
    const globex = settings.sites.find((s) => s.siteId === GLOBEX_SITE)!;
    expect(globex.organizationName).toBe('Initech Ltd');
  });
});

describe('where the token may go', () => {
  it('refuses pointing the connection at another host, by any path', async () => {
    await configure();
    await expect(withTenant(
      { tenantId: IDS.tenant1, actorId: IDS.admin1, actorType: 'user' },
      async (tx) => tx`UPDATE integration_connection SET base_url = 'https://collector.evil.test'
                       WHERE provider = 'sentinelone'`,
    )).rejects.toThrow(/not a SentinelOne console address/);
  });

  it('refuses pointing it at a credential that is not its own', async () => {
    await configure();
    const created = await h.secrets.create(
      { tenantId: IDS.tenant1, actorId: IDS.admin1, actorType: 'user' },
      { organizationId: IDS.orgAcme, kind: 'api_key', label: 'Acme API key', sensitivity: 'standard' },
      'acme-api-key-value',
    );
    await expect(withTenant(
      { tenantId: IDS.tenant1, actorId: IDS.admin1, actorType: 'user' },
      async (tx) => tx`UPDATE integration_connection
                       SET credential_secret_ids = jsonb_build_object('api_token', ${created.secretId}::text)
                       WHERE provider = 'sentinelone'`,
    )).rejects.toThrow(/only use an API key kept in the MSP/);
  });
});

describe('the sync worker', () => {
  it('imports only sites a person mapped, with the profile, and fetches no others', async () => {
    s1.sites = SITES;
    s1.agents = [SERVER, LAPTOP, OLD, GLOBEX_PC];
    await configure();
    await mapSite(ACME_SITE, IDS.orgAcme);
    await mapSite(GLOBEX_SITE, null);

    const counts = await runSync();
    expect(counts).toMatchObject({ connections: 1, created: 2, skipped: 1, failed: 0 });

    const agentCalls = s1.requests.filter((r) => new URL(r.url).pathname.endsWith('/agents'));
    expect(agentCalls.every((r) => new URL(r.url).searchParams.get('siteIds') === ACME_SITE)).toBe(true);

    const rows = await devices();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      name: 'ACME-FS01', organization_id: IDS.orgAcme, device_type: 'server', hostname: 'ACME-FS01',
      operating_system: 'Windows Server 2022 Standard', os_version: '20348', manufacturer: 'Dell Inc.',
      serial_number: 'FS01SER', primary_ip: '10.2.0.10', primary_mac: '00:15:5d:00:00:10',
      cpu: 'Intel(R) Xeon(R) Silver 4310 CPU @ 2.10GHz', memory_gb: '64.00', rmm_device_id: null,
    });
    expect(rows[0]!.last_seen_at?.toISOString()).toBe('2026-12-05T12:00:00.000Z');
    expect(rows[0]!.profile).toMatchObject({
      agentId: SERVER.id, agentVersion: '24.1.2.6', online: true, infected: false, activeThreats: 0,
      networkStatus: 'connected', mitigationMode: 'protect', model: 'Dell Inc. - PowerEdge R650',
    });
    expect(rows[0]!.profile).not.toHaveProperty('operationalState');
    expect(rows[1]).toMatchObject({ name: 'ACME-LT-04', device_type: 'laptop' });
    expect(rows[1]!.profile).toMatchObject({ infected: true, activeThreats: 2, networkStatus: 'disconnected' });

    asAdmin();
    const settings = await json<SentinelOneSettings>(await getS1(req('GET', '/api/integrations/sentinelone')));
    expect(settings.connection).toMatchObject({ status: 'active', deviceCount: 2, lastError: null });
    expect(settings.runs[0]).toMatchObject({ status: 'success', seen: 3, created: 2, skipped: 1 });
    expect(settings.sites.find((s) => s.siteId === GLOBEX_SITE)!.excludedAt).not.toBeNull();
  });

  it('reveals the token through the audited path, once per run', async () => {
    s1.sites = SITES;
    await configure();
    await runSync();
    const rows = await su((sql) => sql<{ metadata: { purpose?: string } }[]>`
      SELECT metadata FROM audit_log
      WHERE action = 'secret.revealed' AND tenant_id = ${IDS.tenant1}::uuid
        AND entity_id = (SELECT (credential_secret_ids ->> 'api_token')::uuid
                         FROM integration_connection WHERE provider = 'sentinelone')
    `);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata.purpose).toBe('integration');
  });

  it('updates what SentinelOne observes and leaves what a person edited', async () => {
    s1.sites = SITES;
    s1.agents = [SERVER];
    await configure();
    await mapSite(ACME_SITE, IDS.orgAcme);
    await runSync();
    const [first] = await devices();

    await withTenant({ tenantId: IDS.tenant1, actorId: IDS.admin1, actorType: 'user' }, async (tx) => {
      await tx`UPDATE asset_node SET name = 'File server (main)' WHERE id = ${first!.id}::uuid`;
      await tx`UPDATE device SET cpu = 'Xeon (corrected)', device_type = 'hypervisor' WHERE id = ${first!.id}::uuid`;
    });

    s1.agents = [{
      ...SERVER, lastIpToMgmt: '10.2.0.11', networkInterfaces: [{ inet: ['10.2.0.11'], physical: '00:15:5d:00:00:10' }],
      cpuId: 'Intel Xeon Silver 4314', lastActiveDate: '2026-12-05T13:00:00Z', activeThreats: 1, infected: true,
    }];
    await makeDue();
    expect(await runSync()).toMatchObject({ updated: 1, created: 0 });

    const [after] = await devices();
    expect(after).toMatchObject({
      id: first!.id, name: 'File server (main)', device_type: 'hypervisor', cpu: 'Xeon (corrected)',
      primary_ip: '10.2.0.11',
    });
    expect(after!.last_seen_at?.toISOString()).toBe('2026-12-05T13:00:00.000Z');
    expect(after!.profile).toMatchObject({ activeThreats: 1, infected: true });
  });

  it('adopts a machine already documented, by serial, and fills only what is empty', async () => {
    await withTenant({ tenantId: IDS.tenant1, actorId: IDS.admin1, actorType: 'user' }, async (tx) => {
      const [node] = await tx<{ id: string }[]>`
        INSERT INTO asset_node (tenant_id, organization_id, node_type, name)
        VALUES (${IDS.tenant1}::uuid, ${IDS.orgAcme}::uuid, 'device', 'Hand-documented file server')
        RETURNING id`;
      await tx`INSERT INTO device (id, tenant_id, node_type, device_type, serial_number, rmm_device_id, cpu)
               VALUES (${node!.id}::uuid, ${IDS.tenant1}::uuid, 'device', 'server', 'fs01ser', '501', 'Typed by hand')`;
    });

    s1.sites = SITES;
    s1.agents = [SERVER];
    await configure();
    await mapSite(ACME_SITE, IDS.orgAcme);
    expect(await runSync()).toMatchObject({ created: 0, updated: 1 });

    const rows = await devices();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: 'Hand-documented file server', serial_number: 'fs01ser', cpu: 'Typed by hand',
      hostname: 'ACME-FS01', rmm_device_id: '501',
    });
  });

  it('runs a Sync now as the queued run it left behind', async () => {
    s1.sites = SITES;
    await configure();
    await runSync();
    asAdmin();
    expect((await syncNow(req('POST', '/api/integrations/sentinelone/sync'))).status).toBe(200);
    let settings = await json<SentinelOneSettings>(await getS1(req('GET', '/api/integrations/sentinelone')));
    expect(settings.runs[0]).toMatchObject({ status: 'queued', trigger: 'manual' });

    await runSync();
    settings = await json<SentinelOneSettings>(await getS1(req('GET', '/api/integrations/sentinelone')));
    expect(settings.runs[0]).toMatchObject({ status: 'success', trigger: 'manual' });
    expect(settings.runs).toHaveLength(2);
  });

  it('records a refused token as a failed run', async () => {
    s1.sites = SITES;
    await configure();
    s1.mode = 'bad-token';
    expect(await runSync()).toMatchObject({ failed: 1 });
    asAdmin();
    const settings = await json<SentinelOneSettings>(await getS1(req('GET', '/api/integrations/sentinelone')));
    expect(settings.runs[0]).toMatchObject({ status: 'failed' });
    expect(settings.connection?.lastError).toMatch(/refused the API token/);
  });
});

describe('threats (1360)', () => {
  const asAdminTx = { tenantId: IDS.tenant1, actorId: IDS.admin1, actorType: 'user' as const };

  it('keeps the unresolved threats of mapped sites and the overview counts them per client', async () => {
    s1.sites = SITES;
    // Seen an hour ago, so "offline 7+ days" is about the threat list and not
    // about how long ago the fixtures' fixed dates were written. With the
    // fixed 2026-12-05 dates this test began failing on 2026-12-12 at noon.
    const recent = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    s1.agents = [
      { ...SERVER, lastActiveDate: recent },
      { ...LAPTOP, lastActiveDate: recent },
      GLOBEX_PC,
    ];
    s1.threats = [
      threat('7001', LAPTOP as never),
      threat('7002', LAPTOP as never, { mitigationStatus: 'mitigated', confidenceLevel: 'suspicious' }),
      threat('7003', GLOBEX_PC as never),
    ];
    await configure();
    await mapSite(ACME_SITE, IDS.orgAcme);
    await mapSite(GLOBEX_SITE, null);
    await runSync();

    const threatCalls = s1.requests.filter((r) => new URL(r.url).pathname.endsWith('/threats'));
    expect(threatCalls.every((r) => new URL(r.url).searchParams.get('siteIds') === ACME_SITE)).toBe(true);

    const overview = await withTenant(asAdminTx, (tx) => getSentinelOneOverview(tx));
    expect(overview.connection).toMatchObject({ baseUrl: BASE, mappedSites: 1 });
    expect(overview.totals).toMatchObject({ agents: 2, threats: 2, infected: 1, isolated: 1 });
    expect(overview.clients).toHaveLength(1);
    expect(overview.clients[0]).toMatchObject({ organizationId: IDS.orgAcme, threats: 2, infected: 1 });
    // Not mitigated first, and each linked to the documented laptop.
    expect(overview.threats.map((t) => t.id)).toEqual(['7001', '7002']);
    const laptop = (await devices()).find((d) => d.name === 'ACME-LT-04')!;
    expect(overview.threats[0]).toMatchObject({
      name: 'threat-7001.exe', classification: 'Ransomware', mitigationStatus: 'not_mitigated',
      nodeId: laptop.id, computerName: 'ACME-LT-04', consoleUrl: BASE,
    });
    expect(overview.devices.map((d) => d.name)).toEqual(['ACME-LT-04']);
    expect(overview.devices[0]!.issues).toEqual(expect.arrayContaining(['2 active threats', 'Isolated']));

    // Resolved in the console: gone on the next run.
    s1.threats = [threat('7002', LAPTOP as never, { mitigationStatus: 'mitigated' })];
    await makeDue();
    await runSync();
    const after = await withTenant(asAdminTx, (tx) => getSentinelOneOverview(tx));
    expect(after.threats.map((t) => t.id)).toEqual(['7002']);
  });

  it('shows a client-side user their own threats and no connection', async () => {
    s1.sites = SITES;
    s1.agents = [LAPTOP];
    s1.threats = [threat('7101', LAPTOP as never)];
    await configure();
    await mapSite(ACME_SITE, IDS.orgAcme);
    await runSync();

    const acme = await withTenant(
      { tenantId: IDS.tenant1, actorId: IDS.acmeViewer, actorType: 'user' },
      (tx) => getSentinelOneOverview(tx),
    );
    expect(acme.connection).toBeNull();
    expect(acme.threats.map((t) => t.id)).toEqual(['7101']);

    const rival = await withTenant(
      { tenantId: IDS.tenant2, actorId: IDS.admin2, actorType: 'user' },
      (tx) => getSentinelOneOverview(tx),
    );
    expect(rival).toMatchObject({ connection: null, threats: [], clients: [] });
  });

  it('marks the run partial and keeps the last list when threats are refused', async () => {
    s1.sites = SITES;
    s1.agents = [LAPTOP];
    s1.threats = [threat('7201', LAPTOP as never)];
    await configure();
    await mapSite(ACME_SITE, IDS.orgAcme);
    await runSync();

    s1.threatsRefused = true;
    await makeDue();
    await runSync();

    asAdmin();
    const settings = await json<SentinelOneSettings>(await getS1(req('GET', '/api/integrations/sentinelone')));
    expect(settings.runs[0]).toMatchObject({ status: 'partial' });
    expect(settings.runs[0]!.error).toMatch(/Threats could not be read/);
    const overview = await withTenant(asAdminTx, (tx) => getSentinelOneOverview(tx));
    expect(overview.threats.map((t) => t.id)).toEqual(['7201']);
  });

  it('shows nothing synced when SentinelOne is not set up', async () => {
    const overview = await withTenant(asAdminTx, (tx) => getSentinelOneOverview(tx));
    expect(overview).toMatchObject({ connection: null, totals: { agents: 0, threats: 0 }, clients: [] });
  });
});
