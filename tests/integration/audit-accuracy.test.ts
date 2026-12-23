/**
 * The audit log says what happened (1650).
 *
 * Each case is an entry that was wrong or missing: previews logged as
 * downloads, access changes logged nowhere, a key rotation logged as every
 * password being changed. The last group holds the other side of it: naming
 * the client on more entries must not show a client's own administrator
 * anything they could not already read.
 */
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSessionResolver } from '../../src/lib/auth/session';
import { withTenant } from '../../src/lib/db/client';
import { DocumentError, DocumentService } from '../../src/lib/documents/service';
import { setDocumentStorage } from '../../src/lib/documents/storage';
import { FilesystemExportStorage } from '../../src/lib/exports/storage';
import { resetServices, setKekProvider } from '../../src/lib/services';
import {
  actor, buildHarness, connectPools, disconnectPools, IDS, resetDatabase, superuserSql, type Harness,
} from './harness';
import { POST as bulkArchive } from '../../src/app/api/bulk/archive/route';
import { POST as bulkDelete } from '../../src/app/api/bulk/delete/route';
import { GET as download } from '../../src/app/api/documents/[attachmentId]/download/route';
import { PATCH as patchDocument } from '../../src/app/api/documents/[attachmentId]/route';
import { PATCH as patchPage } from '../../src/app/api/document-pages/[pageId]/route';
import { POST as addUser } from '../../src/app/api/users/route';
import { DELETE as revokeUser, PATCH as patchUser } from '../../src/app/api/users/[userId]/route';
import { POST as restoreUser } from '../../src/app/api/users/[userId]/restore/route';

const ADMIN = actor(IDS.tenant1, IDS.admin1);
const CLIENT = actor(IDS.tenant1, IDS.acmeAdmin);

let h: Harness;
let sql: ReturnType<typeof superuserSql>;
let seen = 0;

interface Entry {
  chain_seq: number; action: string; outcome: string; reason: string | null;
  organization_id: string | null; metadata: Record<string, any>;
}

/** The entries written since the last call, oldest first. */
async function entries(): Promise<Entry[]> {
  const rows = await sql<Entry[]>`
    SELECT chain_seq::int, action, outcome::text, reason, organization_id, metadata
    FROM audit_log WHERE tenant_id = ${IDS.tenant1}::uuid AND chain_seq > ${seen} ORDER BY chain_seq
  `;
  seen = rows.at(-1)?.chain_seq ?? seen;
  return [...rows];
}

const request = (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) =>
  new NextRequest(new Request(`http://helm.test${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });

const upload = (filename: string, options: { internal?: boolean; org?: string } = {}) =>
  h.documents.upload(ADMIN, {
    organizationId: options.org ?? IDS.orgAcme, folderId: null, filename, contentType: 'application/pdf',
    isInternalOnly: options.internal ?? false, bytes: Buffer.from(filename),
  });

beforeAll(async () => {
  resetDatabase();
  connectPools();
  sql = superuserSql();
  h = buildHarness();
  resetServices();
  setKekProvider(h.kek);
  setDocumentStorage(new FilesystemExportStorage(h.documentRoot));
  useSessionResolver(async () => ({ id: IDS.admin1, email: 'admin@northwind.test' }));
  await h.keys.provision(IDS.tenant1, IDS.admin1, { reason: 'audit accuracy tests' });
}, 120_000);

beforeEach(async () => { await entries(); });

afterAll(async () => {
  resetServices();
  setDocumentStorage(null);
  await sql.end({ timeout: 5 });
  await disconnectPools();
});

describe('reading a stored file', () => {
  it('is named for what it was read for', async () => {
    const { id } = await upload('floor-plan.pdf');
    const read = async (query: string, headers = {}) => {
      const response = await download(
        request(`/api/documents/${id}/download${query}`, 'GET', undefined, headers), params({ attachmentId: id }));
      expect(response.status).toBe(200);
    };
    await read('?for=preview');
    await read('?for=view');
    // An image in a written document: a plain URL, drawn by the browser.
    await read('', { 'sec-fetch-dest': 'image' });
    await read('');
    // Anything else asked for is a download, never an unnamed read.
    await read('?for=nothing');
    expect((await entries()).map((e) => e.action)).toEqual([
      'document.uploaded', 'document.previewed', 'document.viewed', 'document.viewed',
      'document.downloaded', 'document.downloaded',
    ]);
  });

  it('is refused and recorded the same way whatever it claims to be for', async () => {
    const { id } = await upload('internal.pdf', { internal: true });
    await entries();
    await expect(h.documents.download(CLIENT, id, 'preview')).rejects.toBeInstanceOf(DocumentError);
    expect((await entries()).map((e) => [e.action, e.outcome])).toEqual([['document.download_denied', 'denied']]);
  });
});

describe('people', () => {
  it('records each change to somebody’s access', async () => {
    const who = params({ userId: IDS.tech1 });
    const url = `/api/users/${IDS.tech1}`;
    const [{ role_key: was }] = await sql<[{ role_key: string }]>`
      SELECT role_key FROM membership WHERE user_id = ${IDS.tech1}::uuid`;
    const next = was === 'tier3' ? 'tier2' : 'tier3';
    expect((await patchUser(request(url, 'PATCH', { roleKey: next }), who)).status).toBe(200);
    expect((await patchUser(request(url, 'PATCH', { status: 'suspended' }), who)).status).toBe(200);
    expect((await patchUser(request(url, 'PATCH', { status: 'active' }), who)).status).toBe(200);
    expect((await revokeUser(request(`${url}?reason=left`, 'DELETE'), who)).status).toBe(200);
    expect((await restoreUser(request(`${url}/restore`, 'POST', {}), who)).status).toBe(200);

    const rows = await entries();
    expect(rows.map((e) => e.action)).toEqual([
      'membership.updated', 'membership.suspended', 'membership.reactivated',
      'membership.revoked', 'membership.restored',
    ]);
    expect(rows[0]!.metadata.changes).toEqual({ role: [was, next] });
    expect(rows[0]!.metadata.subject_user_id).toBe(IDS.tech1);
    expect(rows[3]!.reason).toBe('left');
  });

  it('records somebody being added, and nothing for a save that changed nothing', async () => {
    const added = await addUser(request('/api/users', 'POST', {
      email: 'new@northwind.test', name: 'New Person', roleKey: 'tier1', orgScopeAll: true,
    }));
    expect(added.status).toBe(200);
    const row = (await entries()).find((e) => e.action === 'membership.added');
    expect(row?.metadata).toMatchObject({ person: 'New Person', role_key: 'tier1' });

    const { userId } = await added.json() as { userId: string };
    await patchUser(request(`/api/users/${userId}`, 'PATCH', { roleKey: 'tier1' }), params({ userId }));
    expect(await entries()).toEqual([]);
  });
});

describe('passwords', () => {
  it('a key rotation is not a password change, and does not restart its clock', async () => {
    const { secretId } = await h.secrets.create(
      ADMIN, { organizationId: IDS.orgAcme, kind: 'password', label: 'router' }, 'first');
    await h.secrets.rotate(ADMIN, secretId, 'second', 'data key rotation');
    // The reason is free text, so a real change that borrows it is still one.
    expect((await entries()).map((e) => e.action)).toEqual(['secret.created', 'secret.rotated']);
    const rotatedAt = async () => (await sql<{ at: Date }[]>`
      SELECT last_rotated_at AS at FROM secret WHERE id = ${secretId}::uuid`)[0]!.at.getTime();
    const before = await rotatedAt();

    await h.keys.beginRotation(IDS.tenant1, IDS.admin1, 'annual');
    await entries();
    await h.secrets.reEncrypt(ADMIN, secretId);
    expect((await entries()).map((e) => e.action)).toEqual(['secret.revealed', 'secret.reencrypted']);
    expect(await rotatedAt()).toBe(before);
  });
});

describe('archiving and deleting documents', () => {
  it('records one file archived and restored, once each', async () => {
    const { id } = await upload('old.pdf');
    await entries();
    for (const archived of [true, true, false]) {
      const response = await patchDocument(
        request(`/api/documents/${id}`, 'PATCH', { archived }), params({ attachmentId: id }));
      expect(response.status).toBe(200);
    }
    const rows = await entries();
    expect(rows.map((e) => e.action)).toEqual(['document.archived', 'document.restored']);
    expect(rows[0]!.organization_id).toBe(IDS.orgAcme);
  });

  it('records a written document archived, and not an ordinary edit', async () => {
    const [page] = await sql<{ id: string }[]>`
      INSERT INTO document_page (tenant_id, organization_id, title, body_text)
      VALUES (${IDS.tenant1}::uuid, ${IDS.orgAcme}::uuid, 'Runbook', 'x') RETURNING id`;
    const edit = (body: unknown) =>
      patchPage(request(`/api/document-pages/${page!.id}`, 'PATCH', body), params({ pageId: page!.id }));
    expect((await edit({ title: 'Runbook 2' })).status).toBe(200);
    expect((await edit({ archived: true })).status).toBe(200);
    expect((await entries()).map((e) => [e.action, e.metadata.title])).toEqual([['document_page.archived', 'Runbook 2']]);
  });

  it('a bulk delete that partly fails says so, to the person and in the log', async () => {
    const gone = await upload('gone.pdf');
    const stuck = await upload('stuck.pdf');
    await entries();
    const remove = DocumentService.prototype.remove;
    const spy = vi.spyOn(DocumentService.prototype, 'remove').mockImplementation(function (this: DocumentService, who, id) {
      if (id === stuck.id) return Promise.reject(new DocumentError('not_found', 'no such document'));
      return remove.call(this, who, id);
    });
    try {
      const response = await bulkDelete(request('/api/bulk/delete', 'POST', { target: 'document', ids: [gone.id, stuck.id] }));
      expect(response.status).toBe(409);
      expect(JSON.stringify(await response.json())).toContain('Deleted 1 of 2');
    } finally {
      spy.mockRestore();
    }
    const row = (await entries()).find((e) => e.action === 'bulk.delete');
    expect(row).toMatchObject({
      outcome: 'error', organization_id: IDS.orgAcme, metadata: { count: 1, failed: [stuck.id], clients: 1 },
    });
  });
});

describe('which client an entry is about', () => {
  it('is named for a selection in one client, and not for one across two', async () => {
    const a = await upload('a.pdf');
    const b = await upload('b.pdf', { org: IDS.orgGlobex });
    await entries();
    await bulkArchive(request('/api/bulk/archive', 'POST', { target: 'document', ids: [a.id], archived: true }));
    await bulkArchive(request('/api/bulk/archive', 'POST', { target: 'document', ids: [a.id, b.id], archived: true }));
    expect((await entries()).map((e) => [e.organization_id, e.metadata.clients])).toEqual([[IDS.orgAcme, 1], [null, 2]]);
  });

  it('is named for a link', async () => {
    await h.links.link(ADMIN, { sourceNodeId: IDS.firewall, relation: 'depends_on', targetNodeId: IDS.crmApp });
    expect((await entries())[0]).toMatchObject({ action: 'asset.linked', organization_id: IDS.orgAcme });
  });
});

describe('excluding an organisation from an integration', () => {
  it('is not logged as mapping it', async () => {
    const [connection] = await sql<{ id: string }[]>`
      INSERT INTO integration_connection (tenant_id, provider, display_name, base_url)
      VALUES (${IDS.tenant1}::uuid, 'ninja_one', 'NinjaOne', 'https://us2.ninjarmm.com') RETURNING id`;
    await sql`
      INSERT INTO ninja_organization (tenant_id, connection_id, ninja_org_id, name)
      VALUES (${IDS.tenant1}::uuid, ${connection!.id}::uuid, '7', 'Acme')`;
    for (const org of [IDS.orgAcme, null]) {
      await withTenant(ADMIN, (tx) => tx`SELECT helm.map_ninja_organization(${connection!.id}::uuid, '7', ${org}::uuid)`);
    }
    expect((await entries()).map((e) => [e.action, e.organization_id])).toEqual([
      ['integration.rmm_organization_mapped', IDS.orgAcme],
      ['integration.rmm_organization_excluded', IDS.orgAcme],
    ]);
  });
});

describe('what a client’s own administrator can read', () => {
  it('did not widen, and no longer names internal-only documents', async () => {
    const open = await upload('shared.pdf');
    const hidden = await upload('msp-only-escalation.pdf', { internal: true });
    await h.documents.download(ADMIN, open.id);
    await h.documents.download(ADMIN, hidden.id);

    const rows = await withTenant(CLIENT, (tx) => tx<{ action: string; metadata: unknown }[]>`
      SELECT action, metadata FROM audit_log`);
    const text = JSON.stringify(rows);
    expect(text).toContain('shared.pdf');
    expect(text).not.toContain('msp-only-escalation.pdf');
    const actions = rows.map((r) => r.action);
    expect(actions.filter((a) => a.startsWith('bulk.') || a.startsWith('membership.') || a.endsWith('_excluded'))).toEqual([]);
    expect(actions).not.toContain('asset.linked');
    expect(actions).toContain('integration.rmm_organization_mapped');
  });
});
