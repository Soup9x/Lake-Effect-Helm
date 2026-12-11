/**
 * The built-in PDF viewer, as arithmetic: which files it opens, where they
 * open, and how zoom steps. Kept free of the DOM and of pdf.js so it is tested
 * as plain functions (tests/unit/pdf-viewer.test.ts).
 */

/**
 * Whether Helm opens this file in its own viewer rather than downloading it.
 *
 * The stored content type is whatever the uploading browser said, and a few
 * send application/octet-stream for everything, so a `.pdf` name counts too.
 * Nothing is trusted on either: pdf.js reads the bytes, in a worker, and a
 * file that is not really a PDF just shows "could not be opened".
 */
export function isPdf(contentType: string | null | undefined, filename: string | null | undefined): boolean {
  const type = (contentType ?? '').toLowerCase().split(';')[0]!.trim();
  if (type === 'application/pdf' || type === 'application/x-pdf') return true;
  return /\.pdf$/i.test((filename ?? '').trim());
}

/** The viewer page for an uploaded file. */
export function viewHref(attachmentId: string): string {
  return `/documents/files/${attachmentId}`;
}

/** The raw bytes, as the server has always served them (Content-Disposition: attachment). */
export function downloadHref(attachmentId: string): string {
  return `/api/documents/${attachmentId}/download`;
}

/** Where clicking a file's name goes: the viewer for a PDF, the download for anything else. */
export function fileHref(file: { id: string; contentType?: string | null; filename: string }): string {
  return isPdf(file.contentType, file.filename) ? viewHref(file.id) : downloadHref(file.id);
}

/** Zoom as a fraction of the page's printed size (1 = 100%). */
export const ZOOM_STEPS: readonly number[] = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];
export const MIN_ZOOM = ZOOM_STEPS[0]!;
export const MAX_ZOOM = ZOOM_STEPS[ZOOM_STEPS.length - 1]!;

/** The next step in or out from `current`, which may sit between steps (after Fit width). */
export function nextZoom(current: number, direction: 1 | -1): number {
  if (direction === 1) return ZOOM_STEPS.find((z) => z > current + 0.001) ?? MAX_ZOOM;
  return [...ZOOM_STEPS].reverse().find((z) => z < current - 0.001) ?? MIN_ZOOM;
}

/**
 * The scale at which the widest page fills the space, never above 150%: a
 * letter page stretched across a 4K monitor is harder to read, not easier.
 * `pageWidth` is in PDF points at scale 1; `available` is CSS pixels.
 */
export function fitWidthScale(pageWidth: number, available: number): number {
  if (pageWidth <= 0 || available <= 0) return 1;
  return Math.min(1.5, Math.max(MIN_ZOOM, available / pageWidth));
}

/** "1 of 12", clamped, for the toolbar's page box. */
export function clampPage(page: number, pageCount: number): number {
  if (pageCount <= 0) return 1;
  if (!Number.isFinite(page)) return 1;
  return Math.min(pageCount, Math.max(1, Math.round(page)));
}
