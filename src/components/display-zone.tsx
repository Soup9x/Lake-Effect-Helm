'use client';

import { setClientDisplayZone } from '@/lib/ui/display-zone';

/**
 * Hands the reader's display zone to client components.
 *
 * Rendered first in the (app) layout, and it sets the zone DURING render rather
 * than in an effect: an effect runs after the children have already rendered,
 * so the first paint, and the server's HTML, would be in UTC and hydration
 * would disagree with it. Setting a module variable in render is normally a
 * smell; here it is one value for the one person using this browser, written
 * before anything that reads it. See lib/ui/display-zone.ts.
 */
export function DisplayZone({ zone }: { zone: string }) {
  setClientDisplayZone(zone);
  return null;
}
