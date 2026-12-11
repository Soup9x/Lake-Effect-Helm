/**
 * The watchdog (1440): Helm's assessment, and the Cloudflare Worker that
 * calls it (watchdog/worker.js).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assessWatchdog, bearerToken, mintWatchdogToken, parseWatchdogToken, type WatchdogFacts } from '../../src/lib/watchdog/status';
// Plain JavaScript, pasted into Cloudflare as it is.
import watchdog from '../../watchdog/worker.js';

const NOW = '2026-12-07T12:00:00.000Z';
const ago = (minutes: number) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const facts = (over: Partial<WatchdogFacts> = {}): WatchdogFacts => ({
  now: NOW,
  worker: { seenAt: ago(0.25), startedAt: ago(600), running: {}, lockedOut: {} },
  syncs: [],
  ...over,
});
const codes = (f: WatchdogFacts) => assessWatchdog(f).problems.map((p) => p.code);

describe('tokens', () => {
  it('mints helm_wd_ tokens that parse back, and reads them from a bearer header', () => {
    const { token, prefix } = mintWatchdogToken();
    expect(token).toMatch(/^helm_wd_[A-Za-z0-9]{8}\.[A-Za-z0-9_-]{43}$/);
    expect(parseWatchdogToken(token)?.prefix).toBe(prefix);
    expect(parseWatchdogToken('helm_hb_abcdefgh.xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')).toBeNull();
    expect(bearerToken(new Headers({ authorization: `Bearer ${token}` }))).toBe(token);
    expect(bearerToken(new Headers({ authorization: token }))).toBeNull();
    expect(bearerToken(new Headers())).toBeNull();
  });
});

describe('assessWatchdog', () => {
  it('is ok when the worker checked in and nothing is late', () => {
    const answer = assessWatchdog(facts({
      syncs: [{ provider: 'microsoft_graph', failures: 0, lastSuccessAt: ago(20), dueAt: ago(-40), runningSince: null }],
    }));
    expect(answer.status).toBe('ok');
    expect(answer.problems).toEqual([]);
    expect(answer.syncs).toEqual([{ provider: 'microsoft_graph', connections: 1, lateMinutes: 0, failing: 0 }]);
  });

  it('says when the worker never checked in, or went quiet', () => {
    expect(codes(facts({ worker: null }))).toEqual(['worker_never']);
    const silent = assessWatchdog(facts({ worker: { seenAt: ago(9), startedAt: ago(600), running: {}, lockedOut: {} } }));
    expect(silent.problems.map((p) => p.code)).toEqual(['worker_silent']);
    expect(silent.problems[0]!.message).toContain('9 minutes');
  });

  it('finds the hung job, the starved one and the locked-out one', () => {
    const f = facts({
      worker: {
        seenAt: ago(0.1), startedAt: ago(600), lockedOut: { 'alerts.evaluate': ago(45) },
        running: {
          'sentinelone.sync': { since: ago(75), phase: 'running' },
          'action1.sync': { since: ago(20), phase: 'waiting' },
          'm365.sync': { since: ago(5), phase: 'running' },
        },
      },
    });
    const answer = assessWatchdog(f);
    expect(answer.problems.map((p) => p.code)).toEqual(['job_stuck', 'job_waiting', 'job_locked_out']);
    expect(answer.problems[0]!.message).toContain('sentinelone.sync');
    expect(answer.worker?.jobs[0]).toEqual({ name: 'sentinelone.sync', phase: 'running', minutes: 75 });
  });

  it('flags late, stuck and failing syncs by provider, never by name', () => {
    const answer = assessWatchdog(facts({
      syncs: [
        { provider: 'action1', failures: 0, lastSuccessAt: null, dueAt: ago(90), runningSince: null },
        { provider: 'sentinelone', failures: 4, lastSuccessAt: ago(600), dueAt: ago(-10), runningSince: null },
        { provider: 'microsoft_graph', failures: 0, lastSuccessAt: ago(300), dueAt: ago(400), runningSince: ago(150) },
      ],
    }));
    expect(answer.problems.map((p) => [p.code, p.severity])).toEqual([
      ['sync_late', 'warning'], ['sync_stuck', 'warning'], ['sync_failing', 'warning'],
    ]);
    expect(answer.problems[0]!.message).toBe('Action1 sync is 90 minutes overdue and has not started.');
  });

  it('does not blame syncs for being late when the worker is the problem', () => {
    expect(codes(facts({
      worker: { seenAt: ago(30), startedAt: ago(600), running: {}, lockedOut: {} },
      syncs: [{ provider: 'action1', failures: 0, lastSuccessAt: null, dueAt: ago(90), runningSince: null }],
    }))).toEqual(['worker_silent']);
  });
});

describe('the Cloudflare Worker', () => {
  const env = (over: Record<string, unknown> = {}) => ({ HELM_URL: 'https://helm.example.com', HELM_WATCHDOG_TOKEN: 'helm_wd_x.y', ...over });
  const T0 = Date.parse(NOW);
  const crit = { code: 'worker_silent', severity: 'critical', message: 'Worker quiet.' };
  const warn = { code: 'sync_late', severity: 'warning', message: 'Action1 late.' };

  afterEach(() => vi.unstubAllGlobals());

  it('finds the check address from Helm\'s address or the full one', () => {
    expect(watchdog.checkUrl(env())).toBe('https://helm.example.com/api/watchdog');
    expect(watchdog.checkUrl(env({ HELM_URL: 'https://helm.example.com/api/watchdog?strict=1' })))
      .toBe('https://helm.example.com/api/watchdog?strict=1');
    expect(watchdog.helmBase(env())).toBe('https://helm.example.com');
  });

  it('tells Cloudflare Access, a bad token, a dead origin and Helm\'s own answer apart', () => {
    const h = (o: Record<string, string> = {}) => new Headers(o);
    const code = (status: number, headers = h(), body: unknown = null) =>
      watchdog.classify(env(), status, headers, body).problems.map((p: { code: string }) => p.code);
    expect(code(302, h({ location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login?x' }))).toEqual(['access_blocked']);
    expect(code(401, h({ 'www-authenticate': 'Bearer realm="helm-watchdog"' }))).toEqual(['token_rejected']);
    expect(code(403)).toEqual(['access_blocked']);
    expect(code(522)).toEqual(['unreachable']);
    expect(code(502)).toEqual(['down']);
    expect(code(200, h(), null)).toEqual(['access_blocked']);
    expect(code(200, h(), { status: 'ok', problems: [] })).toEqual([]);
    expect(code(503, h(), { status: 'down', problems: [{ code: 'database', severity: 'critical', message: 'x' }] })).toEqual(['database']);
  });

  it('drops ignored codes and, when asked, warnings', () => {
    expect(watchdog.relevant(env({ IGNORE: 'sync_late' }), [crit, warn])).toEqual([crit]);
    expect(watchdog.relevant(env({ ALERT_WARNINGS: 'false' }), [crit, warn])).toEqual([crit]);
    expect(watchdog.relevant(env(), [crit, warn])).toEqual([crit, warn]);
  });

  it('says hello on the first run, then stays quiet while nothing changes', () => {
    const first = watchdog.decide(env(), null, [], T0);
    expect(first.alert!.kind).toBe('started');
    const again = watchdog.decide(env(), first.state, [], T0 + 300_000);
    expect(again.alert).toBeNull();
    expect(again.state).toEqual(first.state);
  });

  it('alerts on a problem seen twice in a row, once, then on recovery', () => {
    let { state } = watchdog.decide(env(), null, [], T0);
    const step = (problems: unknown[], minutes: number) => {
      const out = watchdog.decide(env(), state, problems, T0 + minutes * 60_000);
      state = out.state;
      return out.alert;
    };
    expect(step([crit], 5)).toBeNull(); // a blip is not enough
    expect(step([], 10)).toBeNull(); // and it went away
    expect(step([crit], 15)).toBeNull();
    const down = step([{ ...crit, message: 'Worker quiet 20 minutes.' }], 20);
    expect(down!.kind).toBe('problem');
    expect(down!.body).toContain('Worker quiet 20 minutes.');
    expect(step([{ ...crit, message: 'Worker quiet 25 minutes.' }], 25)).toBeNull();
    const up = step([], 30);
    expect(up!.kind).toBe('recovered');
    expect(up!.body).toContain('10 minutes');
    expect(up!.body).toContain('Worker quiet 20 minutes.');
  });

  it('reminds while a problem lasts, if asked', () => {
    const e = env({ REMIND_HOURS: '6', CONFIRM_RUNS: '1' });
    let { state } = watchdog.decide(e, null, [], T0);
    ({ state } = watchdog.decide(e, state, [warn], T0 + 60_000));
    expect(watchdog.decide(e, state, [warn], T0 + 5 * 3_600_000).alert).toBeNull();
    expect(watchdog.decide(e, state, [warn], T0 + 6.1 * 3_600_000).alert!.kind).toBe('reminder');
    expect(watchdog.decide(env({ REMIND_HOURS: '0' }), state, [warn], T0 + 100 * 3_600_000).alert).toBeNull();
  });

  it('runs end to end: asks Helm, emails through Microsoft 365, remembers', async () => {
    const kv = new Map<string, string>();
    const STATE = {
      get: async (k: string, type?: string) => (kv.has(k) ? (type === 'json' ? JSON.parse(kv.get(k)!) : kv.get(k)) : null),
      put: async (k: string, v: string) => { kv.set(k, v); },
    };
    const calls: { url: string; init: RequestInit }[] = [];
    let helm: { status: number; body: unknown } = { status: 200, body: { status: 'ok', problems: [] } };
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.startsWith('https://helm.example.com')) return new Response(JSON.stringify(helm.body), { status: helm.status });
      if (url.includes('/oauth2/v2.0/token')) return Response.json({ access_token: 'graph-token' });
      if (url.includes('/sendMail')) return new Response(null, { status: 202 });
      return new Response('?', { status: 500 });
    });
    const e = env({
      STATE, CONFIRM_RUNS: '1', M365_TENANT_ID: 'havron.example', M365_CLIENT_ID: 'app', M365_CLIENT_SECRET: 's',
      EMAIL_FROM: 'helm@example.com', EMAIL_TO: 'vendors@example.com, me@example.com',
      CF_ACCESS_CLIENT_ID: 'id.access', CF_ACCESS_CLIENT_SECRET: 'sec',
    });

    const first = await watchdog.run(e, T0);
    expect(first.alert!.kind).toBe('started');
    const helmCall = calls.find((c) => c.url.startsWith('https://helm.example.com'))!;
    const sent = helmCall.init.headers as Record<string, string>;
    expect(sent.Authorization).toBe('Bearer helm_wd_x.y');
    expect(sent['CF-Access-Client-Id']).toBe('id.access');
    const mail = calls.find((c) => c.url.includes('/sendMail'))!;
    expect(mail.url).toBe('https://graph.microsoft.com/v1.0/users/helm%40example.com/sendMail');
    expect(JSON.parse(mail.init.body as string).message.toRecipients).toEqual([
      { emailAddress: { address: 'vendors@example.com' } }, { emailAddress: { address: 'me@example.com' } },
    ]);

    calls.length = 0;
    expect((await watchdog.run(e, T0 + 300_000)).alert).toBeNull();
    expect(calls.some((c) => c.url.includes('sendMail'))).toBe(false);

    helm = { status: 522, body: 'origin down' };
    const down = await watchdog.run(e, T0 + 600_000);
    expect(down.alert!.title).toBe('Helm has a problem');
    expect(down.alert!.body).toContain('HTTP 522');
    expect(JSON.parse(kv.get('state')!).signature).toBe('unreachable');
  });

  it('keeps the old state when no channel takes the alert, so the next run tries again', async () => {
    const kv = new Map<string, string>();
    const STATE = { get: async () => null, put: async (k: string, v: string) => { kv.set(k, v); } };
    vi.stubGlobal('fetch', async (url: string) => url.startsWith('https://helm')
      ? Response.json({ status: 'ok', problems: [] })
      : new Response('nope', { status: 500 }));
    const out = await watchdog.run(env({ STATE, NTFY_TOPIC: 'helm-secret-topic' }), T0);
    expect(out.saved).toBe(false);
    expect(kv.size).toBe(0);
  });
});

describe('disk space (1510)', () => {
  const GB = 1024 ** 3;
  const sample = (freeGb: number, totalGb = 100, minutesAgo = 3) => ({
    source: 'worker' as const,
    measuredAt: ago(minutesAgo),
    disks: [{ key: 'a', holds: ['Database and documents' as const], totalBytes: totalGb * GB, freeBytes: freeGb * GB, usedBytes: (totalGb - freeGb) * GB }],
  });

  it('is ok with room, and lists the disk', () => {
    const answer = assessWatchdog(facts({ disks: [sample(50)] }));
    expect(answer.status).toBe('ok');
    expect(answer.disks).toEqual([{ holds: ['Database and documents'], freeBytes: 50 * GB, totalBytes: 100 * GB, freePercent: 50, state: 'ok' }]);
  });

  it('warns when low and is critical when almost full', () => {
    expect(codes(facts({ disks: [sample(8)] }))).toEqual(['disk_low']);
    const critical = assessWatchdog(facts({ disks: [sample(2)] }));
    expect(critical.problems.map((p) => [p.code, p.severity])).toEqual([['disk_critical', 'critical']]);
    expect(critical.problems[0]!.message).toContain('2.0 GB free of 100 GB');
  });

  it('follows the tenant\'s levels, and ignores measurements over two hours old', () => {
    expect(codes(facts({ disks: [sample(8)], diskLimits: { warnPercent: 5, warnGb: 0 } }))).toEqual([]);
    expect(codes(facts({ disks: [sample(8, 100, 180)] }))).toEqual([]);
  });

  it('reads facts from before 1510 without disks', () => {
    expect(assessWatchdog(facts()).disks).toEqual([]);
  });
});
