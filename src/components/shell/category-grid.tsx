'use client';

/**
 * The grid for one category, with its filter bar.
 *
 * A CLIENT COMPONENT WRAPPING TWO OTHERS, which exists so the page stays a server
 * component. The filter text and the sort live in the browser; the rows do not.
 * Without this wrapper the page itself would have to be a client component, and
 * every query it runs would have to move to an endpoint.
 *
 * SELECTION, on every list whose rows the bulk actions can treat alike. A list
 * of entries — devices, credentials, domains, the global lists — gets
 * checkboxes and the bulk bar: archive or restore, tags, export, Make copies
 * and Delete; so do Contacts, Locations and Documents (files and written
 * documents together; a folder row has no checkbox), each with the actions
 * that apply to it. My passwords gets the bar with Delete alone. A list mixing
 * kinds the bar cannot treat alike (diagrams) does not, because a checkbox that
 * does nothing is worse than none.
 *
 * WHAT IT DOES NOT DO: decrypt anything. The OTP badge is a LINK to the credential, not a
 * code — generating one requires secret:reveal and writes an audit row, and a
 * grid that minted codes for eighty rows on render would be eighty audited
 * reveals nobody asked for.
 */
import { useCallback, useEffect, useMemo, useState, useTransition } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import {
  ArchiveRestore, CheckCircle2, CopyPlus, Download, ExternalLink, EyeOff, FolderInput, KeyRound, Lock, Pencil,
  Trash2, X,
} from 'lucide-react';
import { BulkBar, type BulkTarget } from '../bulk-bar';
import { CopyEntryDialog } from '../copy-entry-dialog';
import { isCopyable } from '@/lib/assets/copyable';
import { FilterToolbar } from './filter-toolbar';
import { ColumnMenu, useHiddenColumns, type ColumnChoice } from './column-menu';
import { DataTable, type Column, type GridRow } from './data-table';
import { matchesBrowse } from '@/lib/ui/browse';
import { RowRemoveDialog, supportsMode, type RemoveKind, type RemoveMode } from './row-remove-dialog';
import { ContactForm } from './contact-form';
import { SiteForm } from '../site-form';
import type { SiteValues } from '@/lib/sites/values';
import { RowPermissionsDialog, type RowPermissions } from './row-permissions-dialog';
import { Badge } from '../ui/badge';
import { formatDate } from '@/lib/ui/format';
import type { FolderRow } from '@/lib/ui/documents';
import {
  ClipboardBanner, MoveDocumentsDialog, blockedDestinations, describeItems, folderName,
  moveDocuments, useDocumentClipboard, type MoveItem,
} from './document-move';

/**
 * A client's Documents list, which can move things between folders: drag a
 * row onto a folder, Cut and Paste here, or Move to…
 */
export interface DocumentsContext {
  organizationId: string;
  /** The folder being looked at; null at the top. */
  currentFolderId: string | null;
  /** Every folder of the client, for the destinations. */
  folders: FolderRow[];
  /** The folder above, inside a folder; null at the top. */
  upHref: string | null;
}
import { cn } from '@/lib/ui/cn';

export interface CategoryRecord {
  id: string;
  name: string;
  /** Where the name links. Omitted for rows with no detail page yet. */
  href?: string | undefined;
  /**
   * An uploaded file's raw bytes. Present on file rows: the menu offers
   * Download (instead of Edit, which a file never had), and the name can link
   * to the PDF viewer while the file stays one click from the disk.
   */
  downloadHref?: string | undefined;
  /** A line under the name: a contact's tags. Matched by the filter too. */
  subtext?: string | null | undefined;
  /** Username, email, city — whatever the second column means here. */
  secondary?: string | null | undefined;
  /** Status, title, code. */
  type?: string | null | undefined;
  /** Phone, size, secret label. */
  extra?: string | null | undefined;
  flagged?: boolean | undefined;
  internalOnly?: boolean | undefined;
  hasTotp?: boolean | undefined;
  externalUrl?: string | null | undefined;
  updatedAt?: string | undefined;
  updatedBy?: string | null | undefined;
  folder?: { itemCount: number; itemNoun: string; href: string } | undefined;
  /** What removing this row actually does. Omitted where it cannot be removed. */
  removeKind?: RemoveKind | undefined;
  /** An entry's kind (asset_node.node_type), for Make a copy. Omitted for anything else. */
  nodeType?: string | undefined;
  /**
   * Shown because "Include archived" is on. Its actions become Restore and,
   * for whoever holds asset:delete, Delete permanently.
   */
  archived?: boolean | undefined;
  /** Who can see it. Omitted for rows with no visibility flag — contacts, sites. */
  permissions?: RowPermissions | undefined;
  /** A contact row: Edit opens the contact dialog rather than a page. */
  editContact?: { organizationId: string } | undefined;
  /** A location row: Edit opens the location dialog with these values. */
  editSite?: { organizationId: string; values: SiteValues } | undefined;
  /** Values for the category's extra columns (see CategoryGrid's extraColumns). */
  cells?: Record<string, string | null> | undefined;
  /**
   * Free-text tags (asset_node.tags, contact.tags, site.tags, document tags).
   * Given on any row, the list gets a Tags column; each tag narrows the list
   * to the rows carrying it (?tag=).
   */
  tags?: readonly string[] | undefined;
}

/** A column a category adds beyond the shared four: configurations' OS, IP, serial… */
export interface ExtraColumn {
  key: string;
  header: string;
  /** Hidden at narrow widths. */
  secondary?: boolean | undefined;
}

interface Row extends GridRow {
  record: CategoryRecord;
}

/** Which bulk target a row's kind is. Folders and diagrams have none. */
const BULK_OF: Partial<Record<RemoveKind, BulkTarget>> = {
  node: 'node',
  contact: 'contact',
  site: 'site',
  document: 'document',
  page: 'document',
  vault: 'vault',
};

/**
 * What the four flexible columns are called HERE.
 *
 * The grid's shape is fixed — name, two descriptors, a classification, then
 * timestamps — but what those slots mean is not. A document's second column is
 * its content type, a contact's is their email, a password's is the username.
 * Labelling all three "Username" was the first thing that looked wrong when this
 * was rendered against real rows.
 */
export interface ColumnLabels {
  secondary?: string;
  type?: string;
  extra?: string;
}

export function CategoryGrid({
  records,
  total,
  categoryLabel,
  canWrite,
  labels,
  actorRoleRank,
  columnScope,
  extraColumns = [],
  canDelete = false,
  canDeleteCredentials = false,
  emptyMessage,
  omitColumns,
  archivable = true,
  documents,
  locations,
}: {
  records: readonly CategoryRecord[];
  total: number;
  categoryLabel: string;
  canWrite: boolean;
  labels?: ColumnLabels;
  /** Caps the minimum-role select in the permissions dialog. */
  actorRoleRank: number;
  /** Namespaces the viewer's column choice. One per category. */
  columnScope: string;
  extraColumns?: readonly ExtraColumn[] | undefined;
  /** asset:delete — offers Delete permanently on archived rows, and Delete on a Documents selection. */
  canDelete?: boolean | undefined;
  /** secret:delete — offers Delete on a selection of passwords. */
  canDeleteCredentials?: boolean | undefined;
  /** For a list that is not a client's. */
  emptyMessage?: string | undefined;
  /** Columns a list has nothing for, left out rather than shown as dashes. */
  omitColumns?: readonly ('secondary' | 'type' | 'extra' | 'updatedBy')[] | undefined;
  /** False where the rows have no archive, so Include archived would do nothing. */
  archivable?: boolean | undefined;
  /** Documents only: turns on moving between folders. */
  documents?: DocumentsContext | undefined;
  /** A client's live locations: offers "Move to location…" on entries and contacts. */
  locations?: readonly { id: string; name: string }[] | undefined;
}) {
  const params = useSearchParams();
  const pathname = usePathname() ?? '';
  const query = params?.get('q') ?? '';
  const tag = params?.get('tag')?.toLowerCase() ?? '';
  const showTags = records.some((r) => r.tags !== undefined);

  /*
   * ONE DIALOG EACH, driven by which row asked for it, rather than a pair per
   * row. Eighty rows would otherwise mount a hundred and sixty dialogs — all
   * closed, all holding state — and the Radix portal for each is real work on
   * every render.
   */
  const { hidden, toggle, reset } = useHiddenColumns(columnScope);

  const [removing, setRemoving] = useState<{ record: CategoryRecord; mode: RemoveMode } | null>(null);
  const [permissioning, setPermissioning] = useState<CategoryRecord | null>(null);
  const [editingContact, setEditingContact] = useState<CategoryRecord | null>(null);
  const [editingSite, setEditingSite] = useState<CategoryRecord | null>(null);
  const [copying, setCopying] = useState<CategoryRecord | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [clearSignal, setClearSignal] = useState(0);

  // Moving documents (drag and drop, Cut and Paste, Move to…).
  const router = useRouter();
  const filterByTag = useCallback((next: string) => {
    const q = new URLSearchParams(params?.toString() ?? '');
    q.set('tag', next);
    router.replace(`${pathname}?${q.toString()}`, { scroll: false });
  }, [params, pathname, router]);
  const [, startTransition] = useTransition();
  const canMove = canWrite && documents !== undefined;
  const [moving, setMoving] = useState<MoveItem[] | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [pasting, setPasting] = useState(false);
  const { clip, cut, clear: clearClip } = useDocumentClipboard(documents?.organizationId ?? '');
  const asItem = useCallback(
    (r: CategoryRecord): MoveItem => ({ id: r.id, name: r.name, isFolder: r.removeKind === 'folder' }),
    [],
  );
  const clearSelection = useCallback(() => {
    setSelected([]);
    setClearSignal((n) => n + 1);
  }, []);

  // Checkboxes only where every row (folders aside) is one bulk kind: see the
  // header. A list mixing two would need two kinds of bulk action.
  const bulkTarget = useMemo<BulkTarget | null>(() => {
    const kinds = new Set(
      records.filter((r) => r.removeKind !== 'folder').map((r) => (r.removeKind ? BULK_OF[r.removeKind] : undefined)),
    );
    const [only] = kinds;
    // A Documents list may hold only folders, which are still movable.
    if (documents && kinds.size === 0) return 'document';
    return kinds.size === 1 && only ? only : null;
  }, [records, documents]);
  const selectable = canWrite && bulkTarget !== null;
  const chosen = useMemo(() => {
    const ids = new Set(selected);
    return records.filter((r) => ids.has(r.id));
  }, [records, selected]);
  const chosenFolders = chosen.some((r) => r.removeKind === 'folder');

  /** Send a move, then say what happened above the list. */
  const runMove = useCallback(async (items: MoveItem[], folderId: string | null) => {
    if (!documents) return false;
    setNotice(null);
    const refusal = await moveDocuments(items.map((i) => i.id), folderId);
    if (refusal) {
      setNotice({ tone: 'error', text: refusal });
      return false;
    }
    setNotice({ tone: 'ok', text: `Moved ${describeItems(items)} to ${folderName(documents.folders, folderId)}.` });
    clearSelection();
    startTransition(() => router.refresh());
    return true;
  }, [documents, clearSelection, router]);

  const cutSelection = useCallback(() => {
    if (!documents || chosen.length === 0) return;
    cut(chosen.map(asItem), documents.currentFolderId);
    clearSelection();
    setNotice(null);
  }, [documents, chosen, cut, asItem, clearSelection]);

  const paste = useCallback(async () => {
    if (!documents || !clip || clip.fromFolderId === documents.currentFolderId) return;
    setPasting(true);
    try {
      if (await runMove(clip.items, documents.currentFolderId)) clearClip();
    } finally {
      setPasting(false);
    }
  }, [documents, clip, runMove, clearClip]);

  // Ctrl+X / Ctrl+V (Cmd on a Mac), as in a file manager. Never while typing.
  useEffect(() => {
    if (!canMove) return;
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      const el = event.target as HTMLElement | null;
      // A ticked checkbox keeps focus, so a checkbox is not "typing"; a text box is.
      const typing = el && (el.isContentEditable || ['TEXTAREA', 'SELECT'].includes(el.tagName)
        || (el.tagName === 'INPUT' && !['checkbox', 'radio'].includes((el as HTMLInputElement).type)));
      if (typing) return;
      if (window.getSelection()?.toString()) return;
      const key = event.key.toLowerCase();
      if (key === 'x' && chosen.length > 0) {
        event.preventDefault();
        cutSelection();
      } else if (key === 'v' && clip) {
        event.preventDefault();
        void paste();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [canMove, chosen.length, clip, cutSelection, paste]);
  // Make copies: entries of a copyable kind, contacts, locations, and written
  // documents (an uploaded file's stored bytes are not duplicated).
  const copyable =
    bulkTarget === 'node' ? chosen.every((r) => isCopyable(r.nodeType))
      : bulkTarget === 'document' ? chosen.every((r) => r.removeKind === 'page')
        : bulkTarget === 'contact' || bulkTarget === 'site';
  // Delete: who may, as one row at a time. Of the entries, only passwords.
  const deletable =
    bulkTarget === 'node' ? canDeleteCredentials && chosen.every((r) => r.nodeType === 'credential')
      : bulkTarget === 'document' ? canDelete
        : bulkTarget !== null && bulkTarget !== 'client';

  /*
   * A row's actions. A folder's is Delete, only ever of an empty folder; an
   * archived row's are Restore and, for asset:delete, Delete permanently —
   * archive first, then delete, which is the rule the database enforces too.
   */
  const actionsFor = useCallback((record: CategoryRecord) => {
    const kind = record.removeKind;
    const moveTo = canMove && (kind === 'folder' || kind === 'document' || kind === 'page')
      ? [{ label: 'Move to…', icon: FolderInput, onClick: () => setMoving([asItem(record)]) }]
      : [];
    if (record.folder) {
      return canWrite && kind
        ? [...moveTo, { label: 'Delete', icon: Trash2, tone: 'danger' as const,
             onClick: () => setRemoving({ record, mode: 'remove' }) }]
        : [];
    }
    if (record.archived) {
      return [
        ...moveTo,
        ...(canWrite && kind && supportsMode(kind, 'restore')
          ? [{ label: 'Restore', icon: ArchiveRestore, onClick: () => setRemoving({ record, mode: 'restore' }) }]
          : []),
        // A contact's, a location's and a diagram's removal is asset:write, as
        // their creation is; files and written documents are asset:delete.
        ...(canWrite && (canDelete || kind === 'contact' || kind === 'site' || kind === 'diagram') && kind && supportsMode(kind, 'delete')
          ? [{ label: 'Delete permanently', icon: Trash2, tone: 'danger' as const,
               onClick: () => setRemoving({ record, mode: 'delete' }) }]
          : []),
      ];
    }
    return [
      // A row whose edit is a dialog links its name to its page instead.
      ...(record.downloadHref
        ? [{ label: 'Download', icon: Download, href: record.downloadHref, download: record.name }]
        : []),
      ...(canWrite && record.href && !record.downloadHref && !record.editContact && !record.editSite
        ? [{ label: 'Edit', icon: Pencil, href: record.href }]
        : []),
      // A contact has no page of its own; its edit is a dialog (0790).
      ...(canWrite && record.editContact
        ? [{ label: 'Edit', icon: Pencil, onClick: () => setEditingContact(record) }]
        : []),
      ...(canWrite && record.editSite
        ? [{ label: 'Edit', icon: Pencil, onClick: () => setEditingSite(record) }]
        : []),
      ...moveTo,
      ...(canWrite && isCopyable(record.nodeType)
        ? [{ label: 'Make a copy', icon: CopyPlus, onClick: () => setCopying(record) }]
        : []),
      // Only where there is a flag to edit: a contact has no visibility
      // of its own, so offering the control would be offering nothing.
      ...(canWrite && record.permissions
        ? [{ label: 'Permissions', icon: Lock, onClick: () => setPermissioning(record) }]
        : []),
      ...(canWrite && kind
        ? [{
            label: kind === 'vault' ? 'Delete' : 'Remove', icon: Trash2, tone: 'danger' as const,
            onClick: () => setRemoving({ record, mode: 'remove' }),
          }]
        : []),
    ];
  }, [canWrite, canDelete, canMove, asItem]);

  const rows = useMemo<Row[]>(
    () =>
      // ?tag= is exact: "vpn" never matches "vpn-legacy", where the text box would.
      (tag && showTags ? records.filter((r) => r.tags?.includes(tag)) : records).map((record) => ({
        id: record.id,
        record,
        ...(record.flagged ? { flagged: true } : {}),
        ...(record.folder
          // Ticked only where it can be moved: a folder has no other bulk action.
          ? { folder: { label: record.name, ...record.folder }, ...(canMove ? {} : { unselectable: true }) }
          : {}),
        // Lowercased once here rather than per keystroke in the table.
        search: [record.name, record.subtext, record.secondary, record.type, record.extra,
                 ...Object.values(record.cells ?? {}), ...(record.tags ?? [])]
          .filter(Boolean)
          .join(' ')
          .toLowerCase(),
        actions: actionsFor(record),
      })),
    [records, actionsFor, canMove, tag, showTags],
  );

  const drag = useMemo(() => {
    if (!canMove || !documents) return undefined;
    const byId = new Map(records.map((r) => [r.id, r]));
    const items = (ids: readonly string[]) =>
      ids.map((id) => byId.get(id)).filter((r): r is CategoryRecord => !!r).map(asItem);
    const parentId = documents.folders.find((f) => f.id === documents.currentFolderId)?.parentId ?? null;
    return {
      canDrag: (row: Row) => ['folder', 'document', 'page'].includes(row.record.removeKind ?? ''),
      canDropInto: (ids: readonly string[], folderId: string | null) =>
        folderId === null || !blockedDestinations(documents.folders, items(ids)).has(folderId),
      onDrop: (ids: string[], folderId: string | null) => void runMove(items(ids), folderId),
      up: documents.currentFolderId
        ? { label: `Up to ${folderName(documents.folders, parentId)}`, href: documents.upHref ?? '#', folderId: parentId }
        : null,
    };
  }, [canMove, documents, records, asItem, runMove]);

  const columns = useMemo<Column<Row>[]>(
    () => ([
      {
        key: 'name',
        header: 'Name',
        sortBy: (r) => r.record.name.toLowerCase(),
        cell: (r) => (
          <span className="flex items-center gap-1.5">
            <span className="min-w-0">
              {r.record.href ? (
                <Link href={r.record.href} className="font-medium text-ink hover:underline">
                  {r.record.name}
                </Link>
              ) : (
                <span className="font-medium text-ink">{r.record.name}</span>
              )}
              {r.record.subtext && (
                <span className="block text-xs text-ink-faint">{r.record.subtext}</span>
              )}
            </span>
            {r.record.archived && <Badge tone="neutral">Archived</Badge>}
            {r.record.internalOnly && (
              <span title="Internal only — not visible to the client">
                <EyeOff className="size-3.5 text-ink-faint" aria-label="Internal only" />
              </span>
            )}
            {r.record.hasTotp && (
              <Link
                href={r.record.href ?? '#'}
                title="This credential has a one-time code"
                className="flex items-center gap-0.5 rounded bg-brand-tint px-1 py-0.5 text-[10px] font-medium text-brand"
              >
                <KeyRound className="size-3" aria-hidden />
                OTP
              </Link>
            )}
            {r.record.externalUrl && (
              <a
                href={r.record.externalUrl}
                target="_blank"
                rel="noreferrer noopener"
                title="Open in a new tab"
                className="flex size-6 items-center justify-center rounded text-ink-faint hover:bg-surface-sunken hover:text-ink"
              >
                <ExternalLink className="size-3.5" aria-hidden />
              </a>
            )}
          </span>
        ),
      },
      {
        key: 'secondary',
        header: labels?.secondary ?? 'Username',
        sortBy: (r) => r.record.secondary?.toLowerCase() ?? null,
        cell: (r) => <span className="text-ink-muted">{r.record.secondary || '—'}</span>,
      },
      {
        key: 'type',
        header: labels?.type ?? 'Type',
        sortBy: (r) => r.record.type?.toLowerCase() ?? null,
        cell: (r) =>
          r.record.type ? <Badge tone="neutral">{r.record.type}</Badge> : <span className="text-ink-faint">—</span>,
      },
      {
        key: 'extra',
        header: labels?.extra ?? 'Category',
        secondary: true,
        sortBy: (r) => r.record.extra?.toLowerCase() ?? null,
        cell: (r) => <span className="text-ink-muted">{r.record.extra || '—'}</span>,
      },
      ...extraColumns.map<Column<Row>>((c) => ({
        key: c.key,
        header: c.header,
        secondary: c.secondary,
        sortBy: (r) => r.record.cells?.[c.key]?.toLowerCase() ?? null,
        cell: (r) => <span className="text-ink-muted">{r.record.cells?.[c.key] || '—'}</span>,
      })),
      ...(showTags
        ? [{
            key: 'tags',
            header: 'Tags',
            sortBy: (r: Row) => r.record.tags?.join(' ') || null,
            cell: (r: Row) =>
              r.record.tags && r.record.tags.length > 0 ? (
                <span className="flex flex-wrap gap-1">
                  {r.record.tags.map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => filterByTag(t)}
                      title={`Show only entries tagged ${t}`}
                      className="rounded"
                    >
                      <Badge tone="neutral" className="whitespace-nowrap hover:brightness-95">{t}</Badge>
                    </button>
                  ))}
                </span>
              ) : (
                <span className="text-ink-faint">—</span>
              ),
          } satisfies Column<Row>]
        : []),
      {
        key: 'updated',
        header: 'Updated',
        secondary: true,
        sortBy: (r) => r.record.updatedAt ?? null,
        cell: (r) => (
          <span className="whitespace-nowrap text-ink-faint">
            {r.record.updatedAt ? formatDate(new Date(r.record.updatedAt)) : '—'}
          </span>
        ),
      },
      {
        key: 'updatedBy',
        header: 'Updated by',
        secondary: true,
        sortBy: (r) => r.record.updatedBy?.toLowerCase() ?? null,
        cell: (r) => <span className="text-ink-faint">{r.record.updatedBy || '—'}</span>,
      },
    ] as Column<Row>[]).filter((c) => !(omitColumns as readonly string[] | undefined)?.includes(c.key)),
    [labels, extraColumns, omitColumns, showTags, filterByTag],
  );

  // The same matcher DataTable filters with, so the count agrees with the rows.
  const shown = useMemo(() => {
    if (!query.trim()) return rows.length;
    return rows.filter((r) => matchesBrowse({ search: r.search ?? '' }, { text: query })).length;
  }, [rows, query]);

  /* The identity column is not hideable — see ColumnMenu. */
  const choices: ColumnChoice[] = columns.map((c, i) => ({
    key: c.key,
    header: c.header,
    hideable: i > 0,
  }));

  return (
    <>
      <FilterToolbar
        shown={shown}
        total={total}
        showArchivedToggle={archivable}
        columnMenu={
          <ColumnMenu columns={choices} hidden={hidden} onToggle={toggle} onReset={reset} />
        }
      />
      {canMove && documents && clip && (
        <ClipboardBanner
          clip={clip}
          folders={documents.folders}
          currentFolderId={documents.currentFolderId}
          busy={pasting}
          onPaste={() => void paste()}
          onCancel={clearClip}
        />
      )}
      {notice && (
        <div
          role={notice.tone === 'error' ? 'alert' : 'status'}
          className={cn(
            'mx-6 mb-3 flex items-start gap-2 rounded-md border px-3 py-2 text-sm',
            notice.tone === 'error' ? 'border-danger/30 bg-danger/5 text-danger' : 'border-ok/30 bg-ok/5 text-ok',
          )}
        >
          {notice.tone === 'ok' && <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden />}
          <span className="flex-1">{notice.text}</span>
          <button type="button" onClick={() => setNotice(null)} className="rounded p-0.5 hover:bg-surface-sunken">
            <X className="size-3.5" aria-hidden />
            <span className="sr-only">Dismiss</span>
          </button>
        </div>
      )}
      {canMove && !clip && !notice && records.length > 0 && (
        <p className="mx-6 mb-2 text-xs text-ink-faint">
          Drag a file or folder onto a folder to move it, or tick some and use Move to… or Cut.
        </p>
      )}
      <DataTable
        rows={rows}
        drag={drag}
        columns={columns}
        hiddenColumns={hidden}
        query={query}
        selectable={selectable}
        onSelectionChange={setSelected}
        clearSelectionSignal={clearSignal}
        emptyMessage={emptyMessage ?? `No ${categoryLabel.toLowerCase()} recorded for this client yet.`}
      />

      {selectable && chosen.length > 0 && (
        <BulkBar
          target={bulkTarget ?? 'node'}
          ids={chosen.map((r) => r.id)}
          // Restore when everything ticked is archived; Archive otherwise.
          archived={chosen.every((r) => r.archived)}
          copyable={copyable}
          deletable={deletable}
          move={canMove ? { onMoveTo: () => setMoving(chosen.map(asItem)), onCut: cutSelection } : undefined}
          moveOnly={chosenFolders}
          locations={locations}
          // Clears both halves: this copy, which hides the bar, and the
          // table's own set, which owns the checkboxes.
          onClear={() => {
            setSelected([]);
            setClearSignal((n) => n + 1);
          }}
        />
      )}

      {documents && moving && (
        <MoveDocumentsDialog
          items={moving}
          folders={documents.folders}
          currentFolderId={documents.currentFolderId}
          open
          onOpenChange={(next) => { if (!next) setMoving(null); }}
          onMoved={(text) => {
            setNotice({ tone: 'ok', text });
            clearSelection();
            startTransition(() => router.refresh());
          }}
        />
      )}

      {copying?.nodeType && (
        <CopyEntryDialog
          key={copying.id}
          nodeId={copying.id}
          name={copying.name}
          nodeType={copying.nodeType}
          open
          onOpenChange={(next) => { if (!next) setCopying(null); }}
        />
      )}

      {removing?.record.removeKind && (
        <RowRemoveDialog
          rowId={removing.record.id}
          rowLabel={removing.record.name}
          kind={removing.record.removeKind}
          mode={removing.mode}
          blockedReason={
            removing.record.folder && removing.record.folder.itemCount > 0
              ? `It still holds ${removing.record.folder.itemCount} item${removing.record.folder.itemCount === 1 ? '' : 's'}, counting archived ones. Move or delete them first.`
              : undefined
          }
          open
          onOpenChange={(next) => { if (!next) setRemoving(null); }}
        />
      )}

      {editingContact?.editContact && (
        <ContactForm
          organizationId={editingContact.editContact.organizationId}
          contactId={editingContact.id}
          open
          onOpenChange={(next) => { if (!next) setEditingContact(null); }}
        />
      )}

      {editingSite?.editSite && (
        <SiteForm
          key={editingSite.id}
          organizationId={editingSite.editSite.organizationId}
          site={{ id: editingSite.id, values: editingSite.editSite.values }}
          open
          onOpenChange={(next) => { if (!next) setEditingSite(null); }}
        />
      )}

      {permissioning?.permissions && (
        <RowPermissionsDialog
          rowId={permissioning.id}
          rowLabel={permissioning.name}
          kind={permissioning.removeKind === 'document' ? 'document' : 'node'}
          permissions={permissioning.permissions}
          actorRoleRank={actorRoleRank}
          open
          onOpenChange={(next) => { if (!next) setPermissioning(null); }}
        />
      )}
    </>
  );
}
