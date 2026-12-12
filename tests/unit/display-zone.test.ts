/**
 * Dates in the reader's display zone (lib/ui/display-zone.ts).
 *
 * Outside a server component render, React's cache() keeps nothing, so these
 * exercise the client path: the module variable <DisplayZone> sets.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { setClientDisplayZone, getDisplayZone } from '../../src/lib/ui/display-zone';
import {
  displayZoneAbbreviation,
  formatDate,
  formatDateTime,
  fromDateTimeLocalInput,
  toDateTimeLocalInput,
} from '../../src/lib/ui/format';

afterEach(() => setClientDisplayZone(null));

describe('the display zone', () => {
  it('is UTC until something sets it', () => {
    expect(getDisplayZone()).toBeNull();
    expect(formatDateTime('2026-12-12T09:56:00Z')).toBe('2026-12-12 09:56 UTC');
    expect(displayZoneAbbreviation()).toBe('UTC');
  });

  it('converts every timestamp once set, with the zone named', () => {
    setClientDisplayZone('America/New_York');
    expect(formatDateTime('2026-12-12T09:56:00Z')).toBe('2026-12-12 04:56 EST');
    expect(formatDateTime(new Date('2026-06-12T09:56:00Z'))).toBe('2026-06-12 05:56 EDT');
    expect(displayZoneAbbreviation(new Date('2026-12-12T00:00:00Z'))).toBe('EST');
  });

  it('moves the day of a timestamp that falls on the other side of midnight', () => {
    setClientDisplayZone('America/New_York');
    // 02:00 UTC on the 12th is 21:00 on the 11th in New York.
    expect(formatDate('2026-12-12T02:00:00Z')).toBe('2026-12-11');
  });

  it('does NOT move a calendar date', () => {
    // A `date` column reaches the app as midnight UTC. Converting it to New
    // York would print the day before: an expiry a day early.
    setClientDisplayZone('America/New_York');
    expect(formatDate('2026-03-01')).toBe('2026-03-01');
    expect(formatDate(new Date('2026-03-01'))).toBe('2026-03-01');
  });

  it('ignores a zone this runtime does not know rather than failing the page', () => {
    setClientDisplayZone('Mars/Olympus_Mons');
    expect(getDisplayZone()).toBeNull();
    expect(formatDateTime('2026-12-12T09:56:00Z')).toBe('2026-12-12 09:56 UTC');
  });

  it('an explicit zone wins over the display zone', () => {
    setClientDisplayZone('America/New_York');
    expect(formatDateTime('2026-12-12T09:56:00Z', 'UTC')).toBe('2026-12-12 09:56 UTC');
    expect(formatDateTime('2026-12-12T09:56:00Z', 'Asia/Tokyo')).toBe('2026-12-12 18:56 GMT+9');
  });
});

describe('datetime-local fields follow the display zone', () => {
  it('shows and reads the wall clock in that zone', () => {
    setClientDisplayZone('America/New_York');
    expect(toDateTimeLocalInput('2026-12-12T22:00:00.000Z')).toBe('2026-12-12T17:00');
    expect(fromDateTimeLocalInput('2026-12-12T17:00')).toBe('2026-12-12T22:00:00.000Z');
  });

  it('round-trips across both clock changes', () => {
    setClientDisplayZone('America/New_York');
    for (const iso of [
      '2026-03-08T06:59:00.000Z', // 01:59 EST, the minute before spring forward
      '2026-03-08T07:00:00.000Z', // 03:00 EDT
      '2026-11-01T05:30:00.000Z', // 01:30 EDT, before fall back
      '2026-07-04T16:00:00.000Z',
      '2026-12-31T23:59:00.000Z',
    ]) {
      expect(fromDateTimeLocalInput(toDateTimeLocalInput(iso))).toBe(iso);
    }
  });
});
