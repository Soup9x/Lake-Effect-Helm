/**
 * The Documents page's Grid layout, as arithmetic.
 *
 * The page hands down one list of rows (folders, written documents, files) for
 * the folder being looked at. The list layout shows them as a table; the
 * Grid layout shows the same rows as tiles, with a preview for every file a
 * browser can draw. Which rows, in what order, and which of them get a preview
 * are decided here, without a DOM, so they are tested here.
 */

/**
 * Image types a browser draws in an <img>, and the only ones previewed.
 *
 * The same image half of limits.ts's RENDER_SAFE list, and SVG is absent for
 * the same reason: it is a document that runs script. HEIC (an iPhone's
 * default) is absent because only Safari can draw it; it still gets a tile,
 * with an icon instead of a picture.
 */
const PREVIEWABLE: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
]);

export function isPreviewableImage(contentType: string | null | undefined): boolean {
  return !!contentType && PREVIEWABLE.has(contentType.toLowerCase().split(';')[0]!.trim());
}

/** The subset of a CategoryRecord the gallery reads. */
export interface GallerySource {
  id: string;
  name: string;
  href?: string | undefined;
  /** For a file, its content type (the page puts it in this slot). */
  secondary?: string | null | undefined;
  /** For a file, its size as text. */
  extra?: string | null | undefined;
  subtext?: string | null | undefined;
  type?: string | null | undefined;
  internalOnly?: boolean | undefined;
  archived?: boolean | undefined;
  updatedAt?: string | undefined;
  updatedBy?: string | null | undefined;
  folder?: { itemCount: number; href: string } | undefined;
  removeKind?: string | undefined;
  cells?: Record<string, string | null> | undefined;
}

export type GalleryItem =
  | { kind: 'folder'; source: GallerySource }
  | { kind: 'page'; source: GallerySource }
  | { kind: 'image'; source: GallerySource; contentType: string }
  | { kind: 'file'; source: GallerySource; contentType: string };

/** Where a tile goes when clicked: a folder opens, anything else follows its own link. */
export function tileHref(source: GallerySource): string | undefined {
  return source.folder?.href ?? source.href;
}

/** A short type label for a file tile with no preview: PDF, XLSX, CSV. */
export function fileLabel(name: string): string | null {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return null;
  const extension = name.slice(dot + 1);
  return extension.length <= 5 ? extension.toUpperCase() : null;
}

export function galleryItem(source: GallerySource): GalleryItem {
  if (source.folder) return { kind: 'folder', source };
  if (source.removeKind === 'page') return { kind: 'page', source };
  const contentType = source.secondary ?? 'application/octet-stream';
  return isPreviewableImage(contentType)
    ? { kind: 'image', source, contentType }
    : { kind: 'file', source, contentType };
}

/** The same haystack CategoryGrid builds, so a query matches the same rows in both layouts. */
export function searchText(source: GallerySource): string {
  return [source.name, source.subtext, source.secondary, source.type, source.extra,
          ...Object.values(source.cells ?? {})]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

/** Every term, in any order, anywhere: the rule matchesBrowse applies to the list. */
export function matchesQuery(source: GallerySource, query: string): boolean {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const haystack = searchText(source);
  return terms.every((term) => haystack.includes(term));
}

/**
 * The tiles to draw, in order: folders, then written documents, then files.
 *
 * With `picturesOnly`, folders stay (they are how you get to the pictures in a
 * subfolder) and everything that is not a previewable image goes.
 */
export function galleryItems(
  sources: readonly GallerySource[],
  options: { query?: string; picturesOnly?: boolean } = {},
): GalleryItem[] {
  const order = { folder: 0, page: 1, image: 2, file: 2 } as const;
  return sources
    .map(galleryItem)
    .filter((item) => matchesQuery(item.source, options.query ?? ''))
    .filter((item) => !options.picturesOnly || item.kind === 'folder' || item.kind === 'image')
    .map((item, index) => ({ item, index }))
    // Stable: the server's order (by name) inside each group.
    .sort((a, b) => order[a.item.kind] - order[b.item.kind] || a.index - b.index)
    .map(({ item }) => item);
}

/** The images among the tiles, in tile order: what the viewer steps through. */
export function imagesOf(items: readonly GalleryItem[]): Extract<GalleryItem, { kind: 'image' }>[] {
  return items.filter((item): item is Extract<GalleryItem, { kind: 'image' }> => item.kind === 'image');
}

/** The next index in the viewer, wrapping at both ends. */
export function step(index: number, delta: number, length: number): number {
  if (length <= 0) return 0;
  return (((index + delta) % length) + length) % length;
}

export type DocumentsLayout = 'list' | 'grid';
export type TileSize = 'small' | 'medium' | 'large';

export const TILE_SIZES: readonly TileSize[] = ['small', 'medium', 'large'];

/** Minimum tile width per size, in rem; the grid fills the row from there. */
export const TILE_MIN_REM: Record<TileSize, number> = { small: 7.5, medium: 11, large: 16 };

/**
 * The longest side, in CSS pixels, a thumbnail is scaled down to. Twice the
 * largest tile, so it stays sharp on a 2x screen.
 */
export const THUMBNAIL_EDGE = 640;

export function parseLayout(raw: string | null | undefined): DocumentsLayout {
  // 'pictures' is what the first version of this switch stored.
  return raw === 'grid' || raw === 'pictures' ? 'grid' : 'list';
}

export function parseTileSize(raw: string | null | undefined): TileSize {
  return raw === 'small' || raw === 'large' ? raw : 'medium';
}

/** Scale (width, height) so the longer side is at most `edge`; never upscale. */
export function fitWithin(width: number, height: number, edge: number): { width: number; height: number } {
  if (width <= 0 || height <= 0) return { width: 0, height: 0 };
  const scale = Math.min(1, edge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}
