import Link from 'next/link';
import { Building2 } from 'lucide-react';
import { withTenant } from '@/lib/db/client';
import { actorOf, getServerIdentity } from '@/lib/auth/server-identity';
import { EmptyState, PageBody, PageHeader } from '@/components/app-shell';
import { Card, CardContent } from '@/components/ui/card';
import { NewOrganizationForm } from '@/components/new-organization-form';
import { ClientsTable, type ClientRow } from '@/components/clients-table';
import { ClientStrip } from '@/components/client-strip';
import { ClientFilters } from '@/components/client-filters';
import { isClientRole } from '@/lib/ui/roles';
import { favoriteIds, listFavorites, listRecent } from '@/lib/workspace/queries';
import { ACTIVE_STATUSES, RELATIONSHIP_KEYS } from '@/lib/ui/organization-relationship';
import { logoSrc } from '@/lib/ui/logo';

interface OrganizationQueryRow {
  id: string;
  name: string;
  status: string;
  relationship: string;
  is_msp_internal: boolean;
  industry: string | null;
  logo_url: string | null;
  /** First 16 hex digits of organization_logo's sha256, or null: no uploaded logo. */
  logo_version: string | null;
  tags: string[];
  site_count: string;
  asset_count: string;
  secret_count: string;
  health: string;
  expired_count: number;
  critical_count: number;
  warning_count: number;
  threat_count: number;
  quiet_device_count: number;
  reasons: string[] | null;
}

/**
 * The client list.
 *
 * Counts come from correlated subqueries rather than a wide join with GROUP BY:
 * each subquery is independently RLS-scoped, so an organisation a client user
 * cannot see contributes nothing anywhere, and there is no join fan-out to get
 * the asset count wrong.
 *
 * Health comes from v_client_health: expirations, SentinelOne threats and
 * devices not checking in (1550).
 *
 * ARCHIVED CLIENTS are absent by default and reachable by a filter, never
 * deleted. `?archived=1` shows only them, which is also the only place they can
 * be restored from — an archive you cannot open is a delete with extra steps.
 *
 * TYPE AND STATUS FILTER IN SQL; the text box filters in the browser. That
 * split is not an inconsistency: `?type=vendor` is a link somebody pastes into
 * a ticket and should return the same rows for everyone, while the text box is
 * a person narrowing what is already on their screen. The one that belongs in
 * the URL is the one that goes to the database.
 */
export default async function OrganizationsPage({
  searchParams,
}: {
  searchParams: Promise<{ archived?: string; q?: string; type?: string; status?: string }>;
}) {
  const identity = await getServerIdentity();
  const params = await searchParams;
  const showArchived = params.archived === '1';
  const query = params.q ?? '';

  // Unrecognised values are dropped rather than rejected: a stale link with a
  // type that has since been removed should show the list, not an error.
  const typeFilter =
    params.type && (RELATIONSHIP_KEYS as readonly string[]).includes(params.type)
      ? params.type
      : null;
  const activeFilter =
    params.status === 'active' ? true : params.status === 'inactive' ? false : null;

  const canWrite = !isClientRole(identity.roleKey);

  const { organizations, pinned, archivedCount, canDelete, recents, favorites } =
    await withTenant(actorOf(identity), async (tx, session) => {
      const rows = await tx<OrganizationQueryRow[]>`
      SELECT
        o.id, o.name, o.status::text, o.relationship::text AS relationship,
        o.is_msp_internal, o.industry, o.logo_url, o.tags,
        -- One bit per row rather than a join: the bytes are served by their own
        -- route and organization_logo is RLS-scoped in its own right, so a
        -- client this reader cannot see contributes nothing here either.
        (SELECT left(encode(l.content_sha256, 'hex'), 16) FROM organization_logo l
          WHERE l.organization_id = o.id) AS logo_version,
        (SELECT count(*) FROM site s
          WHERE s.organization_id = o.id AND s.deleted_at IS NULL AND s.archived_at IS NULL) AS site_count,
        (SELECT count(*) FROM asset_node n
          WHERE n.organization_id = o.id AND n.archived_at IS NULL) AS asset_count,
        (SELECT count(*) FROM v_secret_metadata m
          WHERE m.organization_id = o.id) AS secret_count,
        coalesce(h.health, 'green') AS health,
        coalesce(h.expired_count, 0) AS expired_count,
        coalesce(h.critical_count, 0) AS critical_count,
        coalesce(h.warning_count, 0) AS warning_count,
        coalesce(h.threat_count, 0) AS threat_count,
        coalesce(h.quiet_device_count, 0) AS quiet_device_count,
        h.reasons
      FROM organization o
      LEFT JOIN v_client_health h ON h.organization_id = o.id
      WHERE o.deleted_at IS NULL
        AND (${showArchived}::boolean = (o.archived_at IS NOT NULL))
        AND (${typeFilter}::text IS NULL OR o.relationship::text = ${typeFilter})
        AND (
          ${activeFilter}::boolean IS NULL
          OR (o.status::text = ANY(${ACTIVE_STATUSES as unknown as string[]})) = ${activeFilter}
        )
      ORDER BY o.is_msp_internal, o.name
    `;
      const [counted] = await tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM organization
      WHERE deleted_at IS NULL AND archived_at IS NOT NULL
    `;
      return {
        organizations: rows,
        pinned: await favoriteIds(tx),
        archivedCount: counted?.n ?? 0,
        // Permanent deletion is organization:delete — msp_only, and in the
        // shipped catalogue super_admin alone. Strictly above the asset:write
        // that archiving needs, which is the point.
        canDelete: session.permissions.includes('organization:delete'),
        // The strip is about getting back to work, so it ignores the filters
        // above: a vendor you opened an hour ago is still what you want.
        recents: showArchived ? [] : await listRecent(tx, 20),
        favorites: showArchived ? [] : await listFavorites(tx),
      };
    });

  // Pinned clients float to the top while no sort is active. See ClientsTable.
  const ordered = [
    ...organizations.filter((o) => pinned.has(o.id)),
    ...organizations.filter((o) => !pinned.has(o.id)),
  ];

  const clients: ClientRow[] = ordered.map((org) => ({
    id: org.id,
    name: org.name,
    status: org.status,
    relationship: org.relationship,
    isMspInternal: org.is_msp_internal,
    industry: org.industry,
    logoUrl: logoSrc(org.id, org.logo_version, org.logo_url),
    tags: org.tags,
    siteCount: Number(org.site_count),
    assetCount: Number(org.asset_count),
    secretCount: Number(org.secret_count),
    health: {
      health: org.health,
      expiredCount: org.expired_count,
      criticalCount: org.critical_count,
      warningCount: org.warning_count,
      threatCount: org.threat_count,
      quietDeviceCount: org.quiet_device_count,
      reasons: org.reasons,
    },
    pinned: pinned.has(org.id),
  }));

  // Logos for the strip, from the rows already fetched. The strip shows recents
  // that may be filtered out of the table above, so a miss here is normal and
  // falls back to initials rather than to nothing. Resolved through the same
  // helper as the table, so an uploaded logo wins in both places.
  const logos = new Map(
    organizations.map((o) => [o.id, logoSrc(o.id, o.logo_version, o.logo_url)]),
  );

  return (
    <>
      <PageHeader
        title={showArchived ? 'Archived clients' : 'Clients'}
        trail={showArchived ? [{ label: 'Clients', href: '/organizations' }] : []}
        description={
          showArchived
            ? 'Hidden from the client list and from search. Nothing has been deleted; select and restore to bring one back.'
            : 'Every organisation documented in this tenant, and what is in each.'
        }
        actions={
          <>
            {/*
              The way in to the coverage grid until L builds the Global landing
              page that collects it. Hidden from client-side roles on purpose:
              the grid is a cross-client overview, and for somebody who can see
              one organisation it is a single row — a page not worth a link.
            */}
            {!isClientRole(identity.roleKey) && !showArchived && (
              <Link
                href="/coverage"
                className="rounded-md border border-border px-3 py-1.5 text-sm text-ink-muted hover:text-ink"
              >
                Coverage
              </Link>
            )}
            {canWrite && !showArchived && <NewOrganizationForm />}
          </>
        }
      />
      <PageBody>
        {!showArchived && (
          <ClientStrip recents={recents} favorites={favorites} logos={logos} />
        )}

        <Card>
          <CardContent className="p-0">
            {clients.length === 0 ? (
              <>
                {/* The table (and its toolbar) is not drawn when nothing
                    matches, but the filters that caused that must stay
                    reachable, or there is no way back but editing the URL. */}
                {(showArchived || archivedCount > 0 || typeFilter || activeFilter !== null) && (
                  <div className="border-b border-canvas-border px-6 py-2.5">
                    <ClientFilters archived={showArchived} archivedCount={archivedCount} />
                  </div>
                )}
                <EmptyState
                icon={Building2}
                title={
                  showArchived
                    ? 'Nothing is archived'
                    : typeFilter || activeFilter !== null
                      ? 'No clients match these filters'
                      : 'No clients are visible'
                }
                description={
                  showArchived
                    ? 'Archived clients appear here and can be restored.'
                    : typeFilter || activeFilter !== null
                      ? 'Press Clear above to see the whole list.'
                      : 'Either none are documented yet, or your membership is scoped to organisations that no longer exist.'
                }
              />
              </>
            ) : (
              <ClientsTable
                clients={clients}
                query={query}
                canWrite={canWrite}
                canDelete={canDelete}
                archived={showArchived}
                archivedCount={archivedCount}
              />
            )}
          </CardContent>
        </Card>
      </PageBody>
    </>
  );
}
