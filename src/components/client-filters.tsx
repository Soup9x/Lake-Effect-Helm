'use client';

/**
 * Type and Status as two dropdowns inside the table's toolbar, plus the way in
 * to (and out of) the archive.
 *
 * WHY DROPDOWNS, NOT CHIPS. The page used to show every type and every status
 * as its own pill — eleven buttons above the table, most of them never
 * pressed. A dropdown says the same thing ("Type: All types") in one control,
 * and the current choice reads as a sentence instead of as one highlighted pill
 * among many.
 *
 * STILL URL STATE. `?type=vendor&status=active` is the same link it always
 * was, so pasted links keep working; the server page reads the URL and filters
 * in SQL exactly as before. Changing a dropdown replaces the history entry
 * rather than pushing, like the text filter beside it.
 */
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Archive, X } from 'lucide-react';
import { RELATIONSHIP_KEYS, RELATIONSHIPS } from '@/lib/ui/organization-relationship';

const SELECT_CLASS =
  'h-9 rounded-md border border-canvas-border bg-surface-raised pl-2.5 pr-7 text-sm text-ink';

export function ClientFilters({
  archived,
  archivedCount,
}: {
  archived: boolean;
  archivedCount: number;
}) {
  const router = useRouter();
  const pathname = usePathname() ?? '/organizations';
  const params = useSearchParams();
  const type = params?.get('type') ?? '';
  const status = params?.get('status') ?? '';

  function set(key: 'type' | 'status', value: string) {
    const next = new URLSearchParams(params?.toString() ?? '');
    if (value) next.set(key, value);
    else next.delete(key);
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }

  const filtered = Boolean(type || status);

  return (
    <div className="flex flex-wrap items-center gap-2">
      {!archived && (
        <>
          <select
            aria-label="Type"
            value={type}
            onChange={(e) => set('type', e.target.value)}
            className={SELECT_CLASS}
          >
            <option value="">All types</option>
            {RELATIONSHIP_KEYS.map((key) => (
              <option key={key} value={key}>
                {RELATIONSHIPS[key].label}
              </option>
            ))}
          </select>
          <select
            aria-label="Status"
            value={status}
            onChange={(e) => set('status', e.target.value)}
            className={SELECT_CLASS}
          >
            <option value="">Any status</option>
            <option value="active">Active</option>
            <option value="inactive">Inactive</option>
          </select>
          {filtered && (
            <button
              type="button"
              onClick={() => {
                const next = new URLSearchParams(params?.toString() ?? '');
                next.delete('type');
                next.delete('status');
                const qs = next.toString();
                router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
              }}
              className="flex h-9 items-center gap-1 rounded-md px-2 text-sm text-ink-muted hover:text-ink"
            >
              <X className="size-4" aria-hidden />
              Clear
            </button>
          )}
        </>
      )}

      {/* Only offered when there is an archive to open, or while inside it.
          A link to an empty page is a promise of something that is not there. */}
      {(archivedCount > 0 || archived) && (
        <Link
          href={archived ? '/organizations' : '/organizations?archived=1'}
          aria-pressed={archived}
          className={
            archived
              ? 'flex h-9 items-center gap-1.5 rounded-md border border-brand bg-brand-tint px-3 text-sm font-medium text-brand-strong'
              : 'flex h-9 items-center gap-1.5 rounded-md border border-canvas-border px-3 text-sm text-ink-muted hover:border-brand hover:text-brand'
          }
        >
          <Archive className="size-4" aria-hidden />
          {archived ? 'Back to clients' : 'Archived'}
          {!archived && <span className="tabular-nums text-ink-faint">{archivedCount}</span>}
        </Link>
      )}
    </div>
  );
}
