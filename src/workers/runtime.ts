/**
 * The background job runtime.
 *
 * Three design choices worth stating, because each rules out something that
 * looks simpler.
 *
 * 1. MUTUAL EXCLUSION IS A POSTGRES ADVISORY LOCK, NOT A REDIS LOCK.
 *    Helm is deployed on-premises, frequently as two app servers behind a load
 *    balancer. Both would run this runtime, and two concurrent sync runs
 *    against one connection is how duplicate assets get created. An advisory
 *    lock costs nothing, is released automatically if the process dies, and —
 *    the real reason — needs no second piece of infrastructure to be correct.
 *    A Redis lock would make Redis a dependency of CORRECTNESS rather than of
 *    throughput, on a deployment where nobody is monitoring Redis. Helm
 *    therefore ships no broker at all; there is nothing to configure.
 *
 * 2. THE SCHEDULER IS A TICK, NOT A CRON DAEMON.
 *    Each job declares how often it should run; the runtime wakes on a short
 *    interval and runs whatever is due. Restarts do not lose a schedule,
 *    because "due" is computed from the database state the job reads, not from
 *    an in-memory timetable.
 *
 * 3. A JOB THAT THROWS DOES NOT STOP THE RUNTIME.
 *    It is logged, counted, and retried on the next tick. The failure that
 *    matters — a job failing every tick for a week — is visible in the
 *    consecutive-failure count rather than in a process that quietly exited at
 *    3am.
 */
import type { HelmSql } from '../lib/db/client';
import { db, poolMax } from '../lib/db/client';

export interface JobContext {
  /** Structured logging. Never receives secret material. */
  readonly log: JobLogger;
  /** True once shutdown has begun; long loops should check it and stop early. */
  readonly stopping: () => boolean;
}

export interface Job {
  readonly name: string;
  /** How often this job should run, in milliseconds. */
  readonly everyMs: number;
  /**
   * Distinct per job. Two runtimes running the same job take the same lock, so
   * exactly one of them does the work.
   */
  readonly lockKey: number;
  /**
   * Longest a run may take before the runtime treats it as frozen. Defaults
   * to the runtime's stuckAfterMs. Set it only for a job that can honestly
   * run for longer.
   */
  readonly maxRunMs?: number;
  run(ctx: JobContext): Promise<JobResult>;
}

export interface JobResult {
  /** Free-form counters for the log line: { tenants: 3, fired: 12 }. */
  readonly counts?: Record<string, number>;
  /** Set when the job did nothing because there was nothing to do. */
  readonly idle?: boolean;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface JobLogger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): JobLogger;
}

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * Line-per-event JSON logging.
 *
 * On-premises this ends up in journald or a file that someone greps, so the
 * message stays human-readable and the structure rides alongside it. Errors are
 * rendered as message + name; a stack trace from a Postgres driver can contain
 * a query, and a query can contain data.
 */
export function createLogger(name: string, level: LogLevel = 'info'): JobLogger {
  const build = (base: Record<string, unknown>): JobLogger => {
    const emit = (lvl: LogLevel, message: string, fields?: Record<string, unknown>): void => {
      if (LEVELS[lvl] < LEVELS[level]) return;
      const line = JSON.stringify({
        ts: new Date().toISOString(),
        level: lvl,
        logger: name,
        msg: message,
        ...base,
        ...fields,
      });
      if (lvl === 'error' || lvl === 'warn') console.error(line);
      else console.log(line);
    };

    return {
      debug: (m, f) => emit('debug', m, f),
      info: (m, f) => emit('info', m, f),
      warn: (m, f) => emit('warn', m, f),
      error: (m, f) => emit('error', m, f),
      child: (fields) => build({ ...base, ...fields }),
    };
  };

  return build({});
}

/** What an error may contribute to a log line. Never a stack, never a query. */
export function describeError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return {
      error: error.message,
      errorType: error.name,
      ...(typeof code === 'string' ? { errorCode: code } : {}),
    };
  }
  return { error: String(error) };
}

/**
 * Run `fn` while holding a session-level advisory lock, or skip it.
 *
 * Session-level rather than transaction-level, because a job runs many
 * transactions and must hold the lock across all of them. The `finally` is the
 * important part: an unreleased session lock survives until the connection
 * closes, and a pooled connection can live for hours.
 *
 * `pg_try_advisory_lock` never waits. A second runtime that cannot take the
 * lock skips this tick rather than queueing behind the first, which is correct
 * for periodic work — the next tick is only seconds away.
 */
async function withJobLock<T>(
  sql: HelmSql,
  key: number,
  fn: () => Promise<T>,
  onAcquired?: () => void,
): Promise<T | null> {
  // Reserve one connection for the whole lock lifetime. Taking the lock on a
  // pooled connection and releasing it on a different one is a silent no-op
  // that leaves the lock held forever.
  return sql.reserve().then(async (reserved) => {
    try {
      const [row] = await reserved<{ locked: boolean }[]>`
        SELECT pg_try_advisory_lock(${key}::bigint) AS locked
      `;
      if (!row?.locked) return null;

      onAcquired?.();
      try {
        return await fn();
      } finally {
        await reserved`SELECT pg_advisory_unlock(${key}::bigint)`;
      }
    } finally {
      reserved.release();
    }
  });
}

export interface RuntimeOptions {
  /** How often to check whether any job is due. */
  readonly tickMs?: number;
  readonly logger?: JobLogger;
  /** Run every job once, then stop. For a cron-driven deployment, and for tests. */
  readonly once?: boolean;
  /**
   * Most jobs running at the same time. Each running job holds one pooled
   * connection for its advisory lock for its whole run and needs at least one
   * more to do any work, so the default is half the worker pool. Without a cap,
   * all thirteen jobs start together on the first tick: at DATABASE_POOL_MAX=13
   * every connection was a held lock and every job waited forever for another.
   */
  readonly maxConcurrent?: number;
  /**
   * Called every tick with what the runtime is doing, so a stalled worker can
   * be seen from outside it (1310). main.ts writes it to the database on a
   * connection of its own; a failure here is logged and never stops a tick.
   */
  readonly heartbeat?: (snapshot: RuntimeSnapshot) => Promise<void>;
  /**
   * How long a run may take (or wait for its database connection) before it
   * counts as frozen. Default one hour.
   */
  readonly stuckAfterMs?: number;
  /**
   * Called once when any run has gone past its limit. A frozen promise cannot
   * be cancelled from inside the process, and it keeps its slot and its
   * pooled connection for as long as the process lives: on 2026-12-12 seven
   * jobs froze within four minutes and every sync waited behind them for
   * three days. main.ts exits so Docker starts a fresh worker. Without it,
   * the runtime only logs.
   */
  readonly onStuck?: (stuck: StuckJob[]) => void;
}

/** A run that has gone past its limit. */
export interface StuckJob {
  readonly name: string;
  readonly since: string;
  readonly minutes: number;
  readonly phase: 'connecting' | 'running';
}

/** What the runtime is doing right now, for the heartbeat. */
export interface RuntimeSnapshot {
  readonly startedAt: Date;
  /**
   * Job name → when it started (or began waiting for a database connection).
   * A job that is due but has no free slot, because maxConcurrent jobs are
   * already running, is here too with phase 'waiting', so a card can say what
   * it is waiting behind.
   */
  readonly running: Record<string, { since: string; phase: 'waiting' | 'connecting' | 'running' }>;
  /** Job name → when another process first held its lock, for as long as it still does. */
  readonly lockedOut: Record<string, string>;
}

interface JobState {
  lastRunAt: number;
  running: boolean;
  consecutiveFailures: number;
  /** When the current run began; 0 when not running. */
  startedAt: number;
  /** 'connecting' until the job has a connection and its lock. */
  phase: 'connecting' | 'running';
  /** When another process was first found holding this job's lock; 0 when it is not. */
  lockedOutSince: number;
  /** When "still running" / "lock held elsewhere" was last logged, so it is said every so often, not every tick. */
  lastWarnedAt: number;
  /** When this job was first due with every slot taken; 0 when it is not waiting. */
  waitingSince: number;
}

/** A job running longer than this is worth a warning in the log. */
const LONG_RUN_MS = 30 * 60 * 1000;
/** A run going this long is frozen, unless the job says it may take longer. */
export const DEFAULT_STUCK_AFTER_MS = 60 * 60 * 1000;
/** A lock held elsewhere for longer than this is worth a warning. */
const LOCKED_OUT_WARN_MS = 10 * 60 * 1000;
/** A due job kept from starting this long, for want of a free slot, is worth a warning. */
const WAITING_WARN_MS = 10 * 60 * 1000;

export class WorkerRuntime {
  readonly #jobs: Job[];
  readonly #state = new Map<string, JobState>();
  readonly #log: JobLogger;
  readonly #tickMs: number;
  readonly #maxConcurrent: number;
  readonly #heartbeat: RuntimeOptions['heartbeat'];
  readonly #stuckAfterMs: number;
  readonly #onStuck: RuntimeOptions['onStuck'];
  #stuckReported = false;
  readonly #startedAt = new Date();
  #heartbeatBusy = false;
  #timer: NodeJS.Timeout | null = null;
  #stopping = false;
  /**
   * Every job run still in progress, whichever tick started it. stop() used to
   * wait only on the latest tick's promise, and a job a later tick skipped
   * (because it was still running) was not in it — so SIGTERM closed the pools
   * under a long export render or sync, leaving it `running` forever.
   */
  readonly #inFlight = new Set<Promise<boolean>>();

  constructor(jobs: Job[], options: RuntimeOptions = {}) {
    const duplicateLock = jobs.find((j, i) => jobs.findIndex((o) => o.lockKey === j.lockKey) !== i);
    if (duplicateLock) {
      // Two jobs sharing a lock key would serialise against each other forever,
      // and the symptom — one job that mysteriously never runs — is miserable
      // to diagnose at 3am.
      throw new Error(`two jobs share advisory lock key ${duplicateLock.lockKey}`);
    }

    this.#jobs = jobs;
    this.#log = options.logger ?? createLogger('worker');
    this.#tickMs = options.tickMs ?? 15_000;
    this.#maxConcurrent = Math.max(1, options.maxConcurrent ?? Math.floor(poolMax() / 2));
    this.#heartbeat = options.heartbeat;
    this.#stuckAfterMs = Math.max(1, options.stuckAfterMs ?? DEFAULT_STUCK_AFTER_MS);
    this.#onStuck = options.onStuck;
    for (const job of jobs) {
      this.#state.set(job.name, {
        lastRunAt: 0, running: false, consecutiveFailures: 0,
        startedAt: 0, phase: 'connecting', lockedOutSince: 0, lastWarnedAt: 0, waitingSince: 0,
      });
    }
  }

  /**
   * Run every job once, regardless of schedule, at most maxConcurrent at a
   * time. Resolves to how many failed, so `--once` can exit non-zero: a
   * CronJob that always exits 0 never reports a failure to anybody.
   */
  async runOnce(): Promise<{ failed: number }> {
    let failed = 0;
    const queue = [...this.#jobs];
    const lane = async (): Promise<void> => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        if (!(await this.#track(this.#runJob(job, true)))) failed += 1;
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.#maxConcurrent, queue.length) }, lane));
    return { failed };
  }

  start(): void {
    if (this.#timer) return;
    this.#log.info('worker runtime started', {
      jobs: this.#jobs.map((j) => j.name),
      tickMs: this.#tickMs,
    });

    const tick = (): void => {
      if (this.#stopping) return;
      this.#watch();
      // Before starting this tick's jobs, so it shows what carried over from
      // earlier ticks rather than every job it just launched.
      this.#beat();
      // Longest overdue first. In list order, the jobs at the top took every
      // slot that freed up, and the ones at the bottom (the newest syncs) could
      // wait for hours while a few others were stuck: a SentinelOne Sync now
      // sat "waiting to start" with the worker otherwise healthy (2026-12-07).
      const now = Date.now();
      const due = this.#jobs
        .filter((job) => this.#due(job))
        .map((job, index) => ({ job, index, overdue: now - this.#state.get(job.name)!.lastRunAt - job.everyMs }))
        .sort((a, b) => b.overdue - a.overdue || a.index - b.index);
      for (const { job } of due) {
        const state = this.#state.get(job.name)!;
        // Full: the rest wait for a later tick. lastRunAt is untouched, so a
        // job skipped here is still due and starts as soon as a slot frees.
        if (this.#inFlight.size >= this.#maxConcurrent) {
          if (!state.waitingSince) state.waitingSince = now;
          this.#warnWaiting(job, state, now);
          continue;
        }
        state.waitingSince = 0;
        void this.#track(this.#runJob(job, false));
      }
    };

    tick();
    this.#timer = setInterval(tick, this.#tickMs);
    // Do not hold the event loop open on account of the scheduler alone.
    this.#timer.unref?.();
  }

  /**
   * Stop scheduling and wait for in-flight jobs to finish, for at most
   * `waitMs` when given. A frozen job never finishes, so an unbounded wait
   * left a restart hanging until Docker killed the process. Resolves to
   * whether every job finished.
   */
  async stop(waitMs?: number): Promise<boolean> {
    this.#stopping = true;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    const all = Promise.all([...this.#inFlight]).then(() => true);
    let timer: NodeJS.Timeout | undefined;
    const finished = waitMs === undefined
      ? await all
      : await Promise.race([all, new Promise<false>((r) => { timer = setTimeout(() => r(false), waitMs); })]);
    if (timer) clearTimeout(timer);
    if (finished) this.#log.info('worker runtime stopped');
    else this.#log.warn('worker runtime stopped with jobs still running', { jobs: [...this.#state].filter(([, s]) => s.running).map(([n]) => n) });
    return finished;
  }

  #track(run: Promise<boolean>): Promise<boolean> {
    this.#inFlight.add(run);
    void run.finally(() => this.#inFlight.delete(run));
    return run;
  }

  /** True unless the job ran and threw. A skip is not a failure. */
  async #runJob(job: Job, force: boolean): Promise<boolean> {
    const state = this.#state.get(job.name);
    if (!state) return true;

    // A job still running from a previous tick is not started again. This is
    // the in-process half of the guarantee; the advisory lock is the
    // cross-process half.
    if (state.running) return true;
    if (!force && Date.now() - state.lastRunAt < job.everyMs) return true;

    state.running = true;
    state.phase = 'connecting';
    const log = this.#log.child({ job: job.name });
    const startedAt = Date.now();
    state.startedAt = startedAt;

    try {
      const result = await withJobLock(
        db('worker'), job.lockKey,
        () => job.run({ log, stopping: () => this.#stopping }),
        () => { state.phase = 'running'; },
      );

      state.lastRunAt = Date.now();
      state.consecutiveFailures = 0;

      if (result === null) {
        // Another process holds this job's lock. Normal for a moment when two
        // workers run; for ten minutes it means the job is not running here
        // at all, and that used to be a debug line nobody saw.
        const now = Date.now();
        if (!state.lockedOutSince) state.lockedOutSince = now;
        if (now - state.lockedOutSince >= LOCKED_OUT_WARN_MS && now - state.lastWarnedAt >= LOCKED_OUT_WARN_MS) {
          state.lastWarnedAt = now;
          log.warn('not run: another process has held this job\'s lock', {
            since: new Date(state.lockedOutSince).toISOString(),
          });
        } else {
          log.debug('skipped: another runtime holds the lock');
        }
        return true;
      }
      state.lockedOutSince = 0;
      if (!result.idle) {
        log.info('completed', { ms: Date.now() - startedAt, ...(result.counts ?? {}) });
      } else {
        log.debug('nothing to do', { ms: Date.now() - startedAt });
      }
      return true;
    } catch (error) {
      state.lastRunAt = Date.now();
      state.consecutiveFailures += 1;
      log.error('failed', {
        ms: Date.now() - startedAt,
        consecutiveFailures: state.consecutiveFailures,
        ...describeError(error),
      });
      return false;
    } finally {
      state.running = false;
      state.startedAt = 0;
    }
  }

  /** Runs past their limit, longest first. */
  stuckJobs(now = Date.now()): StuckJob[] {
    const stuck: StuckJob[] = [];
    for (const job of this.#jobs) {
      const state = this.#state.get(job.name);
      if (!state?.running || !state.startedAt) continue;
      const limit = Math.max(job.maxRunMs ?? 0, this.#stuckAfterMs);
      if (now - state.startedAt < limit) continue;
      stuck.push({
        name: job.name,
        since: new Date(state.startedAt).toISOString(),
        minutes: Math.round((now - state.startedAt) / 60_000),
        phase: state.phase,
      });
    }
    return stuck.sort((a, b) => b.minutes - a.minutes);
  }

  /** Says, every so often, which jobs have been running far longer than any should. */
  #watch(): void {
    const now = Date.now();
    if (this.#onStuck && !this.#stuckReported) {
      const stuck = this.stuckJobs(now);
      if (stuck.length > 0) {
        this.#stuckReported = true;
        this.#log.error('jobs frozen past their limit', {
          jobs: stuck.map((j) => `${j.name} (${j.minutes} min, ${j.phase})`),
          stuckAfterMinutes: Math.round(this.#stuckAfterMs / 60_000),
        });
        this.#onStuck(stuck);
        return;
      }
    }
    for (const job of this.#jobs) {
      const state = this.#state.get(job.name);
      if (!state?.running || now - state.startedAt < LONG_RUN_MS) continue;
      if (now - state.lastWarnedAt < LONG_RUN_MS) continue;
      state.lastWarnedAt = now;
      this.#log.warn(
        state.phase === 'connecting' ? 'still waiting for a database connection' : 'still running',
        { job: job.name, since: new Date(state.startedAt).toISOString(), minutes: Math.round((now - state.startedAt) / 60_000) },
      );
    }
  }

  /** Says, every so often, that a due job cannot start and what holds every slot. */
  #warnWaiting(job: Job, state: JobState, now: number): void {
    if (now - state.waitingSince < WAITING_WARN_MS || now - state.lastWarnedAt < WAITING_WARN_MS) return;
    state.lastWarnedAt = now;
    const holding = [...this.#state]
      .filter(([, s]) => s.running)
      .map(([name, s]) => `${name} (${Math.round((now - s.startedAt) / 60_000)} min)`);
    this.#log.warn('due but not started: every slot is taken', {
      job: job.name,
      since: new Date(state.waitingSince).toISOString(),
      maxConcurrent: this.#maxConcurrent,
      running: holding,
    });
  }

  /** What the runtime is doing now. */
  snapshot(): RuntimeSnapshot {
    const running: RuntimeSnapshot['running'] = {};
    const lockedOut: Record<string, string> = {};
    for (const [name, state] of this.#state) {
      if (state.running) running[name] = { since: new Date(state.startedAt).toISOString(), phase: state.phase };
      else if (state.waitingSince) running[name] = { since: new Date(state.waitingSince).toISOString(), phase: 'waiting' };
      if (state.lockedOutSince) lockedOut[name] = new Date(state.lockedOutSince).toISOString();
    }
    return { startedAt: this.#startedAt, running, lockedOut };
  }

  #beat(): void {
    if (!this.#heartbeat || this.#heartbeatBusy) return;
    this.#heartbeatBusy = true;
    this.#heartbeat(this.snapshot())
      .catch((error: unknown) => this.#log.warn('heartbeat not recorded', describeError(error)))
      .finally(() => { this.#heartbeatBusy = false; });
  }

  /** Whether a scheduled tick should start this job now. */
  #due(job: Job): boolean {
    const state = this.#state.get(job.name);
    return state !== undefined && !state.running && Date.now() - state.lastRunAt >= job.everyMs;
  }
}
