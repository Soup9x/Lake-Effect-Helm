/**
 * Which site a browser tab is on, as the server matches it.
 *
 * The extension sends the tab's URL as the browser reported it; the server
 * works out the host and the registrable domain itself (0070's rule: the
 * extension never supplies a pattern). `new URL()` gives the host lowercased
 * and in punycode, so a Unicode lookalike never equals an ASCII host, and the
 * Public Suffix List (with its private section, so `foo.github.io` is its own
 * site) gives the registrable domain.
 *
 * NO USER NAME OR PASSWORD IN THE ADDRESS. Chromium keeps `user:pass@` in the
 * addresses an extension reads (tab.url, sender.url). Left in `href`, the page
 * `https://acme.com:x@evil.test/login` would match a path or regex rule
 * written for acme.com, though the site is evil.test, the part after the @.
 * Path and regex rules therefore see the address without them.
 */
import { getDomain } from 'tldts';

export interface Site {
  /** `admin.acme.com`, `10.0.0.1`, `[::1]`. */
  host: string;
  /** `acme.com`; null for an IP address, `localhost` or a bare intranet name. */
  registrableDomain: string | null;
  /** The whole address, as `new URL().href` normalised it, for path-based website rules (1390). */
  href: string;
  /** Host name and port, as URL.host gives it. */
  hostWithPort: string;
}

export function siteOf(raw: string): Site | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  url.username = '';
  url.password = '';
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return null;
  const domain = getDomain(host, { allowPrivateDomains: true });
  return {
    host,
    registrableDomain: domain && domain !== '' ? domain.toLowerCase() : null,
    href: url.href,
    hostWithPort: url.host.toLowerCase(),
  };
}
