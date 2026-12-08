/**
 * Pointing a selection at a client's location (POST /api/bulk/location).
 *
 * Behind "Move to location…" on Configurations, the other entry lists and
 * Contacts. The refusals matter most: another client's location, or a
 * selection reaching into another client, moves NOTHING.
 */
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { useSessionResolver, type SessionUser } from '../../src/lib/auth/session';
import { resetServices, setKekProvider } from '../../src/lib/services';
import {
  buildHarness, connectPools, disconnectPools, IDS, resetDatabase, superuserSql, type Harness,
} from './harness';
import { POST as bulkLocation } from '../../src/app/api/bulk/location/route';

let h: Harness;
let currentUser: SessionUser | null = null;

const post = (payload: unknown) =>
  new NextRequest(new Request('http://helm.test/api/bulk/location', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }));

async function su<T>(fn: (sql: ReturnType<typeof superuserSql>) => Promise<T>): Promise<T> {
  const sql = superuserSql();
  try { return await fn(sql); } finally { await sql.end({ timeout: 5 }); }
}

const site = (name: string, org: string) =>
  su(async (sql) => (await sql<{ id: string }[]>`
    INSERT INTO site (tenant_id, organization_id, name)
    VALUES (${IDS.tenant1}::uuid, ${org}::uuid, ${name}) RETURNING id`)[0]!.id);

const devices = (org: string) =>
  su(async (sql) => (await sql<{ id: string }[]>`
    SELECT id FROM asset_node WHERE organization_id = ${org}::uuid AND node_type = 'device'
      AND archived_at IS NULL ORDER BY id`).map((r) => r.id));

const contact = (org: string) =>
  su(async (sql) => (await sql<{ id: string }[]>`
    INSERT INTO contact (tenant_id, organization_id, first_name, last_name)
    VALUES (${IDS.tenant1}::uuid, ${org}::uuid, 'Pat', 'Lee') RETURNING id`)[0]!.id);

const siteOf = (table: 'asset_node' | 'contact', id: string) =>
  su(async (sql) => (await sql.unsafe<{ site_id: string | null }[]>(
    `SELECT site_id FROM ${table} WHERE id = $1`, [id]))[0]?.site_id ?? null);

beforeAll(async () => {
  resetDatabase();
  connectPools();
  h = buildHarness();
  resetServices();
  setKekProvider(h.kek);
  useSessionResolver(async () => currentUser);
}, 120_000);

beforeEach(() => {
  currentUser = { id: IDS.admin1, email: 'admin@northwind.test' };
});

afterAll(async () => {
  resetServices();
  await disconnectPools();
});

describe('moving to a location', () => {
  it('points every selected configuration at the location, then clears it', async () => {
    const lowell = await site('Lowell', IDS.orgAcme);
    const ids = await devices(IDS.orgAcme);
    expect(ids.length).toBeGreaterThan(0);

    const response = await bulkLocation(post({ target: 'node', ids, siteId: lowell }));
    expect(response.status, await response.clone().text()).toBe(200);
    for (const id of ids) expect(await siteOf('asset_node', id)).toBe(lowell);

    const cleared = await bulkLocation(post({ target: 'node', ids, siteId: null }));
    expect(cleared.status).toBe(200);
    for (const id of ids) expect(await siteOf('asset_node', id)).toBeNull();
  });

  it('moves contacts too', async () => {
    const hq = await site('HQ', IDS.orgAcme);
    const pat = await contact(IDS.orgAcme);
    const response = await bulkLocation(post({ target: 'contact', ids: [pat], siteId: hq }));
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await siteOf('contact', pat)).toBe(hq);
  });

  it("refuses the whole selection when any of it is another client's", async () => {
    const acmeSite = await site('Plant 2', IDS.orgAcme);
    const [acmeDevice] = await devices(IDS.orgAcme);
    const [globexDevice] = await devices(IDS.orgGlobex);

    const response = await bulkLocation(post({ target: 'node', ids: [acmeDevice, globexDevice], siteId: acmeSite }));
    expect(response.status).toBe(403);
    expect(await siteOf('asset_node', acmeDevice!)).not.toBe(acmeSite);
    expect(await siteOf('asset_node', globexDevice!)).not.toBe(acmeSite);
  });

  it('refuses a location that does not exist', async () => {
    const ids = await devices(IDS.orgAcme);
    const response = await bulkLocation(post({
      target: 'node', ids, siteId: '00000000-0000-4000-8000-000000000000',
    }));
    expect(response.status).toBe(400);
  });
});
