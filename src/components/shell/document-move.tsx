'use client';

/**
 * Moving things around a client's Documents: the Move to… dialog, the Cut and
 * Paste clipboard, and the one request all of them (and drag and drop) send.
 *
 * ONE REQUEST FOR EVERY WAY OF MOVING. Dragging a row onto a folder, Cut then
 * Paste here, and Move to… all end in POST /api/bulk/move with the ids and the
 * destination. The rules — same client only, not inside itself, a name free in
 * the destination, internal-only inherited — are the database's, so none of the
 * three can disagree about what is allowed.
 *
 * THE CLIPBOARD IS A CUT, NOT A COPY. Nothing moves until Paste, and Paste moves
 * rather than duplicates: an uploaded file's stored bytes are shared by key, so
 * a copy of one would be two rows pointing at one file (Make copies covers
 * written documents). It lives in sessionStorage, so it survives opening
 * another folder — which is the whole point — and is gone with the tab.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ClipboardPaste, Folder, FolderInput, FolderOpen, Loader2, Scissors, X } from 'lucide-react';
import { Button } from '../ui/button';
import { Modal } from '../ui/modal';
import { cn } from '@/lib/ui/cn';
import { apiFetch } from '@/lib/ui/api';
import { buildTree, subtreeIds, type FolderRow, type FolderTreeNode } from '@/lib/ui/documents';

export interface MoveItem {
  id: string;
  name: string;
  /** A folder, whose own subtree is not a destination. */
  isFolder: boolean;
}

/** The one request. Resolves to an error sentence, or null when it moved. */
export async function moveDocuments(ids: string[], folderId: string | null): Promise<string | null> {
  const result = await apiFetch<{ affected: number }>('/api/bulk/move', { json: { ids, folderId } });
  if (result.ok) return null;
  return result.code === 'network' ? `${result.message} Nothing was moved.` : result.message;
}

/** "3 items", "Budget.xlsx". */
export function describeItems(items: readonly { name: string }[]): string {
  return items.length === 1 ? `“${items[0]?.name}”` : `${items.length} items`;
}

export function folderName(folders: readonly FolderRow[], id: string | null): string {
  return id === null ? 'Documents' : (folders.find((f) => f.id === id)?.name ?? 'that folder');
}

/** Folders that cannot receive these items: each moving folder and everything below it. */
export function blockedDestinations(folders: readonly FolderRow[], items: readonly MoveItem[]): Set<string> {
  const blocked = new Set<string>();
  for (const item of items) {
    if (item.isFolder) for (const id of subtreeIds(folders, item.id)) blocked.add(id);
  }
  return blocked;
}

// ---------------------------------------------------------------------------
// Move to…
// ---------------------------------------------------------------------------

export function MoveDocumentsDialog({
  items,
  folders,
  currentFolderId,
  open,
  onOpenChange,
  onMoved,
}: {
  items: readonly MoveItem[];
  folders: readonly FolderRow[];
  /** Where the items are now, marked in the list. */
  currentFolderId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onMoved: (message: string) => void;
}) {
  const [target, setTarget] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const tree = useMemo(() => flatten(buildTree(folders)), [folders]);
  const blocked = useMemo(() => blockedDestinations(folders, items), [folders, items]);

  async function submit() {
    if (target === undefined) return;
    setBusy(true);
    setError(null);
    try {
      const refusal = await moveDocuments(items.map((i) => i.id), target);
      if (refusal) {
        setError(refusal);
        return;
      }
      onMoved(`Moved ${describeItems(items)} to ${folderName(folders, target)}.`);
      setTarget(undefined);
      onOpenChange(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) { setTarget(undefined); setError(null); }
        onOpenChange(next);
      }}
      title={`Move ${describeItems(items)}`}
      icon={FolderInput}
      description="Pick the folder to move into. A folder cannot go inside itself, so its own subfolders are greyed out."
    >
      <div className="space-y-3">
        <fieldset aria-label="Destination folder" className="max-h-80 overflow-y-auto rounded-md border border-border p-1">
          <Destination
            label="Documents (top level)"
            depth={0}
            top
            here={currentFolderId === null}
            selected={target === null}
            onSelect={() => setTarget(null)}
          />
          {tree.map((node) => (
            <Destination
              key={node.id}
              label={node.name}
              depth={node.depth + 1}
              here={currentFolderId === node.id}
              disabled={blocked.has(node.id)}
              selected={target === node.id}
              onSelect={() => setTarget(node.id)}
            />
          ))}
        </fieldset>
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button size="sm" disabled={busy || target === undefined} onClick={() => void submit()}>
            {busy ? <Loader2 className="animate-spin" aria-hidden /> : <FolderInput aria-hidden />}
            {target === undefined ? 'Move' : `Move to ${folderName(folders, target)}`}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function flatten(nodes: FolderTreeNode[]): FolderTreeNode[] {
  return nodes.flatMap((n) => [n, ...flatten(n.children)]);
}

function Destination({
  label, depth, top, here, disabled, selected, onSelect,
}: {
  label: string; depth: number; top?: boolean; here: boolean; disabled?: boolean; selected: boolean;
  onSelect: () => void;
}) {
  return (
    <label
      style={{ paddingLeft: `${depth * 1 + 0.5}rem` }}
      className={cn(
        'flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-sm',
        selected ? 'bg-brand-tint font-medium text-brand' : 'text-ink hover:bg-surface-sunken',
        disabled && 'cursor-not-allowed opacity-40 hover:bg-transparent',
      )}
    >
      <input
        type="radio"
        name="move-destination"
        className="sr-only"
        checked={selected}
        disabled={disabled}
        onChange={onSelect}
      />
      {top ? <FolderOpen className="size-4 shrink-0" aria-hidden /> : <Folder className="size-4 shrink-0" aria-hidden />}
      <span className="truncate">{label}</span>
      {here && <span className="ml-auto shrink-0 text-xs text-ink-faint">Here now</span>}
    </label>
  );
}

// ---------------------------------------------------------------------------
// Cut and Paste
// ---------------------------------------------------------------------------

export interface DocumentClipboard {
  organizationId: string;
  items: MoveItem[];
  /** The folder they were cut from, for the banner and to skip a no-op paste. */
  fromFolderId: string | null;
}

const KEY = 'helm.documents.clipboard';
const EVENT = 'helm:documents-clipboard';

function read(): DocumentClipboard | null {
  try {
    const raw = window.sessionStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as DocumentClipboard) : null;
  } catch {
    return null;
  }
}

/** This client's clipboard, kept in step across every component that reads it. */
export function useDocumentClipboard(organizationId: string) {
  const [clip, setClip] = useState<DocumentClipboard | null>(null);

  useEffect(() => {
    const sync = () => {
      const next = read();
      setClip(next && next.organizationId === organizationId ? next : null);
    };
    sync();
    window.addEventListener(EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, [organizationId]);

  const cut = useCallback((items: MoveItem[], fromFolderId: string | null) => {
    window.sessionStorage.setItem(KEY, JSON.stringify({ organizationId, items, fromFolderId }));
    window.dispatchEvent(new Event(EVENT));
  }, [organizationId]);

  const clear = useCallback(() => {
    window.sessionStorage.removeItem(KEY);
    window.dispatchEvent(new Event(EVENT));
  }, []);

  return { clip, cut, clear };
}

/**
 * "3 items cut from Network. Paste here." Shown on every folder of the client
 * while something is cut, so the person can open the destination and paste.
 */
export function ClipboardBanner({
  clip,
  folders,
  currentFolderId,
  onPaste,
  onCancel,
  busy,
}: {
  clip: DocumentClipboard;
  folders: readonly FolderRow[];
  currentFolderId: string | null;
  onPaste: () => void;
  onCancel: () => void;
  busy: boolean;
}) {
  const sameFolder = clip.fromFolderId === currentFolderId;
  const intoItself = blockedDestinations(folders, clip.items).has(currentFolderId ?? '');
  return (
    <div className="mx-6 mb-3 flex flex-wrap items-center gap-2 rounded-md border border-brand/30 bg-brand-tint px-3 py-2 text-sm text-ink">
      <Scissors className="size-4 shrink-0 text-brand" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="font-medium">{describeItems(clip.items)}</span> cut from {folderName(folders, clip.fromFolderId)}.{' '}
        <span className="text-ink-muted">
          {sameFolder
            ? 'Open the folder you want them in, then paste.'
            : intoItself
              ? 'A folder cannot be pasted inside itself. Open another folder.'
              : `Paste to move ${clip.items.length === 1 ? 'it' : 'them'} into ${folderName(folders, currentFolderId)}.`}
        </span>
      </span>
      <Button size="sm" disabled={busy || sameFolder || intoItself} onClick={onPaste} title="Paste here (Ctrl+V)">
        {busy ? <Loader2 className="animate-spin" aria-hidden /> : <ClipboardPaste className="size-4" aria-hidden />}
        Paste here
      </Button>
      <button
        type="button"
        onClick={onCancel}
        className="rounded p-1 text-ink-faint hover:bg-surface-sunken hover:text-ink"
        title="Cancel the cut"
      >
        <X className="size-4" aria-hidden />
        <span className="sr-only">Cancel the cut</span>
      </button>
    </div>
  );
}
