/**
 * Address lookup (1480), through the real routes, with Google and
 * OpenStreetMap answered by a stub fetch.
 *
 *   OFF BY DEFAULT   nothing is asked of anybody until an administrator says so.
 *   AUTHORITY        tenant:write to change it; asset:write to search.
 *   NOTHING BAD      a key Google refuses is not saved.
 *   CONTAINMENT      only the search text is sent; the key lives in the MSP's
 *                    own organisation and every search that opens it is a
 *                    secret.revealed row; it is not readable as an integration
 *                    credential once Google is turned off.
 *   NOTHING SAVED    a search writes no location.
 *   FALLBACK         OpenStreetMap is asked when Google finds nothing.
 */
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { useSessionResolver, type SessionUser } from '../../src/lib/auth/session';
import { resetServices, setKekProvider } from '../../src/lib/services';
import { IDS, buildHarness, connectPools, disconnectPools, resetDatabase, superuserSql, type Harness } from './harness';
import { GET as getSettings, PUT as putSettings } from '../../src/app/api/integrations/place-lookup/route';
import { POST as search } from '../../src/app/api/places/search/route';

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));

let h: Harness;
let currentUser: SessionUser | null = null;
const ADMIN: SessionUser = { id: IDS.admin1, email: 'admin@northwind.test' };
const TECH: SessionUser = { id: IDS.tech1, email: 'tech1@northwind.test' };
const ACME_ADMIN: SessionUser = { id: IDS.acmeAdmin, email: 'it@acme.test' };

const KEY = 'AIzaSyTESTKEY_that-must-never-appear0';

const req = (method: string, path: string, payload?: unknown) =>
  new NextRequest(new Request(`https://helm.test${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  }));
async function read(response: Response): Promise<{ status: number; body: Record<string, any> }> {
  const raw = await response.text();
  return { status: response.status, body: raw ? (JSON.parse(raw) as Record<string, any>) : {} };
}

/** What the stub map services were sent, and what Google answers. */
const stub = {
  googleRefuses: false,
  googleEmpty: false,
  calls: [] as { url: string; headers: Record<string, string>; body: string | null }[],
};

const BAKER = {
  id: 'ChIJbaker',
  displayName: { text: 'Baker Auto of Granville' },
  formattedAddress: '100 Main St, Granville, OH 43023, USA',
  addressComponents: [
    { longText: '100', types: ['street_number'] },
    { longText: 'Main Street', shortText: 'Main St', types: ['route'] },
    { longText: 'Granville', types: ['locality'] },
    { longText: 'Ohio', shortText: 'OH', types: ['administrative_area_level_1'] },
    { longText: 'United States', shortText: 'US', types: ['country'] },
    { longText: '43023', types: ['postal_code'] },
  ],
  timeZone: { id: 'America/New_York' },
};

function stubFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const headers = (init?.headers ?? {}) as Record<string, string>;
  stub.calls.push({ url, headers, body: typeof init?.body === 'string' ? init.body : null });
  if (url.startsWith('https://places.googleapis.com/')) {
    if (stub.googleRefuses || headers['x-goog-api-key'] !== KEY) {
      return Promise.resolve(new Response(JSON.stringify({ error: { message: 'API key not valid.' } }), { status: 400 }));
    }
    return Promise.resolve(new Response(JSON.stringify(stub.googleEmpty ? {} : { places: [BAKER] }), { status: 200 }));
  }
  if (url.startsWith('https://nominatim.openstreetmap.org/')) {
    return Promise.resolve(new Response(JSON.stringify([{
      place_id: 9, osm_type: 'way', osm_id: 10, name: 'Baker Auto', display_name: 'Baker Auto, Granville',
      address: { road: 'Main Street', village: 'Granville', 'ISO3166-2-lvl4': 'US-OH', country_code: 'us' },
    }]), { status: 200 }));
  }
  return Promise.reject(new TypeError(`unexpected fetch ${url}`));
}

async function su<T>(fn: (sql: ReturnType<typeof superuserSql>) => Promise<T>): Promise<T> {
  const sql = superuserSql();
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const save = (body: Record<string, unknown>) => {
  currentUser = ADMIN;
  return putSettings(req('PUT', '/api/integrations/place-lookup', body)).then(read);
};
const lookup = (user: SessionUser, body: Record<string, unknown>) => {
  currentUser = user;
  return search(req('POST', '/api/places/search', body)).then(read);
};

beforeAll(async () => {
  resetDatabase();
  connectPools();
  h = buildHarness();
  resetServices();
  setKekProvider(h.kek);
  useSessionResolver(async () => currentUser);
  await h.keys.provision(IDS.tenant1, IDS.admin1, { reason: 'place lookup tests' });
  vi.stubGlobal('fetch', vi.fn(stubFetch));
}, 180_000);

afterEach(() => {
  currentUser = null;
  stub.googleRefuses = false;
  stub.googleEmpty = false;
  stub.calls = [];
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await disconnectPools();
});

describe('address lookup', () => {
  it('is off until somebody turns it on, and asks nobody', async () => {
    currentUser = TECH;
    const settings = await read(await getSettings(req('GET', '/api/integrations/place-lookup')));
    expect(settings.body).toMatchObject({ googleEnabled: false, googleKeySet: false, osmEnabled: false });

    const { status, body } = await lookup(TECH, { organizationId: IDS.orgAcme });
    expect(status).toBe(400);
    expect(body.error.details.remedy).toContain('Address lookup');
    expect(stub.calls).toHaveLength(0);
  });

  it('is changed only by a tenant administrator', async () => {
    currentUser = TECH;
    const { status } = await read(await putSettings(req('PUT', '/api/integrations/place-lookup', {
      googleEnabled: false, osmEnabled: true,
    })));
    expect(status).toBe(403);
  });

  it('does not save a key Google refuses', async () => {
    stub.googleRefuses = true;
    const { status, body } = await save({ googleEnabled: true, apiKey: KEY, osmEnabled: false });
    expect(status).toBe(400);
    expect(body.error.message).toContain('Nothing was saved');
    expect(await su((sql) => sql`SELECT 1 FROM place_lookup_setting`)).toHaveLength(0);
    expect(await su((sql) => sql`SELECT 1 FROM secret WHERE label LIKE 'Google Maps%'`)).toHaveLength(0);
  });

  it('tries a new key with a landmark, then keeps it in the MSP\'s own organisation', async () => {
    const { status, body } = await save({ googleEnabled: true, apiKey: KEY, osmEnabled: false });
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({ googleEnabled: true, googleKeySet: true, tested: true });
    expect(JSON.stringify(body)).not.toContain(KEY);
    expect(JSON.parse(stub.calls[0]!.body!).textQuery).toBe('Statue of Liberty');

    const [secret] = await su((sql) => sql<{ organization_id: string; kind: string; min_role_rank: number }[]>`
      SELECT organization_id, kind::text AS kind, min_role_rank FROM secret WHERE label LIKE 'Google Maps%'
    `);
    expect(secret).toEqual({ organization_id: IDS.orgInternal, kind: 'api_key', min_role_rank: 40 });
  });

  it('lets a technician search by the client\'s name, sending only that, and saves nothing', async () => {
    const sitesBefore = await su((sql) => sql`SELECT id FROM site`);
    const { status, body } = await lookup(TECH, { organizationId: IDS.orgAcme, siteName: 'Granville' });
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.source).toBe('google');
    expect(body.results[0]).toMatchObject({
      name: 'Baker Auto of Granville', addressLine1: '100 Main St', city: 'Granville', region: 'OH',
      postalCode: '43023', country: 'US', timezone: 'America/New_York',
    });

    // The client's name and the location's, and nothing else about the client.
    const sent = JSON.parse(stub.calls[0]!.body!);
    const [acme] = await su((sql) => sql<{ name: string }[]>`SELECT name FROM organization WHERE id = ${IDS.orgAcme}`);
    expect(sent.textQuery).toBe(`${acme!.name} Granville`);
    expect(stub.calls[0]!.body).not.toContain(IDS.orgAcme);
    expect(stub.calls[0]!.headers['x-goog-fieldmask']).not.toContain('nationalPhoneNumber');

    expect(await su((sql) => sql`SELECT id FROM site`)).toHaveLength(sitesBefore.length);

    // One audited reveal, saying why.
    const reveals = await su((sql) => sql<{ reason: string | null }[]>`
      SELECT reason FROM audit_log
      WHERE action = 'secret.revealed' AND actor_id = ${IDS.tech1} AND metadata ->> 'purpose' = 'integration'
    `);
    expect(reveals.map((r) => r.reason)).toEqual(['Address lookup']);
  });

  it('refuses a client\'s own staff', async () => {
    const { status } = await lookup(ACME_ADMIN, { query: 'Baker Auto' });
    expect(status).toBe(403);
    expect(stub.calls).toHaveLength(0);
  });

  it('asks OpenStreetMap when Google finds nothing, if allowed', async () => {
    stub.googleEmpty = true;
    let res = await lookup(TECH, { query: 'Baker Auto Granville' });
    expect(res.body.results).toEqual([]);
    expect(stub.calls.some((c) => c.url.includes('nominatim'))).toBe(false);

    await save({ googleEnabled: true, osmEnabled: true });
    stub.calls = [];
    res = await lookup(TECH, { query: 'Baker Auto Granville' });
    expect(res.body.source).toBe('osm');
    expect(res.body.results[0]).toMatchObject({ name: 'Baker Auto', city: 'Granville', region: 'OH' });
    expect(res.body.notices.join(' ')).toContain('OpenStreetMap');
    const osm = stub.calls.find((c) => c.url.includes('nominatim'))!;
    expect(osm.headers['user-agent']).toBe('havron-helm/1 (+address-lookup)');
  });

  it('stops treating the key as an integration credential when Google is off, and forgets it on request', async () => {
    await save({ googleEnabled: false, osmEnabled: true });
    const res = await lookup(TECH, { query: 'Baker Auto Granville' });
    expect(res.body.source).toBe('osm');
    expect(stub.calls.some((c) => c.url.includes('googleapis'))).toBe(false);

    const [row] = await su((sql) => sql<{ id: string }[]>`SELECT id FROM secret WHERE label LIKE 'Google Maps%'`);
    const id = row!.id;
    // In a real tenant context: since 1570 a setting no longer makes one.
    const [allowed] = await su((sql) => sql.begin(async (tx) => {
      await tx`SELECT helm.set_session_context(${IDS.tenant1}::uuid, ${IDS.admin1}::uuid)`;
      return tx<{ ok: boolean }[]>`SELECT helm.is_integration_credential(${id}::uuid) AS ok`;
    }));
    expect(allowed?.ok).toBe(false);

    const { body } = await save({ googleEnabled: false, removeKey: true, osmEnabled: false });
    expect(body).toMatchObject({ googleKeySet: false, osmEnabled: false });
  });
});
