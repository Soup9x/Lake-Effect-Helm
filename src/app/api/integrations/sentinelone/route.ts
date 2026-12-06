import { z } from 'zod';
import { readJson, tenantRoute } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { getSecretService } from '@/lib/services';
import { SentinelOneError, listSites, normalizeConsoleUrl, tokenExpiresAt } from '@/lib/sentinelone/client';
import { readSentinelOneSettings } from '@/lib/sentinelone/queries';
import { siteRecord } from '@/lib/sentinelone/sites';

/**
 * The SentinelOne connection (1340), as Action1's (1160):
 *
 * GATED ON integration:rmm:manage, here and again inside
 * helm.set_sentinelone_connection(), which is the check that holds.
 *
 * A NEW TOKEN IS TRIED BEFORE IT IS SAVED, and the sites SentinelOne lists
 * are recorded at the same time, so they can be mapped straight away.
 *
 * THE TOKEN GOES INTO `secret` in the MSP's own organisation, as an elevated
 * API key whose reveal floor never locks the sync worker out. The trigger in
 * 1340 refuses any other home.
 */

/** system_sync's rank. The stored floor must never lock the worker out. */
const SYNC_ROLE_RANK = 80;

const schema = z.object({
  consoleUrl: z.string().trim().min(1).max(300),
  /** Absent keeps the stored token. */
  apiToken: z.string().trim().min(20).max(2000).optional(),
  syncEnabled: z.boolean(),
  intervalMinutes: z.number().int().min(15).max(1440),
});

export const GET = tenantRoute(async ({ tx }) => readSentinelOneSettings(tx));

export const PUT = tenantRoute(
  async ({ tx, request, session }) => {
    const body = await readJson(request, (raw) => {
      const result = schema.safeParse(raw);
      if (!result.success) {
        throw ApiError.invalid('invalid SentinelOne settings', { issues: zodIssues(result.error) });
      }
      return result.data;
    });

    const baseUrl = normalizeConsoleUrl(body.consoleUrl);
    if (!baseUrl) {
      throw ApiError.invalid('that is not a SentinelOne console address', {
        remedy: 'Use the address you sign in at, like https://usea1-yourmsp.sentinelone.net.',
      });
    }

    const current = await readSentinelOneSettings(tx);
    if (!current.connection?.tokenSet && body.apiToken === undefined) {
      throw ApiError.invalid('the API token is needed the first time SentinelOne is set up');
    }
    if (current.connection && body.apiToken === undefined && current.connection.baseUrl !== baseUrl) {
      throw ApiError.invalid('enter the API token again when changing the console address, so they can be tried together');
    }

    let secretId: string | null = null;
    let expiresAt: string | null = null;
    let sites: ReturnType<typeof siteRecord>[] | null = null;

    if (body.apiToken !== undefined) {
      try {
        const target = { baseUrl, apiToken: body.apiToken };
        sites = (await listSites(target)).map(siteRecord);
        expiresAt = await tokenExpiresAt(target);
      } catch (error) {
        if (error instanceof SentinelOneError) {
          throw ApiError.invalid(`${error.message}. Nothing was saved.`, {
            kind: error.kind,
            ...(error.remedy ? { remedy: error.remedy } : {}),
          });
        }
        throw error;
      }

      const [internal] = await tx<{ id: string }[]>`
        SELECT id FROM organization WHERE is_msp_internal AND deleted_at IS NULL LIMIT 1
      `;
      if (!internal) {
        throw ApiError.invalid('this MSP has no internal organisation to keep the token in', {
          remedy: 'Mark your own organisation as the MSP\'s on the server; see docs/deployment/on-premises.md §6.',
        });
      }

      const created = await getSecretService().createInTransaction(
        tx,
        { tenantId: session.tenantId, actorId: session.actorId, actorType: session.actorType },
        {
          organizationId: internal.id,
          kind: 'api_key',
          label: 'SentinelOne API token',
          sensitivity: 'elevated',
          minRoleRank: Math.min(session.roleRank, SYNC_ROLE_RANK),
          requiresReason: false,
        },
        body.apiToken,
      );
      secretId = created.secretId;
    }

    const [saved] = await tx<{ set_sentinelone_connection: string }[]>`
      SELECT helm.set_sentinelone_connection(
        ${baseUrl}, ${secretId}::uuid, ${body.syncEnabled}, ${body.intervalMinutes}, ${expiresAt}::timestamptz)
    `;
    if (!saved?.set_sentinelone_connection) throw ApiError.invalid('the SentinelOne connection could not be saved');

    if (sites) {
      await tx`
        SELECT helm.record_sentinelone_sites(${saved.set_sentinelone_connection}::uuid, ${tx.json(sites as never)})
      `;
    }

    return {
      ...(await readSentinelOneSettings(tx)),
      ...(sites ? { tested: { sites: sites.length } } : {}),
    };
  },
  { permissions: ['integration:rmm:manage'] },
);

export const dynamic = 'force-dynamic';
