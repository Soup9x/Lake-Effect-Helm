/**
 * How long the Graph client waits before asking again (client.ts): what
 * Retry-After says, in seconds or as a date, never more than two minutes, and
 * 2, 4, 8… seconds when Graph does not say.
 */
import { describe, expect, it } from 'vitest';
import { retryDelayMs } from '../../src/lib/m365/client';

describe('retryDelayMs', () => {
  const now = Date.parse('2026-12-12T07:00:00Z');

  it('waits the seconds Graph asks for', () => {
    expect(retryDelayMs('7', 1, now)).toBe(7000);
    expect(retryDelayMs(' 0 ', 3, now)).toBe(0);
  });

  it('reads an HTTP date, and does not wait for one already past', () => {
    expect(retryDelayMs('Sat, 12 Dec 2026 07:00:30 GMT', 1, now)).toBe(30_000);
    expect(retryDelayMs('Sat, 12 Dec 2026 06:59:00 GMT', 1, now)).toBe(0);
  });

  it('never waits more than two minutes, whatever it is told', () => {
    expect(retryDelayMs('600', 1, now)).toBe(120_000);
    expect(retryDelayMs('Sat, 12 Dec 2026 08:00:00 GMT', 1, now)).toBe(120_000);
  });

  it('backs off 2, 4, 8, 16, 32 seconds without a usable Retry-After', () => {
    expect([1, 2, 3, 4, 5].map((attempt) => retryDelayMs(null, attempt, now)))
      .toEqual([2000, 4000, 8000, 16_000, 32_000]);
    expect(retryDelayMs('soon', 2, now)).toBe(4000);
    expect(retryDelayMs(undefined, 9, now)).toBe(120_000);
  });
});
