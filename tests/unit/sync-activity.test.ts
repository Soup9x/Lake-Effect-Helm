import { describe, expect, it } from 'vitest';
import { describeOpenRun, formatElapsed, isOpenRun } from '../../src/components/sync-activity';

describe('live sync status', () => {
  const now = Date.parse('2026-12-07T01:00:00Z');
  const ago = (s: number) => new Date(now - s * 1000).toISOString();

  it('knows which runs are still open', () => {
    expect(['queued', 'running'].map(isOpenRun)).toEqual([true, true]);
    expect(['success', 'partial', 'failed', 'cancelled', null, undefined].map(isOpenRun)).toEqual([false, false, false, false, false, false]);
  });

  it('formats a moving clock', () => {
    expect(formatElapsed(8_400)).toBe('8 s');
    expect(formatElapsed(125_000)).toBe('2 min 05 s');
    expect(formatElapsed(3_840_000)).toBe('1 h 04 min');
    expect(formatElapsed(-5)).toBe('0 s');
  });

  it('says whether a run is waiting or under way, and nothing for a finished one', () => {
    expect(describeOpenRun({ status: 'queued', requestedAt: ago(70), startedAt: null }, now)?.headline)
      .toBe('Waiting to start · asked 1 min 10 s ago');
    expect(describeOpenRun({ status: 'running', requestedAt: ago(90), startedAt: ago(15) }, now)?.headline)
      .toBe('Syncing now · 15 s');
    expect(describeOpenRun({ status: 'success', startedAt: ago(15) }, now)).toBeNull();
    expect(describeOpenRun(undefined, now)).toBeNull();
    // Before the page is live in the browser: no clock, so server and browser agree.
    expect(describeOpenRun({ status: 'queued', requestedAt: ago(70), startedAt: null }, null)?.headline).toBe('Waiting to start');
  });
});
