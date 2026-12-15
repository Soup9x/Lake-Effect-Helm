/**
 * Worker entry point: `pnpm helm:worker`.
 *
 * Runs as helm_worker, which is a member of helm_app — same table privileges,
 * same RLS policies — plus EXECUTE on the cross-tenant backlog enumerators that
 * the request role must never hold.
 *
 * Deployment shapes, both supported:
 *
 *   LONG-RUNNING (default). One systemd unit alongside the web tier. Multiple
 *   instances are safe: each job takes a Postgres advisory lock, so exactly one
 *   instance does the work and the others skip that tick.
 *
 *   ONE-SHOT (--once). Run every job once and exit, for a deployment that
 *   prefers its own cron or a Kubernetes CronJob. Same code, same locking.
 */
import { hostname } from 'node:os';
import { closeAllPools, dedicatedClient, servePoolAs } from '../lib/db/client';
import { describeKeyCustody } from '../lib/services';
import { allJobs } from './jobs';
import { WorkerRuntime, createLogger, describeError, type LogLevel, type RuntimeSnapshot, type StuckJob } from './runtime';
import { envInt } from '../lib/env';

async function main(): Promise<void> {
  const once = process.argv.includes('--once');

  // Every context this process opens is for a job, with no sign-in behind it.
  // The database opens those for the worker and refuses them to the request
  // role (1590), so shared code that asks for the default role gets the
  // worker's connections here.
  servePoolAs('app', 'worker');
  const log = createLogger('helm-worker', (process.env.HELM_LOG_LEVEL as LogLevel) ?? 'info');

  // Resolve key custody at start-up rather than on the first secret the sync
  // worker touches. A misconfigured KEK should fail the unit immediately, where
  // the deployment notices, not four hours later inside one tenant's sync run.
  const custody = describeKeyCustody();
  log.info('key custody resolved', {
    provider: custody.provider,
    custody: custody.custody,
    hostHoldsMasterKey: custody.hostHoldsMasterKey,
  });

  if (once) {
    const runtime = new WorkerRuntime(allJobs(), { logger: log });
    const { failed } = await runtime.runOnce();
    await closeAllPools();
    // Non-zero when any job failed, so a CronJob or systemd timer reports it.
    if (failed > 0) {
      log.error('one or more jobs failed', { failed });
      process.exitCode = 1;
    }
    return;
  }

  // The heartbeat (1310) has a connection of its own: when every pooled
  // connection is stuck in a hung job, this is what still says so, and the
  // integration cards show it rather than a "Queued" that never moves.
  const heartbeatDb = dedicatedClient('worker');
  const instance = `${hostname()}:${process.pid}`;

  // Exits so Docker (restart: unless-stopped) starts a fresh worker. A frozen
  // job cannot be cancelled from in here: its promise, its slot and its pooled
  // connection stay taken for as long as this process lives (1600).
  let exiting = false;
  const restart = (why: string, fields: Record<string, unknown> = {}): void => {
    if (exiting) return;
    exiting = true;
    log.warn('restarting the worker', { why, ...fields });
    const hardStop = setTimeout(() => process.exit(1), 15_000);
    hardStop.unref?.();
    void runtime
      .stop(5_000)
      .then(() => Promise.race([closeAllPools(), new Promise((r) => setTimeout(r, 5_000))]))
      .catch((error: unknown) => log.error('restart cleanup failed', describeError(error)))
      .finally(() => process.exit(1));
  };

  const heartbeat = async (s: RuntimeSnapshot): Promise<void> => {
    await heartbeatDb`
      SELECT helm.record_worker_heartbeat(${instance}, ${s.startedAt}, ${heartbeatDb.json(s.running)},
                                          ${heartbeatDb.json(s.lockedOut)})
    `;
    const [row] = await heartbeatDb<{ restart: boolean }[]>`
      SELECT helm.claim_worker_restart(${instance}, ${s.startedAt}) AS restart
    `;
    if (row?.restart) restart('a person pressed Restart the worker in Helm');
  };

  const onStuck = (stuck: StuckJob[]): void => {
    const jobs = stuck.map((j) => ({ name: j.name, since: j.since, minutes: j.minutes, phase: j.phase }));
    void heartbeatDb`SELECT helm.record_worker_frozen(${instance}, ${heartbeatDb.json(jobs)})`
      .catch((error: unknown) => log.warn('frozen jobs not recorded', describeError(error)))
      .finally(() => restart('jobs frozen past their limit', { jobs: jobs.map((j) => `${j.name} (${j.minutes} min)`) }));
  };

  const runtime = new WorkerRuntime(allJobs(), {
    logger: log,
    heartbeat,
    onStuck,
    stuckAfterMs: envInt('HELM_WORKER_STUCK_MINUTES', process.env.HELM_WORKER_STUCK_MINUTES, 60, { min: 10, max: 1440 }) * 60_000,
  });
  runtime.start();

  // Graceful shutdown: stop scheduling, let in-flight jobs finish, then release
  // the pools — which is what releases the advisory locks. Exiting without this
  // leaves a lock held until the server notices the dead connection. A frozen
  // job never finishes, so the wait is capped below Docker's 10 s stop timeout.
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('shutting down', { signal });
    void runtime
      .stop(4_000)
      .then(() => closeAllPools())
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        log.error('shutdown failed', { error: String(error) });
        process.exit(1);
      });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // Hold the process open; the scheduler's timer is unref'd on purpose so that
  // this interval is the single thing keeping the runtime alive.
  setInterval(() => {}, 1 << 30);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
