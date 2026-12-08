'use client';

/**
 * Archive a client, restore it, or delete it, from the client's own page.
 *
 * Deleting a client has always needed two steps, by design (0500): archive
 * it, then delete it from the archive. Both lived only on the Clients list —
 * archive behind a row checkbox and the bulk bar, delete in a column that only
 * the Archived view shows — and nobody looking at a client could find either.
 * This puts the same two steps where people look, with the same rails:
 *
 *   - Archive asks for the client's name to be typed. It is undoable, but it
 *     takes the client out of every list and search, which is a lot to do by
 *     a misclick.
 *   - Delete is the existing DeletePermanently dialog, shown only once the
 *     client is archived and only to whoever holds organization:delete
 *     (Super Administrator). helm.delete_organization() refuses everyone else,
 *     and any live client, whatever this component shows.
 */
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Archive, ArchiveRestore, Loader2 } from 'lucide-react';
import { Button } from './ui/button';
import { FieldHint, Input, Label } from './ui/field';
import { Modal } from './ui/modal';
import { DeletePermanently, type DeleteCounts } from './delete-permanently';
import { apiFetch } from '@/lib/ui/api';

export function ClientArchiveButton({
  organizationId,
  name,
}: {
  organizationId: string;
  name: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirmed = typed.trim() === name.trim();

  async function archive(event: React.FormEvent) {
    event.preventDefault();
    if (!confirmed) return;
    setBusy(true);
    setError(null);
    try {
      const result = await apiFetch('/api/bulk/archive', {
        json: { target: 'client', ids: [organizationId], archived: true },
      });
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setOpen(false);
      setTyped('');
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant="ghost" size="sm" className="gap-1.5" onClick={() => setOpen(true)}>
        <Archive />
        Archive client
      </Button>
      <Modal
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) {
            setTyped('');
            setError(null);
          }
        }}
        title={`Archive ${name}?`}
        icon={Archive}
        description="You can restore it at any time."
      >
        <form onSubmit={archive} className="space-y-3">
          <p className="text-sm text-ink-muted">
            The client leaves the Clients list, search and the dashboard. Nothing under it is
            changed or removed. Once it is archived, a Super Administrator can delete it
            permanently from this page.
          </p>
          <div>
            <Label htmlFor="archive-client-confirm">Type the client&rsquo;s name to confirm</Label>
            <Input
              id="archive-client-confirm"
              value={typed}
              autoFocus
              autoComplete="off"
              onChange={(e) => setTyped(e.target.value)}
              placeholder={name}
            />
            <FieldHint>{name}</FieldHint>
          </div>
          {error && <p role="alert" className="text-sm text-danger">{error}</p>}
          <div className="flex justify-end gap-2 border-t border-border pt-3">
            <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm" disabled={busy || !confirmed}>
              {busy && <Loader2 className="animate-spin" />}
              Archive client
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}

/** The banner an archived client's page opens with: Restore, and Delete for who may. */
export function ArchivedClientBanner({
  organizationId,
  name,
  canRestore,
  canDelete,
  counts,
}: {
  organizationId: string;
  name: string;
  canRestore: boolean;
  canDelete: boolean;
  counts: DeleteCounts;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function restore() {
    setBusy(true);
    setError(null);
    try {
      const result = await apiFetch('/api/bulk/archive', {
        json: { target: 'client', ids: [organizationId], archived: false },
      });
      if (!result.ok) {
        setError(result.message);
        return;
      }
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mb-4 rounded-md border border-sev-warning/30 bg-sev-warning/5 px-4 py-3 text-sm text-ink">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p>
          <span className="font-medium">This client is archived.</span>{' '}
          <span className="text-ink-muted">
            It is hidden from the Clients list and search. Everything under it is kept.
          </span>
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {canRestore && (
            <Button variant="secondary" size="sm" className="gap-1.5" disabled={busy} onClick={() => void restore()}>
              {busy ? <Loader2 className="animate-spin" /> : <ArchiveRestore />}
              Restore client
            </Button>
          )}
          {canDelete && (
            <DeletePermanently
              endpoint={`/api/organizations/${organizationId}`}
              name={name}
              kind="client"
              counts={counts}
              redirectTo="/organizations?archived=1"
            />
          )}
        </div>
      </div>
      {error && <p role="alert" className="mt-2 text-danger">{error}</p>}
    </div>
  );
}
