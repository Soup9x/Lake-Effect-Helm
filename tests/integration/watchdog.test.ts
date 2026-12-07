/**
 * Watchdog tokens and GET /api/watchdog (1440).
 *
 *   1. THE TABLE IS CLOSED, and tokens are tenant:write's to list, make, revoke
 *      and delete. The token is shown once.
 *   2. THE ANSWER NAMES NOBODY: no client, connection or tenant name, only
 *      worker jobs and providers.
 *   3. IT SEES THE WORKER: no heartbeat, a stale one, and late syncs.
 *   4. EVERY "NO" LOOKS THE SAME: missing, wrong, malformed and revoked tokens
 *      all get the same 401.
 */
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { useSessionResolver, type SessionUser } from '../../src/lib/auth/session';
import { withTenant } from '../../src/lib/db/client';
import { connectPools, disconnectPools, IDS, resetDatabase, superuserSql } from './harness';
import { GET as listRoute, POST as createRoute } from '../../src/app/api/integrations/watchdog/route';
import { DELETE as revokeRoute } from '../../src/app/api/integrations/watchdog/[tokenId]/route';
import { GET as checkRoute } from '../../src/app/api/watchdog/route';

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));

let currentUser: SessionUser | null = null;
const ADMIN: SessionUser = { id: IDS.admin1, email: 'admin@northwind.test' };
const TECH: SessionUser = { id: IDS.tech1, email: 'tech1@northwind.test' };

const req = (method: string, url: string, payload?: unknown) =>
  new NextRequest(new Request(`https://helm.test${url}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  }));
async function read(response: Response): Promise<{ status: number; body: Record<string, any> }> {
  const raw = await response.text();
  return { status: response.status, body: raw ? (JSON.parse(raw) as Record<string, any>) : {} };
}
const check = (token: string | null, query = '') =>
  checkRoute(new NextRequest(`https://helm.test/api/watchdog${query}`, {
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
  }));
async function make(name: string): Promise<{ id: string; token: string }> {
  currentUser = ADMIN;
  const { status, body } = await read(await createRoute(req('POST', '/api/integrations/watchdog', { name })));
  expect(status, JSON.stringify(body)).toBe(200);
  return { id: body.id, token: body.token };
}
async function asSuperuser(fn: (sql: ReturnType<typeof superuserSql>) => Promise<unknown>) {
  const sql = superuserSql();
  try {
    await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

beforeAll(async () => {
  resetDatabase();
  connectPools();
  useSessionResolver(async () => currentUser);
}, 120_000);
afterAll(async () => {
  await disconnectPools();
});

describe('managing tokens', () => {
  it('keeps the table closed and the routes to tenant:write', async () => {
    await expect(withTenant({ tenantId: IDS.tenant1, actorId: IDS.admin1, actorType: 'user' }, (tx) =>
      tx`SELECT count(*) FROM watchdog_token`)).rejects.toThrow(/permission denied/);
    currentUser = TECH;
    expect((await listRoute(req('GET', '/api/integrations/watchdog'))).status).toBe(403);
    expect((await createRoute(req('POST', '/api/integrations/watchdog', { name: 'x' }))).status).toBe(403);
  });

  it('shows the token once, then only its prefix', async () => {
    const { token } = await make('Cloudflare watchdog');
    expect(token).toMatch(/^helm_wd_[A-Za-z0-9]{8}\.[A-Za-z0-9_-]{43}$/);
    const { body } = await read(await listRoute(req('GET', '/api/integrations/watchdog')));
    const row = body.tokens.find((t: any) => t.name === 'Cloudflare watchdog');
    expect(row.prefix).toBe(token.split('.')[0]);
    expect(JSON.stringify(body)).not.toContain(token.split('.')[1]);
  });

  it('deletes only a revoked token', async () => {
    const { id } = await make('Old');
    const del = (permanently: boolean) => revokeRoute(
      req('DELETE', `/api/integrations/watchdog/${id}${permanently ? '?permanently=1' : ''}`),
      { params: Promise.resolve({ tokenId: id }) },
    );
    currentUser = ADMIN;
    expect((await del(true)).status).toBeGreaterThanOrEqual(400);
    expect((await del(false)).status).toBe(200);
    const { status, body } = await read(await del(true));
    expect(status).toBe(200);
    expect(body.tokens.some((t: any) => t.id === id)).toBe(false);
  });
});

describe('the check', () => {
  it('says the worker never checked in, then that it is fine, then that it went quiet', async () => {
    const { token } = await make('Worker');
    await asSuperuser((sql) => sql`DELETE FROM helm_worker_heartbeat`);
    let { status, body } = await read(await check(token));
    expect(status).toBe(200);
    expect(body.status).toBe('problem');
    expect(body.problems.map((p: any) => p.code)).toEqual(['worker_never']);
    expect((await check(token, '?strict=1')).status).toBe(503);

    await asSuperuser((sql) => sql`
      INSERT INTO helm_worker_heartbeat (instance, started_at, seen_at, running)
      VALUES ('test:1', now() - interval '1 hour', now(), ${sql.json({ 'm365.sync': { since: new Date().toISOString(), phase: 'running' } })})`);
    ({ status, body } = await read(await check(token, '?strict=1')));
    expect(status).toBe(200);
    expect(body).toMatchObject({ status: 'ok', problems: [] });
    expect(body.worker.jobs[0].name).toBe('m365.sync');

    await asSuperuser((sql) => sql`UPDATE helm_worker_heartbeat SET seen_at = now() - interval '10 minutes'`);
    ({ body } = await read(await check(token)));
    expect(body.problems.map((p: any) => p.code)).toEqual(['worker_silent']);
  });

  it('flags a late sync by provider without naming the client or the connection', async () => {
    const { token } = await make('Syncs');
    await asSuperuser(async (sql) => {
      await sql`UPDATE helm_worker_heartbeat SET seen_at = now()`;
      await sql`
        INSERT INTO integration_connection (tenant_id, provider, display_name, base_url, sync_enabled,
                                            sync_interval_minutes, last_sync_at, consecutive_failures)
        VALUES (${IDS.tenant1}::uuid, 'action1', 'Acme Manufacturing Action1', 'https://app.action1.com', true,
                60, now() - interval '3 hours', 0)`;
      // Another tenant's late sync is not this token's business.
      await sql`
        INSERT INTO integration_connection (tenant_id, provider, display_name, base_url, sync_enabled, sync_interval_minutes, last_sync_at)
        VALUES (${IDS.tenant2}::uuid, 'sentinelone', 'Rival SentinelOne', 'https://usea1-msp.sentinelone.net', true, 60, now() - interval '9 hours')`;
    });
    const response = await check(token);
    const raw = await response.text();
    const body = JSON.parse(raw);
    expect(body.problems.map((p: any) => p.code)).toEqual(['sync_late']);
    expect(body.problems[0].message).toBe('Action1 sync is 2 hours overdue and has not started.');
    for (const secret of ['Acme', 'Northwind', 'Rival', IDS.orgAcme, IDS.tenant1]) {
      expect(raw, secret).not.toContain(secret);
    }
  });

  it('answers missing, wrong, malformed and revoked tokens the same way, and counts real uses', async () => {
    const { id, token } = await make('Short-lived');
    await check(token);
    currentUser = ADMIN;
    const { body: listed } = await read(await listRoute(req('GET', '/api/integrations/watchdog')));
    expect(listed.tokens.find((t: any) => t.id === id).useCount).toBe(1);

    expect((await revokeRoute(req('DELETE', `/api/integrations/watchdog/${id}`), {
      params: Promise.resolve({ tokenId: id }),
    })).status).toBe(200);

    const wrongSecret = `${token.split('.')[0]}.${'A'.repeat(43)}`;
    const answers = await Promise.all([check(token), check(wrongSecret), check('nonsense'), check(null)]
      .map(async (p) => { const r = await p; return { status: r.status, auth: r.headers.get('www-authenticate'), body: await r.text() }; }));
    for (const a of answers) {
      expect(a).toEqual(answers[0]);
      expect(a.status).toBe(401);
      expect(a.auth).toContain('helm-watchdog');
    }
  });
});
