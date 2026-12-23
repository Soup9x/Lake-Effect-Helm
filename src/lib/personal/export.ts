/**
 * A personal vault as a file another password manager can read (the reverse of
 * src/lib/personal/import.ts).
 *
 * TWO FORMATS, both plain text, because plain text is what other password
 * managers import:
 *
 *   json   Bitwarden's unencrypted export. Everything survives: every website
 *          with its match rule, one-time codes and notes. Bitwarden reads it,
 *          most others offer "import from Bitwarden", and so does Helm.
 *   csv    One row per login, for browsers and anything that only takes a
 *          spreadsheet. It has one website column, so it carries the first
 *          website and drops the rest.
 *
 * CELLS ARE WRITTEN AS THEY ARE. The lifecycle report puts an apostrophe in
 * front of a cell that starts with = + - @, so a spreadsheet will not run it.
 * Here that would silently change a password.
 */
import type { CredentialUrl, UrlMatchMode } from '../credentials/urls';
import { buildOtpAuthUri, type TotpAlgorithm } from '../crypto/totp';

export const VAULT_EXPORT_FORMATS = ['json', 'csv'] as const;
export type VaultExportFormat = (typeof VAULT_EXPORT_FORMATS)[number];

export interface ExportableEntry {
  id: string;
  name: string;
  username: string | null;
  urls: CredentialUrl[];
  notes: string | null;
  password: string | null;
  totp: { seed: string; algorithm: TotpAlgorithm; digits: 6 | 7 | 8; periodSeconds: number } | null;
  createdAt: string;
  updatedAt: string;
}

/** Bitwarden's numbers for a match rule; null is its default, base domain. */
const BITWARDEN_MATCH: Record<UrlMatchMode, number | null> = {
  base_domain: null, host: 1, starts_with: 2, exact: 3, regex: 4, never: 5,
};

/**
 * The bare seed when it uses the usual settings, which every importer takes,
 * and an otpauth:// URI when it does not, so the settings are not lost.
 */
function totpText(entry: ExportableEntry): string | null {
  const t = entry.totp;
  if (!t) return null;
  if (t.algorithm === 'SHA1' && t.digits === 6 && t.periodSeconds === 30) return t.seed;
  return buildOtpAuthUri({
    secret: t.seed, algorithm: t.algorithm, digits: t.digits, periodSeconds: t.periodSeconds,
    issuer: entry.name, account: entry.username ?? undefined,
  });
}

function toBitwardenJson(entries: readonly ExportableEntry[]): string {
  return `${JSON.stringify({
    encrypted: false,
    folders: [],
    items: entries.map((e) => ({
      id: e.id,
      organizationId: null,
      folderId: null,
      type: 1,
      reprompt: 0,
      name: e.name,
      notes: e.notes,
      favorite: false,
      login: {
        uris: e.urls.map((u) => ({ match: BITWARDEN_MATCH[u.match], uri: u.uri })),
        username: e.username,
        password: e.password,
        totp: totpText(e),
      },
      collectionIds: null,
      creationDate: e.createdAt,
      revisionDate: e.updatedAt,
      deletedDate: null,
    })),
  }, null, 2)}\n`;
}

const cell = (value: string | null) => {
  const text = value ?? '';
  return /[",;\r\n]|^\s|\s$/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/** The first website that is an address, not a pattern or one kept for reference. */
const mainWebsite = (urls: readonly CredentialUrl[]) =>
  (urls.find((u) => u.match !== 'regex' && u.match !== 'never') ?? urls[0])?.uri ?? null;

/** The columns of the template the Import dialog offers. No BOM: some importers read it as part of "name". */
function toCsv(entries: readonly ExportableEntry[]): string {
  const rows = entries.map((e) =>
    [e.name, mainWebsite(e.urls), e.username, e.password, totpText(e), e.notes].map(cell).join(','));
  return `${['name,url,username,password,totp,notes', ...rows].join('\r\n')}\r\n`;
}

export function renderVaultExport(format: VaultExportFormat, entries: readonly ExportableEntry[]): string {
  return format === 'json' ? toBitwardenJson(entries) : toCsv(entries);
}
