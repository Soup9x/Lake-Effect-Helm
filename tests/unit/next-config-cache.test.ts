import { describe, expect, it } from 'vitest';
import config, { NO_STORE_SOURCE } from '../../next.config';

/**
 * next.config's headers REPLACE the Cache-Control a route handler returns. A
 * blanket no-store on every path made the client logo route's own caching dead
 * code: each logo (up to 512 KB) was downloaded again on every page and drawn
 * top-down as it arrived. These pin which paths the no-store rule covers.
 */
function covers(path: string): boolean {
  // '/:path(<pattern>)' — the named parameter's pattern, anchored the way
  // path-to-regexp anchors it.
  const inner = /^\/:path\((.*)\)$/.exec(NO_STORE_SOURCE)?.[1];
  expect(inner, 'NO_STORE_SOURCE changed shape').toBeTruthy();
  return new RegExp(`^/(?:${inner})$`).test(path);
}

const ORG = '1a000000-0000-0000-0000-000000000002';

describe('which responses are forced to no-store', () => {
  it('leaves the logo and avatar images to set their own caching', () => {
    expect(covers(`/api/organizations/${ORG}/logo`)).toBe(false);
    expect(covers(`/api/users/${ORG}/avatar`)).toBe(false);
  });

  it('leaves the static files in public/ to Next', () => {
    expect(covers('/pdfjs/build/pdf.worker.min.mjs')).toBe(false);
    expect(covers('/helm-mark.svg')).toBe(false);
  });

  it('still covers pages, every other API route and lookalike paths', () => {
    for (const path of [
      '/', '/organizations', `/organizations/${ORG}`, '/api/organizations',
      `/api/organizations/${ORG}`, `/api/organizations/${ORG}/logo/extra`,
      `/api/organizations/${ORG}/logos`, '/api/secrets/x/reveal',
      `/api/documents/${ORG}/download`, '/embed/homarr/token', '/helm-mark.svgx', '/x/pdfjs/y',
    ]) {
      expect(covers(path), path).toBe(true);
    }
  });

  it('is the rule that sets Cache-Control', async () => {
    const rules = await config.headers!();
    const cache = rules.filter((r) => r.headers.some((h) => h.key.toLowerCase() === 'cache-control'));
    expect(cache.map((r) => r.source)).toEqual([NO_STORE_SOURCE]);
  });
});
