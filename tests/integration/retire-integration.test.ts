/**
 * Retiring an integration (1370), through the real route.
 *
 *   AUTHORITY      integration:rmm:manage, and the provider's name typed back.
 *   PREVIEW        counts what would happen and changes nothing.
 *   SHARED KEPT    a device SentinelOne also links stays active, keeps its
 *                  SentinelOne link, and SentinelOne takes over the fields
 *                  NinjaOne still owned — not one a person edited.
 *   ONLY-NINJA     a device only NinjaOne knew and created is archived; one a
 *                  person documented first stays.
 *   FORGOTTEN      the connection, its links, mapping and secret are gone.
 */
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { useSessionResolver, type SessionUser } from '../../src/lib/auth/session';
import { resetServices, setKekProvider } from '../../src/lib/services';
import {
  IDS, buildHarness, connectPools, disconnectPools, resetDatabase, superuserSql, type Harness,
} from './harness';
import { GET as preview, POST as retire } from '../../src/app/api/integrations/retire/route';
import type { RetirePreview, RetireResult } from '../../src/lib/integrations/retire';

let h: Harness;
let currentUser: SessionUser | null = null;
const asAdmin = () => { currentUser = { id: IDS.admin1, email: 'admin@northwind.test' }; };
const asTech = () => { currentUser = { id: IDS.tech1, email: 'tech1@northwind.test' }; };

const req = (method: string, path: string, payload?: unknown) =>
  new NextRequest(new Request(`https://helm.test${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  }));

async function su<T>(fn: (sql: ReturnType<typeof superuserSql>) => Promise<T>): Promise<T> {
  const sql = superuserSql();
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const NINJA = 'c1000000-0000-0000-0000-000000000001';
const S1 = 'c1000000-0000-0000-0000-000000000002';
const SECRET = 'c1000000-0000-0000-0000-0000000000aa';
const node = (n: number) => `c2000000-0000-0000-0000-00000000000${n}`;
const ONLY_NINJA = node(1);
const SHARED = node(2);
const BY_HAND = node(3);
const SHARED_EDITED = node(4);

beforeAll(async () => {
  resetDatabase();
  connectPools();
  h = buildHarness();
  resetServices();
  setKekProvider(h.kek);
  useSessionResolver(async () => currentUser);

  await su(async (sql) => {
    const t = IDS.tenant1;
    await sql`
      INSERT INTO secret (id, tenant_id, organization_id, kind, label, sensitivity)
      VALUES (${SECRET}, ${t}, ${IDS.orgInternal}, 'api_key', 'NinjaOne API client secret', 'elevated')`;
    await sql`
      INSERT INTO integration_connection (id, tenant_id, provider, display_name, base_url, credential_secret_ids, sync_enabled, status)
      VALUES (${NINJA}, ${t}, 'ninja_one', 'NinjaOne', 'https://us2.ninjarmm.com', ${sql.json({ client_secret: SECRET })}, false, 'disabled'),
             (${S1}, ${t}, 'sentinelone', 'SentinelOne', 'https://usea1-msp.sentinelone.net', '{}', true, 'active')`;
    await sql`
      INSERT INTO ninja_organization (tenant_id, connection_id, ninja_org_id, name, organization_id)
      VALUES (${t}, ${NINJA}, '7', 'Acme', ${IDS.orgAcme})`;

    const devices: [string, string, string | null, string, string][] = [
      // id, name, created_by, hostname, rmm id
      [ONLY_NINJA, 'ACME-OLD-PC', null, 'acme-old-pc', '101'],
      [SHARED, 'ACME-FS01', null, 'acme-fs01', '102'],
      [BY_HAND, 'Reception printer PC', IDS.admin1, 'reception', '103'],
      [SHARED_EDITED, 'ACME-LT-04', null, 'renamed-by-a-person', '104'],
    ];
    for (const [id, name, createdBy, hostname, rmm] of devices) {
      await sql`
        INSERT INTO asset_node (id, tenant_id, organization_id, node_type, name, created_by)
        VALUES (${id}, ${t}, ${IDS.orgAcme}, 'device', ${name}, ${createdBy})`;
      await sql`
        INSERT INTO device (id, tenant_id, node_type, device_type, hostname, serial_number, model, rmm_device_id)
        VALUES (${id}, ${t}, 'device', 'workstation', ${hostname}, ${`SER-${rmm}`}, 'OptiPlex 7090', ${rmm})`;
      const applied = {
        hostname: id === SHARED_EDITED ? 'acme-lt-04' : hostname,
        serial_number: `SER-${rmm}`,
        model: 'OptiPlex 7090',
        rmm_device_id: rmm,
      };
      await sql`
        INSERT INTO external_identity (tenant_id, connection_id, node_id, external_id, external_type, applied, profile)
        VALUES (${t}, ${NINJA}, ${id}, ${rmm}, 'ninja_device', ${sql.json(applied)}, ${sql.json({ offline: true })})`;
    }
    for (const id of [SHARED, SHARED_EDITED]) {
      await sql`
        INSERT INTO external_identity (tenant_id, connection_id, node_id, external_id, external_type, applied)
        VALUES (${t}, ${S1}, ${id}, ${`s1-${id}`}, 'sentinelone_agent', '{}')`;
    }
  });
}, 180_000);

afterAll(async () => {
  await disconnectPools();
});

describe('retiring NinjaOne', () => {
  it('is refused without integration:rmm:manage', async () => {
    asTech();
    expect((await preview(req('GET', '/api/integrations/retire?provider=ninja_one'))).status).toBe(403);
    expect((await retire(req('POST', '/api/integrations/retire', { provider: 'ninja_one', confirm: 'NinjaOne' }))).status).toBe(403);
  });

  it('previews what would happen and changes nothing', async () => {
    asAdmin();
    const response = await preview(req('GET', '/api/integrations/retire?provider=ninja_one'));
    expect(response.status).toBe(200);
    const p = (await response.json()) as RetirePreview;
    expect(p).toMatchObject({
      label: 'NinjaOne', linked: 4, shared: 2, toArchive: 1, keptDocumentedByHand: 1, running: false,
    });
    expect(p.archiveSample).toEqual([{ name: 'ACME-OLD-PC', client: expect.any(String) }]);
    expect(p.sharedWith).toEqual([expect.objectContaining({ label: 'SentinelOne', devices: 2 })]);
    expect(p.otherIntegrations.map((o) => o.label)).toEqual(['SentinelOne']);

    const [still] = await su((sql) => sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM external_identity WHERE connection_id = ${NINJA}`);
    expect(still?.n).toBe(4);
  });

  it('refuses without the name typed back', async () => {
    asAdmin();
    const response = await retire(req('POST', '/api/integrations/retire', { provider: 'ninja_one', confirm: 'yes' }));
    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).toMatch(/type NinjaOne to confirm/);
  });

  it('keeps shared devices, archives NinjaOne-only ones, and forgets NinjaOne', async () => {
    asAdmin();
    const response = await retire(req('POST', '/api/integrations/retire', { provider: 'ninja_one', confirm: 'ninjaone' }));
    expect(response.status).toBe(200);
    const result = (await response.json()) as RetireResult;
    expect(result).toMatchObject({ linked: 4, shared: 2, archived: 1, rmmIdsCleared: 4 });

    await su(async (sql) => {
      const rows = await sql<{ id: string; archived: boolean; rmm_device_id: string | null; hostname: string }[]>`
        SELECT n.id, n.archived_at IS NOT NULL AS archived, d.rmm_device_id, d.hostname::text AS hostname
        FROM asset_node n JOIN device d ON d.id = n.id
        WHERE n.id IN (${ONLY_NINJA}, ${SHARED}, ${BY_HAND}, ${SHARED_EDITED})`;
      const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
      expect(byId[ONLY_NINJA]!.archived).toBe(true);
      expect(byId[SHARED]!.archived).toBe(false);
      expect(byId[BY_HAND]!.archived).toBe(false);
      expect(byId[SHARED_EDITED]!.archived).toBe(false);
      expect(rows.every((r) => r.rmm_device_id === null)).toBe(true);
      expect(byId[SHARED_EDITED]!.hostname).toBe('renamed-by-a-person');

      // SentinelOne now owns what NinjaOne still did, and not the person's edit.
      const s1 = await sql<{ node_id: string; applied: Record<string, unknown> }[]>`
        SELECT node_id, applied FROM external_identity WHERE connection_id = ${S1} ORDER BY node_id`;
      const applied = Object.fromEntries(s1.map((r) => [r.node_id, r.applied]));
      expect(applied[SHARED]).toEqual({ hostname: 'acme-fs01', serial_number: 'SER-102', model: 'OptiPlex 7090' });
      expect(applied[SHARED_EDITED]).toEqual({ serial_number: 'SER-104', model: 'OptiPlex 7090' });

      const [left] = await sql<{ conns: number; links: number; orgs: number; secret_deleted: boolean; audits: number }[]>`
        SELECT (SELECT count(*)::int FROM integration_connection WHERE id = ${NINJA}) AS conns,
               (SELECT count(*)::int FROM external_identity WHERE external_type = 'ninja_device') AS links,
               (SELECT count(*)::int FROM ninja_organization) AS orgs,
               (SELECT deleted_at IS NOT NULL FROM secret WHERE id = ${SECRET}) AS secret_deleted,
               (SELECT count(*)::int FROM audit_log WHERE action = 'integration.retired') AS audits`;
      expect(left).toEqual({ conns: 0, links: 0, orgs: 0, secret_deleted: true, audits: 1 });

      const [kept] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM integration_connection WHERE id = ${S1}`;
      expect(kept!.n).toBe(1);
    });
  });

  it('answers not set up once retired', async () => {
    asAdmin();
    expect((await preview(req('GET', '/api/integrations/retire?provider=ninja_one'))).status).toBe(404);
  });
});
