/** What the Audit page adds to an entry's action name (lib/ui/audit-event.ts). */
import { describe, expect, it } from 'vitest';
import { auditDetail, outcomeTone, shownOutcome } from '../../src/lib/ui/audit-event';

const detail = (action: string, metadata: Record<string, unknown> | null, connectionName?: string) =>
  auditDetail({ action, outcome: 'success', metadata, connectionName: connectionName ?? null });

describe('an entry’s detail line', () => {
  it('says how a password was read', () => {
    expect(detail('secret.revealed', { label: 'Firewall', purpose: 'autofill' }))
      .toBe('Firewall · filled by the browser extension');
    expect(detail('secret.revealed', { label: 'Firewall', purpose: 'view' })).toBe('Firewall · shown on screen');
  });

  it('names the file, the person and the change of role', () => {
    expect(detail('document.previewed', { filename: 'map.pdf' })).toBe('map.pdf');
    expect(detail('membership.updated', { person: 'Sam', changes: { role: ['tier1', 'tier3'] } }))
      .toBe('Sam · tier1 to tier3');
    expect(detail('membership.added', { person: 'Sam', changes: { role: [null, 'tier1'] } })).toBe('Sam · tier1');
  });

  it('names the integration, by its connection or failing that its provider', () => {
    expect(detail('integration.sync_started', { trigger: 'schedule' }, 'SentinelOne')).toBe('SentinelOne');
    expect(detail('integration.rmm_organization_excluded', { provider: 'sentinelone', s1_site_name: 'Baker' }))
      .toBe('sentinelone · Baker');
  });

  it('counts a bulk action', () => {
    expect(detail('bulk.archive', { count: 3, clients: 2 })).toBe('3 items · 2 clients');
    expect(detail('bulk.delete', { count: 1, clients: 1, failed: ['x'] })).toBe('1 item · 1 failed');
  });

  it('adds nothing where there is nothing to add', () => {
    expect(detail('auth.step_up_verified', { method: 'password' })).toBeNull();
    expect(detail('asset.linked', null)).toBeNull();
  });
});

describe('a sync that only partly worked', () => {
  const partial = { status: 'partial', seen: 10, failed: 8 };

  it('is not shown as a success', () => {
    const outcome = shownOutcome({ action: 'integration.sync_finished', outcome: 'success', metadata: partial });
    expect(outcome).toBe('partial');
    expect(outcomeTone(outcome)).toBe('warning');
    expect(detail('integration.sync_finished', partial, 'NetBox')).toBe('NetBox · 8 of 10 records failed');
  });

  it('leaves every other outcome alone', () => {
    expect(shownOutcome({ action: 'integration.sync_finished', outcome: 'success', metadata: { status: 'success' } })).toBe('success');
    expect(shownOutcome({ action: 'secret.revealed', outcome: 'success', metadata: null })).toBe('success');
  });
});
