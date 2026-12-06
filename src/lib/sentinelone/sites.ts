/**
 * A SentinelOne site as helm.record_sentinelone_sites() takes it, and the
 * name a "New client" made from it gets.
 */
import type { SentinelOneSite } from './client';

export interface SiteRecord {
  id: string;
  name: string | null;
  accountId: string | null;
  accountName: string | null;
  state: string | null;
  /** Active licences: the agents SentinelOne counts in the site. */
  deviceCount: number | null;
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : typeof v === 'number' ? String(v) : null);

export function siteRecord(site: SentinelOneSite): SiteRecord {
  const licences = typeof site.activeLicenses === 'number' ? site.activeLicenses
    : typeof site.activeLicenses === 'string' && site.activeLicenses.trim() !== '' ? Number(site.activeLicenses) : Number.NaN;
  return {
    id: String(site.id),
    name: str(site.name),
    accountId: str(site.accountId),
    accountName: str(site.accountName),
    state: str(site.state)?.toLowerCase() ?? null,
    deviceCount: Number.isFinite(licences) && licences >= 0 ? Math.floor(licences) : null,
  };
}

/** Site names that say nothing about the client: the account's name is used instead. */
const GENERIC = /^(default site|default|main|site|site 1|primary)$/i;

/**
 * The client a site becomes when somebody picks "New client". An MSP with an
 * account per client usually has one "Default site" in each, so the account
 * names the client then; one with a site per client names it by the site.
 */
export function clientNameForSite(
  site: { name: string; accountName: string | null; accountId: string | null },
  all: readonly { accountId: string | null }[],
): string {
  if (!site.accountName) return site.name;
  const siblings = site.accountId ? all.filter((s) => s.accountId === site.accountId).length : 1;
  return GENERIC.test(site.name.trim()) || siblings <= 1 ? site.accountName : site.name;
}
