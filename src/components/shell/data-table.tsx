'use client';

/**
 * The grid.
 *
 * SORTING AND FILTERING HAPPEN HERE, not in the database, and that is a bounded
 * claim rather than a lazy one: a page hands this component the rows for one
 * category of one client, which is tens to low hundreds. Round-tripping a sort
 * on 80 rows costs a technician 200ms and the server a query; doing it in the
 * browser costs neither. A category that grows past a few hundred rows wants
 * server-side paging and this component is the wrong tool for it — the
 * `total` prop exists so the caller can say what it actually has.
 *
 * FOLDER ROWS SORT FIRST, ALWAYS. A tree that re-orders its folders into the
 * middle of its leaves is not a tree any more. Folders sort among themselves by
 * the active column and then sit above every asset row.
 */
import { useEffect, useMemo, useState, type DragEvent, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ChevronsUpDown, CornerLeftUp, Flag, Folder } from 'lucide-react';
import { cn } from '@/lib/ui/cn';
import { matchesBrowse, retainVisible } from '@/lib/ui/browse';
import { RowActionIcons, type RowAction } from './row-action-icons';

export interface Column<T> {
  key: string;
  header: string;
  /** Rendered cell. */
  cell: (row: T) => ReactNode;
  /** Sort value. Omit to make the column unsortable. */
  sortBy?: ((row: T) => string | number | null) | undefined;
  className?: string | undefined;
  /** Hidden at narrow widths. */
  secondary?: boolean | undefined;
}

export interface GridRow {
  id: string;
  /** A folder row: rendered with a folder icon and an item count, sorted first. */
  folder?: { label: string; itemCount: number; itemNoun: string; href: string } | undefined;
  /** Raised flag indicator in the second column. */
  flagged?: boolean | undefined;
  actions?: readonly RowAction[] | undefined;
  /** Free text the filter searches, lowercased by the caller. */
  search?: string | undefined;
  /** No checkbox on this row in a selectable table: a folder among documents. */
  unselectable?: boolean | undefined;
}

type Direction = 'asc' | 'desc';

/**
 * Drag and drop onto folder rows (Documents).
 *
 * Rows the caller allows are draggable; folder rows are the drop targets, and
 * so is the optional "Up to …" row at the top, which stands for the folder
 * above. Dragging a ticked row drags every ticked row with it, the way a file
 * manager does. The table only reports what was dropped where: moving is the
 * caller's.
 */
export interface RowDrag<T> {
  canDrag: (row: T) => boolean;
  /** May these ids go into that folder (null: the top level)? Greys a target out while dragging. */
  canDropInto: (ids: readonly string[], folderId: string | null) => boolean;
  onDrop: (ids: string[], folderId: string | null) => void;
  /** The row above the list, inside a folder: opens the parent, and takes drops for it. */
  up?: { label: string; href: string; folderId: string | null } | null | undefined;
}

const DRAG_TYPE = 'application/x-helm-rows';
const UP = '__up__';

export function DataTable<T extends GridRow>({
  rows,
  columns,
  query = '',
  selectable = false,
  emptyMessage = 'Nothing here yet.',
  onSelectionChange,
  hiddenColumns,
  clearSelectionSignal,
  drag,
}: {
  rows: readonly T[];
  columns: readonly Column<T>[];
  /** The filter text from the toolbar. Matched against `row.search`. */
  query?: string;
  selectable?: boolean;
  emptyMessage?: string;
  onSelectionChange?: ((ids: string[]) => void) | undefined;
  /**
   * Bump to clear the ticked rows.
   *
   * Selection lives in here, so a bulk bar rendered OUTSIDE this component has
   * no way to untick anything — its Clear button would hide the bar and leave
   * every checkbox set, which looks like the selection is still live because
   * it is. A monotonic signal is the smallest seam that fixes it without
   * making selection a controlled prop and pushing the state up into every
   * caller that does not need it.
   */
  clearSelectionSignal?: number | undefined;
  /** Column keys the viewer has turned off. The first column is never in here. */
  hiddenColumns?: ReadonlySet<string> | undefined;
  /** Drag rows onto folder rows. Omitted everywhere but Documents. */
  drag?: RowDrag<T> | undefined;
}) {
  /*
   * Hidden columns are filtered out HERE rather than at every use below, so the
   * header, the body and the folder row's colSpan all agree. A folder spanning
   * the original column count while the body renders fewer is how a table
   * silently loses its alignment.
   */
  const visible = useMemo(
    () => (hiddenColumns ? columns.filter((c) => !hiddenColumns.has(c.key)) : columns),
    [columns, hiddenColumns],
  );

  const [sort, setSort] = useState<{ key: string; direction: Direction } | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [dragging, setDragging] = useState<string[] | null>(null);
  const [over, setOver] = useState<string | null>(null);

  // Not wrapped in a "did it change" guard: the signal only ever arrives when a
  // caller asked for a clear, and clearing an already-empty set is free.
  useEffect(() => {
    if (clearSelectionSignal === undefined) return;
    setSelected(new Set());
  }, [clearSelectionSignal]);

  // The same rule as SectionBrowser: every whitespace-separated term, anywhere.
  // One contiguous substring meant "acme firewall" matched there and not here.
  const filtered = useMemo(() => {
    if (!query.trim()) return rows;
    return rows.filter((row) => matchesBrowse({ search: row.search ?? '' }, { text: query }));
  }, [rows, query]);

  const sorted = useMemo(() => {
    if (!sort) return filtered;
    // Looked up in the full list: a sort stays applied if the column it sorts
    // by is hidden, rather than silently reverting to creation order.
    const column = columns.find((c) => c.key === sort.key);
    if (!column?.sortBy) return filtered;
    const { sortBy } = column;

    const compare = (a: T, b: T): number => {
      // Folders above assets regardless of direction.
      const af = a.folder ? 0 : 1;
      const bf = b.folder ? 0 : 1;
      if (af !== bf) return af - bf;

      const av = sortBy(a);
      const bv = sortBy(b);
      // Nulls last in both directions: an empty cell is not "smallest", it is
      // absent, and burying it at the top of an ascending sort hides the rows
      // somebody is actually looking for.
      if (av === null && bv === null) return 0;
      if (av === null) return 1;
      if (bv === null) return -1;

      const result =
        typeof av === 'number' && typeof bv === 'number'
          ? av - bv
          : String(av).localeCompare(String(bv), undefined, { numeric: true, sensitivity: 'base' });
      return sort.direction === 'asc' ? result : -result;
    };

    return [...filtered].sort(compare);
  }, [filtered, sort, columns]);

  const toggleSort = (key: string) => {
    setSort((prev) =>
      prev?.key === key
        ? prev.direction === 'asc'
          ? { key, direction: 'desc' }
          : null // third press clears, rather than trapping the person in a cycle
        : { key, direction: 'asc' },
    );
  };

  const setSelection = (next: Set<string>) => {
    setSelected(next);
    onSelectionChange?.([...next]);
  };

  /*
   * A row the filter hides is no longer selected. Without this, ticking A,
   * filtering A out and ticking B handed the bulk bar [A, B] — an archive or a
   * tag change applied to a row nobody could see. SelectableTable already
   * behaved this way; this is the same rule.
   */
  // Only a change in what is visible can make a selection stale, so `filtered`
  // is the whole dependency list on purpose.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above
  useEffect(() => {
    const kept = retainVisible(selected, filtered.map((row) => row.id));
    if (kept) setSelection(kept);
  }, [filtered]);

  const byId = useMemo(() => new Map(rows.map((r) => [r.id, r])), [rows]);

  function startDrag(event: DragEvent, row: T) {
    if (!drag) return;
    // A ticked row brings the rest of the ticked rows; an unticked one goes alone.
    const ids = selected.has(row.id)
      ? [...selected].filter((id) => { const r = byId.get(id); return r ? drag.canDrag(r) : false; })
      : [row.id];
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(ids));
    if (ids.length > 1) {
      // A small "3 items" chip rather than a ghost of one row, so it is clear
      // the whole selection is travelling.
      const chip = document.createElement('div');
      chip.textContent = `${ids.length} items`;
      chip.style.cssText =
        'position:absolute;top:-1000px;padding:4px 10px;border-radius:9999px;background:#F26B1D;color:#16181D;font:600 12px system-ui';
      document.body.appendChild(chip);
      event.dataTransfer.setDragImage(chip, 10, 10);
      setTimeout(() => chip.remove(), 0);
    }
    setDragging(ids);
  }

  function endDrag() {
    setDragging(null);
    setOver(null);
  }

  /** Handlers for a row that takes drops for `folderId`. */
  function dropTarget(key: string, folderId: string | null) {
    if (!drag || !dragging) return {};
    const allowed = !dragging.includes(key) && drag.canDropInto(dragging, folderId);
    return {
      onDragOver: (event: DragEvent) => {
        if (!allowed) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        if (over !== key) setOver(key);
      },
      onDragLeave: (event: DragEvent) => {
        if (!(event.currentTarget as Node).contains(event.relatedTarget as Node | null) && over === key) setOver(null);
      },
      onDrop: (event: DragEvent) => {
        event.preventDefault();
        const ids = dragging;
        endDrag();
        if (allowed && ids.length > 0) drag.onDrop(ids, folderId);
      },
      'data-drop-allowed': allowed ? 'true' : 'false',
    };
  }

  const pickable = useMemo(() => sorted.filter((r) => !r.unselectable), [sorted]);
  const allVisibleSelected = pickable.length > 0 && pickable.every((r) => selected.has(r.id));

  return (
    // `relative` so absolutely positioned cells (sr-only labels) are clipped by
    // this scroller instead of widening the whole page on a phone.
    <div className="relative w-full overflow-x-auto">
      <table className="w-full caption-bottom border-collapse text-sm">
        <thead>
          <tr className="border-b border-canvas-border bg-surface-sunken/60">
            {selectable && (
              <th scope="col" className="w-12 py-2 pl-6 pr-2">
                <input
                  type="checkbox"
                  checked={allVisibleSelected}
                  onChange={() =>
                    setSelection(allVisibleSelected ? new Set() : new Set(pickable.map((r) => r.id)))
                  }
                  aria-label={allVisibleSelected ? 'Clear selection' : 'Select every visible row'}
                  className="size-3.5 rounded border-border-strong"
                />
              </th>
            )}
            <th scope="col" className={cn('w-8 py-2 pr-1', selectable ? 'pl-0' : 'pl-6')}>
              <span className="sr-only">Flag</span>
            </th>
            {visible.map((column) => (
              <th
                key={column.key}
                scope="col"
                className={cn(
                  'px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-ink-muted',
                  column.secondary && 'hidden lg:table-cell',
                  column.className,
                )}
              >
                {column.sortBy ? (
                  <button
                    type="button"
                    onClick={() => toggleSort(column.key)}
                    className="flex items-center gap-1 hover:text-ink"
                    aria-label={`Sort by ${column.header}`}
                  >
                    {column.header}
                    {sort?.key === column.key ? (
                      sort.direction === 'asc' ? (
                        <ArrowUp className="size-3" aria-hidden />
                      ) : (
                        <ArrowDown className="size-3" aria-hidden />
                      )
                    ) : (
                      <ChevronsUpDown className="size-3 opacity-40" aria-hidden />
                    )}
                  </button>
                ) : (
                  column.header
                )}
              </th>
            ))}
            {/* Narrow and right-padded: at 1440 the grid fits without the
                header being cut mid-word by the horizontal scroller. */}
            {/*
              The gutter lives on the first and last CELLS rather than on a
              wrapper with padding, so the row's hover highlight still runs the
              full width of the pane. A grid whose highlight stopped 24px short
              of each edge would look like a mistake at every row.
            */}
            <th scope="col" className="w-24 py-2 pl-3 pr-6 text-right text-xs font-semibold uppercase tracking-wide text-ink-muted">
              Actions
            </th>
          </tr>
        </thead>

        <tbody>
          {drag?.up && (
            <tr
              {...dropTarget(UP, drag.up.folderId)}
              className={cn(
                'border-b border-canvas-border',
                over === UP ? 'bg-brand-tint outline outline-2 -outline-offset-2 outline-brand' : 'hover:bg-surface-sunken/70',
              )}
            >
              <td colSpan={visible.length + (selectable ? 3 : 2)} className="py-2 pl-6 pr-6">
                <a href={drag.up.href} className="inline-flex items-center gap-2 text-ink-muted hover:text-ink hover:underline">
                  <CornerLeftUp className="size-4" aria-hidden />
                  {drag.up.label}
                  {dragging && <span className="text-xs text-ink-faint">Drop here to move up</span>}
                </a>
              </td>
            </tr>
          )}
          {sorted.length === 0 ? (
            <tr>
              <td
                colSpan={visible.length + (selectable ? 3 : 2)}
                className="px-6 py-10 text-center text-sm text-ink-muted"
              >
                {emptyMessage}
              </td>
            </tr>
          ) : (
            sorted.map((row) => (
              <tr
                key={row.id}
                draggable={drag?.canDrag(row) ?? false}
                onDragStart={drag?.canDrag(row) ? (event) => startDrag(event, row) : undefined}
                onDragEnd={drag ? endDrag : undefined}
                {...(row.folder ? dropTarget(row.id, row.id) : {})}
                className={cn(
                  'group border-b border-canvas-border last:border-0',
                  over === row.id
                    ? 'bg-brand-tint outline outline-2 -outline-offset-2 outline-brand'
                    : 'hover:bg-surface-sunken/70',
                  dragging?.includes(row.id) && 'opacity-50',
                  drag?.canDrag(row) && 'cursor-grab active:cursor-grabbing',
                )}
              >
                {selectable && row.unselectable && <td className="py-2 pl-6 pr-2" />}
                {selectable && !row.unselectable && (
                  <td className="py-2 pl-6 pr-2">
                    <input
                      type="checkbox"
                      checked={selected.has(row.id)}
                      onChange={() => {
                        const next = new Set(selected);
                        if (next.has(row.id)) next.delete(row.id);
                        else next.add(row.id);
                        setSelection(next);
                      }}
                      aria-label="Select row"
                      className="size-3.5 rounded border-border-strong"
                    />
                  </td>
                )}
                <td className={cn('py-2 pr-1', selectable ? 'pl-0' : 'pl-6')}>
                  {row.flagged && <Flag className="size-3.5 text-sev-warning" aria-label="Flagged" />}
                </td>

                {row.folder ? (
                  /*
                   * A folder spans the data columns. Rendering a folder through
                   * the same column definitions as an asset would mean every
                   * column having to answer "what does this mean for a folder",
                   * and the answer is almost always nothing.
                   */
                  <td colSpan={visible.length} className="px-3 py-2">
                    <a
                      href={row.folder.href}
                      className="inline-flex items-center gap-2 font-medium text-ink hover:underline"
                    >
                      <Folder className="size-4 text-ink-faint" aria-hidden />
                      {row.folder.label}
                      <span className="text-xs font-normal text-ink-faint">
                        {row.folder.itemCount}{' '}
                        {/* "1 Document", not "1 Documents". The noun arrives
                            singular and is pluralised here so no caller has to
                            remember. */}
                        {row.folder.itemCount === 1
                          ? row.folder.itemNoun
                          : `${row.folder.itemNoun}s`}
                      </span>
                    </a>
                  </td>
                ) : (
                  visible.map((column) => (
                    <td
                      key={column.key}
                      className={cn(
                        'px-3 py-2 align-middle text-ink',
                        column.secondary && 'hidden lg:table-cell',
                        column.className,
                      )}
                    >
                      {column.cell(row)}
                    </td>
                  ))
                )}

                <td className="py-1.5 pl-3 pr-6">
                  <RowActionIcons actions={row.actions ?? []} />
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
