'use client';

/**
 * The Documents page's Grid layout: the folder as tiles, folders you click to
 * open and a preview of every picture, and a viewer that steps through them full size.
 *
 * THE SAME ROWS AS THE LIST. The page builds one list of records for the folder
 * being looked at and this draws them differently; nothing new is fetched to
 * decide what is shown, and the filter box and "Include archived" are the
 * list's own, in the URL, so switching layout keeps both.
 *
 * WHERE A PREVIEW COMES FROM. There is no thumbnail on the server: a stored file
 * is AES-GCM ciphertext and helm.open_document() is the only way to read one,
 * auditing each read. So a tile fetches the file through the ordinary download
 * route — the one written documents already use for their inline images — only
 * once it scrolls into view, a few at a time, and scales it down in the browser
 * to a small copy kept for the rest of the visit. Opening the viewer reads the
 * full file once more. A preview is one `document.previewed` audit row and an
 * opened picture one `document.viewed`; only Download is `document.downloaded`.
 *
 * WHAT IT DOES NOT DO: select, tag, archive or move. Those are the list's, and
 * the list is one click away.
 */
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import {
  useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode,
} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  ChevronLeft, ChevronRight, Download, File as FileIcon, FileText, Folder, Image as ImageIcon,
  LayoutGrid, List, Loader2, X,
} from 'lucide-react';
import { cn } from '@/lib/ui/cn';
import { formatDate } from '@/lib/ui/format';
import {
  THUMBNAIL_EDGE, TILE_MIN_REM, TILE_SIZES, fileLabel, fitWithin, galleryItems, imagesOf, parseLayout,
  parseTileSize, step, tileHref, type DocumentsLayout, type GalleryItem, type GallerySource,
} from '@/lib/ui/document-gallery';
import { isPdf } from '@/lib/ui/pdf';
import { pdfThumbnail } from '@/lib/ui/pdfjs-client';
import { FilterToolbar } from './shell/filter-toolbar';
import { Badge } from './ui/badge';
import { EmptyState } from './app-shell';

/* ------------------------------------------------------------------------- */
/* Remembered choices: per browser, like the list's hidden columns.          */
/* ------------------------------------------------------------------------- */

const LAYOUT_KEY = 'helm.documents.layout';
const SIZE_KEY = 'helm.documents.tileSize';
const PICTURES_ONLY_KEY = 'helm.documents.picturesOnly';
const CHANGED = 'helm:documents-layout';

function subscribe(onChange: () => void): () => void {
  window.addEventListener('storage', onChange);
  window.addEventListener(CHANGED, onChange);
  return () => {
    window.removeEventListener('storage', onChange);
    window.removeEventListener(CHANGED, onChange);
  };
}

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Private mode with storage refused: the choice lasts until the event below.
  }
  window.dispatchEvent(new Event(CHANGED));
}

/** One stored string, shared by every component that reads it on the page. */
function useStored(key: string): string | null {
  return useSyncExternalStore(subscribe, () => read(key), () => null);
}

export function useDocumentsLayout(): [DocumentsLayout, (next: DocumentsLayout) => void] {
  const layout = parseLayout(useStored(LAYOUT_KEY));
  return [layout, (next) => write(LAYOUT_KEY, next)];
}

/* ------------------------------------------------------------------------- */
/* The List / Grid switch, for the page header.                              */
/* ------------------------------------------------------------------------- */

export function DocumentsLayoutToggle() {
  const [layout, setLayout] = useDocumentsLayout();
  const option = (value: DocumentsLayout, label: string, Icon: typeof List) => (
    <button
      type="button"
      aria-pressed={layout === value}
      onClick={() => setLayout(value)}
      title={value === 'list' ? 'Show as a list' : 'Show as a grid'}
      className={cn(
        'inline-flex h-8 items-center gap-1.5 px-2.5 text-sm',
        layout === value
          ? 'bg-surface-sunken font-medium text-ink'
          : 'text-ink-muted hover:bg-surface-sunken hover:text-ink',
      )}
    >
      <Icon className="size-4" aria-hidden />
      <span className="hidden sm:inline">{label}</span>
      <span className="sr-only sm:hidden">{label}</span>
    </button>
  );
  return (
    <fieldset
      aria-label="Layout"
      className="inline-flex shrink-0 divide-x divide-border overflow-hidden rounded-md border border-border bg-surface-raised"
    >
      {option('list', 'List', List)}
      {option('grid', 'Grid', LayoutGrid)}
    </fieldset>
  );
}

/**
 * The list (rendered by the page and passed in) or the grid, whichever was
 * chosen. The list stays the default: it is where selection and the bulk bar
 * live, and it is what everyone had before this existed.
 */
export function DocumentsLayoutSwitch({
  enabled = true,
  records,
  total,
  emptyMessage,
  children,
}: {
  /** False on every category but Documents: the children pass straight through. */
  enabled?: boolean;
  records: GallerySource[];
  total: number;
  emptyMessage: string;
  children: ReactNode;
}) {
  const [layout] = useDocumentsLayout();
  if (!enabled || layout === 'list') return <>{children}</>;
  return <DocumentsGallery records={records} total={total} emptyMessage={emptyMessage} />;
}

/* ------------------------------------------------------------------------- */
/* Thumbnails: fetched when seen, a few at a time, scaled down, kept.        */
/* ------------------------------------------------------------------------- */

/** Object URLs of scaled copies, for the life of the page. null = could not draw it. */
const thumbnails = new Map<string, Promise<string | null>>();
const MAX_IN_FLIGHT = 4;
let inFlight = 0;
const waiting: Array<() => void> = [];

async function slot<T>(work: () => Promise<T>): Promise<T> {
  if (inFlight >= MAX_IN_FLIGHT) await new Promise<void>((resolve) => waiting.push(resolve));
  inFlight += 1;
  try {
    return await work();
  } finally {
    inFlight -= 1;
    waiting.shift()?.();
  }
}

async function scaleDown(blob: Blob): Promise<Blob> {
  if (typeof createImageBitmap !== 'function') return blob;
  const bitmap = await createImageBitmap(blob);
  try {
    const size = fitWithin(bitmap.width, bitmap.height, THUMBNAIL_EDGE);
    // Already small: the original is the thumbnail.
    if (size.width === bitmap.width && size.height === bitmap.height) return blob;
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext('2d');
    if (!context) return blob;
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, size.width, size.height);
    // WebP where the browser can write it (PNG otherwise, which keeps
    // transparency either way).
    const scaled = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', 0.85));
    return scaled ?? blob;
  } finally {
    bitmap.close();
  }
}

function loadThumbnail(id: string, pdf = false): Promise<string | null> {
  let pending = thumbnails.get(id);
  if (!pending) {
    pending = slot(async () => {
      const response = await fetch(`/api/documents/${id}/download?for=preview`, { credentials: 'same-origin' });
      if (!response.ok) return null;
      const original = await response.blob();
      // A PDF's preview is its first page, drawn by pdf.js (the viewer's copy).
      if (pdf) {
        const page = await pdfThumbnail(original, THUMBNAIL_EDGE);
        return page ? URL.createObjectURL(page) : null;
      }
      const scaled = await scaleDown(original).catch(() => original);
      return URL.createObjectURL(scaled);
    }).catch(() => null);
    thumbnails.set(id, pending);
    // A failure is not remembered forever: a later visit to the tile may retry.
    void pending.then((url) => { if (url === null) thumbnails.delete(id); });
  }
  return pending;
}

/** The thumbnail URL once the element has been on screen; null until then. */
function useThumbnail(id: string, enabled: boolean, pdf = false) {
  const ref = useRef<HTMLDivElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'done' | 'failed'>('idle');

  useEffect(() => {
    if (!enabled) return;
    const element = ref.current;
    if (!element) return;
    let cancelled = false;
    const start = () => {
      setState('loading');
      void loadThumbnail(id, pdf).then((result) => {
        if (cancelled) return;
        setUrl(result);
        setState(result ? 'done' : 'failed');
      });
    };
    if (typeof IntersectionObserver !== 'function') {
      start();
      return () => { cancelled = true; };
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          observer.disconnect();
          start();
        }
      },
      { rootMargin: '200px' },
    );
    observer.observe(element);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [id, enabled, pdf]);

  return { ref, url, state };
}

/* ------------------------------------------------------------------------- */
/* The gallery.                                                              */
/* ------------------------------------------------------------------------- */

function DocumentsGallery({
  records,
  total,
  emptyMessage,
}: {
  records: GallerySource[];
  total: number;
  emptyMessage: string;
}) {
  const params = useSearchParams();
  const query = params?.get('q') ?? '';
  const tileSize = parseTileSize(useStored(SIZE_KEY));
  const picturesOnly = useStored(PICTURES_ONLY_KEY) === '1';
  const [viewing, setViewing] = useState<number | null>(null);

  const items = useMemo(
    () => galleryItems(records, { query, picturesOnly }),
    [records, query, picturesOnly],
  );
  const images = useMemo(() => imagesOf(items), [items]);
  const pictureCount = useMemo(() => imagesOf(galleryItems(records)).length, [records]);

  const controls = (
    <div className="flex flex-wrap items-center gap-3">
      <label className="flex items-center gap-1.5 text-sm text-ink-muted">
        <input
          type="checkbox"
          checked={picturesOnly}
          onChange={(e) => write(PICTURES_ONLY_KEY, e.target.checked ? '1' : '0')}
          className="size-3.5 rounded border-border-strong"
        />
        Pictures only
      </label>
      <fieldset
        aria-label="Preview size"
        className="inline-flex overflow-hidden rounded-md border border-border"
      >
        {TILE_SIZES.map((size) => (
          <button
            key={size}
            type="button"
            aria-pressed={tileSize === size}
            onClick={() => write(SIZE_KEY, size)}
            title={`${size[0]!.toUpperCase()}${size.slice(1)} previews`}
            className={cn(
              'h-7 px-2 text-xs',
              tileSize === size ? 'bg-surface-sunken font-medium text-ink' : 'text-ink-muted hover:bg-surface-sunken',
            )}
          >
            {size === 'small' ? 'S' : size === 'medium' ? 'M' : 'L'}
          </button>
        ))}
      </fieldset>
    </div>
  );

  return (
    <>
      <FilterToolbar
        shown={items.length}
        total={total}
        placeholder="Filter by name, type or tag..."
        columnMenu={controls}
      />
      <div className="px-6 py-4">
        {items.length === 0 ? (
          <EmptyState
            title={picturesOnly && pictureCount === 0 && !query ? 'No pictures in this folder.' : emptyMessage}
            description={picturesOnly ? 'Untick "Pictures only" to see the other files.' : undefined}
          />
        ) : (
          <ul
            className="grid gap-3"
            // Never fewer than two across, so a phone still shows a grid rather
            // than one picture per screen.
            style={{ gridTemplateColumns: `repeat(auto-fill, minmax(min(${TILE_MIN_REM[tileSize]}rem, calc(50% - 0.375rem)), 1fr))` }}
          >
            {items.map((item) => (
              <li key={item.source.id} className="min-w-0">
                <Tile
                  item={item}
                  onOpen={
                    item.kind === 'image'
                      ? () => setViewing(images.findIndex((i) => i.source.id === item.source.id))
                      : undefined
                  }
                />
              </li>
            ))}
          </ul>
        )}
      </div>

      {viewing !== null && images.length > 0 && (
        <PictureViewer
          images={images}
          index={Math.min(viewing, images.length - 1)}
          onIndex={setViewing}
          onClose={() => setViewing(null)}
        />
      )}
    </>
  );
}

const tileFrame =
  'group flex h-full w-full flex-col overflow-hidden rounded-lg border bg-surface-raised text-left ' +
  'transition-colors hover:border-brand focus-visible:outline-2 focus-visible:outline-brand';

function Tile({ item, onOpen }: { item: GalleryItem; onOpen?: (() => void) | undefined }) {
  const { source } = item;
  const frame = cn(tileFrame, source.archived ? 'border-dashed border-border opacity-70' : 'border-border');

  const caption = (
    <div className="min-w-0 space-y-0.5 border-t border-border px-2 py-1.5">
      <div className="truncate text-sm font-medium text-ink" title={source.name}>{source.name}</div>
      <div className="flex min-w-0 items-center gap-1.5 text-xs text-ink-faint">
        <span className="truncate">
          {item.kind === 'folder'
            ? `${source.folder!.itemCount} item${source.folder!.itemCount === 1 ? '' : 's'}`
            : item.kind === 'page'
              ? 'Written document'
              : [source.extra, source.updatedAt ? formatDate(source.updatedAt) : null].filter(Boolean).join(' · ')}
        </span>
        {source.internalOnly && <Badge tone="warning">Internal</Badge>}
        {source.archived && <Badge tone="neutral">Archived</Badge>}
      </div>
    </div>
  );

  if (item.kind === 'image') {
    return (
      <button type="button" onClick={onOpen} className={frame} title={`View ${source.name}`}>
        <Preview id={source.id} name={source.name} />
        {caption}
      </button>
    );
  }

  const Icon = item.kind === 'folder' ? Folder : item.kind === 'page' ? FileText : FileIcon;
  const label = item.kind === 'file' ? fileLabel(source.name) : null;
  const art = (
    <div className="relative flex aspect-[4/3] w-full items-center justify-center bg-surface-sunken">
      <Icon
        className={cn('size-10', item.kind === 'folder' ? 'text-brand' : 'text-ink-faint')}
        aria-hidden
      />
      {label && (
        <span className="absolute bottom-2 right-2 rounded bg-surface-raised px-1.5 py-0.5 text-[0.65rem] font-semibold tracking-wide text-ink-muted">
          {label}
        </span>
      )}
      {item.kind === 'file' && (
        <span className="sr-only">{item.contentType}</span>
      )}
    </div>
  );

  if (item.kind === 'file' && isPdf(item.contentType, source.name)) {
    // Opens in Helm's PDF viewer: the page's href is already the viewer's.
    return (
      <Link href={source.href ?? '#'} className={frame} title={`Open ${source.name}`}>
        <div className="relative">
          <Preview id={source.id} name={source.name} pdf />
          <span className="absolute bottom-2 right-2 rounded bg-surface-raised px-1.5 py-0.5 text-[0.65rem] font-semibold tracking-wide text-ink-muted">
            PDF
          </span>
        </div>
        {caption}
      </Link>
    );
  }

  if (item.kind === 'file') {
    // The server answers with Content-Disposition: attachment, so this never
    // navigates the tab; `download` only supplies a fallback name.
    return (
      <a href={source.href} download={source.name} className={frame} title={`Download ${source.name}`}>
        {art}
        {caption}
      </a>
    );
  }
  // A folder's link lives on record.folder, not record.href: tileHref knows.
  return (
    <Link href={tileHref(source) ?? '#'} className={frame} title={`Open ${source.name}`}>
      {art}
      {caption}
    </Link>
  );
}

function Preview({ id, name, pdf = false }: { id: string; name: string; pdf?: boolean }) {
  const { ref, url, state } = useThumbnail(id, true, pdf);
  return (
    <div ref={ref} className="relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden bg-surface-sunken">
      {url ? (
        <img
          src={url}
          alt={name}
          className={cn(
            'size-full transition-transform group-hover:scale-[1.02]',
            // A page is shown whole, top first, on the tile's grey: a cropped
            // middle of a letter says nothing about which letter it is.
            pdf ? 'object-contain object-top p-2 drop-shadow-sm' : 'object-cover',
          )}
        />
      ) : state === 'failed' ? (
        pdf
          ? <FileText className="size-10 text-ink-faint" aria-label="No preview" />
          : <ImageIcon className="size-10 text-ink-faint" aria-label="No preview" />
      ) : (
        <Loader2 className="size-5 animate-spin text-ink-faint" aria-label="Loading preview" />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------------- */
/* The viewer.                                                               */
/* ------------------------------------------------------------------------- */

function PictureViewer({
  images,
  index,
  onIndex,
  onClose,
}: {
  images: Extract<GalleryItem, { kind: 'image' }>[];
  index: number;
  onIndex: (index: number) => void;
  onClose: () => void;
}) {
  const current = images[index]!;
  const { source } = current;
  const [loaded, setLoaded] = useState<string | null>(null);
  const [thumb, setThumb] = useState<string | null>(null);
  const [zoomed, setZoomed] = useState(false);
  const touchStart = useRef<number | null>(null);
  const strip = useRef<HTMLElement>(null);

  const go = useCallback(
    (delta: number) => {
      setZoomed(false);
      onIndex(step(index, delta, images.length));
    },
    [index, images.length, onIndex],
  );

  // The scaled copy fills in while the full file is read.
  useEffect(() => {
    let cancelled = false;
    setThumb(null);
    void (thumbnails.get(source.id) ?? Promise.resolve(null)).then((url) => {
      if (!cancelled) setThumb(url);
    });
    return () => { cancelled = true; };
  }, [source.id]);

  // Keep the current picture visible in the strip.
  useEffect(() => {
    strip.current
      ?.querySelector<HTMLElement>(`[data-id="${source.id}"]`)
      ?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
  }, [source.id]);

  const full = `/api/documents/${source.id}/download`;
  const many = images.length > 1;

  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50" style={{ backgroundColor: 'rgb(0 0 0 / 0.94)' }} />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed inset-0 z-50 flex flex-col bg-neutral-950 text-white outline-none"
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight') { e.preventDefault(); go(1); }
            if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1); }
          }}
        >
          <div className="flex items-center gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <Dialog.Title className="truncate text-sm font-medium">{source.name}</Dialog.Title>
              <p className="truncate text-xs text-white/60">
                {[
                  many ? `${index + 1} of ${images.length}` : null,
                  source.extra,
                  source.updatedAt ? formatDate(source.updatedAt) : null,
                  source.updatedBy ? `uploaded by ${source.updatedBy}` : null,
                  source.internalOnly ? 'internal only' : null,
                ].filter(Boolean).join(' · ')}
              </p>
            </div>
            <a
              href={full}
              download={source.name}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-white/10 px-3 text-sm hover:bg-white/20"
            >
              <Download className="size-4" aria-hidden />
              <span className="hidden sm:inline">Download</span>
              <span className="sr-only sm:hidden">Download</span>
            </a>
            <Dialog.Close
              className="inline-flex size-8 items-center justify-center rounded-md hover:bg-white/10"
              aria-label="Close"
            >
              <X className="size-5" aria-hidden />
            </Dialog.Close>
          </div>

          <div
            className={cn('relative min-h-0 flex-1', zoomed ? 'overflow-auto' : 'overflow-hidden')}
            onTouchStart={(e) => { touchStart.current = e.touches[0]?.clientX ?? null; }}
            onTouchEnd={(e) => {
              const start = touchStart.current;
              touchStart.current = null;
              const end = e.changedTouches[0]?.clientX;
              if (zoomed || start === null || end === undefined) return;
              if (Math.abs(end - start) > 50) go(end < start ? 1 : -1);
            }}
          >
            <div className={cn('flex min-h-full items-center justify-center p-2', zoomed ? 'w-max min-w-full' : 'h-full')}>
              {thumb && loaded !== source.id && (
                <img src={thumb} alt="" aria-hidden className="max-h-full max-w-full object-contain blur-[1px]" />
              )}
              <button
                type="button"
                onClick={() => setZoomed((z) => !z)}
                aria-label={zoomed ? 'Fit to screen' : 'Show actual size'}
                className={cn(
                  'contents',
                  zoomed ? 'cursor-zoom-out' : 'cursor-zoom-in',
                )}
              >
                <img
                  key={source.id}
                  src={`${full}?for=view`}
                  alt={source.name}
                  onLoad={() => setLoaded(source.id)}
                  className={cn(
                    loaded === source.id ? '' : 'absolute opacity-0',
                    zoomed ? 'max-w-none' : 'max-h-full max-w-full object-contain',
                  )}
                />
              </button>
              {loaded !== source.id && !thumb && (
                <Loader2 className="size-8 animate-spin text-white/60" aria-label="Loading picture" />
              )}
            </div>

            {many && (
              <>
                <button
                  type="button"
                  onClick={() => go(-1)}
                  aria-label="Previous picture"
                  className="absolute left-2 top-1/2 inline-flex size-10 -translate-y-1/2 items-center justify-center rounded-full bg-black/50 hover:bg-black/70"
                >
                  <ChevronLeft className="size-6" aria-hidden />
                </button>
                <button
                  type="button"
                  onClick={() => go(1)}
                  aria-label="Next picture"
                  className="absolute right-2 top-1/2 inline-flex size-10 -translate-y-1/2 items-center justify-center rounded-full bg-black/50 hover:bg-black/70"
                >
                  <ChevronRight className="size-6" aria-hidden />
                </button>
              </>
            )}
          </div>

          {many && (
            <nav ref={strip} className="flex gap-1.5 overflow-x-auto px-4 py-3" aria-label="All pictures">
              {images.map((image, i) => (
                <StripThumb
                  key={image.source.id}
                  id={image.source.id}
                  name={image.source.name}
                  active={i === index}
                  onClick={() => { setZoomed(false); onIndex(i); }}
                />
              ))}
            </nav>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function StripThumb({
  id, name, active, onClick,
}: { id: string; name: string; active: boolean; onClick: () => void }) {
  const { ref, url } = useThumbnail(id, true);
  return (
    <button
      type="button"
      data-id={id}
      onClick={onClick}
      title={name}
      aria-label={`Show ${name}`}
      aria-current={active || undefined}
      className={cn(
        'shrink-0 overflow-hidden rounded border-2',
        active ? 'border-white' : 'border-transparent opacity-60 hover:opacity-100',
      )}
    >
      <div ref={ref} className="flex size-14 items-center justify-center bg-white/10">
        {url ? (
          <img src={url} alt="" className="size-full object-cover" />
        ) : (
          <ImageIcon className="size-5 text-white/40" aria-hidden />
        )}
      </div>
    </button>
  );
}
