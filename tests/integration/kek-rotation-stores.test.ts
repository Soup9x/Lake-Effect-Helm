/**
 * Master key rotation moves every key the master key protects (1530).
 *
 * The deep review of 2026-12-11 (D1) found `pnpm helm:rotate-kek` re-wrapping
 * tenant_data_key and nothing else, then saying "0 left on an older KEK
 * version". Six more stores wrap their own data key directly under the master
 * key, so the guide's next step, removing the old version from the key ring,
 * broke Entra, authenticator and RADIUS sign-in, email and webhooks.
 *
 * This replays the documented procedure with something in every store, then
 * removes the old version and opens each store through its own read path. The
 * last part runs the real script, the way an operator would.
 *
 * Runs as the real helm_key_admin role, so the functions are subject to the
 * same grants production has.
 */
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { confirmEnrolment, startEnrolment } from '../../src/lib/auth/local-totp';
import { oidcForTenant, sealOidcSecret } from '../../src/lib/auth/oidc-config';
import { radiusForTenant, sealRadiusSecret } from '../../src/lib/auth/radius-config';
import { LocalMasterKekProvider, parseKeyRing } from '../../src/lib/crypto/kek-local';
import { base32Decode, generateTotp } from '../../src/lib/crypto/totp';
import { withTenant } from '../../src/lib/db/client';
import { openSmtpPassword, sealSmtpPassword } from '../../src/lib/email/secret';
import { openWebhook, sealWebhook } from '../../src/lib/notifications/config';
import { KEK_STORES, keysLeftBehind } from '../../src/lib/secrets/kek-rotation';
import { getKeyService, getSecretService, setKekProvider } from '../../src/lib/services';
import { openWebhookSecret, sealWebhookSecret } from '../../src/lib/unifi/webhook-secret';
import { IDS, PG, actor, connectPools, disconnectPools, resetDatabase, superuserSql } from './harness';

const run = promisify(execFile);

const key = () => randomBytes(32).toString('base64');
const V1 = key();
const V2 = key();
const V3 = key();

const ringJson = (current: string, keys: Record<string, string>) => JSON.stringify({ current, keys });
const ring = (current: string, keys: Record<string, string>) =>
  new LocalMasterKekProvider(parseKeyRing(ringJson(current, keys), 'file', '/test/master.key'));

const ENDPOINT = randomUUID();
const MAPPING = randomUUID();
const EMAIL = 'admin@example.test';
const SEVEN = Object.keys(KEK_STORES).sort();

/** The envelope columns of one store row, read past RLS for the open paths. */
async function envelopeOf(table: 'smtp_setting' | 'webhook_endpoint' | 'unifi_site_mapping') {
  const sql = superuserSql();
  try {
    if (table === 'unifi_site_mapping') {
      const [row] = await sql<
        {
          wrap_provider: string; kek_id: string; wrapped_dek: Buffer; secret_ciphertext: Buffer;
          secret_nonce: Buffer; secret_tag: Buffer; secret_aad: string;
        }[]
      >`
        SELECT webhook_wrap_provider AS wrap_provider, webhook_kek_id AS kek_id,
               webhook_wrapped_dek AS wrapped_dek, webhook_secret_ciphertext AS secret_ciphertext,
               webhook_secret_nonce AS secret_nonce, webhook_secret_tag AS secret_tag,
               webhook_secret_aad AS secret_aad
        FROM unifi_site_mapping WHERE id = ${MAPPING}::uuid
      `;
      return row!;
    }
    const [row] = await sql<
      {
        wrap_provider: string; kek_id: string; wrapped_dek: Buffer; secret_ciphertext: Buffer;
        secret_nonce: Buffer; secret_tag: Buffer; secret_aad: string;
      }[]
    >`
      SELECT wrap_provider, kek_id, wrapped_dek, secret_ciphertext, secret_nonce, secret_tag, secret_aad
      FROM ${sql(table)}
      WHERE ${table === 'smtp_setting' ? sql`tenant_id = ${IDS.tenant1}::uuid` : sql`id = ${ENDPOINT}::uuid`}
    `;
    return row!;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** Store -> the KEK ids its keys are on, from helm.kek_versions_in_use(). */
async function versionsByStore(): Promise<Record<string, string[]>> {
  const rows = await getKeyService().kekVersionsInUse();
  const out: Record<string, string[]> = {};
  for (const row of rows) out[row.store] = [...(out[row.store] ?? []), row.kekId];
  return out;
}

/** Run scripts/rotate-kek.ts as an operator would, against the test database. */
async function rotateKek(
  keyRing: string,
  args: string[] = ['--reason', 'annual master key rotation'],
): Promise<{ code: number; output: string }> {
  try {
    const { stdout, stderr } = await run('node_modules/.bin/tsx', ['scripts/rotate-kek.ts', ...args], {
      env: {
        ...process.env,
        // postgres.js takes the host, port and user from PG* when the URL has
        // none, which is how the socket-based dev cluster is reached.
        PGHOST: PG.host,
        PGPORT: String(PG.port),
        PGUSER: 'helm_key_admin',
        DATABASE_URL_KEY_ADMIN: `postgres:///${PG.database}`,
        HELM_KEK_PROVIDER: 'local-keyfile',
        HELM_KEK_FILE: '',
        HELM_KEK_B64: keyRing,
        HELM_KEK_ID: '',
        HELM_MAINTENANCE_ACTOR_ID: IDS.admin1,
      },
      timeout: 120_000,
    });
    return { code: 0, output: stdout + stderr };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === 'number' ? e.code : 1, output: (e.stdout ?? '') + (e.stderr ?? '') };
  }
}

describe('master key rotation covers every store', () => {
  let secretId: string;
  let totpSecret: string;

  beforeAll(async () => {
    resetDatabase();
    connectPools();

    // Day one, under v1: a client password, plus something in each of the six
    // stores that wrap their own key under the master key.
    setKekProvider(ring('v1', { v1: V1 }));
    await getKeyService().provision(IDS.tenant1, IDS.admin1, { reason: 'initial provisioning' });
    secretId = (
      await getSecretService().create(
        actor(IDS.tenant1, IDS.admin1),
        { organizationId: IDS.orgAcme, kind: 'password', label: 'Acme domain admin', sensitivity: 'standard' },
        'correct horse battery staple',
      )
    ).secretId;

    // An authenticator set up but not yet confirmed: confirming it later needs
    // the seed, so it proves the seed still opens.
    totpSecret = (await startEnrolment(IDS.admin1, EMAIL)).secret;

    const oidc = await sealOidcSecret(IDS.tenant1, 'oidc-client-secret');
    const radius = await sealRadiusSecret(IDS.tenant1, 'radius-shared-secret');
    const smtp = await sealSmtpPassword(IDS.tenant1, 'smtp-relay-password');
    const hook = await sealWebhook(IDS.tenant1, ENDPOINT, 'https://hooks.example.test/helm', 'signing-secret');
    const unifi = await sealWebhookSecret(IDS.tenant1, MAPPING, 'unifi-signing-secret');

    const sql = superuserSql();
    try {
      await sql`
        INSERT INTO oidc_provider (tenant_id, enabled, slug, display_name, issuer, client_id,
                                   wrap_provider, kek_id, wrapped_dek,
                                   secret_ciphertext, secret_nonce, secret_tag, secret_aad)
        VALUES (${IDS.tenant1}::uuid, true, 'entra', 'Entra', 'https://login.example.test/acme/v2.0',
                'client-id', ${oidc.wrapProvider}, ${oidc.kekId}, ${oidc.wrappedDek},
                ${oidc.ciphertext}, ${oidc.nonce}, ${oidc.tag}, ${oidc.aad})
      `;
      await sql`
        INSERT INTO radius_config (tenant_id, enabled, host, port, timeout_ms, retries, nas_identifier,
                                   wrap_provider, kek_id, wrapped_dek,
                                   secret_ciphertext, secret_nonce, secret_tag, secret_aad)
        VALUES (${IDS.tenant1}::uuid, true, '127.0.0.1', 1812, 1500, 0::smallint, 'helm-test',
                ${radius.wrapProvider}, ${radius.kekId}, ${radius.wrappedDek},
                ${radius.ciphertext}, ${radius.nonce}, ${radius.tag}, ${radius.aad})
      `;
      await sql`
        INSERT INTO smtp_setting (tenant_id, host, username, password_set, from_address,
                                  wrap_provider, kek_id, wrapped_dek,
                                  secret_ciphertext, secret_nonce, secret_tag, secret_aad)
        VALUES (${IDS.tenant1}::uuid, 'smtp.example.test', 'helm', true, 'helm@example.test',
                ${smtp.wrapProvider}, ${smtp.kekId}, ${smtp.wrappedDek},
                ${smtp.ciphertext}, ${smtp.nonce}, ${smtp.tag}, ${smtp.aad})
      `;
      await sql`
        INSERT INTO webhook_endpoint (id, tenant_id, name, format, is_active, events, max_attempts,
                                      timeout_ms, url_host, url_digest, signing_secret_set,
                                      wrap_provider, kek_id, wrapped_dek,
                                      secret_ciphertext, secret_nonce, secret_tag, secret_aad)
        VALUES (${ENDPOINT}::uuid, ${IDS.tenant1}::uuid, 'Rotation probe', 'generic'::webhook_format,
                true, ARRAY['export.requested']::text[], 3, 2000,
                ${hook.urlHost}, ${hook.urlDigest}, ${hook.signingSecretSet},
                ${hook.wrapProvider}, ${hook.kekId}, ${hook.wrappedDek},
                ${hook.ciphertext}, ${hook.nonce}, ${hook.tag}, ${hook.aad})
      `;
      await sql`
        INSERT INTO unifi_site_mapping (id, tenant_id, organization_id, name, controller_url, unifi_site_id,
                                        webhook_wrap_provider, webhook_kek_id, webhook_wrapped_dek,
                                        webhook_secret_ciphertext, webhook_secret_nonce,
                                        webhook_secret_tag, webhook_secret_aad)
        VALUES (${MAPPING}::uuid, ${IDS.tenant1}::uuid, ${IDS.orgAcme}::uuid, 'Acme office',
                'https://unifi.acme.test', 'default',
                ${unifi.wrapProvider}, ${unifi.kekId}, ${unifi.wrappedDek},
                ${unifi.ciphertext}, ${unifi.nonce}, ${unifi.tag}, ${unifi.aad})
      `;
    } finally {
      await sql.end({ timeout: 5 });
    }
  }, 180_000);

  afterAll(async () => {
    await disconnectPools();
  });

  it('counts all seven stores, every one still on v1', async () => {
    const versions = await versionsByStore();
    expect(Object.keys(versions).sort()).toEqual(SEVEN);
    for (const store of SEVEN) expect(versions[store]).toEqual(['helm-master/v1']);
  });

  it('lets only the key admin role call the rotation functions', async () => {
    const sql = superuserSql();
    try {
      const rows = await sql<{ role: string; fn: string; allowed: boolean }[]>`
        SELECT r.role, f.fn, has_function_privilege(r.role, f.fn, 'EXECUTE') AS allowed
        FROM unnest(ARRAY['helm_app', 'helm_auth', 'helm_auditor', 'helm_worker', 'helm_key_admin']) AS r(role)
        CROSS JOIN unnest(ARRAY[
          'helm.kek_store_keys()', 'helm.kek_totp_keys()', 'helm.kek_versions_in_use()',
          'helm.rewrap_store_key(text, uuid, text, bytea, text, bytea, text)'
        ]) AS f(fn)
      `;
      for (const row of rows) expect(row.allowed, `${row.role} ${row.fn}`).toBe(row.role === 'helm_key_admin');
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it('moves every store onto v2', async () => {
    // Steps 1-3 of the guide: add v2, point current at it, keep v1, re-wrap.
    setKekProvider(ring('v2', { v1: V1, v2: V2 }));
    const keys = getKeyService();

    const result = await keys.rewrapUnderCurrentKek(IDS.tenant1, IDS.admin1, 'annual rotation');
    expect(result).toMatchObject({ rewrapped: 1, unchanged: 0, failed: [], kekIds: ['helm-master/v2'] });
    expect(result.stores).toMatchObject({ rewrapped: 5, unchanged: 0, changed: 0, failed: [] });

    const people = await keys.rewrapPersonKeysUnderCurrentKek();
    expect(people).toMatchObject({ rewrapped: 1, unchanged: 0, changed: 0, failed: [], kekIds: ['helm-master/v2'] });

    const versions = await versionsByStore();
    for (const store of SEVEN) expect(versions[store]).toEqual(['helm-master/v2']);
    expect(keysLeftBehind(await keys.kekVersionsInUse(), new Set(['helm-master/v2']))).toEqual([]);

    // A second run moves nothing.
    const again = await keys.rewrapUnderCurrentKek(IDS.tenant1, IDS.admin1, 'annual rotation');
    expect(again).toMatchObject({ rewrapped: 0, unchanged: 1 });
    expect(again.stores).toMatchObject({ rewrapped: 0, unchanged: 5 });
  });

  it('records each tenant store it moved in the audit chain', async () => {
    const rows = await withTenant(actor(IDS.tenant1, IDS.admin1), async (tx) => {
      return tx<{ entity_type: string; metadata: Record<string, unknown> }[]>`
        SELECT entity_type, metadata FROM audit_log
        WHERE action = 'key.kek_rewrapped' ORDER BY entity_type
      `;
    });
    expect(rows.map((r) => r.entity_type)).toEqual([
      'oidc_provider', 'radius_config', 'smtp_setting', 'tenant_data_key', 'unifi_site_mapping', 'webhook_endpoint',
    ]);
    for (const row of rows) {
      expect(row.metadata).toMatchObject({ from_kek_id: 'helm-master/v1', to_kek_id: 'helm-master/v2' });
    }
  });

  it('opens every store once v1 is removed from the key ring', async () => {
    // Step 4. Before 1530 everything below except the client password failed
    // here with: master key version "v1" is not in this server's key ring.
    setKekProvider(ring('v2', { v2: V2 }));

    const revealed = await getSecretService().reveal(actor(IDS.tenant1, IDS.admin1), secretId, {
      reason: 'post-rotation check',
    });
    expect(revealed.value.expose()).toBe('correct horse battery staple');
    revealed.value.dispose();

    expect((await oidcForTenant(IDS.tenant1))?.clientSecret).toBe('oidc-client-secret');
    expect((await radiusForTenant(IDS.tenant1))?.server.secret).toBe('radius-shared-secret');
    expect(await openSmtpPassword(IDS.tenant1, await envelopeOf('smtp_setting'))).toBe('smtp-relay-password');
    expect(await openWebhook(IDS.tenant1, ENDPOINT, await envelopeOf('webhook_endpoint'))).toMatchObject({
      url: 'https://hooks.example.test/helm',
      signingSecret: 'signing-secret',
    });
    const unifi = await openWebhookSecret(IDS.tenant1, MAPPING, await envelopeOf('unifi_site_mapping'));
    expect(unifi.toString('utf8')).toBe('unifi-signing-secret');

    const code = generateTotp(base32Decode(totpSecret), { periodSeconds: 30 }).code;
    expect(await confirmEnrolment(IDS.admin1, code)).toHaveLength(10);
  });

  it('leaves a key alone that changed after it was read', async () => {
    // An administrator saving a new SMTP password mid-rotation seals it under
    // a brand-new key. Swapping the OLD key's re-wrap in over it would make
    // the new password unreadable, so the swap only happens on an exact match.
    const before = await envelopeOf('smtp_setting');
    const swapped = await withTenant(
      actor(IDS.tenant1, IDS.admin1),
      async (tx) => {
        const [row] = await tx<{ ok: boolean }[]>`
          SELECT helm.rewrap_store_key(
            'smtp_setting', ${IDS.tenant1}::uuid,
            ${before.kek_id}, ${Buffer.from('not the key it holds now')},
            'helm-master/v9', ${Buffer.from('a re-wrap of an older key')}, 'local-keyfile'
          ) AS ok
        `;
        return row?.ok;
      },
      { role: 'keyAdmin' },
    );
    expect(swapped).toBe(false);
    const after = await envelopeOf('smtp_setting');
    expect(after.kek_id).toBe(before.kek_id);
    expect(after.wrapped_dek.equals(before.wrapped_dek)).toBe(true);

    await expect(
      withTenant(
        actor(IDS.tenant1, IDS.admin1),
        (tx) => tx`
          SELECT helm.rewrap_store_key('secret_version', ${IDS.tenant1}::uuid, 'a', '\\x00'::bytea,
                                       'b', '\\x01'::bytea, 'local-keyfile')
        `,
        { role: 'keyAdmin' },
      ),
    ).rejects.toThrow(/not a key store rotate-kek knows/);
  });

  describe('pnpm helm:rotate-kek', () => {
    beforeAll(async () => {
      // The script opens every tenant as the maintenance actor, so make that
      // person a member of the second fixture tenant too.
      const sql = superuserSql();
      try {
        await sql`
          INSERT INTO membership (tenant_id, user_id, role_key, org_scope_all, org_scope, require_step_up)
          VALUES (${IDS.tenant2}::uuid, ${IDS.admin1}::uuid, 'super_admin', true, NULL, false)
        `;
      } finally {
        await sql.end({ timeout: 5 });
      }
    });

    it('stops before writing anything when keys belong to another provider', async () => {
      // As if HELM_KEK_PROVIDER had been switched under existing data (D4).
      const sql = superuserSql();
      try {
        await sql`UPDATE smtp_setting SET wrap_provider = 'vault-transit' WHERE tenant_id = ${IDS.tenant1}::uuid`;
        const { code, output } = await rotateKek(ringJson('v3', { v2: V2, v3: V3 }));
        expect(code).toBe(1);
        expect(output).toMatch(/1 key was wrapped by vault-transit, but this server is set up for local-keyfile/);
        expect(output).toMatch(/Nothing was changed\./);
        const versions = await versionsByStore();
        for (const store of SEVEN) expect(versions[store]).toEqual(['helm-master/v2']);
      } finally {
        await sql`UPDATE smtp_setting SET wrap_provider = 'local-keyfile' WHERE tenant_id = ${IDS.tenant1}::uuid`;
        await sql.end({ timeout: 5 });
      }
    }, 120_000);

    it('refuses to say the old version can go while keys still need it', async () => {
      // A ring that has lost v2 already: nothing can be moved, and the report
      // must say so rather than "0 left".
      const { code, output } = await rotateKek(ringJson('v3', { v3: V3 }));
      expect(code).toBe(1);
      expect(output).toMatch(/do NOT remove/);
      expect(output).toMatch(/7 key\(s\) still on an older KEK version/);
      expect(output).not.toMatch(/can now be retired/);
    }, 120_000);

    it('moves all seven stores and only then says the old version can be retired', async () => {
      const { code, output } = await rotateKek(ringJson('v3', { v2: V2, v3: V3 }));
      expect(output).toMatch(/0 left on an older KEK version, in all seven places/);
      expect(code).toBe(0);

      const versions = await versionsByStore();
      for (const store of SEVEN) expect(versions[store]).toEqual(['helm-master/v3']);
    }, 120_000);

    it('never says it for a run limited to one tenant', async () => {
      const { code, output } = await rotateKek(ringJson('v3', { v2: V2, v3: V3 }), [
        '--tenant', IDS.tenant1, '--reason', 'one tenant',
      ]);
      expect(code).toBe(0);
      expect(output).toMatch(/covered only the tenant\(s\) you named/);
      expect(output).not.toMatch(/can now be retired/);
    }, 120_000);
  });
});
