import { z } from 'zod';
import { readJson, tenantRoute } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { readNetworkSketch } from '@/lib/network-sketch/queries';
import { dismissableKeys, intToIp, ipToInt, isPrivate, isPublic, networkOf, parseCidr } from '@/lib/network-sketch/infer';
import { draftDiagram } from '@/lib/network-sketch/diagram';

/**
 * GET  /api/organizations/{id}/network-sketch — the client's suggested networks.
 * POST /api/organizations/{id}/network-sketch — act on one suggestion.
 *
 * Every action is one an ordinary form already allows (a Network entry, a
 * location's public IPs, a diagram): this route only fills them in from the
 * sketch, so asset:write, the same permission as those forms. RLS decides the
 * client, as everywhere.
 */

const orgId = (params: Record<string, string | undefined>) => {
  const id = params.organizationId;
  if (!id || !z.guid().safeParse(id).success) throw ApiError.invalid('organizationId must be a UUID');
  return id;
};

export const GET = tenantRoute(async ({ tx, params }) => {
  return readNetworkSketch(tx, orgId(params));
});

const ipv4 = z.string().trim().refine((v) => ipToInt(v) !== null, 'not an IPv4 address');

const actionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('add_subnet'),
    cidr: z.string().trim().max(18),
    gateway: ipv4.nullable().optional(),
    siteId: z.guid().nullable().optional(),
    name: z.string().trim().min(1).max(200).optional(),
  }),
  z.object({ action: z.literal('use_gateway'), networkId: z.guid(), gateway: ipv4 }),
  z.object({ action: z.literal('add_public_ip'), siteId: z.guid(), ip: ipv4 }),
  z.object({ action: z.literal('dismiss'), key: z.string().min(5).max(120) }),
  z.object({ action: z.literal('restore'), key: z.string().min(5).max(120) }),
  z.object({
    action: z.literal('draft_diagram'),
    locationKey: z.string().min(4).max(80),
    siteId: z.guid().nullable().optional(),
    name: z.string().trim().min(1).max(200).optional(),
  }),
]);

export const POST = tenantRoute(
  async ({ tx, request, params, identity }) => {
    const organizationId = orgId(params);
    const body = await readJson(request, (raw) => {
      const result = actionSchema.safeParse(raw);
      if (!result.success) throw ApiError.invalid('invalid action', { issues: zodIssues(result.error) });
      return result.data;
    });

    const [org] = await tx`SELECT 1 FROM organization WHERE id = ${organizationId}::uuid`;
    if (!org) throw ApiError.notFound('no such client');

    switch (body.action) {
      case 'add_subnet': {
        const range = parseCidr(body.cidr);
        if (!range || !body.cidr.includes('/') || range.prefix < 8 || !isPrivate(range.base)) {
          throw ApiError.invalid('not a private address range — e.g. 192.168.1.0/24');
        }
        const cidr = `${intToIp(range.base)}/${range.prefix}`;
        const gateway = body.gateway ?? null;
        if (gateway) {
          if (networkOf(ipToInt(gateway)!, range.prefix) !== range.base) {
            throw ApiError.invalid('the gateway is not inside that range');
          }
        }
        let node: { id: string } | undefined;
        try {
          [node] = await tx<{ id: string }[]>`
            INSERT INTO asset_node (
              tenant_id, organization_id, site_id, node_type, name, description,
              criticality, status, is_internal_only, tags, created_by, updated_by)
            VALUES (
              ${identity.tenantId}::uuid, ${organizationId}::uuid, ${body.siteId ?? null}::uuid,
              'network', ${body.name ?? `LAN ${cidr}`},
              ${'Added from the network sketch (what the client’s machines report).'},
              3, 'active', false, ${[]}::text[],
              ${identity.actorId}::uuid, ${identity.actorId}::uuid)
            RETURNING id
          `;
        } catch (error) {
          if ((error as { code?: string }).code === '23503') throw ApiError.invalid('no such location');
          throw error;
        }
        if (!node) throw ApiError.conflict('the network could not be added');
        await tx`
          INSERT INTO network (id, tenant_id, node_type, kind, cidr, gateway)
          VALUES (${node.id}::uuid, ${identity.tenantId}::uuid, 'network', 'subnet',
                  ${cidr}::cidr, ${gateway}::inet)
        `;
        return { networkId: node.id };
      }

      case 'use_gateway': {
        try {
          const updated = await tx`
            UPDATE network net SET gateway = ${body.gateway}::inet
            FROM asset_node n
            WHERE net.id = ${body.networkId}::uuid AND n.id = net.id
              AND n.organization_id = ${organizationId}::uuid
            RETURNING net.id
          `;
          if (updated.length === 0) throw ApiError.notFound('no such network');
          await tx`UPDATE asset_node SET updated_by = ${identity.actorId}::uuid, updated_at = now()
                   WHERE id = ${body.networkId}::uuid`;
        } catch (error) {
          if ((error as { code?: string }).code === '23514') throw ApiError.invalid('that gateway is not inside the network’s range');
          throw error;
        }
        return { ok: true };
      }

      case 'add_public_ip': {
        if (!isPublic(ipToInt(body.ip)!)) throw ApiError.invalid('that is not a public address');
        const updated = await tx`
          UPDATE site
          SET public_ips = CASE WHEN ${body.ip}::inet <<= ANY(public_ips) THEN public_ips
                                ELSE array_append(public_ips, ${body.ip}::inet) END,
              updated_by = ${identity.actorId}::uuid
          WHERE id = ${body.siteId}::uuid AND organization_id = ${organizationId}::uuid AND deleted_at IS NULL
          RETURNING id
        `;
        if (updated.length === 0) throw ApiError.notFound('no such location');
        return { ok: true };
      }

      case 'dismiss':
      case 'restore': {
        if (body.action === 'dismiss') {
          // Only keys this sketch shows: the table is not a free-text notepad.
          const { sketch } = await readNetworkSketch(tx, organizationId);
          if (!dismissableKeys(sketch).has(body.key)) throw ApiError.invalid('no such suggestion');
          await tx`
            INSERT INTO network_sketch_dismissal (tenant_id, organization_id, key, dismissed_by)
            VALUES (${identity.tenantId}::uuid, ${organizationId}::uuid, ${body.key}, ${identity.actorId}::uuid)
            ON CONFLICT (organization_id, key) DO NOTHING
          `;
        } else {
          await tx`DELETE FROM network_sketch_dismissal
                   WHERE organization_id = ${organizationId}::uuid AND key = ${body.key}`;
        }
        return { ok: true };
      }

      case 'draft_diagram': {
        const { sketch, sites } = await readNetworkSketch(tx, organizationId);
        const location = sketch.locations.find((l) => l.key === body.locationKey);
        if (!location) throw ApiError.notFound('that location is no longer in the sketch');
        const siteId = body.siteId === undefined ? location.site?.id ?? null : body.siteId;
        const siteName = siteId ? sites.find((s) => s.id === siteId)?.name : null;
        const wan = location.publicIps[0]?.ip;
        const name = body.name ?? `${siteName ?? (wan ? `Site behind ${wan}` : 'Network')} (from SentinelOne)`;

        let diagram: { id: string } | undefined;
        try {
          [diagram] = await tx<{ id: string }[]>`
            INSERT INTO network_diagram (
              tenant_id, organization_id, site_id, name, description, is_internal_only, created_by, updated_by)
            VALUES (
              ${identity.tenantId}::uuid, ${organizationId}::uuid, ${siteId}::uuid, ${name.slice(0, 200)},
              ${'A starter drawing from the network sketch: the ranges and gateways the client’s machines report. Check it on site; VLAN numbers and switches are not reported, so add them by hand.'},
              true, ${identity.actorId}::uuid, ${identity.actorId}::uuid)
            RETURNING id
          `;
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (code === '23503' || code === '23514') throw ApiError.invalid('no such location for this client');
          throw error;
        }
        if (!diagram) throw ApiError.conflict('the diagram could not be created');

        const draft = draftDiagram(location);
        const ids = new Map<string, string>();
        for (const box of draft.boxes) {
          const [row] = await tx<{ id: string }[]>`
            INSERT INTO topology_node (
              tenant_id, diagram_id, asset_node_id, label, ip_address, subnet, device_type, pos_x, pos_y)
            VALUES (
              helm.require_tenant_id(), ${diagram.id}::uuid, ${box.assetNodeId ?? null}::uuid,
              ${box.label}, ${box.ipAddress ?? null}, ${box.subnet ?? null},
              ${box.deviceType}::topology_device_type, ${box.x}, ${box.y})
            RETURNING id
          `;
          if (row) ids.set(box.ref, row.id);
        }
        for (const line of draft.lines) {
          const from = ids.get(line.from);
          const to = ids.get(line.to);
          if (!from || !to) continue;
          await tx`
            INSERT INTO topology_link (tenant_id, diagram_id, from_node_id, to_node_id, label)
            VALUES (helm.require_tenant_id(), ${diagram.id}::uuid, ${from}::uuid, ${to}::uuid,
                    ${line.label ?? null})
          `;
        }
        return { diagramId: diagram.id };
      }
    }
  },
  { permissions: ['asset:write'] },
);

export const dynamic = 'force-dynamic';
