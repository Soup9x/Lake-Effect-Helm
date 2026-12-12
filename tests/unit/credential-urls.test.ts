import { describe, expect, it } from 'vitest';
import {
  credentialUrlsSchema, encodeUrlLines, fromBitwardenMatch, matchUri, matchUris, parseUrlLines,
  readCredentialUrls, type CredentialUrl,
} from '@/lib/credentials/urls';
import { siteOf } from '@/lib/extension/site';
import { mapPasswordRows, readPasswordText } from '@/lib/import/password-export';
import { parseVaultImport } from '@/lib/personal/import';

const page = (url: string) => siteOf(url)!;
const m = (uri: string, match: CredentialUrl['match'], url: string) => matchUri({ uri, match }, page(url));

describe('website match rules (1390)', () => {
  it('base domain: this host first, then the rest of the site, never a lookalike', () => {
    expect(m('https://portal.acme.com/login', 'base_domain', 'https://portal.acme.com/x')).toBe('host');
    expect(m('portal.acme.com', 'base_domain', 'https://admin.acme.com/')).toBe('site');
    expect(m('acme.com', 'base_domain', 'https://acme.com.evil.example/')).toBeNull();
    expect(m('10.0.0.1', 'base_domain', 'https://10.0.0.1:8443/')).toBe('host');
    expect(m('10.0.0.1', 'base_domain', 'https://10.0.0.2/')).toBeNull();
  });

  it('host: the same host name and port only', () => {
    expect(m('https://fw.acme.com', 'host', 'https://fw.acme.com/login')).toBe('host');
    expect(m('fw.acme.com', 'host', 'https://other.acme.com/')).toBeNull();
    expect(m('fw.acme.com:4443', 'host', 'https://fw.acme.com:4443/')).toBe('host');
    expect(m('fw.acme.com', 'host', 'https://fw.acme.com:4443/')).toBeNull();
  });

  it('starts with: a prefix of the address, which cannot run on into another host', () => {
    expect(m('https://acme.com/portal', 'starts_with', 'https://acme.com/portal/login')).toBe('host');
    expect(m('https://acme.com/portal', 'starts_with', 'https://acme.com/other')).toBeNull();
    expect(m('https://acme.com', 'starts_with', 'https://acme.com/')).toBe('host');
    expect(m('https://acme.com', 'starts_with', 'https://acme.com.evil.example/')).toBeNull();
    expect(m('acme.com/portal', 'starts_with', 'https://acme.com/portal')).toBe('host');
  });

  it('exact: the same address, as a browser normalises it', () => {
    expect(m('https://acme.com', 'exact', 'https://acme.com/')).toBe('host');
    expect(m('https://acme.com/a?b=1', 'exact', 'https://acme.com/a?b=1')).toBe('host');
    expect(m('https://acme.com/a', 'exact', 'https://acme.com/a/b')).toBeNull();
  });

  it('regular expression: against the whole address, case-insensitive; a broken one matches nothing', () => {
    expect(m('^https://[a-z]+\\.acme\\.com/app', 'regex', 'https://EU.acme.com/app/1')).toBe('host');
    expect(m('^https://[a-z]+\\.acme\\.com/app', 'regex', 'https://eu.acme.com/other')).toBeNull();
    expect(m('([', 'regex', 'https://acme.com/')).toBeNull();
  });

  it('a user name and password in the address do not make another host match (D5)', () => {
    // Chromium reports a page reached through https://acme.com:x@evil.test/ with
    // the userinfo still in it; the site is evil.test.
    expect(m('^https://acme\\.com', 'regex', 'https://acme.com:x@evil.test/login')).toBeNull();
    expect(m('https://portal.acme.com', 'starts_with', 'https://portal.acme.com:x@files.acme.com/login')).toBeNull();
    expect(m('https://acme.com/login', 'exact', 'https://acme.com:x@acme.com/login')).toBe('host');
  });

  it('never: listed, never matched', () => {
    expect(m('https://acme.com', 'never', 'https://acme.com/')).toBeNull();
  });

  it('a credential matches by its best website', () => {
    const list: CredentialUrl[] = [
      { uri: 'https://www.acme.com', match: 'base_domain' },
      { uri: 'https://portal.acme.com', match: 'host' },
    ];
    expect(matchUris(list, page('https://portal.acme.com/'))).toBe('host');
    expect(matchUris(list, page('https://mail.acme.com/'))).toBe('site');
    expect(matchUris(list, page('https://example.org/'))).toBeNull();
  });
});

describe('websites in requests and rows', () => {
  it('drops blank rows, defaults the rule, and refuses a regex that will not compile', () => {
    expect(credentialUrlsSchema.parse([{ uri: ' https://a.test ' }, { uri: '', match: 'host' }]))
      .toEqual([{ uri: 'https://a.test', match: 'base_domain' }]);
    expect(credentialUrlsSchema.safeParse([{ uri: '([', match: 'regex' }]).success).toBe(false);
    expect(credentialUrlsSchema.safeParse([{ uri: 'a', match: 'wildcard' }]).success).toBe(false);
  });

  it('reads a stored list, falling back to the single URL', () => {
    expect(readCredentialUrls([{ uri: 'a.test', match: 'host' }, { nope: 1 }])).toEqual([{ uri: 'a.test', match: 'host' }]);
    expect(readCredentialUrls([], 'b.test')).toEqual([{ uri: 'b.test', match: 'base_domain' }]);
    expect(readCredentialUrls(null, null)).toEqual([]);
  });
});

describe('websites in imports', () => {
  it('round-trips a list through one text cell', () => {
    const list: CredentialUrl[] = [
      { uri: 'https://a.test', match: 'base_domain' },
      { uri: '^https://b\\.test/,x', match: 'regex' },
      { uri: 'https://c.test/app', match: 'starts_with' },
    ];
    expect(parseUrlLines(encodeUrlLines(list))).toEqual(list);
    expect(parseUrlLines('a.test, b.test\nc.test\na.test')).toEqual([
      { uri: 'a.test', match: 'base_domain' }, { uri: 'b.test', match: 'base_domain' },
      { uri: 'c.test', match: 'base_domain' },
    ]);
    expect(parseUrlLines('[regex] ([')).toEqual([{ uri: '([', match: 'never' }]);
  });

  it('maps Bitwarden match numbers', () => {
    expect([null, 0, 1, 2, 3, 4, 5].map(fromBitwardenMatch))
      .toEqual(['base_domain', 'base_domain', 'host', 'starts_with', 'exact', 'regex', 'never']);
  });

  it('keeps every Bitwarden website and its rule, for a client import', () => {
    const table = readPasswordText(JSON.stringify({
      encrypted: false,
      items: [{ type: 1, name: 'Vendor', login: { username: 'u', password: 'p', uris: [
        { uri: 'https://portal.vendor.test', match: null },
        { uri: 'https://billing.vendor.test/acme', match: 2 },
        { uri: '', match: 1 },
      ] } }],
    }));
    const [row] = mapPasswordRows(table, table.suggested);
    expect(parseUrlLines(row!.url!)).toEqual([
      { uri: 'https://portal.vendor.test', match: 'base_domain' },
      { uri: 'https://billing.vendor.test/acme', match: 'starts_with' },
    ]);
  });

  it('keeps every Bitwarden website and its rule, for the personal vault', () => {
    const parsed = parseVaultImport(JSON.stringify({
      encrypted: false,
      items: [{ type: 1, name: '', login: { username: 'u', password: 'p', uris: [
        { uri: 'https://www.bank.test/', match: 1 }, { uri: 'https://app.bank.test', match: null },
      ] } }],
    }));
    expect(parsed.entries[0]).toMatchObject({
      name: 'bank.test',
      url: 'https://www.bank.test/',
      urls: [
        { uri: 'https://www.bank.test/', match: 'host' },
        { uri: 'https://app.bank.test', match: 'base_domain' },
      ],
    });
  });
});

describe('website patterns cannot stall the server', () => {
  it('refuses catastrophic shapes on save and on import, keeps ordinary ones', async () => {
    const { regexProblem } = await import('@/lib/credentials/urls');
    expect(regexProblem('^(a+)+$')).toMatch(/very long/);
    expect(regexProblem('^https://(\\w|\\d)*\\.acme\\.com')).toMatch(/very long/);
    expect(regexProblem('^https://(.*\\.)?acme\\.com/.*$')).toBeNull();
    expect(regexProblem('^https://[a-z]+\\.acme\\.com/app')).toBeNull();
    expect(credentialUrlsSchema.safeParse([{ uri: '(a+)+$', match: 'regex' }]).success).toBe(false);
    expect(parseUrlLines('[regex] (a+)+$')).toEqual([{ uri: '(a+)+$', match: 'never' }]);
  });

  it('the server-side tester gives up on a slow pattern instead of hanging', async () => {
    const { guardedRegexTest, REGEX_BUDGET_MS } = await import('@/lib/credentials/regex-guard');
    const slowUrl = `https://acme.com/${'a'.repeat(40)}!`;
    const started = Date.now();
    const how = matchUris([{ uri: '^https://acme\\.com/(a+)+$', match: 'regex' }], page(slowUrl), guardedRegexTest);
    expect(how).toBeNull();
    expect(Date.now() - started).toBeLessThan(REGEX_BUDGET_MS * 20);
    // Remembered as slow: the next lookup does not pay the budget again.
    const again = Date.now();
    matchUris([{ uri: '^https://acme\\.com/(a+)+$', match: 'regex' }], page(slowUrl), guardedRegexTest);
    expect(Date.now() - again).toBeLessThan(REGEX_BUDGET_MS);
    // Ordinary patterns still match through it.
    expect(matchUris([{ uri: '^https://[a-z]+\\.acme\\.com/app', match: 'regex' }],
      page('https://eu.acme.com/app/1'), guardedRegexTest)).toBe('host');
  });
});
