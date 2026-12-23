import { withTenant } from '@/lib/db/client';
import {
  ActivityWidget, ClientHealthWidget, ExpirationsWidget, FavoritesWidget, RecentlyViewedWidget,
  type ActivityRow, type ClientHealthRow, type UpcomingRow,
  SyncStatusWidget,
  UsageSummaryWidget,
} from '@/components/widgets';
import { QuickActionsWidget } from '@/components/widgets/quick-actions';
import { isClientRole } from '@/lib/ui/roles';
import { GLOBAL_ASSET_NODE_TYPES } from '@/lib/global/lists';
import { listFavorites, listRecent } from '@/lib/workspace/queries';
import { listMyTasks } from '@/lib/sops/queries';
import { listInbox, unreadCount } from '@/lib/notifications/inbox';
import {
  getSentinelOneOverview, listDevicesNeedingAttention, listExpiring, listIntegrationHealth,
} from '@/lib/workspace/dashboard-data';
import { SentinelOneThreatsWidget } from '@/components/widgets/sentinelone-threats';
import { DeviceLifecycleWidget } from '@/components/widgets/device-lifecycle';
import { loadLifecycleDevices, summarise } from '@/lib/lifecycle/queries';
import { NetworkMapWidget } from '@/components/widgets/network-map';
import { getNetworkMap } from '@/lib/workspace/network-map-data';
import { HostDiskWidget } from '@/components/widgets/host-disk';
import { readHostDisk } from '@/lib/system/disk';
import { shownOutcome } from '@/lib/ui/audit-event';
import {
  DeviceAttentionWidget, ExpiringDomainsWidget, ExpiringWarrantiesWidget,
  IntegrationHealthWidget, MyTasksWidget, NotificationsWidget,
} from '@/components/widgets/operations';
import type { WidgetKey } from '@/lib/workspace/widgets';

/**
 * One dashboard widget: its own query, in its own transaction, rendered when
 * that query is done.
 *
 * WHY EACH WIDGET FETCHES ON ITS OWN (and no longer in the page).
 *
 * The page used to read every widget's data in one transaction, one statement
 * after another, and send nothing until the last had finished. The dashboard
 * therefore took as long as all of its widgets added together, and a click on
 * Dashboard looked like it had done nothing until then. Each widget now sits
 * in its own Suspense boundary (see page.tsx): the page shows at once, every
 * widget fills in as soon as its own data is ready, and a slow one holds up
 * only itself.
 *
 * Separate transactions are what let them run side by side; one transaction
 * runs one statement at a time. Each still opens its session context the
 * ordinary way, so RLS scopes every widget exactly as before.
 *
 * At most DASHBOARD_PARALLEL of them are in flight per page load (see
 * `limiter`), so a dashboard with fourteen widgets never takes fourteen of the
 * pool's connections and leaves the rest of the app waiting for one.
 */

/** How many widget transactions one dashboard load may have open at once. */
export const DASHBOARD_PARALLEL = 4;

export type Limiter = <T>(work: () => Promise<T>) => Promise<T>;

/** A plain counting semaphore, one per page load. */
export function limiter(max: number): Limiter {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T,>(work: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    active += 1;
    try {
      return await work();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}

export interface WidgetContext {
  actor: { tenantId: string; actorId: string; actorType: 'user' };
  roleKey: string;
  canConfigureRmm: boolean;
  /** From the fixed strip, which already counted it. */
  openTasks: number;
  run: Limiter;
}

interface HealthRow {
  organization_id: string; name: string; health: string;
  expired_count: number; critical_count: number; warning_count: number;
  threat_count: number; quiet_device_count: number;
  reasons: string[] | null;
}

interface UsageRow {
  organizations: string; secrets: string; assets: string;
  sites: string; contacts: string; attachments: string;
}

interface QuickClientRow {
  id: string; name: string; sites: { id: string; name: string }[];
}

interface UnifiSyncRow {
  id: string; name: string; organization_name: string; is_active: boolean;
  last_poll_at: Date | null; last_poll_ok: boolean | null; last_poll_error: string | null;
  poll_interval_seconds: number; consecutive_failures: number;
}

export async function DashboardWidget({ widget, ctx }: { widget: WidgetKey; ctx: WidgetContext }) {
  const node = await ctx.run(() => withTenant(ctx.actor, (tx) => load(widget, tx, ctx)));
  return node;
}

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];

async function load(key: WidgetKey, tx: Tx, ctx: WidgetContext): Promise<React.ReactNode> {
  switch (key) {
    case 'favorites':
      return <FavoritesWidget favorites={await listFavorites(tx)} />;

    case 'recently_viewed':
      return <RecentlyViewedWidget recent={await listRecent(tx, 8)} />;

    case 'expirations': {
      const upcoming = await tx<UpcomingRow[]>`
        SELECT id, organization_name, kind::text, label, expires_at, severity::text,
               days_remaining
        FROM v_expiration_dashboard
        WHERE days_remaining <= 45
        ORDER BY expires_at
        LIMIT 12
      `;
      return <ExpirationsWidget upcoming={upcoming} />;
    }

    case 'audit_activity': {
      const activity = await tx<(ActivityRow & { metadata: Record<string, unknown> | null })[]>`
        SELECT a.event_uid, a.occurred_at, a.actor_label, a.action, a.outcome::text, a.metadata,
               o.name AS organization_name
        FROM audit_log a
        LEFT JOIN organization o ON o.id = a.organization_id
        ORDER BY a.occurred_at DESC, a.chain_seq DESC
        LIMIT 10
      `;
      return (
        <ActivityWidget
          activity={activity.map(({ metadata, ...row }) => ({ ...row, outcome: shownOutcome({ ...row, metadata }) }))}
        />
      );
    }

    case 'client_health': {
      const health = await tx<HealthRow[]>`
        SELECT h.organization_id, h.organization_name AS name, h.health,
               h.expired_count, h.critical_count, h.warning_count,
               h.threat_count, h.quiet_device_count, h.reasons
        FROM v_client_health h
      `;
      const clients: ClientHealthRow[] = health.map((row) => ({
        organizationId: row.organization_id,
        name: row.name,
        health: row.health,
        expiredCount: row.expired_count,
        criticalCount: row.critical_count,
        warningCount: row.warning_count,
        threatCount: row.threat_count,
        quietDeviceCount: row.quiet_device_count,
        reasons: row.reasons,
      }));
      return <ClientHealthWidget clients={clients} />;
    }

    case 'usage_summary': {
      // Every count RLS lets this actor see, in one statement.
      const [usage] = await tx<UsageRow[]>`
        SELECT
          (SELECT count(*) FROM organization WHERE deleted_at IS NULL) AS organizations,
          (SELECT count(*) FROM asset_node
            WHERE archived_at IS NULL AND node_type = 'credential') AS secrets,
          (SELECT count(*) FROM asset_node
            WHERE archived_at IS NULL AND node_type = ANY (${GLOBAL_ASSET_NODE_TYPES as string[]}::node_type[])) AS assets,
          (SELECT count(*) FROM site WHERE deleted_at IS NULL AND archived_at IS NULL) AS sites,
          (SELECT count(*) FROM contact) AS contacts,
          (SELECT count(*) FROM attachment WHERE deleted_at IS NULL) AS attachments
      `;
      return (
        <UsageSummaryWidget
          totals={{
            organizations: Number(usage?.organizations ?? 0),
            secrets: Number(usage?.secrets ?? 0),
            assets: Number(usage?.assets ?? 0),
            sites: Number(usage?.sites ?? 0),
            contacts: Number(usage?.contacts ?? 0),
            attachments: Number(usage?.attachments ?? 0),
          }}
        />
      );
    }

    case 'quick_actions': {
      // The clients and their sites, so the quick-action panel can hand the
      // REAL create forms exactly what they expect. Archived clients are left
      // out: starting new work on one is not a thing somebody means to do.
      const quickClients = await tx<QuickClientRow[]>`
        SELECT o.id, o.name,
               coalesce(
                 jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name)
                           ORDER BY s.name) FILTER (WHERE s.id IS NOT NULL),
                 '[]'::jsonb) AS sites
        FROM organization o
        LEFT JOIN site s ON s.organization_id = o.id AND s.deleted_at IS NULL
        WHERE o.deleted_at IS NULL AND o.archived_at IS NULL
        GROUP BY o.id, o.name
        ORDER BY o.is_msp_internal, o.name
      `;
      return (
        <QuickActionsWidget
          canWrite={!isClientRole(ctx.roleKey)}
          clients={quickClients.map((c) => ({ id: c.id, name: c.name, sites: c.sites }))}
        />
      );
    }

    case 'sync_status': {
      const mappings = await tx<UnifiSyncRow[]>`
        SELECT id, name, organization_name, is_active, last_poll_at, last_poll_ok,
               last_poll_error, poll_interval_seconds, consecutive_failures
        FROM helm.unifi_mappings()
        ORDER BY organization_name, name
      `;
      return (
        <SyncStatusWidget
          mappings={mappings.map((m) => ({
            id: m.id,
            name: m.name,
            organizationName: m.organization_name,
            isActive: m.is_active,
            lastPollAt: m.last_poll_at,
            lastPollOk: m.last_poll_ok,
            lastPollError: m.last_poll_error,
            pollIntervalSeconds: m.poll_interval_seconds,
            consecutiveFailures: m.consecutive_failures,
          }))}
        />
      );
    }

    case 'integration_health':
      return <IntegrationHealthWidget rows={await listIntegrationHealth(tx)} />;

    case 'device_attention': {
      const devices = await listDevicesNeedingAttention(tx, 25);
      return <DeviceAttentionWidget rows={devices.rows} total={devices.total} />;
    }

    case 'expiring_domains': {
      const domains = await listExpiring(tx, 'domain_registration', 90, 8);
      return <ExpiringDomainsWidget rows={domains.rows} total={domains.total} />;
    }

    case 'expiring_warranties': {
      const warranties = await listExpiring(tx, 'device_warranty', 90, 8);
      return <ExpiringWarrantiesWidget rows={warranties.rows} total={warranties.total} />;
    }

    case 'notifications': {
      const unread = await unreadCount(tx);
      const inbox = unread > 0
        ? (await listInbox(tx, 20)).filter((item) => !item.read).slice(0, 6)
        : [];
      return <NotificationsWidget items={inbox} unread={unread} />;
    }

    case 'my_tasks':
      return <MyTasksWidget tasks={await listMyTasks(tx, { limit: 6 })} open={ctx.openTasks} />;

    case 'sentinelone_threats':
      return (
        <SentinelOneThreatsWidget
          overview={await getSentinelOneOverview(tx)}
          canConfigure={ctx.canConfigureRmm}
        />
      );

    case 'device_lifecycle': {
      const devices = await loadLifecycleDevices(tx);
      const lifecycle = summarise(devices);
      return (
        <DeviceLifecycleWidget
          total={lifecycle.total}
          clients={lifecycle.clients}
          windows10={devices.filter((d) => d.lifecycle.os.isWindows10).length}
        />
      );
    }

    case 'network_map':
      return <NetworkMapWidget data={await getNetworkMap(tx)} />;

    case 'host_disk':
      return <HostDiskWidget view={await readHostDisk(tx)} />;
  }
}
