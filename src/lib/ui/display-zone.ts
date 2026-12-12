/**
 * Which time zone dates are shown in, for the person looking at the page.
 *
 * The zone is the reader's own choice (app_user.timezone, Personal → Profile),
 * or the team default an administrator picks (tenant.timezone, Administration →
 * General, America/New_York unless changed — migration 1580). Nothing set, or
 * a zone this runtime does not know, is UTC.
 *
 * WHY THIS IS AMBIENT rather than an argument to every formatter: dates are
 * formatted in about eighty places, server components and client components
 * both, and threading a zone through each of them is how one gets missed and
 * shows UTC beside an Eastern time with nothing to say which is which. So the
 * zone is set once per render and formatDate/formatDateTime read it.
 *
 * There are two places it lives, because a Next render has two module worlds:
 *
 *   SERVER COMPONENTS   a per-request object from React's cache(), filled by
 *                       getServerIdentity(). Every page resolves identity
 *                       before it reads anything to render, so the zone is
 *                       there before the first date is formatted. Per request
 *                       means two people with different zones never see each
 *                       other's.
 *
 *   CLIENT COMPONENTS   a module variable set by <DisplayZone> at the top of
 *                       the (app) layout, before anything below it renders.
 *                       In the browser there is one reader, so one variable is
 *                       exact. During server-side rendering of client
 *                       components the same variable is shared by concurrent
 *                       requests; if two people with DIFFERENT zones render at
 *                       the same instant one may get the other's zone in the
 *                       first HTML, which hydration then corrects. Every time
 *                       carries its zone's abbreviation, so even that moment is
 *                       never ambiguous.
 *
 * Outside a page render (route handlers, the worker, exports, email) nothing is
 * set and dates stay UTC, which those shared artefacts want anyway.
 */
import { cache } from 'react';

/**
 * React's cache() is per request in server components and a pass-through
 * elsewhere (client components, route handlers), where each call returns a
 * fresh object and the zone below reads as unset. `cache` is missing entirely
 * from some React builds' client entry, hence the guard.
 */
const requestSlot: () => { zone: string | null } =
  typeof cache === 'function' ? cache(() => ({ zone: null })) : () => ({ zone: null });

let clientZone: string | null = null;

/** True when this runtime can format in `zone`. Intl throws on an unknown one. */
export function isKnownZone(zone: string | null | undefined): zone is string {
  if (!zone) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Server components: called by getServerIdentity() once it knows who is reading. */
export function setRequestDisplayZone(zone: string | null): void {
  try {
    requestSlot().zone = isKnownZone(zone) ? zone : null;
  } catch {
    // Outside a render there is nothing to set; dates stay UTC.
  }
}

/** Client components: called by <DisplayZone> during render. */
export function setClientDisplayZone(zone: string | null): void {
  clientZone = isKnownZone(zone) ? zone : null;
}

/** The zone to show dates in right now, or null for UTC. */
export function getDisplayZone(): string | null {
  let zone: string | null = null;
  try {
    zone = requestSlot().zone;
  } catch {
    zone = null;
  }
  return zone ?? clientZone;
}
