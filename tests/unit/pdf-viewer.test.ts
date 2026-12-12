/**
 * The built-in PDF viewer's rules (lib/ui/pdf.ts): which files open in it,
 * where links go, and how zoom steps.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_ZOOM, MIN_ZOOM, clampPage, downloadHref, fileHref, fitWidthScale, isPdf, nextZoom, viewHref,
} from '../../src/lib/ui/pdf';

const id = '3f1c2a4e-1111-4222-8333-944445555666';

describe('which files open in the viewer', () => {
  it('opens a PDF by its type or by its name', () => {
    expect(isPdf('application/pdf', 'scan')).toBe(true);
    expect(isPdf('Application/PDF; charset=binary', 'x')).toBe(true);
    expect(isPdf('application/octet-stream', 'Contract.PDF')).toBe(true);
    expect(isPdf(null, ' invoice.pdf ')).toBe(true);
  });

  it('leaves everything else to download', () => {
    expect(isPdf('image/png', 'photo.png')).toBe(false);
    expect(isPdf('text/html', 'page.pdf.html')).toBe(false);
    expect(isPdf('application/octet-stream', 'pdf')).toBe(false);
    expect(isPdf(undefined, undefined)).toBe(false);
  });

  it('links a PDF to the viewer page and anything else straight to the download', () => {
    expect(fileHref({ id, contentType: 'application/pdf', filename: 'a.pdf' })).toBe(viewHref(id));
    expect(viewHref(id)).toBe(`/documents/files/${id}`);
    expect(fileHref({ id, contentType: 'text/csv', filename: 'a.csv' })).toBe(downloadHref(id));
    expect(downloadHref(id)).toBe(`/api/documents/${id}/download`);
  });
});

describe('zoom', () => {
  it('steps to the next stop in either direction, from on or between stops', () => {
    expect(nextZoom(1, 1)).toBe(1.1);
    expect(nextZoom(1, -1)).toBe(0.9);
    expect(nextZoom(1.17, 1)).toBe(1.25);
    expect(nextZoom(1.17, -1)).toBe(1.1);
  });

  it('stops at the ends', () => {
    expect(nextZoom(MAX_ZOOM, 1)).toBe(MAX_ZOOM);
    expect(nextZoom(MIN_ZOOM, -1)).toBe(MIN_ZOOM);
  });

  it('fits the page to the width, but never past 150%', () => {
    expect(fitWidthScale(612, 306)).toBeCloseTo(0.5);
    expect(fitWidthScale(612, 3000)).toBe(1.5);
    expect(fitWidthScale(612, 10)).toBe(MIN_ZOOM);
    expect(fitWidthScale(0, 800)).toBe(1);
  });

  it('keeps a typed page number inside the document', () => {
    expect(clampPage(0, 12)).toBe(1);
    expect(clampPage(99, 12)).toBe(12);
    expect(clampPage(Number.NaN, 12)).toBe(1);
    expect(clampPage(3, 0)).toBe(1);
  });
});
