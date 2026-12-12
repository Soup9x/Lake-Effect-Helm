/**
 * Presentation helpers.
 *
 * DATES ARE SHOWN IN THE READER'S ZONE, AND ALWAYS SAY WHICH ONE. Helm used to
 * render everything in UTC so that "expires 2026-03-01" meant one instant to a
 * technician in Buffalo, a client in Toronto and an auditor wherever they are.
 * That ambiguity is still the thing to avoid, and the zone's abbreviation on
 * every time (EST, EDT, UTC) is what avoids it now: a time is never shown
 * without saying whose clock it is on.
 *
 * Which zone: the person's own (Personal → Profile), else the team default
 * (Administration → General, America/New_York unless changed), else UTC. See
 * display-zone.ts for how that reaches these functions without an argument.
 *
 * CALENDAR DATES ARE NOT CONVERTED. An expiry, a warranty end or a renewal is
 * a `date` column: a day, not an instant. postgres.js hands those back as a
 * Date at midnight UTC, and converting that to Eastern would show the day
 * before. So a 'YYYY-MM-DD' string, or a Date at exactly midnight UTC, is
 * printed as the day it names. A real timestamp landing on midnight UTC to the
 * millisecond prints as that UTC day, which is the old behaviour and at most
 * one day early for a moment no person picked.
 */
import { getDisplayZone, isKnownZone } from './display-zone';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function isCalendarDate(value: Date | string, date: Date): boolean {
  if (typeof value === 'string' && DATE_ONLY.test(value)) return true;
  return date.getUTCHours() === 0 && date.getUTCMinutes() === 0
    && date.getUTCSeconds() === 0 && date.getUTCMilliseconds() === 0;
}

interface WallClock {
  year: string; month: string; day: string; hour: string; minute: string; abbr: string;
}

/** The wall clock in `zone`, by parts, so the output shape never depends on a locale. */
function wallClock(date: Date, zone: string): WallClock {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    timeZoneName: 'short',
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  return {
    year: get('year'), month: get('month'), day: get('day'),
    hour: get('hour') === '24' ? '00' : get('hour'), minute: get('minute'),
    abbr: get('timeZoneName'),
  };
}

/** The zone to use: an explicit one if this runtime knows it, else the reader's. */
function zoneFor(explicit?: string | null): string | null {
  if (explicit !== undefined) return isKnownZone(explicit) ? explicit : null;
  return getDisplayZone();
}

export function formatDate(value: Date | string | null | undefined, zone?: string | null): string {
  if (!value) return '—';
  const date = toDate(value);
  if (Number.isNaN(date.getTime())) return '—';
  const z = zoneFor(zone);
  if (!z || isCalendarDate(value, date)) return date.toISOString().slice(0, 10);
  const w = wallClock(date, z);
  return `${w.year}-${w.month}-${w.day}`;
}

export function formatDateTime(value: Date | string | null | undefined, zone?: string | null): string {
  if (!value) return '—';
  const date = toDate(value);
  if (Number.isNaN(date.getTime())) return '—';
  const z = zoneFor(zone);
  if (!z) return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  const w = wallClock(date, z);
  return `${w.year}-${w.month}-${w.day} ${w.hour}:${w.minute} ${w.abbr}`;
}

/**
 * A timestamp in a named zone, whatever the reader's is. Kept for callers that
 * have a zone of their own to show; `null` or an unknown zone is plain UTC.
 */
export function formatDateTimeLocal(
  value: Date | string | null | undefined,
  zone: string | null,
): string {
  return formatDateTime(value, zone);
}

/** The short name of the zone dates are shown in right now ("EST", "UTC"). */
export function displayZoneAbbreviation(at: Date = new Date()): string {
  const z = getDisplayZone();
  return z ? wallClock(at, z).abbr : 'UTC';
}

/** "in 12 days" / "6 days ago". Day granularity: these are expiry dates. */
export function relativeDays(days: number): string {
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days === -1) return 'yesterday';
  return days > 0 ? `in ${days} days` : `${Math.abs(days)} days ago`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

/** snake_case and kebab-case to something a person reads. */
export function humanise(value: string): string {
  return value.replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).slice(0, 2);
  return parts.map((p) => p[0]?.toUpperCase() ?? '').join('') || '?';
}

/**
 * An ISO instant into the value `<input type="datetime-local">` expects.
 *
 * WHY THIS IS NOT `iso.slice(0, 16)`, which is the obvious version and is
 * wrong. toISOString() is UTC, and a datetime-local input means LOCAL wall
 * clock with no zone at all. Slicing shows a task due at 17:00 in Chicago as
 * "21:00" — and then saving the form, which converts the field back with
 * `new Date(value).toISOString()`, moves the deadline four hours later. Every
 * open-and-save would push it again.
 *
 * So the string is built from the local getters, which is the only way to get
 * the browser's own wall clock. Seconds are dropped because the input does not
 * show them by default and a value carrying them is rejected by some browsers.
 *
 * Returns '' for null, an empty string or an unparseable value, because that is
 * what an empty input holds — a date picker cannot show "invalid".
 */
export function toDateTimeLocalInput(value: Date | string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  // The reader's display zone when there is one, so the field agrees with the
  // times printed beside it; otherwise the browser's own clock, as before.
  const zone = getDisplayZone();
  if (zone) {
    const w = wallClock(date, zone);
    return `${w.year}-${w.month}-${w.day}T${w.hour}:${w.minute}`;
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Minutes `zone` is ahead of UTC at `instant` (negative west of Greenwich). */
function zoneOffsetMinutes(instant: number, zone: string): number {
  const w = wallClock(new Date(instant), zone);
  const asUtc = Date.UTC(+w.year, +w.month - 1, +w.day, +w.hour, +w.minute);
  return Math.round((asUtc - Math.floor(instant / 60000) * 60000) / 60000);
}

/**
 * The same conversion back: a datetime-local value to an ISO instant.
 *
 * With a display zone the wall clock is read in THAT zone: guess the instant
 * as if it were UTC, subtract the zone's offset there, and check the offset
 * once more at the answer, which settles the days a clock changes. Without
 * one, `new Date('2026-10-20T17:00')` reads a zoneless string as browser-local
 * time, which is what the input meant. It sits beside its inverse so the pair
 * can be tested as a round trip.
 */
export function fromDateTimeLocalInput(value: string): string | null {
  if (value === '') return null;
  const zone = getDisplayZone();
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (zone && m) {
    const guess = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!);
    let instant = guess - zoneOffsetMinutes(guess, zone) * 60000;
    instant = guess - zoneOffsetMinutes(instant, zone) * 60000;
    return new Date(instant).toISOString();
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
