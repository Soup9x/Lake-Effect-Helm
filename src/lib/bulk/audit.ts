/**
 * The one audit entry a bulk action writes, with the client it was about.
 *
 * ONE ENTRY FOR THE WHOLE SELECTION, still: "somebody tagged 40 entries" is the
 * fact worth reading back. When every row belonged to one client the entry
 * names it, so it shows on that client's Activity; a selection across several
 * names none and says how many.
 */
import type { HelmTx } from '../db/client';
import { auditEntity, type BulkTarget } from './service';

/** The clients a selection belongs to. Ask before a delete, while the rows exist. */
export async function clientsOf(tx: HelmTx, target: BulkTarget, ids: readonly string[]): Promise<string[]> {
  const selection = [...new Set(ids)];
  if (target === 'client') return selection;
  const list = tx`${selection}::uuid[]`;
  const rows = await (() => {
    switch (target) {
      case 'contact':
        return tx<{ id: string }[]>`SELECT DISTINCT organization_id AS id FROM contact WHERE id = ANY(${list})`;
      case 'site':
        return tx<{ id: string }[]>`SELECT DISTINCT organization_id AS id FROM site WHERE id = ANY(${list})`;
      case 'document':
        // Files, written documents and folders share a list and a selection.
        return tx<{ id: string }[]>`
          SELECT organization_id AS id FROM attachment WHERE id = ANY(${list})
          UNION SELECT organization_id FROM document_page WHERE id = ANY(${list})
          UNION SELECT organization_id FROM document_folder WHERE id = ANY(${list})
        `;
      default:
        return tx<{ id: string }[]>`SELECT DISTINCT organization_id AS id FROM asset_node WHERE id = ANY(${list})`;
    }
  })();
  return rows.map((r) => r.id);
}

export async function auditBulk(
  tx: HelmTx,
  event: {
    action: `bulk.${string}`;
    target: BulkTarget;
    clients: readonly string[];
    metadata: Record<string, unknown>;
    outcome?: 'success' | 'error';
    reason?: string | null;
  },
): Promise<void> {
  const only = event.clients.length === 1 ? event.clients[0]! : null;
  await tx`
    SELECT helm.audit(
      ${event.action}, ${auditEntity(event.target)}, NULL::uuid,
      ${event.outcome ?? 'success'}::audit_outcome,
      ${only}::uuid, NULL::uuid, ${event.reason ?? null}::text,
      ${tx.json({ ...event.metadata, clients: event.clients.length } as never)}::jsonb
    )
  `;
}
