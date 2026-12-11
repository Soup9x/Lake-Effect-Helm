/**
 * Free disk space on the Helm server (1510).
 *
 * Helm runs in Docker, and everything it keeps (the database, documents,
 * exports, its images) lives in Docker's storage on the host's disk. A process
 * can ask the kernel how full the filesystem under any path it can see is
 * (statfs), so the worker measures the filesystems under its own volumes and
 * its own root, and the backup service measures the backups folder. No Docker
 * socket and no host mount are needed.
 *
 * Paths that share a filesystem are reported as one disk. Inside a container
 * the root is an overlay with a device number of its own, so the device id
 * cannot tell that it sits on the same disk as the volumes; the filesystem's
 * own size (blocks, block size and inode count) can, and that is the key.
 *
 * What is stored is sizes and what each disk holds, in Helm's words. Never a
 * host path.
 */
import { statfs } from 'node:fs/promises';
import type { HelmTx } from '../db/client';

/** What a measured path holds, in the words the page uses. */
export type DiskHolds = 'Database and documents' | 'Docker images and containers' | 'Backups';

export interface MeasuredDisk {
  /** Identifies the filesystem across services: blocks:bsize:files. */
  key: string;
  holds: DiskHolds[];
  totalBytes: number;
  /** Free to ordinary users (bavail): what Postgres and Helm can actually use. */
  freeBytes: number;
  usedBytes: number;
}

export interface DiskSource {
  source: 'worker' | 'backup';
  measuredAt: string;
  disks: MeasuredDisk[];
  databaseBytes?: number | null;
}

export interface DiskLimits {
  /** Low when the free share is below this percent (0 turns the share test off). */
  warnPercent: number;
  /** Low when free space is below this many GB (0 turns the size test off). */
  warnGb: number;
}

export const DEFAULT_LIMITS: DiskLimits = { warnPercent: 10, warnGb: 5 };

/** Below either of these the disk is critical whatever the levels say. */
export const CRITICAL_PERCENT = 3;
export const CRITICAL_BYTES = 1024 ** 3;

const GB = 1024 ** 3;

/** The paths each service measures. */
export function workerDiskPaths(env: Record<string, string | undefined> = process.env): Record<string, DiskHolds> {
  const data: DiskHolds = 'Database and documents';
  const paths: Record<string, DiskHolds> = {};
  for (const path of [
    env.HELM_DOCUMENT_DIR,
    env.HELM_EXPORT_DIR,
    env.HELM_AUDIT_ANCHOR_DIR,
    env.HELM_EXPORT_PASSPHRASE_DIR,
  ]) {
    if (path) paths[path] = data;
  }
  // The container's own root: Docker's image and container storage.
  paths['/'] = 'Docker images and containers';
  return paths;
}

export function backupDiskPaths(env: Record<string, string | undefined> = process.env): Record<string, DiskHolds> {
  return { [env.HELM_BACKUP_ROOT ?? '/var/lib/helm/backups']: 'Backups' };
}

interface StatFs { bsize: number | bigint; blocks: number | bigint; bfree: number | bigint; bavail: number | bigint; files: number | bigint }

/** One statfs answer as a disk. Pure, so the arithmetic is tested. */
export function diskFromStat(stat: StatFs, holds: DiskHolds): MeasuredDisk {
  const bsize = Number(stat.bsize);
  const blocks = Number(stat.blocks);
  return {
    key: `${blocks}:${bsize}:${Number(stat.files)}`,
    holds: [holds],
    totalBytes: blocks * bsize,
    freeBytes: Number(stat.bavail) * bsize,
    usedBytes: (blocks - Number(stat.bfree)) * bsize,
  };
}

/** Folds disks that are the same filesystem into one, keeping every label. */
export function mergeDisks(disks: readonly MeasuredDisk[]): MeasuredDisk[] {
  const byKey = new Map<string, MeasuredDisk>();
  for (const disk of disks) {
    const seen = byKey.get(disk.key);
    if (!seen) {
      byKey.set(disk.key, { ...disk, holds: [...disk.holds] });
      continue;
    }
    for (const h of disk.holds) if (!seen.holds.includes(h)) seen.holds.push(h);
    // Two services measuring the same disk moments apart: the lower free figure.
    if (disk.freeBytes < seen.freeBytes) {
      seen.freeBytes = disk.freeBytes;
      seen.usedBytes = disk.usedBytes;
    }
  }
  const order: DiskHolds[] = ['Database and documents', 'Docker images and containers', 'Backups'];
  for (const d of byKey.values()) d.holds.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  return [...byKey.values()].sort((a, b) => order.indexOf(a.holds[0]!) - order.indexOf(b.holds[0]!));
}

/** Measures every path; a path that cannot be read is skipped, not fatal. */
export async function measureDisks(paths: Record<string, DiskHolds>): Promise<MeasuredDisk[]> {
  const found: MeasuredDisk[] = [];
  for (const [path, holds] of Object.entries(paths)) {
    try {
      const stat = await statfs(path);
      if (Number(stat.blocks) > 0) found.push(diskFromStat(stat, holds));
    } catch {
      // A volume that is not mounted in this container (a dev machine, an
      // older compose file) is simply not measured.
    }
  }
  return mergeDisks(found);
}

/** Every source's disks as one list. */
export function combineSources(sources: readonly DiskSource[]): MeasuredDisk[] {
  return mergeDisks(sources.flatMap((s) => s.disks));
}

export function freePercent(disk: Pick<MeasuredDisk, 'freeBytes' | 'totalBytes'>): number {
  return disk.totalBytes > 0 ? (disk.freeBytes / disk.totalBytes) * 100 : 0;
}

export type DiskState = 'ok' | 'low' | 'critical';

export function diskState(disk: MeasuredDisk, limits: DiskLimits): DiskState {
  const pct = freePercent(disk);
  if (pct < CRITICAL_PERCENT || disk.freeBytes < CRITICAL_BYTES) return 'critical';
  if ((limits.warnPercent > 0 && pct < limits.warnPercent) || (limits.warnGb > 0 && disk.freeBytes < limits.warnGb * GB)) {
    return 'low';
  }
  return 'ok';
}

/** The disk with the least room, first among the low ones; null when all have room. */
export function worstLowDisk(disks: readonly MeasuredDisk[], limits: DiskLimits): MeasuredDisk | null {
  const low = disks.filter((d) => diskState(d, limits) !== 'ok');
  if (low.length === 0) return null;
  return [...low].sort((a, b) => freePercent(a) - freePercent(b))[0]!;
}

/** How a disk is named in a sentence: "Database and documents" or "Database and documents, Backups". */
export function diskName(disk: Pick<MeasuredDisk, 'holds'>): string {
  return disk.holds.join(', ') || 'Data';
}

/** The words the low-space notification carries (the SQL allow-list's keys). */
export function lowDiskNotice(disk: MeasuredDisk, limits: DiskLimits): Record<string, string> {
  const parts: string[] = [];
  if (limits.warnPercent > 0) parts.push(`${limits.warnPercent}%`);
  if (limits.warnGb > 0) parts.push(`${limits.warnGb} GB`);
  return {
    disk: diskName(disk),
    free: formatBytes(disk.freeBytes),
    total: formatBytes(disk.totalBytes),
    free_percent: freePercent(disk).toFixed(freePercent(disk) < 10 ? 1 : 0),
    threshold: parts.length ? `below ${parts.join(' or ')} free` : 'critically low',
  };
}

/** 1536 → "1.5 KB". Binary units with the familiar names, as df -h and Windows show them. */
export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

/** A measurement older than this is shown as out of date. */
export const DISK_STALE_MS = 30 * 60_000;

// ---------------------------------------------------------------------------
// Reading it back, for the pages (helm.host_disk_view()).
// ---------------------------------------------------------------------------

export interface HostDiskView {
  now: string;
  sources: DiskSource[];
  setting: DiskLimits & { notify: boolean; alertedAt: string | null };
}

/** Disk space as administrators see it, or null for anybody else. */
export async function readHostDisk(tx: HelmTx): Promise<HostDiskView | null> {
  const [ok] = await tx<{ ok: boolean }[]>`SELECT helm.can_see_host_disk() AS ok`;
  if (!ok?.ok) return null;
  const [row] = await tx<{ view: HostDiskView }[]>`SELECT helm.host_disk_view() AS view`;
  return row?.view ?? null;
}
