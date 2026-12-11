/**
 * Free disk space on the Helm server (1510).
 *
 *   1. THE WORKER MEASURES AND RECORDS, and administrators and audit readers
 *      read it; a client's own staff do not.
 *   2. LOW SPACE IS SAID ONCE A DAY: one host.disk_low audit event, which the
 *      fan-out turns into a bell for people who get "operations".
 *   3. THE WATCHDOG SEES IT, as disk_low or disk_critical.
 */
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { useSessionResolver, type SessionUser } from '../../src/lib/auth/session';
import { withTenant } from '../../src/lib/db/client';
import { connectPools, disconnectPools, IDS, resetDatabase, superuserSql } from './harness';
import { GET as diskRoute, PUT as diskSave } from '../../src/app/api/tenant/disk-space/route';
import { POST as createWatchdog } from '../../src/app/api/integrations/watchdog/route';
import { GET as checkRoute } from '../../src/app/api/watchdog/route';
import { hostDiskJob } from '../../src/workers/host-disk';
import { fanOutNotificationsJob } from '../../src/workers/notifications';
import { PUT as putKinds } from '../../src/app/api/account/notifications/route';
import type { JobContext, JobLogger } from '../../src/workers/runtime';

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));

let currentUser: SessionUser | null = null;
const ADMIN: SessionUser = { id: IDS.admin1, email: 'admin@northwind.test' };
const TECH: SessionUser = { id: IDS.tech1, email: 'tech1@northwind.test' };
const CLIENT: SessionUser = { id: IDS.acmeViewer, email: 'viewer@acme.test' };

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
const quiet: JobLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => quiet };
const ctx: JobContext = { log: quiet, stopping: () => false };

async function su<T>(fn: (sql: ReturnType<typeof superuserSql>) => Promise<T>): Promise<T> {
  const sql = superuserSql();
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}
const lowEvents = () => su(async (sql) => Number((await sql<{ n: string }[]>`
  SELECT count(*) AS n FROM audit_log WHERE tenant_id = ${IDS.tenant1} AND action = 'host.disk_low'
`)[0]!.n));

beforeAll(async () => {
  resetDatabase();
  connectPools();
  useSessionResolver(async () => currentUser);
}, 120_000);
afterAll(async () => {
  await disconnectPools();
});

describe('measuring and reading', () => {
  it('keeps the table closed', async () => {
    await expect(withTenant({ tenantId: IDS.tenant1, actorId: IDS.admin1, actorType: 'user' }, (tx) =>
      tx`SELECT count(*) FROM helm_host_disk`)).rejects.toThrow(/permission denied/);
  });

  it('records what the worker measured, for administrators only', async () => {
    currentUser = ADMIN;
    let { status, body } = await read(await diskRoute(req('GET', '/api/tenant/disk-space')));
    expect(status).toBe(200);
    expect(body.sources).toEqual([]);
    expect(body.setting).toMatchObject({ warnPercent: 10, warnGb: 5, notify: true });

    const result = await hostDiskJob().run(ctx);
    expect(result.counts?.disks).toBeGreaterThan(0);

    ({ status, body } = await read(await diskRoute(req('GET', '/api/tenant/disk-space'))));
    expect(body.sources).toHaveLength(1);
    expect(body.sources[0].source).toBe('worker');
    expect(body.sources[0].databaseBytes).toBeGreaterThan(0);
    expect(body.sources[0].disks[0].holds).toContain('Docker images and containers');
    expect(JSON.stringify(body)).not.toContain('/var/lib');

    // A client's own staff do not see the server; a technician who reads the
    // audit log does, but cannot change the levels.
    currentUser = CLIENT;
    expect((await diskRoute(req('GET', '/api/tenant/disk-space'))).status).toBe(403);
    currentUser = TECH;
    expect((await diskSave(req('PUT', '/api/tenant/disk-space', { warnPercent: 10, warnGb: 5, notify: true }))).status).toBe(403);
  });

  it('refuses a malformed measurement', async () => {
    await expect(su((sql) => sql`SELECT helm.record_host_disk('worker', '[{"key": 1}]'::jsonb, NULL)`))
      .rejects.toThrow(/malformed/);
    await expect(su((sql) => sql`SELECT helm.record_host_disk('somebody', '[]'::jsonb, NULL)`))
      .rejects.toThrow(/not a disk source/);
  });
});

describe('low space', () => {
  it('says so once a day, and the bell hears it', async () => {
    currentUser = ADMIN;
    expect((await diskSave(req('PUT', '/api/tenant/disk-space', { warnPercent: 99, warnGb: 0, notify: true }))).status).toBe(400);
    // No real disk is 10 000 GB free, so every disk is now low.
    const saved = await read(await diskSave(req('PUT', '/api/tenant/disk-space', { warnPercent: 10, warnGb: 10000, notify: true })));
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);

    // The administrator wants the "operations" kind in the bell.
    expect((await putKinds(req('PUT', '/api/account/notifications', { kinds: ['operations'] }))).status).toBe(200);

    expect((await hostDiskJob().run(ctx)).counts?.raised).toBeGreaterThanOrEqual(1);
    expect(await lowEvents()).toBe(1);
    expect((await hostDiskJob().run(ctx)).counts?.raised).toBe(0);
    expect(await lowEvents()).toBe(1);

    await fanOutNotificationsJob().run(ctx);
    const bell = await su((sql) => sql<{ subject: string }[]>`
      SELECT subject FROM user_notification WHERE tenant_id = ${IDS.tenant1} AND user_id = ${IDS.admin1}
        AND kind = 'operations'
    `);
    expect(bell.map((b) => b.subject).join('\n')).toMatch(/The Helm server is low on disk space: .+ free of .+ on the /);
  });

  it('stays quiet when notices are off', async () => {
    currentUser = ADMIN;
    await diskSave(req('PUT', '/api/tenant/disk-space', { warnPercent: 10, warnGb: 10000, notify: false }));
    await hostDiskJob().run(ctx);
    expect(await lowEvents()).toBe(1);
  });

  it('is in the watchdog answer', async () => {
    currentUser = ADMIN;
    const made = await read(await createWatchdog(req('POST', '/api/integrations/watchdog', { name: 'disk test' })));
    const { body } = await read(await checkRoute(new NextRequest('https://helm.test/api/watchdog', {
      headers: { authorization: `Bearer ${made.body.token}` },
    })));
    expect(body.disks.length).toBeGreaterThan(0);
    expect(body.problems.map((p: { code: string }) => p.code)).toContain('disk_low');

    await diskSave(req('PUT', '/api/tenant/disk-space', { warnPercent: 0, warnGb: 0, notify: true }));
    const after = await read(await checkRoute(new NextRequest('https://helm.test/api/watchdog', {
      headers: { authorization: `Bearer ${made.body.token}` },
    })));
    expect(after.body.problems.map((p: { code: string }) => p.code).filter((c: string) => c.startsWith('disk'))).toEqual([]);
  });
});
