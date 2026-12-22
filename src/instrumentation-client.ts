import { announceNavigation } from '@/lib/ui/navigation-progress';

/** Next.js calls this the moment any in-app navigation starts, link or code. */
export function onRouterTransitionStart(url: string): void {
  announceNavigation(url);
}
