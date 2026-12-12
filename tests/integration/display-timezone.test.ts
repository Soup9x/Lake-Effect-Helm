/**
 * The zone dates are shown in (1580): a team default on the tenant, a person's
 * own choice on app_user winning over it, resolved with the membership lookup
 * every page already makes.
 */
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { useSessionResolver, type SessionUser } from '../../src/lib/auth/session';
import { connectPools, disconnectPools, IDS, resetDatabase, superuserSql } from './harness';
import { PATCH as patchTenant } from '../../src/app/api/tenant/route';
import { getServerIdentity } from '../../src/lib/auth/server-identity';

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));

let currentUser: SessionUser | null = null;
const ADMIN = { id: IDS.admin1, email: 'admin@northwind.test' };

const patch = (payload: unknown) =>
  patchTenant(new NextRequest(new Request('http://helm.test/api/tenant', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })));

async function reset(): Promise<void> {
  const sql = superuserSql();
  try {
    await sql`UPDATE app_user SET timezone = NULL`;
    await sql`UPDATE tenant SET timezone = 'America/New_York'`;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

beforeAll(async () => {
  resetDatabase();
  connectPools();
  useSessionResolver(async () => currentUser);
}, 120_000);

afterEach(async () => { currentUser = null; await reset(); });
afterAll(async () => { await disconnectPools(); });

describe('which zone a page shows dates in', () => {
  it('is the team default, Eastern, when the person has not chosen one', async () => {
    currentUser = ADMIN;
    expect((await getServerIdentity()).displayTimezone).toBe('America/New_York');
  });

  it('is the person\'s own choice when they have one', async () => {
    const sql = superuserSql();
    try {
      await sql`UPDATE app_user SET timezone = 'Europe/London' WHERE id = ${IDS.admin1}::uuid`;
    } finally {
      await sql.end({ timeout: 5 });
    }
    currentUser = ADMIN;
    expect((await getServerIdentity()).displayTimezone).toBe('Europe/London');
  });
});

describe('setting the team default', () => {
  it('saves a zone the server knows, and pages follow it', async () => {
    currentUser = ADMIN;
    const response = await patch({ timezone: 'America/Chicago' });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { tenant: { timezone: string } };
    expect(body.tenant.timezone).toBe('America/Chicago');
    expect((await getServerIdentity()).displayTimezone).toBe('America/Chicago');
  });

  it('refuses a zone the server does not know', async () => {
    currentUser = ADMIN;
    const response = await patch({ timezone: 'Mars/Olympus_Mons' });
    expect(response.status).toBe(400);
  });

  it('leaves the zone alone when only the name changes', async () => {
    currentUser = ADMIN;
    await patch({ timezone: 'America/Denver' });
    const response = await patch({ name: 'Northwind' });
    const body = (await response.json()) as { tenant: { timezone: string } };
    expect(body.tenant.timezone).toBe('America/Denver');
  });
});
