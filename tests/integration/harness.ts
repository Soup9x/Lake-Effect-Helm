/**
 * Integration harness.
 *
 * These tests run against a real PostgreSQL cluster with the real migrations
 * applied, as the real non-superuser roles. That is the only way to test what
 * actually matters here: RLS policies, SECURITY DEFINER boundaries and grants
 * do not exist in a mock, and every one of them is a place a tenant-isolation
 * bug can hide.
 *
 * Point it at a throwaway database — `resetDatabase()` drops and rebuilds it.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { closeAllPools, registerPool, type DbRole } from '../../src/lib/db/client';
import type { SessionContextRequest } from '../../src/lib/db/context';
import { useCredentialSource } from '../../src/lib/db/credential';
import { BlindIndex } from '../../src/lib/crypto/blind-index';
import { DekCache } from '../../src/lib/crypto/dek-cache';
import { LocalDevKekProvider } from '../../src/lib/crypto/kek';
import { SecretService } from '../../src/lib/secrets/service';
import { TenantKeyService } from '../../src/lib/secrets/keys';
import { LinkEngine } from '../../src/lib/graph/links';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DocumentService } from '../../src/lib/documents/service';
import { LogoService } from '../../src/lib/logos/service';
import { FilesystemExportStorage } from '../../src/lib/exports/storage';

export const PG = {
  // PGHOST first: it is the standard libpq name, it is what scripts/check-drift.ts
  // reads, and CI sets it to a host address rather than a socket directory.
  // PGSOCK remains as a fallback so existing local setups keep working.
  host: process.env.PGHOST ?? process.env.PGSOCK ?? '/run/pgt',
  port: Number(process.env.PGPORT ?? 5433),
  database: process.env.PGDATABASE ?? 'helm',
  superuser: process.env.PGSUPERUSER ?? 'postgres',
};

/** Fixture identifiers, mirroring db/tests/fixtures-integration.sql. */
export const IDS = {
  tenant1: '11111111-1111-1111-1111-111111111111',
  tenant2: '22222222-2222-2222-2222-222222222222',
  orgInternal: '1a000000-0000-0000-0000-000000000001',
  orgAcme: '1a000000-0000-0000-0000-000000000002',
  orgGlobex: '1a000000-0000-0000-0000-000000000003',
  orgContoso: '2a000000-0000-0000-0000-000000000001',
  admin1: '1b000000-0000-0000-0000-000000000001',
  tech1: '1b000000-0000-0000-0000-000000000002',
  acmeAdmin: '1b000000-0000-0000-0000-000000000003',
  acmeViewer: '1b000000-0000-0000-0000-000000000004',
  admin2: '2b000000-0000-0000-0000-000000000001',
  firewall: '1d000000-0000-0000-0000-000000000001',
  network: '1d000000-0000-0000-0000-000000000002',
  domainController: '1d000000-0000-0000-0000-000000000003',
  crmApp: '1d000000-0000-0000-0000-000000000004',
  certificate: '1d000000-0000-0000-0000-000000000005',
  domain: '1d000000-0000-0000-0000-000000000006',
  globexServer: '1d000000-0000-0000-0000-000000000007',
  contosoFirewall: '2d000000-0000-0000-0000-000000000001',
  /** The fixture's published procedure, and the one that was never published. */
  sopOffboard: '1d000000-0000-0000-0000-000000000008',
  sopRestore: '1d000000-0000-0000-0000-000000000009',
} as const;

function psql(args: string[], database = PG.database): string {
  return execFileSync(
    'psql',
    ['-h', PG.host, '-p', String(PG.port), '-U', PG.superuser, '-v', 'ON_ERROR_STOP=1', '-q',
      ...args, database],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

/** Drop, recreate, migrate, and load fixtures. */
export function resetDatabase(): void {
  psql(['-c', `DROP DATABASE IF EXISTS ${PG.database} WITH (FORCE)`], 'postgres');
  psql(['-c', `CREATE DATABASE ${PG.database}`], 'postgres');

  const files = execFileSync('sh', ['-c', 'ls db/sql/*.sql'], { encoding: 'utf8' })
    .trim()
    .split('\n');
  for (const file of files) psql(['-f', file]);

  psql(['-f', 'db/tests/fixtures-integration.sql']);
}

function connect(user: string) {
  return postgres({
    host: PG.host,
    port: PG.port,
    database: PG.database,
    user,
    max: 4,
    idle_timeout: 5,
    onnotice: () => {},
  });
}

const ROLE_USERS: Record<DbRole, string> = {
  app: 'helm_app',
  auth: 'helm_auth',
  keyAdmin: 'helm_key_admin',
  auditor: 'helm_auditor',
  worker: 'helm_worker',
};

export function connectPools(): void {
  for (const [role, user] of Object.entries(ROLE_USERS) as [DbRole, string][]) {
    registerPool(role, connect(user));
  }
  useCredentialSource(testCredential);
}

export async function disconnectPools(): Promise<void> {
  const closing = minter?.end({ timeout: 5 });
  minter = null;
  signedIn.clear();
  await Promise.all([closeAllPools(), closing]);
}

/**
 * Signs the actor in for real, the way every web request arrives signed in.
 *
 * Since 1590 helm.set_session_context() opens a context for helm_app only for
 * the actor whose session or API token the request carried. Tests that call a
 * service or a route without a cookie of their own get one minted here, with
 * the superuser: a session for a person, a '*' token for a service account.
 * A test that sends a real cookie or bearer token through a route wrapper is
 * proved by that instead, and so is one that wraps its call in
 * runWithCredential() with a token it issued.
 *
 * Reused per actor while it still exists, so a test that deletes every
 * session gets a fresh one rather than a refusal; marked by its user agent so
 * a test counting sessions can tell it apart.
 */
export const TEST_CREDENTIAL_AGENT = 'helm integration test sign-in';
let minter: postgres.Sql | null = null;
const signedIn = new Map<string, { token: string; check: string }>();

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest();

async function testCredential(request: SessionContextRequest): Promise<string | undefined> {
  // A token-authenticated context is the test's to prove: the token it issued
  // is the only thing that can.
  if (request.apiTokenId) return undefined;
  minter ??= connect(PG.superuser);
  const sql = minter;
  const service = request.actorType === 'service_account';
  const key = `${request.tenantId}:${request.actorId}`;

  const known = signedIn.get(key);
  if (known) {
    const live = service
      ? await sql`SELECT 1 FROM api_token WHERE token_prefix = ${known.check} AND revoked_at IS NULL`
      : await sql`SELECT 1 FROM auth_session WHERE session_token = ${known.check} AND expires > now()`;
    if (live.length > 0) return known.token;
  }

  if (service) {
    const prefix = `helm_sa_${randomBytes(8).toString('hex').slice(0, 8)}`;
    const token = `${prefix}.${randomBytes(32).toString('base64url')}`;
    const inserted = await sql`
      INSERT INTO api_token (tenant_id, token_type, service_account_id, name, token_prefix, token_hash, scopes)
      SELECT ${request.tenantId}::uuid, 'service_account', id, 'Integration test sign-in', ${prefix}, ${sha256(token)}, '{*}'
      FROM service_account WHERE id = ${request.actorId}::uuid AND tenant_id = ${request.tenantId}::uuid
      RETURNING 1
    `;
    if (inserted.length === 0) return undefined;
    signedIn.set(key, { token, check: prefix });
    return token;
  }

  const token = randomBytes(32).toString('base64url');
  const stored = sha256(token).toString('hex');
  const inserted = await sql`
    INSERT INTO auth_session (session_token, user_id, expires, user_agent)
    SELECT ${stored}, id, now() + interval '1 hour', ${TEST_CREDENTIAL_AGENT}
    FROM app_user WHERE id = ${request.actorId}::uuid
    RETURNING 1
  `;
  if (inserted.length === 0) return undefined;
  signedIn.set(key, { token, check: stored });
  return token;
}

/**
 * The credential a request by this actor would carry, for a test that opens
 * a context in SQL itself as the request role:
 *
 *     SELECT helm.set_session_context(t, a, p_proof => ${await signInAs(t, a)}::text)
 */
export async function signInAs(
  tenantId: string,
  actorId: string,
  actorType: 'user' | 'service_account' = 'user',
): Promise<string> {
  const proof = await testCredential({ tenantId, actorId, actorType });
  if (!proof) throw new Error(`no sign-in to be had for ${actorType} ${actorId} in ${tenantId}`);
  return proof;
}

/** A superuser handle, for assertions that deliberately bypass RLS. */
export function superuserSql() {
  return connect(PG.superuser);
}

export interface Harness {
  kek: LocalDevKekProvider;
  dekCache: DekCache;
  blindIndex: BlindIndex;
  secrets: SecretService;
  keys: TenantKeyService;
  links: LinkEngine;
  documents: DocumentService;
  logos: LogoService;
  /** Where this harness's document bytes landed, so a test can look at them. */
  documentRoot: string;
}

export function buildHarness(): Harness {
  const kek = new LocalDevKekProvider(randomBytes(32).toString('base64'));
  const dekCache = new DekCache(kek, { ttlMs: 60_000 });
  const blindIndex = new BlindIndex(randomBytes(32).toString('base64'));

  // A real directory rather than an in-memory stub: the storage layer's
  // sharded keys, 0600 modes and path-escape refusal are part of what is being
  // tested, and a fake would pass while the real one wrote to the wrong place.
  const documentRoot = mkdtempSync(join(tmpdir(), 'helm-documents-'));

  return {
    kek,
    dekCache,
    blindIndex,
    secrets: new SecretService({ dekCache, blindIndex }),
    keys: new TenantKeyService(kek),
    links: new LinkEngine(),
    documents: new DocumentService({
      dekCache,
      storage: new FilesystemExportStorage(documentRoot),
    }),
    // Same storage as the documents above, because 0680 reuses the document
    // store on purpose — so a test reading bytes off disk is reading the same
    // directory either way.
    logos: new LogoService({ storage: new FilesystemExportStorage(documentRoot) }),
    documentRoot,
  };
}

export const actor = (tenantId: string, actorId: string) => ({ tenantId, actorId });
