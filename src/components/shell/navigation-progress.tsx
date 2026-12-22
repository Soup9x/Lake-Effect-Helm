'use client';

/**
 * The thin bar across the top while the next page is on its way.
 *
 * Every page is rendered per request, so after a click the old page stays on
 * screen until the server answers, and nothing said the click had registered.
 *
 * WHY NOT A loading.tsx ON EVERY ROUTE. React keeps a loading outline up for at
 * least 300 ms once it has shown it, so a tab that is ready in 80 ms would take
 * 300. Measured: every tab got slower to finish. This costs the page nothing.
 *
 * It waits a moment before showing, so a quick page does not flash it.
 */
import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { NAVIGATION_START } from '@/lib/ui/navigation-progress';

const SHOW_AFTER_MS = 100;
/** A navigation that failed or was abandoned never changes the address. */
const GIVE_UP_AFTER_MS = 30_000;

export function NavigationProgress() {
  const address = `${usePathname()}?${useSearchParams()}`;
  const [visible, setVisible] = useState(false);

  // Re-run on every new address: its cleanup is what ends the bar.
  // biome-ignore lint/correctness/useExhaustiveDependencies: address is the trigger, not an input.
  useEffect(() => {
    let show: number | undefined;
    let giveUp: number | undefined;
    const clear = () => {
      window.clearTimeout(show);
      window.clearTimeout(giveUp);
    };
    const start = () => {
      clear();
      show = window.setTimeout(() => setVisible(true), SHOW_AFTER_MS);
      giveUp = window.setTimeout(() => setVisible(false), GIVE_UP_AFTER_MS);
    };
    window.addEventListener(NAVIGATION_START, start);
    return () => {
      window.removeEventListener(NAVIGATION_START, start);
      clear();
      setVisible(false);
    };
  }, [address]);

  if (!visible) return null;
  return (
    <div role="status" className="pointer-events-none fixed inset-x-0 top-0 z-50 h-1 overflow-hidden bg-brand-fill/25">
      <span className="sr-only">Loading…</span>
      <div className="navigation-progress h-full w-1/3 bg-brand-fill" aria-hidden />
    </div>
  );
}
