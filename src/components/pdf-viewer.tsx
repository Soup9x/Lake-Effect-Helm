'use client';

/**
 * Helm's built-in PDF viewer: pdf.js, self-hosted, drawing into <canvas>.
 *
 * WHY NOT LET THE BROWSER SHOW IT. The download route answers every file with
 * Content-Disposition: attachment and a sandbox CSP, and that is what keeps a
 * client's uploaded .html from running on Helm's origin (see the route's
 * comment). Serving PDFs inline would mean carving an exception into that, and
 * phones would still not show one: Chrome on Android downloads a PDF in a frame
 * and iOS Safari shows only its first page. So this fetches the same bytes the
 * Download button does and draws them itself. The route is untouched, and
 * every view is one `document.viewed` audit row; Download is a `document.downloaded`.
 *
 * pdf.js (lib/ui/pdfjs-client.ts) parses the file in a Web Worker served from
 * /pdfjs/ (copied out of node_modules by scripts/copy-pdfjs.mjs). The page's
 * CSP allows exactly that (worker-src 'self'); no CDN, no eval. PDF JavaScript, forms and links inside
 * the file are not run or followed: only the drawing and a transparent text
 * layer, so text can be selected and copied.
 *
 * Pages are drawn when they come near the screen and let go when they leave
 * it, so a 300-page manual costs a few canvases, not 300.
 *
 * The first page shows as soon as the file opens: every page starts at page
 * 1's size, and the real sizes follow a few at a time. Asking for all 300
 * sizes first, one after another, was 300 round trips to the worker before
 * anything appeared. Most PDFs have one page size, so usually nothing moves.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { Download, Loader2, Lock, Maximize2, Minus, Plus, TriangleAlert } from 'lucide-react';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import { Button } from './ui/button';
import { cn } from '@/lib/ui/cn';
import { MAX_ZOOM, MIN_ZOOM, clampPage, fitWidthScale, nextZoom } from '@/lib/ui/pdf';
import { documentOptions, loadPdfjs } from '@/lib/ui/pdfjs-client';

interface PageSize { width: number; height: number }

type State =
  | { kind: 'loading'; note: string }
  | { kind: 'password'; wrong: boolean; submit: (password: string) => void }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; doc: PDFDocumentProxy; sizes: PageSize[] };

type Zoom = { mode: 'fit' } | { mode: 'scale'; value: number };

/** Space either side of the pages inside the viewer, in CSS pixels. */
const GUTTER = 16;

/**
 * Canvases bigger than this go blank on iPhones (the limit is ~16.7M pixels),
 * so a page at a high zoom is drawn at a lower pixel ratio instead.
 */
const MAX_CANVAS_PIXELS = 12_000_000;

/** Page sizes asked for at once after the first page is showing. */
const SIZE_BATCH = 8;

export function PdfViewer({ src, filename, downloadHref }: { src: string; filename: string; downloadHref: string }) {
  const [state, setState] = useState<State>({ kind: 'loading', note: 'Fetching the file…' });
  const [zoom, setZoom] = useState<Zoom>({ mode: 'fit' });
  const [available, setAvailable] = useState(0);
  const [current, setCurrent] = useState(1);
  const [pageBox, setPageBox] = useState('1');
  const frame = useRef<HTMLDivElement>(null);
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const pages = useRef<(HTMLDivElement | null)[]>([]);

  /* Fetch, then open. ------------------------------------------------------ */
  useEffect(() => {
    let cancelled = false;
    let destroy: (() => void) | null = null;
    void (async () => {
      try {
        const [pdfjs, response] = await Promise.all([
          loadPdfjs(),
          fetch(src, { credentials: 'same-origin' }),
        ]);
        if (!response.ok) {
          throw new Error(response.status === 404
            ? 'This file is not there any more, or you cannot see it.'
            : `Helm could not fetch this file (${response.status}).`);
        }
        const data = new Uint8Array(await response.arrayBuffer());
        if (cancelled) return;
        setState({ kind: 'loading', note: 'Opening…' });

        // Not a browser's PDF plugin: no scripts, no XFA forms (documentOptions).
        const task = pdfjs.getDocument(documentOptions(data));
        destroy = () => void task.destroy();
        task.onPassword = (update: (password: string) => void, reason: number) => {
          if (cancelled) return;
          setState({
            kind: 'password',
            wrong: reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD,
            submit: (password) => {
              setState({ kind: 'loading', note: 'Opening…' });
              update(password);
            },
          });
        };
        const doc = await task.promise;
        const first = (await doc.getPage(1)).getViewport({ scale: 1 });
        if (cancelled) return;
        let sizes: PageSize[] = Array.from({ length: doc.numPages }, () => ({ width: first.width, height: first.height }));
        setState({ kind: 'ready', doc, sizes });

        // Then each page's own size, so the scrollbar is right for a document
        // whose pages differ. A page that fails here is drawn at the estimate.
        for (let start = 2; start <= doc.numPages; start += SIZE_BATCH) {
          const numbers = Array.from({ length: Math.min(SIZE_BATCH, doc.numPages - start + 1) }, (_, i) => start + i);
          const found = await Promise.all(numbers.map((n) => doc.getPage(n)
            .then((page) => page.getViewport({ scale: 1 }), () => null)));
          if (cancelled) return;
          const next = [...sizes];
          let changed = false;
          found.forEach((viewport, i) => {
            const index = numbers[i]! - 1;
            if (viewport && (viewport.width !== sizes[index]!.width || viewport.height !== sizes[index]!.height)) {
              next[index] = { width: viewport.width, height: viewport.height };
              changed = true;
            }
          });
          if (changed) {
            sizes = next;
            setState((now) => (now.kind === 'ready' && now.doc === doc ? { ...now, sizes: next } : now));
          }
        }
      } catch (cause) {
        if (cancelled) return;
        const name = cause instanceof Error ? cause.name : '';
        setState({
          kind: 'error',
          message: name === 'InvalidPDFException'
            ? 'This file is not a PDF Helm can read. It may be damaged, or not really a PDF.'
            : cause instanceof Error && cause.message && !name.endsWith('Exception')
              ? cause.message
              : 'This PDF could not be opened.',
        });
      }
    })();
    return () => {
      cancelled = true;
      destroy?.();
    };
  }, [src]);

  /* Width available for a page, for Fit width. ----------------------------- */
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return;
    // clientWidth, not the content box: it already leaves out the scrollbar.
    const observer = new ResizeObserver(() => setAvailable(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const sizes = state.kind === 'ready' ? state.sizes : null;
  const pageCount = sizes?.length ?? 0;
  const widest = useMemo(() => Math.max(0, ...(sizes ?? []).map((s) => s.width)), [sizes]);
  const scale = zoom.mode === 'fit' ? fitWidthScale(widest, available - GUTTER * 2) : zoom.value;

  /* Which page is at the top of the screen. -------------------------------- */
  // biome-ignore lint/correctness/useExhaustiveDependencies: a zoom moves every page, so measure again
  useEffect(() => {
    const element = frame.current;
    if (!pageCount || !element) return;
    let frameId = 0;
    const onScroll = () => {
      cancelAnimationFrame(frameId);
      frameId = requestAnimationFrame(() => {
        const line = element.getBoundingClientRect().top + 24;
        let at = 1;
        pages.current.forEach((element, index) => {
          if (element && element.getBoundingClientRect().top <= line) at = index + 1;
        });
        setCurrent(at);
      });
    };
    onScroll();
    element.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      cancelAnimationFrame(frameId);
      element.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, [pageCount, scale]);

  useEffect(() => setPageBox(String(current)), [current]);

  const goTo = useCallback((page: number) => {
    const element = pages.current[clampPage(page, pageCount) - 1];
    const box = frame.current;
    if (!element || !box) return;
    box.scrollTo({ top: box.scrollTop + element.getBoundingClientRect().top - box.getBoundingClientRect().top - GUTTER });
  }, [pageCount]);

  /* A zoom keeps the page you were reading on screen. ---------------------- */
  const keep = useRef<number | null>(null);
  const changeZoom = (next: Zoom) => {
    keep.current = current;
    setZoom(next);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs after the new zoom's sizes are laid out
  useLayoutEffect(() => {
    if (keep.current === null) return;
    const page = keep.current;
    keep.current = null;
    if (page > 1) goTo(page);
  }, [scale, goTo]);

  const zoomBy = (direction: 1 | -1) => changeZoom({ mode: 'scale', value: nextZoom(scale, direction) });

  return (
    /*
     * A screen tall (less the top bar), scrolling inside itself. Client pages
     * scroll inside <main>, where a sticky toolbar has nothing to stick to, so
     * the toolbar stays put by sitting outside the pages' own scroller: scroll
     * the window past the page title once, and the viewer fills the screen.
     */
    <div className="flex h-[calc(100dvh-3.5rem)] min-h-80 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-surface-raised px-3 py-2">
        <form
          className="flex items-center gap-1.5 text-sm text-ink-muted"
          onSubmit={(event) => {
            event.preventDefault();
            const page = clampPage(Number(pageBox), pageCount);
            setPageBox(String(page));
            goTo(page);
          }}
        >
          <label htmlFor="pdf-page" className="sr-only">Page</label>
          <input
            id="pdf-page"
            inputMode="numeric"
            value={pageBox}
            disabled={!pageCount}
            onChange={(event) => setPageBox(event.target.value.replace(/[^0-9]/g, ''))}
            onBlur={() => setPageBox(String(current))}
            className="h-8 w-12 rounded-md border border-border-strong bg-surface px-1.5 text-center text-ink tabular-nums"
          />
          <span className="whitespace-nowrap tabular-nums">of {pageCount || '…'}</span>
        </form>
        <div className="ml-auto flex items-center gap-1">
          <Button
            type="button" variant="ghost" size="icon" className="size-8" disabled={!pageCount || scale <= MIN_ZOOM}
            onClick={() => zoomBy(-1)} title="Zoom out"
          >
            <Minus aria-hidden /><span className="sr-only">Zoom out</span>
          </Button>
          <span className="w-12 text-center text-sm tabular-nums text-ink-muted" aria-live="polite">
            {Math.round(scale * 100)}%
          </span>
          <Button
            type="button" variant="ghost" size="icon" className="size-8" disabled={!pageCount || scale >= MAX_ZOOM}
            onClick={() => zoomBy(1)} title="Zoom in"
          >
            <Plus aria-hidden /><span className="sr-only">Zoom in</span>
          </Button>
          <Button
            type="button" variant={zoom.mode === 'fit' ? 'secondary' : 'ghost'} size="sm" disabled={!pageCount}
            onClick={() => changeZoom({ mode: 'fit' })} title="Fit the page to the width of the screen"
            aria-pressed={zoom.mode === 'fit'}
          >
            <Maximize2 aria-hidden />
            <span className="hidden sm:inline">Fit width</span>
            <span className="sr-only sm:hidden">Fit width</span>
          </Button>
          <Button asChild variant="secondary" size="sm">
            {/* The server answers with Content-Disposition: attachment, so this never navigates. */}
            <a href={downloadHref} download={filename} title={`Download ${filename}`}>
              <Download aria-hidden />
              <span className="hidden sm:inline">Download</span>
              <span className="sr-only sm:hidden">Download</span>
            </a>
          </Button>
        </div>
      </div>

      <div
        ref={(element) => { frame.current = element; setScroller(element); }}
        className="min-h-0 flex-1 overflow-auto overscroll-contain bg-surface-sunken"
        style={{ padding: `${GUTTER}px 0` }}
      >
        {state.kind === 'loading' && (
          <p className="flex items-center justify-center gap-2 py-24 text-sm text-ink-muted">
            <Loader2 className="size-4 animate-spin" aria-hidden /> {state.note}
          </p>
        )}
        {state.kind === 'error' && (
          <div className="mx-auto flex max-w-md flex-col items-center gap-3 px-4 py-20 text-center text-sm text-ink-muted">
            <TriangleAlert className="size-8 text-warning" aria-hidden />
            <p>{state.message}</p>
            <Button asChild variant="secondary" size="sm">
              <a href={downloadHref} download={filename}><Download aria-hidden /> Download it instead</a>
            </Button>
          </div>
        )}
        {state.kind === 'password' && <PasswordForm wrong={state.wrong} onSubmit={state.submit} />}
        {state.kind === 'ready' && (
          <div className="flex w-max min-w-full flex-col items-center gap-4 px-4">
            {state.sizes.map((size, index) => (
              <PdfPage
                key={index}
                doc={state.doc}
                number={index + 1}
                size={size}
                scale={scale}
                root={scroller}
                pageRef={(element) => { pages.current[index] = element; }}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function PasswordForm({ wrong, onSubmit }: { wrong: boolean; onSubmit: (password: string) => void }) {
  const [password, setPassword] = useState('');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (password) onSubmit(password);
  };
  return (
    <form onSubmit={submit} className="mx-auto flex max-w-sm flex-col items-center gap-3 px-4 py-20 text-center text-sm">
      <Lock className="size-8 text-ink-faint" aria-hidden />
      <p className="text-ink">This PDF is protected with a password.</p>
      <label htmlFor="pdf-password" className="sr-only">PDF password</label>
      <input
        id="pdf-password"
        type="password"
        autoComplete="off"
        // biome-ignore lint/a11y/noAutofocus: the only thing on screen
        autoFocus
        value={password}
        onChange={(event) => setPassword(event.target.value)}
        className="h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-ink"
      />
      {wrong && <p className="text-danger">That password did not open it. Try again.</p>}
      <Button type="submit" variant="primary" size="sm" disabled={!password}>Open</Button>
      <p className="text-xs text-ink-faint">The password stays in this browser; Helm does not keep it.</p>
    </form>
  );
}

function PdfPage({
  doc, number, size, scale, root, pageRef,
}: {
  doc: PDFDocumentProxy;
  number: number;
  size: PageSize;
  scale: number;
  /** The viewer's scroller: "near the screen" is measured against it. */
  root: HTMLDivElement | null;
  pageRef: (element: HTMLDivElement | null) => void;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const canvasHolder = useRef<HTMLDivElement>(null);
  const textHolder = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const observer = new IntersectionObserver(
      ([entry]) => setNear(entry!.isIntersecting),
      // A screen and a half either way: drawn before it scrolls in.
      { root, rootMargin: '150% 0px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [root]);

  useEffect(() => {
    const holder = canvasHolder.current;
    const text = textHolder.current;
    if (!holder || !text) return;
    if (!near) {
      // Gone from view: give the memory back. A canvas holds width × height × 4 bytes.
      for (const old of holder.querySelectorAll('canvas')) { old.width = 0; old.height = 0; }
      holder.replaceChildren();
      text.replaceChildren();
      return;
    }
    let cancelled = false;
    let task: RenderTask | null = null;
    let textLayer: { cancel(): void } | null = null;
    void (async () => {
      try {
        const [pdfjs, page] = await Promise.all([loadPdfjs(), doc.getPage(number)]);
        if (cancelled) return;
        const viewport = page.getViewport({ scale });
        const wanted = Math.min(window.devicePixelRatio || 1, 3);
        const ratio = Math.min(wanted, Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height)));
        // Drawn off to the side and swapped in, so a zoom never flashes white.
        const canvas = document.createElement('canvas');
        canvas.width = Math.floor(viewport.width * ratio);
        canvas.height = Math.floor(viewport.height * ratio);
        canvas.className = 'absolute inset-0 size-full';
        canvas.setAttribute('aria-hidden', 'true');
        task = page.render({
          canvas,
          viewport,
          transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
        });
        await task.promise;
        if (cancelled) return;
        for (const old of holder.querySelectorAll('canvas')) { old.width = 0; old.height = 0; }
        holder.replaceChildren(canvas);
        setFailed(false);

        const layer = new pdfjs.TextLayer({
          textContentSource: page.streamTextContent(),
          container: text,
          viewport,
        });
        textLayer = layer;
        text.replaceChildren();
        await layer.render();
      } catch (cause) {
        if (cancelled || (cause instanceof Error && cause.name === 'RenderingCancelledException')) return;
        setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      task?.cancel();
      textLayer?.cancel();
    };
  }, [near, doc, number, scale]);

  const width = Math.floor(size.width * scale);
  const height = Math.floor(size.height * scale);
  return (
    <div
      ref={(element) => { box.current = element; pageRef(element); }}
      className="relative shrink-0 bg-white shadow-md ring-1 ring-black/10"
      style={{ width, height, '--scale-factor': scale, '--total-scale-factor': scale } as CSSProperties}
      data-page={number}
    >
      <div ref={canvasHolder} className="absolute inset-0" />
      <div ref={textHolder} className={cn('textLayer', failed && 'hidden')} />
      {failed && (
        <p className="absolute inset-0 flex items-center justify-center text-sm text-neutral-500">
          Page {number} could not be drawn.
        </p>
      )}
    </div>
  );
}
