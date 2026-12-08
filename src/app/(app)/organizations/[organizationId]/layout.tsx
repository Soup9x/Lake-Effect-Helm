import type { ReactNode } from 'react';
import { notFound } from 'next/navigation';
import { isUuid } from '@/lib/ids';
import { ClientFrameView, loadClientFrame } from '@/components/shell/client-frame';

/**
 * Everything inside one client gets the drawer.
 *
 * WHY A LAYOUT AND NOT A COMPONENT EACH PAGE RENDERS. The drawer has to survive
 * navigation between categories without re-mounting — otherwise its scroll
 * position resets every time somebody moves from Passwords to Documents, and the
 * "More" disclosure closes itself. A layout renders once for the whole subtree
 * and Next keeps it mounted across the pages beneath it; a component inside each
 * page cannot.
 *
 * It also means the counts are loaded once per subtree rather than once per page,
 * and that the organization's existence is checked in one place.
 *
 * FIXED HEIGHT HERE, not in the chrome. Subtracting the bar's height is what
 * makes the drawer stay put while the grid scrolls, and it is wanted only here —
 * pages outside an organization keep scrolling the window as they always did.
 */
export default async function OrganizationLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ organizationId: string }>;
}) {
  const { organizationId } = await params;
  if (!isUuid(organizationId)) notFound();

  // Read through RLS: an organisation this actor may not see simply matches no
  // row, so "not there" and "not yours" are one answer.
  const data = await loadClientFrame(organizationId);

  if (!data) notFound();

  // Called, not mounted as <ClientFrameView>: it is a plain function with no
  // state, and calling it keeps <Sidebar> in this layout's own element tree,
  // which is where tests/integration/sidebar.test.ts looks for its props.
  return ClientFrameView({ data, children });
}
