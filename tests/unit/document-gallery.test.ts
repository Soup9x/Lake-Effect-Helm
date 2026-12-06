import { describe, expect, it } from 'vitest';
import {
  fileLabel, fitWithin, galleryItems, tileHref, imagesOf, isPreviewableImage, parseLayout, parseTileSize, step,
  type GallerySource,
} from '@/lib/ui/document-gallery';

const folder: GallerySource = { id: 'f', name: 'Photos', folder: { itemCount: 3, href: '/x' } };
const page: GallerySource = { id: 'p', name: 'Runbook', removeKind: 'page' };
const jpeg: GallerySource = { id: 'a', name: 'rack-front.jpg', secondary: 'image/jpeg', removeKind: 'document', cells: { tags: 'server room' } };
const pdf: GallerySource = { id: 'b', name: 'contract.pdf', secondary: 'application/pdf', removeKind: 'document' };
const svg: GallerySource = { id: 'c', name: 'logo.svg', secondary: 'image/svg+xml', removeKind: 'document' };
const png: GallerySource = { id: 'd', name: 'Switch label.PNG', secondary: 'image/png', removeKind: 'document' };

describe('isPreviewableImage', () => {
  it('previews what a browser can draw without running anything', () => {
    for (const t of ['image/png', 'image/jpeg', 'IMAGE/JPEG', 'image/webp', 'image/gif', 'image/avif', 'image/jpeg; charset=binary']) {
      expect(isPreviewableImage(t)).toBe(true);
    }
  });
  it('never previews SVG, HEIC or non-images', () => {
    for (const t of ['image/svg+xml', 'image/heic', 'application/pdf', 'application/octet-stream', '', null, undefined]) {
      expect(isPreviewableImage(t)).toBe(false);
    }
  });
});

describe('galleryItems', () => {
  it('orders folders, written documents, then files, keeping the server order inside each', () => {
    const kinds = galleryItems([jpeg, pdf, page, folder, png]).map((i) => `${i.kind}:${i.source.id}`);
    expect(kinds).toEqual(['folder:f', 'page:p', 'image:a', 'file:b', 'image:d']);
  });

  it('treats SVG as a plain file', () => {
    expect(galleryItems([svg])[0]!.kind).toBe('file');
  });

  it('keeps folders and pictures with picturesOnly', () => {
    const ids = galleryItems([folder, page, jpeg, pdf, svg, png], { picturesOnly: true }).map((i) => i.source.id);
    expect(ids).toEqual(['f', 'a', 'd']);
  });

  it('filters on every term, anywhere, including tags', () => {
    expect(galleryItems([jpeg, pdf, png], { query: 'room server' }).map((i) => i.source.id)).toEqual(['a']);
    expect(galleryItems([jpeg, pdf, png], { query: 'LABEL' }).map((i) => i.source.id)).toEqual(['d']);
    expect(galleryItems([jpeg, pdf, png], { query: '  ' })).toHaveLength(3);
  });

  it('lists only the images for the viewer', () => {
    expect(imagesOf(galleryItems([folder, jpeg, pdf, png])).map((i) => i.source.id)).toEqual(['a', 'd']);
  });
});

describe('step', () => {
  it('wraps both ways', () => {
    expect(step(0, -1, 3)).toBe(2);
    expect(step(2, 1, 3)).toBe(0);
    expect(step(1, 1, 3)).toBe(2);
    expect(step(0, 1, 0)).toBe(0);
  });
});

describe('fitWithin', () => {
  it('scales the long side down and never up', () => {
    expect(fitWithin(4032, 3024, 640)).toEqual({ width: 640, height: 480 });
    expect(fitWithin(3024, 4032, 640)).toEqual({ width: 480, height: 640 });
    expect(fitWithin(200, 100, 640)).toEqual({ width: 200, height: 100 });
    expect(fitWithin(0, 100, 640)).toEqual({ width: 0, height: 0 });
  });
});

describe('stored choices', () => {
  it('falls back to the list and medium tiles on anything unknown', () => {
    expect(parseLayout('grid')).toBe('grid');
    expect(parseLayout('pictures')).toBe('grid');
    expect(parseLayout('tiles')).toBe('list');
    expect(parseLayout(null)).toBe('list');
    expect(parseTileSize('large')).toBe('large');
    expect(parseTileSize('huge')).toBe('medium');
  });
});

describe('tileHref', () => {
  it('opens a folder through its folder link (the record has no href of its own)', () => {
    expect(tileHref(folder)).toBe('/x');
    expect(tileHref({ id: 'z', name: 'n', href: '/doc' })).toBe('/doc');
  });
});

describe('fileLabel', () => {
  it('labels short extensions only', () => {
    expect(fileLabel('contract.pdf')).toBe('PDF');
    expect(fileLabel('plan.xlsx')).toBe('XLSX');
    expect(fileLabel('README')).toBeNull();
    expect(fileLabel('weird.extension')).toBeNull();
  });
});
