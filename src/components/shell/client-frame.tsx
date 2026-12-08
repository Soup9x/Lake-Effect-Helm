import type { ReactNode } from 'react';
import { withTenant } from '@/lib/db/client';
import { actorOf, getServerIdentity } from '@/lib/auth/server-identity';
import { MobileDrawerButton, Sidebar } from '@/components/shell/sidebar';
import { loadOrgNav } from '@/lib/nav/org-sidebar';
import { getSidebarLayout } from '@/lib/nav/sidebar-queries';

/**
 * The client drawer beside a page: the frame every page about one client sits in.
 *
 * WHY A COMPONENT AS WELL AS THE LAYOUT. The client's list pages live under
 * /organizations/[id] and get this from that layout. The pages for ONE record
 * — a location, a device, a contact, a document, a diagram — live at their own
 * short URLs (/locations/[id], /assets/[id], ...) that every link in Helm
 * already uses, so they are outside that layout and used to show no drawer at
 * all: opening a location made the client's sidebar vanish. Those pages wrap
 * themselves in this once they know which client the record belongs to.
 *
 * `active` names the category to light up, since a record page's URL does not
 * match any drawer link. On these pages the drawer starts FOLDED to icons, so
 * the record keeps its width and the client's sections stay one click away.
 *
 * Returns null when the organization is not visible to this actor (RLS), so a
 * caller can fall back to rendering the page without the drawer.
 */
export async function loadClientFrame(organizationId: string) {
  const identity = await getServerIdentity();
  return withTenant(actorOf(identity), async (tx) => {
    const [org] = await tx<{ id: string; name: string }[]>`
      SELECT id, name FROM organization WHERE id = ${organizationId}::uuid
    `;
    if (!org) return null;
    const [nav, layout, mine] = await Promise.all([
      loadOrgNav(tx, org.id),
      getSidebarLayout(tx),
      tx<{ n: number }[]>`SELECT count(*)::int AS n FROM user_sidebar`,
    ]);
    return { org, nav, layout, customised: (mine[0]?.n ?? 0) > 0 };
  });
}

export type ClientFrameData = NonNullable<Awaited<ReturnType<typeof loadClientFrame>>>;

export function ClientFrameView({
  data,
  active,
  autoFold = false,
  children,
}: {
  data: ClientFrameData;
  active?: string | undefined;
  /** Record pages: start the drawer folded to icons (Nolan, 2026-12-08). */
  autoFold?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1">
      <Sidebar
        org={data.org}
        counts={data.nav.counts}
        flexibleAssets={data.nav.flexibleAssets}
        layout={data.layout}
        customised={data.customised}
        active={active}
        autoFold={autoFold}
      />
      <main className="min-w-0 flex-1 overflow-y-auto bg-canvas">
        <MobileDrawerButton orgName={data.org.name} />
        {children}
      </main>
    </div>
  );
}

/** Loads the drawer for `organizationId` and puts `children` beside it. */
export async function ClientFrame({
  organizationId,
  active,
  children,
}: {
  organizationId: string;
  active?: string | undefined;
  children: ReactNode;
}) {
  const data = await loadClientFrame(organizationId);
  if (!data) return <>{children}</>;
  return <ClientFrameView data={data} active={active} autoFold>{children}</ClientFrameView>;
}
