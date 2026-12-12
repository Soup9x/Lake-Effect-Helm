/**
 * Where a link in a written document may point (src/lib/documents/link-href.ts):
 * web pages, email, phone numbers and Helm's own pages, and nothing a browser
 * would run or hand to another program.
 */
import { describe, expect, it } from 'vitest';
import { isAllowedDocumentHref } from '../../src/lib/documents/link-href';

describe('isAllowedDocumentHref', () => {
  it('allows web pages, email, phone numbers and Helm’s own pages', () => {
    for (const href of [
      'https://learn.microsoft.com/en-us/', 'http://192.168.1.1/', 'HTTPS://EXAMPLE.TEST',
      'mailto:support@vendor.test', 'tel:+1-555-0100',
      '/clients/0c1d/documents', '#step-3', '?tab=history', 'runbook-2', '//cdn.example.test/x',
    ]) {
      expect(isAllowedDocumentHref(href), href).toBe(true);
    }
  });

  it('refuses every other scheme', () => {
    for (const href of [
      'javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)', 'file:///etc/passwd', 'ftp://files.example.test/', 'sms:+15550100',
      'xmpp:someone@example.test', 'ms-settings:privacy', 'foo:bar',
    ]) {
      expect(isAllowedDocumentHref(href), href).toBe(false);
    }
  });

  it('is not fooled by whitespace or control characters inside the scheme', () => {
    for (const href of [' javascript:alert(1)', 'java\tscript:alert(1)', 'java\nscript:alert(1)', '\u0000javascript:alert(1)', 'java\u00A0script:alert(1)', 'java\u2029script:alert(1)']) {
      expect(isAllowedDocumentHref(href), JSON.stringify(href)).toBe(false);
    }
  });

  it('has nothing to refuse in an empty address, as Tiptap’s own check', () => {
    expect(isAllowedDocumentHref('')).toBe(true);
    expect(isAllowedDocumentHref(null)).toBe(true);
  });
});
