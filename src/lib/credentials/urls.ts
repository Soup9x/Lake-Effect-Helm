/**
 * A credential's websites (1390): an ordered list of addresses, each with the
 * rule that decides whether a browser page counts as that website,
 * Bitwarden-style.
 *
 * Shared by the server (matching, saving, importing) and the web interface,
 * so nothing here touches the database or the DOM. The browser extension
 * never matches anything itself: it sends the page address and Helm answers
 * (src/lib/extension/lookup.ts), which is where matchUri() runs.
 */
import { z } from 'zod';
import { detectCatastrophicBacktracking } from '../flexible/schema-guard';

export const URL_MATCH_MODES = ['base_domain', 'host', 'starts_with', 'exact', 'regex', 'never'] as const;
export type UrlMatchMode = (typeof URL_MATCH_MODES)[number];

export interface CredentialUrl {
  uri: string;
  match: UrlMatchMode;
}

export const DEFAULT_URL_MATCH: UrlMatchMode = 'base_domain';
export const MAX_CREDENTIAL_URLS = 20;
export const MAX_URI_LENGTH = 2048;

/** Labels and one-line explanations, for the edit forms' dropdown. */
export const URL_MATCH_LABELS: Record<UrlMatchMode, { label: string; hint: string }> = {
  base_domain: { label: 'Base domain', hint: 'Any page on the same site, e.g. login.acme.com and portal.acme.com.' },
  host: { label: 'Host', hint: 'Only this exact host name (and port), not other subdomains.' },
  starts_with: { label: 'Starts with', hint: 'Pages whose address begins with this text.' },
  exact: { label: 'Exact', hint: 'Only this exact page address.' },
  regex: { label: 'Regular expression', hint: 'Pages whose full address matches this pattern (advanced).' },
  never: { label: 'Never', hint: 'Kept for reference; never used to suggest or fill.' },
};

export function isUrlMatchMode(v: unknown): v is UrlMatchMode {
  return typeof v === 'string' && (URL_MATCH_MODES as readonly string[]).includes(v);
}

/**
 * Why a pattern will not compile, or is shaped to backtrack catastrophically,
 * or null when it is fine.
 *
 * A credential's pattern runs on the Helm server against every page address
 * the browser extension asks about, so `(a+)+$` saved by anybody who can edit
 * a login would stall the whole web process. The structural scan refuses the
 * known shapes up front; the server's lookup also runs each pattern under a
 * time limit (src/lib/credentials/regex-guard.ts) for the shapes it misses and
 * for patterns saved before this check existed.
 */
export function regexProblem(pattern: string): string | null {
  try {
    new RegExp(pattern, 'i');
  } catch (e) {
    return e instanceof Error ? e.message : 'not a valid regular expression';
  }
  const risky = detectCatastrophicBacktracking(pattern);
  return risky ? `this pattern can take very long to check (${risky}); simplify it` : null;
}

/** For request bodies: trims, drops blank rows, refuses a regex that will not compile. */
export const credentialUrlsSchema = z
  .array(
    z.object({
      uri: z.string().trim().max(MAX_URI_LENGTH),
      match: z.enum(URL_MATCH_MODES).default(DEFAULT_URL_MATCH),
    }),
  )
  .max(MAX_CREDENTIAL_URLS)
  .transform((rows) => rows.filter((r) => r.uri !== ''))
  .superRefine((rows, ctx) => {
    rows.forEach((r, i) => {
      if (r.match === 'regex') {
        const problem = regexProblem(r.uri);
        if (problem) ctx.addIssue({ code: 'custom', path: [i, 'uri'], message: `Website ${i + 1}: ${problem}` });
      }
    });
  });

/** Whatever a row from the database holds, as a clean list. */
export function readCredentialUrls(raw: unknown, fallbackUrl?: string | null): CredentialUrl[] {
  const out: CredentialUrl[] = [];
  if (Array.isArray(raw)) {
    for (const r of raw) {
      if (r && typeof r === 'object' && typeof (r as { uri?: unknown }).uri === 'string') {
        const m = (r as { match?: unknown }).match;
        out.push({ uri: (r as { uri: string }).uri, match: isUrlMatchMode(m) ? m : DEFAULT_URL_MATCH });
      }
    }
  }
  if (out.length === 0 && fallbackUrl && fallbackUrl.trim() !== '') {
    out.push({ uri: fallbackUrl.trim(), match: DEFAULT_URL_MATCH });
  }
  return out;
}

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/** An address as typed (`acme.com/portal`), as a URL, assuming https. */
export function parseLoose(uri: string): URL | null {
  const text = uri.trim();
  if (!text) return null;
  try {
    return new URL(SCHEME.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
}

/** The host name a website names, lowercased, or null. */
export function uriHost(uri: string): string | null {
  const u = parseLoose(uri);
  const h = u?.hostname.toLowerCase().replace(/\.$/, '');
  return h ? h : null;
}

/** Runs a website's pattern against a page address. The server passes a time-limited one. */
export type RegexTester = (re: RegExp, text: string) => boolean;

const plainTest: RegexTester = (re, text) => re.test(text);

/** Where a page is, as the server matches it. */
export interface PageForMatch {
  /** The page address, as `new URL().href` normalised it. */
  href: string;
  /** Host name only, lowercased, no port. */
  host: string;
  /** Host name and port, as URL.host gives it (no port when it is the default). */
  hostWithPort: string;
  /** Registrable domain, or null for an IP address or a bare name. */
  registrableDomain: string | null;
}

const regexCache = new Map<string, RegExp | null>();
function compiled(pattern: string): RegExp | null {
  let re = regexCache.get(pattern);
  if (re === undefined) {
    try {
      re = new RegExp(pattern, 'i');
    } catch {
      re = null;
    }
    if (regexCache.size > 500) regexCache.clear();
    regexCache.set(pattern, re);
  }
  return re;
}

/**
 * Whether one website matches a page: 'host' for a match on this exact host
 * or anything tighter, 'site' for another host under the same registrable
 * domain, null for no match.
 */
export function matchUri(
  entry: CredentialUrl,
  page: PageForMatch,
  testRegex: RegexTester = plainTest,
): 'host' | 'site' | null {
  switch (entry.match) {
    case 'never':
      return null;
    case 'base_domain': {
      const h = uriHost(entry.uri);
      if (!h) return null;
      if (h === page.host) return 'host';
      const d = page.registrableDomain;
      if (d && (h === d || h.endsWith(`.${d}`))) return 'site';
      return null;
    }
    case 'host': {
      const u = parseLoose(entry.uri);
      return u && u.host.toLowerCase() === page.hostWithPort.toLowerCase() ? 'host' : null;
    }
    case 'starts_with': {
      const text = entry.uri.trim();
      const prefix = (SCHEME.test(text) ? text : `https://${text}`).toLowerCase();
      const href = page.href.toLowerCase();
      // `https://acme.com` also starts `https://acme.com.evil.tld`: when the
      // prefix ends inside the host, the page has to end the host there too.
      const hostOnly = !/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*[/?#]/i.test(prefix);
      if (!href.startsWith(prefix)) return null;
      if (!hostOnly) return 'host';
      const next = href.charAt(prefix.length);
      return next === '' || '/:?#'.includes(next) ? 'host' : null;
    }
    case 'exact': {
      const u = parseLoose(entry.uri);
      return u && u.href === page.href ? 'host' : null;
    }
    case 'regex': {
      // An address longer than any real page is not worth a pattern's time.
      if (page.href.length > MAX_URI_LENGTH) return null;
      const re = compiled(entry.uri);
      return re && testRegex(re, page.href) ? 'host' : null;
    }
  }
}

/** The best match among a credential's websites. */
export function matchUris(
  entries: readonly CredentialUrl[],
  page: PageForMatch,
  testRegex: RegexTester = plainTest,
): 'host' | 'site' | null {
  let best: 'host' | 'site' | null = null;
  for (const e of entries) {
    const m = matchUri(e, page, testRegex);
    if (m === 'host') return 'host';
    if (m === 'site') best = 'site';
  }
  return best;
}

/* ------------------------------------------------------------------------- *
 * Imports
 * ------------------------------------------------------------------------- */

/** Bitwarden's `login.uris[].match`: 0 domain … 5 never; null is its default. */
export function fromBitwardenMatch(value: unknown): UrlMatchMode {
  switch (value) {
    case 1: return 'host';
    case 2: return 'starts_with';
    case 3: return 'exact';
    case 4: return 'regex';
    case 5: return 'never';
    default: return DEFAULT_URL_MATCH;
  }
}

const LINE_MODE = /^\[(base_domain|host|starts_with|exact|regex|never)\]\s+(.*)$/;

/**
 * Websites as one text cell, for the import preview's flat table: one per
 * line, a rule other than the default written in front as `[host] `. A cell
 * from any other export (one address, or several split by commas or lines)
 * reads back as base-domain websites.
 */
export function encodeUrlLines(list: readonly CredentialUrl[]): string {
  return list
    .map((u) => (u.match === DEFAULT_URL_MATCH ? u.uri : `[${u.match}] ${u.uri}`))
    .join('\n');
}

export function parseUrlLines(cell: string): CredentialUrl[] {
  const out: CredentialUrl[] = [];
  for (const line of cell.split(/\r?\n/)) {
    const tagged = LINE_MODE.exec(line.trim());
    if (tagged) {
      const uri = tagged[2]!.trim();
      if (uri) out.push({ uri, match: tagged[1] as UrlMatchMode });
      continue;
    }
    // Plain addresses; some exports pack several into a cell with commas.
    for (const part of line.split(',')) {
      const uri = part.trim();
      if (uri) out.push({ uri, match: DEFAULT_URL_MATCH });
    }
  }
  // Same address twice is one website.
  const seen = new Set<string>();
  return out
    .filter((u) => {
      const key = `${u.match} ${u.uri}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((u) => ({ uri: u.uri.slice(0, MAX_URI_LENGTH), match: u.match }))
    // A pattern this engine cannot compile is kept, for reference, as Never
    // rather than refusing the row it came with.
    .map((u) => (u.match === 'regex' && regexProblem(u.uri) ? { ...u, match: 'never' as const } : u))
    .slice(0, MAX_CREDENTIAL_URLS);
}
