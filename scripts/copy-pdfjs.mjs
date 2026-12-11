/**
 * Copy pdf.js's worker and data files into public/pdfjs/, where the built-in
 * PDF viewer loads them from Helm's own origin.
 *
 *   node scripts/copy-pdfjs.mjs      (run by `pnpm dev` and `pnpm build`)
 *
 * Nothing comes from a CDN: the page's Content-Security-Policy only allows
 * 'self', and a client's contract should not need a third party to be read.
 * The files are copied rather than committed so they always match the
 * installed pdfjs-dist version (a worker from another version refuses to
 * start). public/pdfjs/ is in .gitignore.
 *
 * The LEGACY build: it runs on older iPhones and iPads, which the modern build
 * does not promise, and a technician in the field is the person most likely
 * to open a PDF on one.
 */
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const pdfjs = dirname(require.resolve('pdfjs-dist/package.json', { paths: [root] }));
const out = resolve(root, 'public/pdfjs');

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

cpSync(resolve(pdfjs, 'legacy/build/pdf.worker.min.mjs'), resolve(out, 'pdf.worker.min.mjs'));
// Fonts a PDF names without embedding (Helvetica, Times…), CJK character
// maps, colour profiles, and the image decoders (JPEG 2000, JBIG2).
for (const dir of ['standard_fonts', 'cmaps', 'iccs', 'wasm']) {
  cpSync(resolve(pdfjs, dir), resolve(out, dir), { recursive: true });
}
console.log(`pdf.js files copied to ${out}`);
