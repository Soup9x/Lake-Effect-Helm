/**
 * What an audit entry says beyond its action name.
 *
 * An entry's `metadata` has always held the useful half: that a password was
 * filled by the extension rather than looked at, which file was opened, which
 * integration synced. The Audit page showed none of it, so different things
 * read the same. This is presentation only, from what is already stored, so it
 * explains old entries as well as new ones.
 */

export interface AuditEventFacts {
  action: string;
  outcome: string;
  metadata: Record<string, unknown> | null;
  /** The connection an integration entry is about, when it still exists. */
  connectionName?: string | null;
}

const PURPOSES: Record<string, string> = {
  view: 'shown on screen',
  // The same purpose covers the copy button and duplicating an entry.
  copy: 'copied or duplicated',
  autofill: 'filled by the browser extension',
  totp: 'one-time code',
  export: 'for an export',
  integration: 'used by Helm to connect',
  rotation: 'encryption key rotation',
};

const ENTITY_FIELDS = ['person', 'filename', 'title', 'label', 's1_site_name', 'ninja_org_name', 'action1_org_name', 'nb_tenant_name', 'nb_site_name'] as const;

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
const count = (value: unknown): number => (typeof value === 'number' ? value : 0);

/** 'partial' for a sync that brought in only some of its records; it is stored as a success. */
export function shownOutcome(event: Pick<AuditEventFacts, 'action' | 'outcome'> & { metadata: Record<string, unknown> | null }): string {
  return event.action === 'integration.sync_finished' && event.metadata?.status === 'partial'
    ? 'partial'
    : event.outcome;
}

export function outcomeTone(outcome: string): 'warning' | 'danger' | 'ok' {
  return outcome === 'denied' || outcome === 'partial' ? 'warning' : outcome === 'error' ? 'danger' : 'ok';
}

/** One short line under the action, or null when there is nothing to add. */
export function auditDetail({ action, metadata, connectionName }: AuditEventFacts): string | null {
  const m = metadata ?? {};
  const parts: (string | null)[] = [];

  if (action.startsWith('integration.')) parts.push(text(connectionName) ?? text(m.provider));
  parts.push(...ENTITY_FIELDS.map((field) => text(m[field])));

  if (action.startsWith('secret.reveal') || action === 'personal_vault.revealed') {
    const purpose = text(m.purpose);
    if (purpose) parts.push(PURPOSES[purpose] ?? purpose);
  }
  if (action === 'integration.sync_finished' && count(m.failed) > 0) {
    parts.push(`${count(m.failed)} of ${count(m.seen)} records failed`);
  }
  if (action.startsWith('membership.')) {
    const role = (m.changes as Record<string, unknown> | undefined)?.role;
    if (Array.isArray(role)) {
      const [from, to] = role.map(text);
      if (to) parts.push(from ? `${from} to ${to}` : to);
    }
    parts.push(text(m.permission_key));
  }
  if (action.startsWith('bulk.')) {
    const n = count(m.count) || count(m.selected);
    if (n > 0) parts.push(`${n} ${n === 1 ? 'item' : 'items'}`);
    if (count(m.clients) > 1) parts.push(`${count(m.clients)} clients`);
    if (Array.isArray(m.failed) && m.failed.length > 0) parts.push(`${m.failed.length} failed`);
  }

  return parts.filter(Boolean).join(' · ') || null;
}
