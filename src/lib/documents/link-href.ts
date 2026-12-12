/**
 * Where a link in a written document (0810) may point.
 *
 * Tiptap's own check refuses javascript: and the like, but lets through ftp:,
 * sms:, xmpp: and a handful more. A runbook needs web pages, email addresses,
 * phone numbers and Helm's own pages (a relative link), so that is all a link
 * may be. The editor asks this when a link is set, typed, pasted or shown, so a
 * body saved some other way still shows a refused link without its address.
 *
 * Browsers ignore whitespace and control characters inside a scheme
 * ("java\tscript:"), so those are removed before it is read, as Tiptap does.
 *
 * Client-safe: the editor imports it.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point; see above
const INVISIBLE = /[\u0000-\u0020\u00A0\u1680\u180E\u2000-\u2029\u205F\u3000]/g;
const SCHEME = /^([a-z][a-z0-9+.-]*):/i;

export const DOCUMENT_LINK_SCHEMES: readonly string[] = ['http', 'https', 'mailto', 'tel'];

export function isAllowedDocumentHref(href: string | null | undefined): boolean {
  if (!href) return true;
  const scheme = SCHEME.exec(href.replace(INVISIBLE, ''))?.[1]?.toLowerCase();
  return scheme === undefined || DOCUMENT_LINK_SCHEMES.includes(scheme);
}
