/**
 * Client health counts SentinelOne threats and quiet devices (1550), on top of
 * expirations.
 *
 * The rules under test: a device not checking in makes a client amber, and the
 * same "ignore until it checks in again" dismissal that hides it from Global →
 * Device check-ins takes it back out; an unresolved threat makes a client red
 * and is named first on hover.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenant } from '../../src/lib/db/client';
import { readClientHealth } from '../../src/lib/clients/queries';
import { connectPools, disconnectPools, IDS, resetDatabase, superuserSql } from './harness';

const S1 = '1e000000-0000-0000-0000-0000000015a1';

async function su<T>(fn: (sql: ReturnType<typeof superuserSql>) => Promise<T>): Promise<T> {
  const sql = superuserSql();
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const healthOf = (userId: string, organizationId: string) =>
  withTenant({ tenantId: IDS.tenant1, actorId: userId, actorType: 'user' }, (tx) =>
    readClientHealth(tx, organizationId),
  );

// Thirty days quiet, past the default 14-day threshold. Milliseconds are kept
// so the dismissal key below matches the one the view builds.
const lastSeen = new Date(Date.now() - 30 * 86_400_000).toISOString();

beforeAll(async () => {
  resetDatabase();
  connectPools();
  await su(async (sql) => {
    await sql`
      INSERT INTO integration_connection (id, tenant_id, provider, display_name, base_url, sync_enabled)
      VALUES (${S1}, ${IDS.tenant1}, 'sentinelone', 'SentinelOne', 'https://usea1-test.sentinelone.net', true)
    `;
  });
}, 120_000);

afterAll(async () => {
  await disconnectPools();
});

describe('client health facets', () => {
  it('starts green for a client with nothing wrong', async () => {
    const health = await healthOf(IDS.admin1, IDS.orgGlobex);
    expect(health?.health).toBe('green');
    expect(health?.threat_count).toBe(0);
    expect(health?.quiet_device_count).toBe(0);
  });

  it('turns amber when a device stops checking in', async () => {
    await su(async (sql) => {
      await sql`
        INSERT INTO external_identity (tenant_id, connection_id, node_id, external_id, external_type, profile)
        VALUES (${IDS.tenant1}, ${S1}, ${IDS.globexServer}, 'agent-gx', 'sentinelone_agent',
                ${sql.json({ lastActiveAt: lastSeen })})
      `;
    });
    const health = await healthOf(IDS.admin1, IDS.orgGlobex);
    expect(health?.health).toBe('amber');
    expect(health?.quiet_device_count).toBe(1);
    expect(health?.reasons).toEqual(['globex-app-01']);
  });

  it('goes back to green when somebody says to ignore it until it checks in again', async () => {
    await su(async (sql) => {
      await sql`
        INSERT INTO device_check_dismissal (tenant_id, organization_id, node_id, key)
        VALUES (${IDS.tenant1}, ${IDS.orgGlobex}, ${IDS.globexServer}, ${`stale:${lastSeen}`})
      `;
    });
    expect((await healthOf(IDS.admin1, IDS.orgGlobex))?.health).toBe('green');
  });

  it('turns red for an unresolved threat, named first', async () => {
    await su(async (sql) => {
      await sql`DELETE FROM device_check_dismissal WHERE node_id = ${IDS.globexServer}`;
      await sql`
        INSERT INTO sentinelone_threat
          (tenant_id, connection_id, s1_threat_id, organization_id, s1_site_id,
           computer_name, threat_name, incident_status, identified_at)
        VALUES (${IDS.tenant1}, ${S1}, 'th-1', ${IDS.orgGlobex}, 'site-gx',
                'globex-app-01', 'Trojan.Generic', 'unresolved', now())
      `;
    });
    const health = await healthOf(IDS.admin1, IDS.orgGlobex);
    expect(health?.health).toBe('red');
    expect(health?.threat_count).toBe(1);
    expect(health?.quiet_device_count).toBe(1);
    expect(health?.reasons).toEqual([
      'Trojan.Generic on globex-app-01',
      'globex-app-01',
    ]);
  });

  it('is still scoped: a client administrator sees no other client', async () => {
    expect(await healthOf(IDS.acmeAdmin, IDS.orgGlobex)).toBeUndefined();
  });
});
