/**
 * Moving things around a client's Documents (POST /api/bulk/move).
 *
 * The one endpoint behind drag and drop, Cut and Paste, and Move to… The cases
 * that matter are the refusals, because each must move NOTHING: a folder
 * dropped into its own subfolder, a name already taken in the destination,
 * another client's folder.
 */
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { useSessionResolver, type SessionUser } from '../../src/lib/auth/session';
import { resetServices, setKekProvider } from '../../src/lib/services';
import {
  buildHarness, connectPools, disconnectPools, IDS, resetDatabase, superuserSql, type Harness,
} from './harness';
import { POST as bulkMove } from '../../src/app/api/bulk/move/route';

let h: Harness;
let currentUser: SessionUser | null = null;

const post = (payload: unknown) =>
  new NextRequest(new Request('http://helm.test/api/bulk/move', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }));

const json = async (r: Response) => (await r.json()) as Record<string, any>;

async function su<T>(fn: (sql: ReturnType<typeof superuserSql>) => Promise<T>): Promise<T> {
  const sql = superuserSql();
  try { return await fn(sql); } finally { await sql.end({ timeout: 5 }); }
}

async function folder(name: string, parentId: string | null = null, org: string = IDS.orgAcme): Promise<string> {
  return su(async (sql) => {
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO document_folder (tenant_id, organization_id, parent_id, name)
      VALUES (${IDS.tenant1}::uuid, ${org}::uuid, ${parentId}, ${name}) RETURNING id
    `;
    return row!.id;
  });
}

async function file(name: string, folderId: string | null = null): Promise<string> {
  return su(async (sql) => {
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO attachment (tenant_id, organization_id, folder_id, is_document, filename,
                              content_type, byte_size, storage_key, content_sha256, uploaded_by)
      VALUES (${IDS.tenant1}::uuid, ${IDS.orgAcme}::uuid, ${folderId}, true, ${name}, 'image/png', 64,
              ${'move/' + Math.random().toString(36).slice(2)}, decode(repeat('ab', 32), 'hex'),
              ${IDS.admin1}::uuid)
      RETURNING id
    `;
    return row!.id;
  });
}

async function page(title: string, folderId: string | null = null): Promise<string> {
  return su(async (sql) => {
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO document_page (tenant_id, organization_id, folder_id, title, body_text)
      VALUES (${IDS.tenant1}::uuid, ${IDS.orgAcme}::uuid, ${folderId}, ${title}, 'Steps.')
      RETURNING id
    `;
    return row!.id;
  });
}

const where = (table: 'attachment' | 'document_page', id: string) =>
  su(async (sql) => (await sql.unsafe<{ folder_id: string | null }[]>(
    `SELECT folder_id FROM ${table} WHERE id = $1`, [id]))[0]?.folder_id ?? null);

const parentOf = (id: string) =>
  su(async (sql) => (await sql<{ parent_id: string | null }[]>`
    SELECT parent_id FROM document_folder WHERE id = ${id}::uuid`)[0]?.parent_id ?? null);

beforeAll(async () => {
  resetDatabase();
  connectPools();
  h = buildHarness();
  resetServices();
  setKekProvider(h.kek);
  useSessionResolver(async () => currentUser);
}, 120_000);

beforeEach(() => {
  currentUser = { id: IDS.admin1, email: 'admin@northwind.test' };
});

afterAll(async () => {
  resetServices();
  await disconnectPools();
});

describe('moving documents', () => {
  it('moves files, written documents and folders together into one folder', async () => {
    const dest = await folder('Photos');
    const sub = await folder('Site visit');
    const f = await file('rack.png');
    const p = await page('Backups');

    const response = await bulkMove(post({ ids: [f, p, sub], folderId: dest }));
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await json(response)).affected).toBe(3);
    expect(await where('attachment', f)).toBe(dest);
    expect(await where('document_page', p)).toBe(dest);
    expect(await parentOf(sub)).toBe(dest);
  });

  it('moves back to the top level with a null folder', async () => {
    const dest = await folder('Archive 2025');
    const f = await file('old.png', dest);
    const response = await bulkMove(post({ ids: [f], folderId: null }));
    expect(response.status).toBe(200);
    expect(await where('attachment', f)).toBeNull();
  });

  it('makes a file internal-only when it lands in an internal-only folder', async () => {
    const secret = await folder('Internal notes');
    await su((sql) => sql`UPDATE document_folder SET is_internal_only = true WHERE id = ${secret}::uuid`);
    const f = await file('diagram.png');
    expect((await bulkMove(post({ ids: [f], folderId: secret }))).status).toBe(200);
    const [row] = await su((sql) => sql<{ is_internal_only: boolean }[]>`
      SELECT is_internal_only FROM attachment WHERE id = ${f}::uuid`);
    expect(row!.is_internal_only).toBe(true);
  });

  it('refuses a folder dropped into its own subfolder, and moves nothing', async () => {
    const top = await folder('Network');
    const child = await folder('Switches', top);
    const f = await file('switch.png');
    const response = await bulkMove(post({ ids: [f, top], folderId: child }));
    expect(response.status).toBe(400);
    expect((await json(response)).error.message).toMatch(/inside itself/i);
    expect(await where('attachment', f)).toBeNull();
    expect(await parentOf(top)).toBeNull();
  });

  it('refuses a name already taken in the destination, and moves nothing', async () => {
    const dest = await folder('Invoices');
    await file('invoice.pdf', dest);
    const other = await file('other.png');
    const clash = await file('invoice.pdf');
    const response = await bulkMove(post({ ids: [other, clash], folderId: dest }));
    expect(response.status).toBe(409);
    expect((await json(response)).error.message).toMatch(/same name/i);
    expect(await where('attachment', other)).toBeNull();
  });

  it("refuses another client's folder", async () => {
    const theirs = await folder('Globex stuff', null, IDS.orgGlobex);
    const f = await file('acme.png');
    const response = await bulkMove(post({ ids: [f], folderId: theirs }));
    expect(response.status).toBe(400);
    expect((await json(response)).error.message).toMatch(/different client/i);
    expect(await where('attachment', f)).toBeNull();
  });

  it('refuses ids that are not documents at all', async () => {
    const dest = await folder('Somewhere');
    const response = await bulkMove(post({ ids: [IDS.firewall], folderId: dest }));
    expect(response.status).toBe(403);
  });

  it('refuses a read-only client user, and moves nothing', async () => {
    const dest = await folder('Client view');
    const f = await file('client.png');
    currentUser = { id: IDS.acmeViewer, email: 'viewer@acme.test' };
    const response = await bulkMove(post({ ids: [f], folderId: dest }));
    expect(response.status).toBe(403);
    expect(await where('attachment', f)).toBeNull();
  });
});
