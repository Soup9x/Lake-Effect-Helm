/**
 * Free disk space on the Helm server (1510): the arithmetic, the merging of
 * paths that share a disk, and when a disk counts as low.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  backupDiskPaths, combineSources, diskFromStat, diskState, formatBytes, lowDiskNotice, measureDisks,
  mergeDisks, workerDiskPaths, worstLowDisk, type MeasuredDisk,
} from '../../src/lib/system/disk';

const GB = 1024 ** 3;
const disk = (key: string, freeGb: number, totalGb: number, holds: MeasuredDisk['holds'] = ['Database and documents']): MeasuredDisk => ({
  key, holds, totalBytes: totalGb * GB, freeBytes: freeGb * GB, usedBytes: (totalGb - freeGb) * GB,
});
const limits = { warnPercent: 10, warnGb: 5 };

describe('measuring', () => {
  it('turns statfs into bytes, free meaning what ordinary users may still write', () => {
    const d = diskFromStat({ bsize: 4096, blocks: 1000, bfree: 300, bavail: 250, files: 64 }, 'Backups');
    expect(d).toEqual({ key: '1000:4096:64', holds: ['Backups'], totalBytes: 4_096_000, freeBytes: 1_024_000, usedBytes: 2_867_200 });
  });

  it('folds paths on one filesystem into one disk and keeps every label', () => {
    const merged = mergeDisks([
      disk('a', 40, 100, ['Docker images and containers']),
      disk('a', 39, 100, ['Database and documents']),
      disk('b', 900, 1000, ['Backups']),
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[0]!.holds).toEqual(['Database and documents', 'Docker images and containers']);
    expect(merged[0]!.freeBytes).toBe(39 * GB);
    expect(merged[1]!.holds).toEqual(['Backups']);
  });

  it('merges the worker and the backup service when the backups folder is on the same disk', () => {
    const all = combineSources([
      { source: 'worker', measuredAt: '2026-12-11T00:00:00Z', disks: [disk('a', 40, 100)] },
      { source: 'backup', measuredAt: '2026-12-11T00:00:00Z', disks: [disk('a', 40, 100, ['Backups'])] },
    ]);
    expect(all).toHaveLength(1);
    expect(all[0]!.holds).toEqual(['Database and documents', 'Backups']);
  });

  it('measures real paths and skips ones that do not exist', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'helm-disk-'));
    const disks = await measureDisks({ [dir]: 'Backups', [join(dir, 'missing')]: 'Database and documents' });
    expect(disks).toHaveLength(1);
    expect(disks[0]!.holds).toEqual(['Backups']);
    expect(disks[0]!.totalBytes).toBeGreaterThan(0);
    expect(disks[0]!.freeBytes).toBeLessThanOrEqual(disks[0]!.totalBytes);
  });

  it('measures the volumes the compose file gives the worker, its root, and the backups folder', () => {
    expect(workerDiskPaths({
      HELM_DOCUMENT_DIR: '/var/lib/helm/documents', HELM_EXPORT_DIR: '/var/lib/helm/exports',
    })).toEqual({
      '/var/lib/helm/documents': 'Database and documents',
      '/var/lib/helm/exports': 'Database and documents',
      '/': 'Docker images and containers',
    });
    expect(backupDiskPaths({})).toEqual({ '/var/lib/helm/backups': 'Backups' });
  });
});

describe('when a disk is low', () => {
  it('is low below either level, and critical below 3% or 1 GB whatever the levels', () => {
    expect(diskState(disk('a', 50, 100), limits)).toBe('ok');
    expect(diskState(disk('a', 9, 100), limits)).toBe('low');
    expect(diskState(disk('a', 4, 30), limits)).toBe('low'); // 13% but under 5 GB
    expect(diskState(disk('a', 2, 100), limits)).toBe('critical');
    expect(diskState(disk('a', 0.5, 4), limits)).toBe('critical');
    // 0 turns a test off.
    expect(diskState(disk('a', 9, 100), { warnPercent: 0, warnGb: 0 })).toBe('ok');
  });

  it('picks the disk with the least room, or none', () => {
    expect(worstLowDisk([disk('a', 50, 100)], limits)).toBeNull();
    const worst = worstLowDisk([disk('a', 8, 100), disk('b', 60, 1000, ['Backups'])], limits);
    expect(worst?.key).toBe('b');
  });

  it('says it in words, never a path', () => {
    expect(lowDiskNotice(disk('a', 4.2, 100), limits)).toEqual({
      disk: 'Database and documents', free: '4.2 GB', total: '100 GB', free_percent: '4.2', threshold: 'below 10% or 5 GB free',
    });
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(2.5 * 1024 * GB)).toBe('2.5 TB');
  });
});
