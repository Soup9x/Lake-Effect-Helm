import Link from 'next/link';
import {
  AlertTriangle, Building2, CalendarClock, FileDown, KeyRound, Layers, ListChecks,
} from 'lucide-react';
import { Suspense } from 'react';
import { withTenant } from '@/lib/db/client';
import { actorOf, getServerIdentity } from '@/lib/auth/server-identity';
import { PageBody, PageHeader } from '@/components/app-shell';
import { Card, CardContent } from '@/components/ui/card';
import {
  DashboardBoard, DashboardEditToggle, DashboardLayoutProvider,
} from '@/components/dashboard-board';
import { SectionBoundary } from '@/components/section-boundary';
import { GLOBAL_ASSET_NODE_TYPES } from '@/lib/global/lists';
import { getLayout, readTenantDashboardDefault } from '@/lib/workspace/queries';
import { countMyOpenTasks } from '@/lib/sops/queries';
import { WIDGETS } from '@/lib/workspace/widgets';
import {
  DASHBOARD_PARALLEL, DashboardWidget, limiter, type WidgetContext,
} from './widget-content';
import type { WidgetKey } from '@/lib/workspace/widgets';

interface Counts {
  organizations: string;
  assets: string;
  secrets: string;
  expiring_30: string;
  expired: string;
  secret_exports_7d: string;
}

/**
 * The single pane of glass, arranged by whoever is looking at it.
 *
 * Every number here is scoped by RLS to what this actor may see, so a
 * client-side co-managed user gets their own organisation's counts from the
 * same query a super admin runs across every client. There is no "if client
 * then different query" branch, which is exactly the branch that eventually
 * gets the condition backwards.
 *
 * WHAT IS AND IS NOT A WIDGET.
 *
 * The two banners and the counter strip are fixed. They are not panels somebody
 * chose to look at — they are the things that mean somebody has to do something
 * today, and a dashboard where "three credential exports left the building this
 * week" can be switched off is a dashboard where it will be. That banner
 * counted exports awaiting a second approver until 0400; with approval gone it
 * counts exports that ALREADY HAPPENED, which is no longer a queue to work
 * through but the thing somebody is expected to notice. The five widgets below
 * are arrangement: which lists you want in front of you, which is genuinely a
 * matter of what you do all day.
 *
 * Only the widgets in the layout are queried. Somebody who removed the activity
 * widget does not read the audit log on every dashboard load. Each widget
 * fetches its own data in its own Suspense boundary (./widget-content.tsx), so
 * the page, the banners and the strip show at once and the widgets fill in as
 * each is ready, instead of the whole page waiting for the slowest of them.
 *
 * MY OPEN TASKS IS IN THE FIXED STRIP, not a widget, by the rule above: it is
 * not a list somebody chose to look at, it is the count of work that has been
 * handed to them personally, and a number that can be switched off is a number
 * that will be. It is also the only figure on this page that is about the
 * reader rather than about the estate.
 */
export default async function DashboardPage() {
  const identity = await getServerIdentity();

  const data = await withTenant(actorOf(identity), async (tx, session) => {
    // The layout first: the widgets below are the ones it names.
    const layout = await getLayout(tx);
    // tenant:write may set the team default (1230). The route and the RLS
    // policy both check again; this only decides whether to offer it.
    const canSetDefault = session.permissions.includes('tenant:write');
    const teamDefault = canSetDefault ? await readTenantDashboardDefault(tx) : null;

    const [countRow] = await tx<Counts[]>`
      SELECT
        (SELECT count(*) FROM organization WHERE deleted_at IS NULL) AS organizations,
        -- The same rows the Global lists these tiles open will show: assets
        -- without credentials, and credentials as entries rather than every
        -- vault secret (which would count TOTP seeds and integration keys).
        (SELECT count(*) FROM asset_node
          WHERE archived_at IS NULL AND node_type = ANY (${GLOBAL_ASSET_NODE_TYPES as string[]}::node_type[])) AS assets,
        (SELECT count(*) FROM asset_node
          WHERE archived_at IS NULL AND node_type = 'credential') AS secrets,
        (SELECT count(*) FROM v_expiration_dashboard
          WHERE days_remaining BETWEEN 0 AND 30) AS expiring_30,
        (SELECT count(*) FROM v_expiration_dashboard WHERE days_remaining < 0) AS expired,
        -- Credential exports produced in the last week. Two-person approval
        -- was removed in 0400, so this is no longer "somebody needs to act" —
        -- it is "this happened, and somebody should have noticed". A banner
        -- rather than a widget for the same reason the other one was: a number
        -- that can be switched off is a number that will be.
        (SELECT count(*) FROM export_job
          WHERE include_secrets AND revoked_at IS NULL
            AND created_at > now() - interval '7 days') AS secret_exports_7d
    `;

    // Not conditional on a widget: the strip is fixed, so this runs on every
    // load. Two counts out of one index scan over this actor's own steps.
    const tasks = await countMyOpenTasks(tx);

    return {
      layout, counts: countRow, tasks, teamDefault,
      canConfigureRmm: session.permissions.includes('integration:rmm:manage'),
    };
  });

  const { layout, counts, tasks, teamDefault, canConfigureRmm } = data;
  const expired = Number(counts?.expired ?? 0);
  const openTasks = tasks.open;
  const secretExports = Number(counts?.secret_exports_7d ?? 0);

  // Each widget is handed to the board already wrapped in its own Suspense
  // boundary, and its own error boundary: the board places them (1420), the
  // page shows straight away, and a widget whose query fails or is slow
  // affects only its own card.
  const ctx: WidgetContext = {
    actor: actorOf(identity),
    roleKey: identity.roleKey,
    canConfigureRmm,
    openTasks,
    run: limiter(DASHBOARD_PARALLEL),
  };
  const nodes: Partial<Record<WidgetKey, React.ReactNode>> = {};
  for (const key of layout.widgets) {
    nodes[key] = (
      <SectionBoundary title={WIDGETS[key].title}>
        <Suspense fallback={<WidgetLoading title={WIDGETS[key].title} />}>
          <DashboardWidget widget={key} ctx={ctx} />
        </Suspense>
      </SectionBoundary>
    );
  }

  return (
    <DashboardLayoutProvider
      layout={{ widgets: layout.widgets, placement: layout.placement }}
      source={layout.source}
      teamDefault={teamDefault ? { set: teamDefault.set } : null}
    >
      <PageHeader
        title={identity.tenantName}
        description="Everything that needs attention, across every client."
        actions={<DashboardEditToggle />}
      />
      <PageBody>
        {/*
          Two banners, and only two. A dashboard that surfaces eight kinds of
          warning trains people to scroll past all of them; these are the two
          that mean somebody has to do something today.
        */}
        {expired > 0 && (
          <Link
            href="/expirations?severity=expired"
            className="flex items-center gap-3 rounded-[--radius-card] border border-sev-expired/30 bg-sev-expired/5 px-4 py-3 text-sm"
          >
            <AlertTriangle className="size-4 shrink-0 text-sev-expired" aria-hidden />
            <span className="text-ink">
              <strong className="font-semibold">{expired}</strong>{' '}
              {expired === 1 ? 'item has' : 'items have'} already expired.
            </span>
          </Link>
        )}

        {secretExports > 0 && (
          <Link
            href="/exports"
            className="flex items-center gap-3 rounded-[--radius-card] border border-sev-warning/40 bg-sev-warning/5 px-4 py-3 text-sm"
          >
            <FileDown className="size-4 shrink-0 text-sev-warning" aria-hidden />
            <span className="text-ink">
              <strong className="font-semibold">{secretExports}</strong> credential{' '}
              {secretExports === 1 ? 'export was' : 'exports were'} produced in the last seven
              days. Review who requested them.
            </span>
          </Link>
        )}

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
          <Stat icon={Building2} label="Clients" value={counts?.organizations} href="/organizations" />
          <Stat icon={Layers} label="Assets" value={counts?.assets} href="/global/assets" />
          <Stat icon={KeyRound} label="Credentials" value={counts?.secrets} href="/global/credentials" />
          <Stat
            icon={CalendarClock}
            label="Expiring in 30 days"
            value={counts?.expiring_30}
            href="/expirations"
          />
          <Stat
            icon={ListChecks}
            label={tasks.overdue > 0 ? `My open tasks (${tasks.overdue} overdue)` : 'My open tasks'}
            value={String(openTasks)}
            href="/tasks"
          />
        </div>

        <DashboardBoard nodes={nodes} />
      </PageBody>
    </DashboardLayoutProvider>
  );
}

/** Where a widget will be, while its data is on the way. */
function WidgetLoading({ title }: { title: string }) {
  return (
    <Card className="h-full" aria-busy="true">
      <CardContent className="space-y-3">
        <div className="text-sm font-semibold text-ink">{title}</div>
        <div className="space-y-2" aria-hidden>
          <div className="h-3 w-3/4 animate-pulse rounded bg-surface-sunken" />
          <div className="h-3 w-1/2 animate-pulse rounded bg-surface-sunken" />
          <div className="h-3 w-2/3 animate-pulse rounded bg-surface-sunken" />
        </div>
        <span className="sr-only">Loading…</span>
      </CardContent>
    </Card>
  );
}

function Stat({
  icon: Icon,
  label,
  value,
  href,
}: {
  icon: typeof Building2;
  label: string;
  value: string | undefined;
  href?: string;
}) {
  const body = (
    <Card className="h-full transition-colors hover:border-border-strong">
      <CardContent className="flex items-start justify-between gap-3">
        <div>
          <div className="text-2xl font-semibold tabular-nums tracking-tight text-ink">
            {value ?? '0'}
          </div>
          <div className="mt-0.5 text-xs text-ink-muted">{label}</div>
        </div>
        <Icon className="size-4 shrink-0 text-ink-faint" aria-hidden />
      </CardContent>
    </Card>
  );

  return href ? <Link href={href}>{body}</Link> : body;
}
