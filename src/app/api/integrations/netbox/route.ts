import { z } from 'zod';
import { readJson, tenantRoute } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { getSecretService } from '@/lib/services';
import { FINGERPRINT, normaliseFingerprint } from '@/lib/net/pinned-https';
import { BASE_URL, NetBoxError, checkReadable, cleanToken, listSites, listTenants, readVersion, unreadable } from '@/lib/netbox/client';
import { siteRecord, tenantRecord } from '@/lib/netbox/networks';
import { readNetBoxSettings } from '@/lib/netbox/queries';

/**
 * The NetBox connection (1630), one for the whole MSP.
 *
 * GATED ON integration:network:manage, here and again in
 * helm.set_netbox_connection().
 *
 * A NEW TOKEN IS TRIED FIRST, through the certificate pin if one is given: the
 * version, then what every sync reads, so a missing permission is reported
 * to the person who can fix it. The tenants and sites are recorded at the same
 * time, so they can be matched straight away. If anything fails, nothing is
 * saved. A token that may read the networks but not the addresses, circuits or
 * providers is saved, and the answer names what it cannot read.
 *
 * THE TOKEN IS ASKED FOR AGAIN whenever the address or certificate changes, so
 * the stored one is only ever sent where it was first tried. The trigger in
 * 1630 holds the row to that whatever writes it.
 */

/** system_sync's rank: the stored floor must never lock the worker out. */
const SYNC_ROLE_RANK = 80;

const schema = z.object({
  baseUrl: z.string().trim()
    .transform((v) => v.replace(/\/+$/, ''))
    .pipe(z.string().regex(BASE_URL, 'an https address, like https://netbox.example.com')),
  /** Absent keeps the stored token. */
  apiToken: z.string().transform(cleanToken)
    .pipe(z.string().min(20).max(500).regex(/^[\x21-\x7e]+$/, 'a NetBox API token has no spaces')).optional(),
  /** The one certificate to trust, or null to trust this server's CAs. */
  tlsSha256: z.string().trim()
    .transform(normaliseFingerprint)
    .pipe(z.string().regex(FINGERPRINT, 'a SHA-256 fingerprint: 64 hex characters, colons allowed'))
    .nullable(),
  syncEnabled: z.boolean(),
  intervalMinutes: z.number().int().min(15).max(1440),
});

export const GET = tenantRoute(async ({ tx }) => readNetBoxSettings(tx));

export const PUT = tenantRoute(
  async ({ tx, request, session }) => {
    const body = await readJson(request, (raw) => {
      const result = schema.safeParse(raw);
      if (!result.success) throw ApiError.invalid('invalid NetBox settings', { issues: zodIssues(result.error) });
      return result.data;
    });

    const { connection } = await readNetBoxSettings(tx);
    if (!body.apiToken) {
      if (!connection) throw ApiError.invalid('the API token is needed the first time NetBox is set up');
      if (connection.baseUrl !== body.baseUrl || connection.tlsSha256 !== body.tlsSha256) {
        throw ApiError.invalid('enter the API token again when changing the address or certificate, so they can be tried together');
      }
    }

    let secretId: string | null = null;
    let tested: { version: string; tenants: number; sites: number; notReadable: string[] } | null = null;
    let lists: { tenants: ReturnType<typeof tenantRecord>[]; sites: ReturnType<typeof siteRecord>[] } | null = null;

    if (body.apiToken) {
      try {
        const target = { baseUrl: body.baseUrl, token: body.apiToken, pinnedSha256: body.tlsSha256, timeoutMs: 15_000 };
        const version = await readVersion(target);
        lists = {
          tenants: (await listTenants(target)).items.map(tenantRecord),
          sites: (await listSites(target)).items.map(siteRecord),
        };
        await checkReadable(target);
        tested = { version, tenants: lists.tenants.length, sites: lists.sites.length, notReadable: await unreadable(target) };
      } catch (error) {
        if (error instanceof NetBoxError) {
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
          label: 'NetBox API token',
          sensitivity: 'elevated',
          minRoleRank: Math.min(session.roleRank, SYNC_ROLE_RANK),
          requiresReason: false,
        },
        body.apiToken,
      );
      secretId = created.secretId;
    }

    const [saved] = await tx<{ id: string }[]>`
      SELECT helm.set_netbox_connection(
        ${body.baseUrl}, ${secretId}::uuid, ${body.tlsSha256}, ${body.syncEnabled}, ${body.intervalMinutes}) AS id
    `;
    if (lists && saved) {
      await tx`
        SELECT helm.record_netbox_lists(${saved.id}::uuid, ${tx.json(lists.tenants as never)}, ${tx.json(lists.sites as never)})
      `;
    }

    return { ...(await readNetBoxSettings(tx)), ...(tested ? { tested } : {}) };
  },
  { permissions: ['integration:network:manage'] },
);

/** Disconnect. The networks and locations it made stay; only the links go. */
export const DELETE = tenantRoute(
  async ({ tx }) => {
    const [row] = await tx<{ forgotten: boolean }[]>`SELECT helm.forget_netbox_connection() AS forgotten`;
    if (!row?.forgotten) throw ApiError.notFound('NetBox is not set up');
    return readNetBoxSettings(tx);
  },
  { permissions: ['integration:network:manage'] },
);

export const dynamic = 'force-dynamic';
