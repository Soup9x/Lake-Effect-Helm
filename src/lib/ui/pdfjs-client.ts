/**
 * pdf.js, loaded in the browser on first use: the viewer and the Documents
 * grid's PDF thumbnails share one copy and one worker.
 *
 * Browser-only. The library is a dynamic import, so pages that never open a
 * PDF never download it (~1 MB). Its worker and data files are served by Helm
 * from /pdfjs/ (scripts/copy-pdfjs.mjs); nothing comes from a CDN.
 */
import type { DocumentInitParameters } from 'pdfjs-dist/types/src/display/api';

export type Pdfjs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');

const ASSETS = '/pdfjs/';
let pdfjsPromise: Promise<Pdfjs> | null = null;

export function loadPdfjs(): Promise<Pdfjs> {
  pdfjsPromise ??= import('pdfjs-dist/legacy/build/pdf.mjs')
    .then((pdfjs) => {
      pdfjs.GlobalWorkerOptions.workerSrc = `${ASSETS}pdf.worker.min.mjs`;
      return pdfjs;
    })
    .catch((cause) => {
      pdfjsPromise = null;
      throw cause;
    });
  return pdfjsPromise;
}

/** getDocument()'s options for bytes already fetched: Helm's own asset paths, no XFA. */
export function documentOptions(data: Uint8Array): DocumentInitParameters {
  return {
    data,
    cMapUrl: `${ASSETS}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${ASSETS}standard_fonts/`,
    wasmUrl: `${ASSETS}wasm/`,
    iccUrl: `${ASSETS}iccs/`,
    enableXfa: false,
  };
}

/**
 * The first page, drawn no bigger than `edge` on its longer side, as a WebP
 * (or PNG) blob. null for a file pdf.js cannot open, or one with a password.
 */
export async function pdfThumbnail(blob: Blob, edge: number): Promise<Blob | null> {
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument(documentOptions(new Uint8Array(await blob.arrayBuffer())));
  // A password-protected file: no preview rather than a prompt on a grid.
  task.onPassword = () => void task.destroy();
  try {
    const doc = await task.promise;
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: edge / Math.max(base.width, base.height) });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    await page.render({ canvas, viewport, background: 'white' }).promise;
    const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', 0.85));
    canvas.width = 0;
    canvas.height = 0;
    return out;
  } catch {
    return null;
  } finally {
    void task.destroy();
  }
}
