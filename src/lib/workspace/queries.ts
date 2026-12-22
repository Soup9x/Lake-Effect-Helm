/**
 * Reads and writes for the per-user workspace.
 *
 * Every function here takes a transaction that already carries the session
 * context, and NONE of them takes a user id. The acting user comes from
 * helm.current_actor_id() inside the RLS policy, so "read somebody else's
 * favourites" is not a thing these functions can be asked to do — it is
 * unexpressible rather than merely unauthorised.
 */
import type { HelmTx } from '../db/client';
import {
  builtInLayout, readLayout, readPlacement, readWide, wideOf, type DashboardLayout,
} from './widgets';

export interface FavoriteClient {
  organizationId: string;
  name: string;
  health: string;
  expiredCount: number;
  criticalCount: number;
  warningCount: number;
  threatCount: number;
  quietDeviceCount: number;
  reasons: string[] | null;
}

export interface RecentItem {
  kind: 'client' | 'asset';
  id: string;
  href: string;
  name: string;
  /** The client an asset belongs to. Null on a client's own row. */
  context: string | null;
  viewedAt: Date;
}

export async function listFavorites(tx: HelmTx): Promise<FavoriteClient[]> {
  const rows = await tx<
    {
      organization_id: string; name: string; health: string;
      expired_count: number; critical_count: number; warning_count: number;
      threat_count: number; quiet_device_count: number;
      reasons: string[] | null;
    }[]
  >`
    SELECT o.id AS organization_id, o.name,
           coalesce(h.health, 'green') AS health,
           coalesce(h.expired_count, 0)  AS expired_count,
           coalesce(h.critical_count, 0) AS critical_count,
           coalesce(h.warning_count, 0)  AS warning_count,
           coalesce(h.threat_count, 0)   AS threat_count,
           coalesce(h.quiet_device_count, 0) AS quiet_device_count,
           h.reasons
    FROM user_favorite f
    JOIN organization o ON o.id = f.organization_id
    LEFT JOIN v_client_health h ON h.organization_id = o.id
    WHERE o.deleted_at IS NULL
    ORDER BY o.name
  `;
  return rows.map((r) => ({
    organizationId: r.organization_id,
    name: r.name,
    health: r.health,
    expiredCount: r.expired_count,
    criticalCount: r.critical_count,
    warningCount: r.warning_count,
    threatCount: r.threat_count,
    quietDeviceCount: r.quiet_device_count,
    reasons: r.reasons,
  }));
}

export async function favoriteIds(tx: HelmTx): Promise<Set<string>> {
  const rows = await tx<{ organization_id: string }[]>`
    SELECT organization_id FROM user_favorite
  `;
  return new Set(rows.map((r) => r.organization_id));
}

export async function isFavorite(tx: HelmTx, organizationId: string): Promise<boolean> {
  const [row] = await tx<{ n: number }[]>`
    SELECT count(*)::int AS n FROM user_favorite
    WHERE organization_id = ${organizationId}::uuid
  `;
  return (row?.n ?? 0) > 0;
}

/**
 * Pin or unpin, and report what the state became.
 *
 * The INSERT names tenant_id from helm.current_tenant_id() rather than from the
 * caller: the WITH CHECK would refuse anything else anyway, and threading a
 * tenant id through an interface that has one in the session context is how the
 * wrong one eventually gets threaded.
 */
export async function setFavorite(
  tx: HelmTx,
  organizationId: string,
  pinned: boolean,
): Promise<boolean> {
  if (pinned) {
    await tx`
      INSERT INTO user_favorite (tenant_id, user_id, organization_id)
      VALUES (helm.current_tenant_id(), helm.current_actor_id(), ${organizationId}::uuid)
      ON CONFLICT (tenant_id, user_id, organization_id) DO NOTHING
    `;
  } else {
    await tx`DELETE FROM user_favorite WHERE organization_id = ${organizationId}::uuid`;
  }
  return pinned;
}

/**
 * Record that the acting user opened something.
 *
 * Fire-and-forget from the caller's point of view: a page that fails to render
 * because it could not write a history row would be trading the thing somebody
 * asked for against a convenience. helm.record_view() already returns quietly
 * for a non-person actor; this swallows the rest, because the one remaining
 * failure mode is not worth a 500 on a page that otherwise worked.
 *
 * THE SAVEPOINT IS WHAT MAKES THAT TRUE, and a bare try/catch made it false.
 *
 * Both callers — the client page and the asset page — call this INSIDE the
 * transaction `withTenant` opened, and before the queries that actually render
 * the page. In Postgres a failed statement aborts its whole transaction: every
 * statement after it fails with 25P02, "current transaction is aborted",
 * until a rollback. Catching the error in JavaScript does not undo that. So
 * swallowing it here did the exact opposite of what it was written to do — one
 * unwritable history row turned into six failed queries and a 500 on every
 * client and asset page, with the catch hiding the cause and the log showing
 * only the meaningless 25P02 from whichever query ran first.
 *
 * Rolling back to a savepoint is the one thing that recovers an aborted
 * transaction without discarding it. The write is attempted inside one, so a
 * failure costs exactly the history row it was trying to write.
 *
 * Not hypothetical: a client whose organisation row is deleted between the
 * page's read and this write violates user_recent_view's foreign key, which is
 * enough.
 *
 * THE PAGE DOES NOT WAIT FOR THE DISK. This row is the only durable write in
 * those read-only transactions, and it made every client and asset page wait at
 * COMMIT for Postgres to flush it, which on a busy or slow disk is most of the
 * page's time. synchronous_commit off, for this transaction only, lets the
 * commit return first; a server crash could lose the last fraction of a second
 * of somebody's history and nothing else. So do not call this in a transaction
 * that also writes something that has to survive.
 */
export async function recordView(
  tx: HelmTx,
  target: { organizationId: string } | { nodeId: string },
): Promise<void> {
  try {
    await tx.savepoint(async (sp) => {
      if ('organizationId' in target) {
        await sp`SELECT helm.record_view(${target.organizationId}::uuid, NULL)`;
      } else {
        await sp`SELECT helm.record_view(NULL, ${target.nodeId}::uuid)`;
      }
      await sp`SET LOCAL synchronous_commit = off`;
    });
  } catch {
    // Deliberately silent, and now safely so: the savepoint has been rolled
    // back, so the caller's transaction is intact and its queries still run.
  }
}

/**
 * The recent list, newest first.
 *
 * Two UNIONed halves rather than one query with a CASE, because a client and an
 * asset need different joins to get a name and each half stays readable. The
 * table prunes itself to 50 on write; the interface asks for ten.
 */
export async function listRecent(tx: HelmTx, limit = 10): Promise<RecentItem[]> {
  const rows = await tx<
    { kind: string; id: string; name: string; context: string | null; viewed_at: Date }[]
  >`
    SELECT 'client' AS kind, o.id::text, o.name, NULL::text AS context, r.viewed_at
    FROM user_recent_view r
    JOIN organization o ON o.id = r.organization_id
    WHERE r.organization_id IS NOT NULL AND o.deleted_at IS NULL
    UNION ALL
    SELECT 'asset' AS kind, n.id::text, n.name, o.name AS context, r.viewed_at
    FROM user_recent_view r
    JOIN asset_node n ON n.id = r.node_id
    JOIN organization o ON o.id = n.organization_id
    WHERE r.node_id IS NOT NULL AND n.archived_at IS NULL
    ORDER BY viewed_at DESC
    LIMIT ${limit}
  `;
  return rows.map((r) => ({
    kind: r.kind === 'client' ? 'client' : 'asset',
    id: r.id,
    href: r.kind === 'client' ? `/organizations/${r.id}` : `/assets/${r.id}`,
    name: r.name,
    context: r.context,
    viewedAt: r.viewed_at,
  }));
}

/**
 * The acting user's recent views WITHIN one client — assets only.
 *
 * ASSETS ONLY, AND NOT THE CLIENT ITSELF. Opening the client page calls
 * recordView() for the organisation, so the organisation's own row is in
 * user_recent_view by the time this runs. listRecent() above UNIONs a client
 * half with an asset half and would therefore lead with it on every load: a
 * list whose top item is always "the page you are looking at".
 *
 * The INNER JOIN is what excludes it — an organisation's history row has
 * node_id NULL, and NULL matches no asset_node id. The `r.node_id IS NOT NULL`
 * below is redundant with that and kept for the same reason listRecent() has
 * one: it says which half of the table this query is about.
 *
 * No user id, like everything else in this file — user_recent_view's RLS
 * resolves the actor from helm.current_actor_id(), so this cannot be pointed at
 * somebody else's history. The organisation id narrows WHICH of the caller's
 * own views come back, and is not an authorisation argument: `helm.org_in_scope`
 * already decided whether this client is readable at all.
 */
export async function listRecentInOrganization(
  tx: HelmTx,
  organizationId: string,
  limit = 6,
): Promise<RecentItem[]> {
  const rows = await tx<{ id: string; name: string; node_type: string; viewed_at: Date }[]>`
    SELECT n.id::text, n.name, n.node_type::text, r.viewed_at
    FROM user_recent_view r
    JOIN asset_node n ON n.id = r.node_id
    WHERE r.node_id IS NOT NULL
      AND n.organization_id = ${organizationId}::uuid
      AND n.archived_at IS NULL
    ORDER BY r.viewed_at DESC
    LIMIT ${limit}
  `;
  return rows.map((r) => ({
    kind: 'asset',
    id: r.id,
    href: `/assets/${r.id}`,
    name: r.name,
    // The node type rather than the client's name: every row here belongs to
    // the client whose page this is, so repeating it on each line says nothing.
    context: r.node_type,
    viewedAt: r.viewed_at,
  }));
}

export interface ResolvedLayout extends DashboardLayout {
  /** Where it came from: this person's own, the team default, or Helm's. */
  source: 'personal' | 'tenant' | 'built_in';
}

/**
 * The layout to render: this person's own, else the team default an
 * administrator set (1230), else the built-in one.
 *
 * An empty saved layout is a choice — somebody who removed every widget. A
 * MISSING row is somebody who has never touched it, and only that case falls
 * through to a default.
 */
export async function getLayout(tx: HelmTx): Promise<ResolvedLayout> {
  // Personal RLS: this can only be the caller's own row.
  const [row] = await tx<{ widgets: unknown; wide: unknown; placement: unknown }[]>`
    SELECT widgets, wide, placement FROM user_dashboard
  `;
  if (row) return { ...resolve(row), source: 'personal' };
  const team = await readTenantDashboardDefault(tx);
  return { ...team.layout, source: team.set ? 'tenant' : 'built_in' };
}

export interface TenantDashboardDefault {
  layout: DashboardLayout;
  /** Whether an administrator has set one, or this is Helm's built-in. */
  set: boolean;
}

export async function readTenantDashboardDefault(tx: HelmTx): Promise<TenantDashboardDefault> {
  const [row] = await tx<{ widgets: unknown; wide: unknown; placement: unknown }[]>`
    SELECT widgets, wide, placement FROM tenant_dashboard_default
  `;
  if (!row) return { layout: builtInLayout(), set: false };
  return { layout: resolve(row), set: true };
}

/** A stored row as a layout. Placement (1420) wins; `wide` places older rows. */
function resolve(row: { widgets: unknown; wide: unknown; placement: unknown }): DashboardLayout {
  const widgets = readLayout(row.widgets);
  const placement = readPlacement(row.placement, widgets, readWide(row.wide, widgets));
  return { widgets, wide: wideOf(widgets, placement), placement };
}

/**
 * The layout as it will be stored: placement only for widgets on it, filled
 * in for any it does not mention, and `wide` derived from it so the two can
 * never disagree.
 */
export function normaliseLayout(layout: DashboardLayout): DashboardLayout {
  const placement = readPlacement(
    layout.placement, layout.widgets, layout.wide.filter((key) => layout.widgets.includes(key)),
  );
  return { widgets: layout.widgets, wide: wideOf(layout.widgets, placement), placement };
}

/**
 * `tx.json(widgets)`, NOT `JSON.stringify(widgets)`.
 *
 * postgres.js sends a plain JS string as a text parameter, so
 * `${JSON.stringify(['favorites'])}::jsonb` arrives as the jsonb SCALAR
 * `"[\"favorites\"]"` — a quoted string containing brackets, not an array.
 * helm.dashboard_layout_valid() then correctly reports it is not an array and
 * the CHECK constraint refuses it, which surfaces as a 500 on saving any
 * layout at all. `tx.json()` marks the value as JSON so the array arrives as
 * an array.
 *
 * The literal form in a psql prompt works, which is exactly why this was worth
 * a test that goes through the route rather than the SQL.
 */
export async function setLayout(tx: HelmTx, layout: DashboardLayout): Promise<DashboardLayout> {
  // Only the keys actually on the layout: a removed widget does not keep a
  // width or a column somebody can no longer see or change.
  const { widgets, wide, placement } = normaliseLayout(layout);
  await tx`
    INSERT INTO user_dashboard (tenant_id, user_id, widgets, wide, placement)
    VALUES (helm.current_tenant_id(), helm.current_actor_id(),
            ${tx.json(widgets)}::jsonb, ${tx.json(wide)}::jsonb, ${tx.json(placement as never)}::jsonb)
    ON CONFLICT (tenant_id, user_id)
      DO UPDATE SET widgets = EXCLUDED.widgets, wide = EXCLUDED.wide,
                    placement = EXCLUDED.placement
  `;
  return { widgets, wide, placement };
}

/** Forget this person's arrangement, so they see the team default again. */
export async function clearLayout(tx: HelmTx): Promise<ResolvedLayout> {
  await tx`DELETE FROM user_dashboard`;
  return getLayout(tx);
}

/** tenant:write, enforced by the route AND by the table's RLS policies. */
export async function setTenantDashboardDefault(
  tx: HelmTx,
  layout: DashboardLayout,
  actorId: string,
): Promise<DashboardLayout> {
  const { widgets, wide, placement } = normaliseLayout(layout);
  await tx`
    INSERT INTO tenant_dashboard_default (tenant_id, widgets, wide, placement, updated_by)
    VALUES (helm.current_tenant_id(), ${tx.json(widgets)}::jsonb,
            ${tx.json(wide)}::jsonb, ${tx.json(placement as never)}::jsonb, ${actorId}::uuid)
    ON CONFLICT (tenant_id) DO UPDATE
      SET widgets = EXCLUDED.widgets, wide = EXCLUDED.wide, placement = EXCLUDED.placement,
          updated_by = EXCLUDED.updated_by
  `;
  return { widgets, wide, placement };
}

/** Back to Helm's built-in default for everybody who has not arranged their own. */
export async function clearTenantDashboardDefault(tx: HelmTx): Promise<void> {
  await tx`DELETE FROM tenant_dashboard_default`;
}
