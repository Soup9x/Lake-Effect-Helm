import { z } from 'zod';
import { readJson, tenantRoute } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { readDeviceChecks } from '@/lib/devices/checkins';

/**
 * A device's check-in hints (1500): GET reads them, POST dismisses or
 * restores one ("not a duplicate", "not this location", "ignore until it
 * checks in again"). The hints are worked out on read; only the answer is
 * stored, in device_check_dismissal, under the caller's RLS.
 */
const KEY = /^(duplicate:[0-9a-f-]{36}|location:[0-9a-f-]{36}|location:ip:[0-9.]{7,15}|client:[0-9a-f-]{36}|stale:[0-9TZ:.-]{4,30}|stale:never)$/;

const schema = z.object({
  action: z.enum(['dismiss', 'restore']),
  key: z.string().regex(KEY, 'not a check key'),
});

function deviceIdOf(params: Record<string, string>): string {
  const id = z.guid().safeParse(params.deviceId);
  if (!id.success) throw ApiError.invalid('not a device id');
  return id.data;
}

export const GET = tenantRoute(
  async ({ tx, params }) => readDeviceChecks(tx, deviceIdOf(params)),
  { permissions: ['asset:read'] },
);

export const POST = tenantRoute(
  async ({ tx, request, params, identity }) => {
    const deviceId = deviceIdOf(params);
    const body = await readJson(request, (raw) => {
      const result = schema.safeParse(raw);
      if (!result.success) throw ApiError.invalid('invalid request', { issues: zodIssues(result.error) });
      return result.data;
    });

    const [node] = await tx<{ organization_id: string }[]>`
      SELECT organization_id FROM asset_node
      WHERE id = ${deviceId}::uuid AND node_type = 'device' AND archived_at IS NULL
    `;
    if (!node) throw ApiError.notFound('no such configuration');

    // "Not a duplicate" is said about a pair, so it is written both ways round.
    const pairs: { node: string; key: string }[] = [{ node: deviceId, key: body.key }];
    if (body.key.startsWith('duplicate:')) {
      const other = body.key.slice('duplicate:'.length);
      const [found] = await tx<{ id: string }[]>`
        SELECT id FROM asset_node
        WHERE id = ${other}::uuid AND organization_id = ${node.organization_id}::uuid AND node_type = 'device'
      `;
      if (!found) throw ApiError.invalid('the other device is not one of this client’s');
      pairs.push({ node: other, key: `duplicate:${deviceId}` });
    }

    for (const p of pairs) {
      if (body.action === 'dismiss') {
        await tx`
          INSERT INTO device_check_dismissal (tenant_id, organization_id, node_id, key, dismissed_by)
          VALUES (helm.require_tenant_id(), ${node.organization_id}::uuid, ${p.node}::uuid, ${p.key},
                  (SELECT id FROM app_user WHERE id = ${identity.actorId}::uuid))
          ON CONFLICT (node_id, key) DO NOTHING
        `;
      } else {
        await tx`DELETE FROM device_check_dismissal WHERE node_id = ${p.node}::uuid AND key = ${p.key}`;
      }
    }

    await tx`
      SELECT helm.audit(
        ${body.action === 'dismiss' ? 'device.check_dismissed' : 'device.check_restored'},
        'asset_node', ${deviceId}::uuid, 'success'::audit_outcome,
        ${node.organization_id}::uuid, ${deviceId}::uuid, NULL::text,
        ${tx.json({ key: body.key })}::jsonb)
    `;

    return readDeviceChecks(tx, deviceId);
  },
  { permissions: ['asset:write'] },
);

export const dynamic = 'force-dynamic';
