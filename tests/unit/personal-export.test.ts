/**
 * Writing a personal vault for another password manager
 * (src/lib/personal/export.ts). The check that matters is the round trip: what
 * Helm writes, Helm's own importer reads back unchanged.
 */
import { describe, expect, it } from 'vitest';
import { renderVaultExport, type ExportableEntry } from '../../src/lib/personal/export';
import { parseVaultImport } from '../../src/lib/personal/import';
import { parseTotpEnrolment } from '../../src/lib/secrets/totp-enrolment';

const SEED = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const entry = (over: Partial<ExportableEntry>): ExportableEntry => ({
  id: '11111111-1111-4111-8111-111111111111', name: 'My bank', username: 'me@example.test',
  urls: [{ uri: 'https://bank.example', match: 'base_domain' }], notes: null, password: 'pw', totp: null,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', ...over,
});
const AWKWARD = ['=1+1', '-dash', '@at', ' spaces ', 'a,b"c;d', 'line\nbreak', 'pâss’wörd', '"quoted"'];

describe('Bitwarden JSON', () => {
  it('round-trips websites with their rules, notes, codes and awkward passwords', () => {
    const urls = [
      { uri: 'https://a.example', match: 'base_domain' }, { uri: 'https://b.example', match: 'host' },
      { uri: 'https://c.example/x', match: 'starts_with' }, { uri: 'https://d.example/y', match: 'exact' },
      { uri: '^https://e\\.example/', match: 'regex' }, { uri: 'https://f.example', match: 'never' },
    ] as ExportableEntry['urls'];
    const entries = AWKWARD.map((password, i) => entry({ name: `Login ${i}`, password, urls, notes: 'one\ntwo' }));
    const parsed = parseVaultImport(renderVaultExport('json', entries));
    expect(parsed).toMatchObject({ format: 'Bitwarden JSON', skipped: 0 });
    expect(parsed.entries.map((e) => e.password)).toEqual(AWKWARD);
    expect(parsed.entries[0]).toMatchObject({ urls, notes: 'one\ntwo', username: 'me@example.test' });
  });
});

describe('CSV', () => {
  it('round-trips awkward passwords exactly, formulas included', () => {
    const parsed = parseVaultImport(renderVaultExport('csv', AWKWARD.map((password) => entry({ password }))));
    expect(parsed.entries.map((e) => e.password)).toEqual(AWKWARD);
  });

  it('carries one website, never a pattern when there is an address', () => {
    const text = renderVaultExport('csv', [entry({
      urls: [{ uri: '^https://x', match: 'regex' }, { uri: 'https://y.example', match: 'host' }, { uri: 'https://z.example', match: 'exact' }],
    })]);
    expect(text).toBe('name,url,username,password,totp,notes\r\nMy bank,https://y.example,me@example.test,pw,,\r\n');
  });
});

describe('one-time codes', () => {
  it('are the bare seed with the usual settings, and keep unusual ones', () => {
    const usual = { seed: SEED, algorithm: 'SHA1', digits: 6, periodSeconds: 30 } as const;
    const unusual = { seed: SEED, algorithm: 'SHA256', digits: 8, periodSeconds: 60 } as const;
    for (const format of ['json', 'csv'] as const) {
      const [a, b] = parseVaultImport(renderVaultExport(format, [entry({ totp: usual }), entry({ totp: unusual })])).entries;
      expect(a!.totp).toBe(SEED);
      expect(parseTotpEnrolment(b!.totp!)).toMatchObject(unusual);
    }
  });
});
