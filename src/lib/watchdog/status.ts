/**
 * The watchdog (1440): what GET /api/watchdog tells an outside monitor.
 *
 * A check inside Helm cannot report Helm being down, so the watchdog is a
 * Cloudflare Worker (watchdog/ in the repository) or any uptime monitor that
 * calls Helm every few minutes. It presents a token made in Administration →
 * Integrations → Watchdog.
 *
 * Token format: `helm_wd_<prefix>.<secret>`, the same shape as an API token
 * and a Homarr board link. Only SHA-256 of it is stored. It is NOT an API
 * token: no route but /api/watchdog accepts it, and that route returns the
 * assessment below and nothing else. The assessment names no client,
 * connection, person or device: only worker jobs (code names) and providers.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { HelmTx } from '../db/client';
import { db } from '../db/client';
import { providerLabel } from '../homarr/board';
import { WORKER_STALE_MS } from '../integrations/worker-liveness';
import {
  combineSources, DEFAULT_LIMITS, diskName, diskState, formatBytes, freePercent,
  type DiskLimits, type DiskSource,
} from '../system/disk';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const TOKEN_PATTERN = /^(helm_wd_[A-Za-z0-9]{8})\.([A-Za-z0-9_-]{32,64})$/;

export interface MintedWatchdogToken {
  token: string;
  prefix: string;
  hash: Buffer;
}

export function mintWatchdogToken(): MintedWatchdogToken {
  const bytes = randomBytes(8);
  let tail = '';
  for (const b of bytes) tail += ALPHABET[b % ALPHABET.length];
  const prefix = `helm_wd_${tail}`;
  const token = `${prefix}.${randomBytes(32).toString('base64url')}`;
  return { token, prefix, hash: hashWatchdogToken(token) };
}

export function hashWatchdogToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

export function parseWatchdogToken(raw: string): { prefix: string; full: string } | null {
  const match = TOKEN_PATTERN.exec(raw.trim());
  return match ? { prefix: match[1]!, full: raw.trim() } : null;
}

/** The token from `Authorization: Bearer …`, or null. */
export function bearerToken(headers: Headers): string | null {
  const value = headers.get('authorization');
  const match = value ? /^Bearer\s+(\S+)$/i.exec(value.trim()) : null;
  return match?.[1] ?? null;
}

// ---------------------------------------------------------------------------
// Managing tokens.
// ---------------------------------------------------------------------------

export interface WatchdogTokenRow {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  createdByName: string | null;
  lastUsedAt: string | null;
  useCount: number;
  revokedAt: string | null;
}

interface RawToken {
  id: string; name: string; token_prefix: string; created_at: Date; created_by_name: string | null;
  last_used_at: Date | null; use_count: number | string; revoked_at: Date | null;
}

export async function listWatchdogTokens(tx: HelmTx): Promise<WatchdogTokenRow[]> {
  const rows = await tx<RawToken[]>`SELECT * FROM helm.watchdog_tokens()`;
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    prefix: r.token_prefix,
    createdAt: r.created_at.toISOString(),
    createdByName: r.created_by_name,
    lastUsedAt: r.last_used_at?.toISOString() ?? null,
    useCount: Number(r.use_count),
    revokedAt: r.revoked_at?.toISOString() ?? null,
  }));
}

export async function createWatchdogToken(tx: HelmTx, name: string): Promise<{ id: string; token: string }> {
  const minted = mintWatchdogToken();
  const [row] = await tx<{ id: string }[]>`
    SELECT helm.create_watchdog_token(${name}, ${minted.prefix}, ${minted.hash}) AS id
  `;
  if (!row) throw new Error('the watchdog token was not created');
  return { id: row.id, token: minted.token };
}

export async function revokeWatchdogToken(tx: HelmTx, id: string): Promise<void> {
  await tx`SELECT helm.revoke_watchdog_token(${id}::uuid)`;
}

/** Removes a revoked token for good. A live one is refused: revoke it first. */
export async function deleteWatchdogToken(tx: HelmTx, id: string): Promise<void> {
  await tx`SELECT helm.delete_watchdog_token(${id}::uuid)`;
}

// ---------------------------------------------------------------------------
// The raw facts, and what they mean.
// ---------------------------------------------------------------------------

export interface WatchdogFacts {
  now: string;
  worker: {
    seenAt: string;
    startedAt: string;
    running: Record<string, { since: string; phase?: 'waiting' | 'connecting' | 'running' }>;
    lockedOut: Record<string, string>;
  } | null;
  syncs: {
    provider: string;
    failures: number;
    lastSuccessAt: string | null;
    dueAt: string | null;
    runningSince: string | null;
  }[];
  /** 1510: what the worker and the backup service last measured. Absent before 1510. */
  disks?: DiskSource[];
  diskLimits?: DiskLimits;
}

/**
 * The facts a token opens, or null for every kind of "no": malformed, unknown,
 * wrong secret, revoked, inactive tenant. The caller must not tell them apart.
 */
export async function readWatchdogFacts(raw: string): Promise<WatchdogFacts | null> {
  const parsed = parseWatchdogToken(raw);
  if (!parsed) return null;
  const [row] = await db('app')<{ facts: WatchdogFacts | null }[]>`
    SELECT helm.watchdog_status(${parsed.prefix}, ${hashWatchdogToken(parsed.full)}) AS facts
  `;
  return row?.facts ?? null;
}

/** A job running (or waiting for its database connection) longer than this is stuck. */
export const JOB_STUCK_MS = 60 * 60_000;
/** A due job that has had no free slot for this long cannot run. */
export const JOB_WAITING_MS = 15 * 60_000;
/** Another process holding a job's lock this long means it is not running here. */
export const JOB_LOCKED_MS = 30 * 60_000;
/** A sync due this long ago that has not started is late. The worker looks every 15 seconds. */
export const SYNC_LATE_MS = 60 * 60_000;
/** A sync run open this long will never finish (1260 closes them after 2 hours). */
export const SYNC_STUCK_MS = 2 * 60 * 60_000;
/** This many failures in a row is a failing integration, not a blip. */
export const SYNC_FAILURES = 3;

export type ProblemCode =
  | 'worker_never' | 'worker_silent' | 'job_stuck' | 'job_waiting' | 'job_locked_out'
  | 'sync_late' | 'sync_stuck' | 'sync_failing'
  | 'disk_low' | 'disk_critical';

export interface Problem {
  code: ProblemCode;
  /** critical: Helm's worker is not doing its work. warning: an integration is. */
  severity: 'critical' | 'warning';
  /** What a person reads in the alert, in a sentence. */
  message: string;
}

export interface WatchdogAnswer {
  status: 'ok' | 'problem';
  checkedAt: string;
  problems: Problem[];
  worker: {
    lastSeenSecondsAgo: number;
    upSince: string;
    jobs: { name: string; phase: string; minutes: number }[];
  } | null;
  syncs: { provider: string; connections: number; lateMinutes: number; failing: number }[];
  /** 1510. Sizes only; what each disk holds in Helm's words. */
  disks: { holds: string[]; freeBytes: number; totalBytes: number; freePercent: number; state: string }[];
}

const minutes = (ms: number) => Math.max(0, Math.round(ms / 60_000));
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Turns the facts into problems. Pure, so the thresholds are tested. */
export function assessWatchdog(facts: WatchdogFacts): WatchdogAnswer {
  const now = Date.parse(facts.now);
  const problems: Problem[] = [];

  let worker: WatchdogAnswer['worker'] = null;
  if (!facts.worker) {
    problems.push({
      code: 'worker_never', severity: 'critical',
      message: 'Helm\'s background worker has never checked in. Syncs, reminders and notifications are not running.',
    });
  } else {
    const silentMs = now - Date.parse(facts.worker.seenAt);
    const jobs = Object.entries(facts.worker.running ?? {})
      .map(([name, j]) => ({ name, phase: j.phase ?? 'running', minutes: minutes(now - Date.parse(j.since)) }))
      .sort((a, b) => b.minutes - a.minutes);
    worker = { lastSeenSecondsAgo: Math.max(0, Math.round(silentMs / 1000)), upSince: facts.worker.startedAt, jobs };

    if (silentMs > WORKER_STALE_MS) {
      problems.push({
        code: 'worker_silent', severity: 'critical',
        message: `Helm's background worker has not checked in for ${plural(minutes(silentMs), 'minute')}. It has stopped or hung; restart it with \`docker compose restart worker\`.`,
      });
    } else {
      for (const job of jobs) {
        const ms = job.minutes * 60_000;
        if (job.phase === 'waiting' && ms >= JOB_WAITING_MS) {
          problems.push({
            code: 'job_waiting', severity: 'critical',
            message: `The ${job.name} job has been waiting ${plural(job.minutes, 'minute')} for a free slot; other jobs are holding them all.`,
          });
        } else if (job.phase !== 'waiting' && ms >= JOB_STUCK_MS) {
          problems.push({
            code: 'job_stuck', severity: 'critical',
            message: job.phase === 'connecting'
              ? `The ${job.name} job has waited ${plural(job.minutes, 'minute')} for a database connection.`
              : `The ${job.name} job has been running for ${plural(job.minutes, 'minute')}; it is probably hung.`,
          });
        }
      }
      for (const [name, since] of Object.entries(facts.worker.lockedOut ?? {})) {
        const ms = now - Date.parse(since);
        if (ms >= JOB_LOCKED_MS) {
          problems.push({
            code: 'job_locked_out', severity: 'critical',
            message: `The ${name} job has not run for ${plural(minutes(ms), 'minute')}: another process holds its lock. Is a second worker running?`,
          });
        }
      }
    }
  }

  // Per provider: how many connections, the latest any is, how many failing.
  const byProvider = new Map<string, { connections: number; lateMs: number; failing: number; stuckMs: number }>();
  for (const s of facts.syncs ?? []) {
    const entry = byProvider.get(s.provider) ?? { connections: 0, lateMs: 0, failing: 0, stuckMs: 0 };
    entry.connections += 1;
    if (s.runningSince) {
      entry.stuckMs = Math.max(entry.stuckMs, now - Date.parse(s.runningSince));
    } else if (s.dueAt) {
      entry.lateMs = Math.max(entry.lateMs, now - Date.parse(s.dueAt));
    }
    if (s.failures >= SYNC_FAILURES) entry.failing += 1;
    byProvider.set(s.provider, entry);
  }

  const syncs: WatchdogAnswer['syncs'] = [];
  for (const [provider, e] of [...byProvider].sort(([a], [b]) => providerLabel(a).localeCompare(providerLabel(b)))) {
    const label = providerLabel(provider);
    syncs.push({ provider, connections: e.connections, lateMinutes: minutes(Math.max(0, e.lateMs)), failing: e.failing });
    // A late sync with a silent worker is the worker's problem, already said.
    if (e.lateMs >= SYNC_LATE_MS && facts.worker && now - Date.parse(facts.worker.seenAt) <= WORKER_STALE_MS) {
      problems.push({
        code: 'sync_late', severity: 'warning',
        message: `${label} sync is ${formatLate(e.lateMs)} overdue and has not started.`,
      });
    }
    if (e.stuckMs >= SYNC_STUCK_MS) {
      problems.push({
        code: 'sync_stuck', severity: 'warning',
        message: `A ${label} sync has been running for ${formatLate(e.stuckMs)}.`,
      });
    }
    if (e.failing > 0) {
      problems.push({
        code: 'sync_failing', severity: 'warning',
        message: e.connections === 1
          ? `${label} sync has failed ${SYNC_FAILURES} or more times in a row.`
          : `${plural(e.failing, `${label} connection`)} of ${e.connections} failed ${SYNC_FAILURES} or more times in a row.`,
      });
    }
  }

  // 1510. Free space on the server. A measurement older than two hours is
  // not shown at all (record_host_disk and watchdog_status keep every source's
  // latest); a silent worker is already its own problem above.
  const limits = facts.diskLimits ?? DEFAULT_LIMITS;
  const fresh = (facts.disks ?? []).filter((s) => now - Date.parse(s.measuredAt) <= 2 * 60 * 60_000);
  const disks: WatchdogAnswer['disks'] = [];
  for (const disk of combineSources(fresh)) {
    const state = diskState(disk, limits);
    const pct = freePercent(disk);
    disks.push({
      holds: disk.holds, freeBytes: disk.freeBytes, totalBytes: disk.totalBytes,
      freePercent: Math.round(pct * 10) / 10, state,
    });
    if (state === 'ok') continue;
    const words = `${formatBytes(disk.freeBytes)} free of ${formatBytes(disk.totalBytes)} (${pct.toFixed(pct < 10 ? 1 : 0)}%)`;
    problems.push(state === 'critical'
      ? {
          code: 'disk_critical', severity: 'critical',
          message: `The Helm server is almost out of disk space: ${words} on the ${diskName(disk).toLowerCase()} disk. Helm will stop working when it is full.`,
        }
      : {
          code: 'disk_low', severity: 'warning',
          message: `The Helm server is low on disk space: ${words} on the ${diskName(disk).toLowerCase()} disk.`,
        });
  }

  return {
    status: problems.length ? 'problem' : 'ok',
    checkedAt: facts.now,
    problems,
    worker,
    syncs,
    disks,
  };
}

function formatLate(ms: number): string {
  const m = minutes(ms);
  if (m < 120) return plural(m, 'minute');
  const h = Math.round(m / 60);
  if (h < 48) return plural(h, 'hour');
  return plural(Math.round(h / 24), 'day');
}
