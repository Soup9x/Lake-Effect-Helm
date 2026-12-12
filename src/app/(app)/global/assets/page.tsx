import { withTenant } from '@/lib/db/client';
import { actorOf, getServerIdentity } from '@/lib/auth/server-identity';
import { CategoryGrid, type CategoryRecord } from '@/components/shell/category-grid';
import { LICENCE_SEAT_COLUMNS } from '@/lib/ui/licence-columns';
import { ViewHeader } from '@/components/shell/view-header';
import { GlobalListFilters } from '@/components/global-list-filters';
import {
  GLOBAL_ASSET_TYPES, GLOBAL_LIST_LIMIT, globalFilterOptions, listGlobalAssets, readAssetFilters,
} from '@/lib/global/lists';
import { NODE_STATUSES } from '@/lib/assets/statuses';
import { DEVICE_TYPES } from '@/lib/assets/detail-fields';
import { humanise } from '@/lib/ui/format';
import { isClientRole } from '@/lib/ui/roles';

export const dynamic = 'force-dynamic';

const TYPE_LABEL = new Map(GLOBAL_ASSET_TYPES.map((t) => [t.value, t.label]));
const DEVICE_TYPE_OPTIONS = DEVICE_TYPES.map((t) => ({ value: t, label: humanise(t) }));

/**
 * Every client's assets in one list, narrowed by client, location, type,
 * status, visibility and tag. Narrowed to Configurations it is what Global →
 * Configurations was (that page now redirects here): a device-type picker and
 * the OS, IP, serial and warranty columns (see src/lib/global/lists.ts for what is and is not in
 * it). The grid is the one a client's category pages use, so text filtering,
 * columns, archive and restore behave the same here.
 */
export default async function GlobalAssetsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const identity = await getServerIdentity();
  const filters = readAssetFilters(await searchParams);
  const canWrite = !isClientRole(identity.roleKey);

  const data = await withTenant(actorOf(identity), async (tx, session) => {
    const [rank] = await tx<{ rank: number }[]>`SELECT helm.current_role_rank() AS rank`;
    const [rows, options] = await Promise.all([
      listGlobalAssets(tx, filters),
      globalFilterOptions(tx, filters.client, filters.type ? [filters.type] : GLOBAL_ASSET_TYPES.map((t) => t.value)),
    ]);
    return {
      rows, options,
      actorRoleRank: rank?.rank ?? 0,
      canDelete: session.permissions.includes('asset:delete'),
    };
  });

  const devices = filters.type === 'device';
  const records = data.rows.map<CategoryRecord>((r) => ({
    id: r.id,
    name: r.name,
    href: `/assets/${r.id}`,
    secondary: devices && r.device_type
      ? humanise(r.device_type)
      : r.flexible_type_name ?? TYPE_LABEL.get(r.node_type) ?? r.node_type,
    type: r.status,
    extra: r.organization_name,
    internalOnly: r.is_internal_only,
    updatedAt: r.updated_at.toISOString(),
    updatedBy: r.updated_by_name,
    removeKind: 'node',
    nodeType: r.node_type,
    archived: r.archived,
    permissions: { internalOnly: r.is_internal_only },
    tags: r.tags,
    cells: {
      location: r.site_name,
      os: [r.operating_system, r.os_version].filter(Boolean).join(' ') || null,
      primaryIp: r.primary_ip,
      serial: r.serial_number,
      expires: r.warranty_expires_at ? r.warranty_expires_at.toISOString().slice(0, 10) : null,
      seatsUsed: r.seats_used == null ? null : String(r.seats_used),
      seatsPurchased: r.seats_purchased == null ? null : String(r.seats_purchased),
    },
  }));

  return (
    <>
      <ViewHeader
        trail={[{ label: 'Global', href: '/global' }]}
        title="Assets"
        description={data.rows.length >= GLOBAL_LIST_LIMIT
          ? `Showing the first ${GLOBAL_LIST_LIMIT}. Narrow the list with the filters below.`
          : devices
            ? 'Every client’s servers, network gear and endpoints.'
            : 'Every client’s documented assets, devices included. Choose Type → Configurations for device columns. Credentials have their own list.'}
      />
      <GlobalListFilters
        clients={data.options.clients}
        sites={data.options.sites}
        types={GLOBAL_ASSET_TYPES}
        typeLabel="Type"
        statuses={NODE_STATUSES}
        deviceTypes={DEVICE_TYPE_OPTIONS}
        tags={data.options.tags}
      />
      <CategoryGrid
        records={records}
        total={records.length}
        categoryLabel="Assets"
        canWrite={canWrite}
        canDelete={data.canDelete}
        labels={{ secondary: 'Type', type: 'Status', extra: 'Client' }}
        actorRoleRank={data.actorRoleRank}
        // Its own column choice once narrowed to devices, as the old
        // Configurations list had: hiding OS there should not hide it here.
        columnScope={devices ? 'global-configurations' : 'global-assets'}
        extraColumns={[
          ...(devices
            ? [
                { key: 'os', header: 'OS' },
                { key: 'primaryIp', header: 'Primary IP' },
                { key: 'serial', header: 'Serial number', secondary: true },
                { key: 'expires', header: 'Warranty expires', secondary: true },
              ]
            : []),
          { key: 'location', header: 'Location' },
          // Seats only mean something on licences, so they show when the list
          // is narrowed to Licences rather than as a dash on every other row.
          ...(filters.type === 'license' ? LICENCE_SEAT_COLUMNS : []),
        ]}
      />
    </>
  );
}
