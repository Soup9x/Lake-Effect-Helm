/**
 * "Something is loading", between Next.js's navigation hook
 * (src/instrumentation-client.ts) and the bar at the top of the page
 * (components/shell/navigation-progress.tsx). A window event, because the hook
 * runs outside React.
 */
export const NAVIGATION_START = 'helm:navigation-start';

/**
 * Whether going to `url` replaces what is on screen. A link to the page
 * already open, or to an anchor on it, never changes the address the bar
 * waits for, so it must not start one.
 */
export function leavesPage(url: string, current: string): boolean {
  const from = new URL(current);
  const to = new URL(url, from);
  return to.pathname !== from.pathname || to.search !== from.search;
}

export function announceNavigation(url: string): void {
  if (leavesPage(url, window.location.href)) window.dispatchEvent(new Event(NAVIGATION_START));
}
