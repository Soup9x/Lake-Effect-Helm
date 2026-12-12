import { PageBody, PageHeader } from '@/components/app-shell';
import { Card, CardContent } from '@/components/ui/card';

/**
 * Shown the moment Dashboard is clicked, while the page's own (small) first
 * read runs: the header, the five tiles and a few widget-shaped cards. Without
 * this file the click appeared to do nothing until the server had finished.
 * The widgets then stream in one by one (see widget-content.tsx).
 */
export default function DashboardLoading() {
  return (
    <>
      <PageHeader title="Dashboard" description="Everything that needs attention, across every client." />
      <PageBody>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5" aria-hidden>
          {[0, 1, 2, 3, 4].map((i) => (
            <Card key={i} className="h-full">
              <CardContent className="space-y-2">
                <div className="h-7 w-12 animate-pulse rounded bg-surface-sunken" />
                <div className="h-3 w-24 animate-pulse rounded bg-surface-sunken" />
              </CardContent>
            </Card>
          ))}
        </div>
        <div className="grid gap-4 lg:grid-cols-2" aria-busy="true">
          {[0, 1, 2, 3].map((i) => (
            <Card key={i} className="h-40">
              <CardContent className="space-y-2" aria-hidden>
                <div className="h-4 w-32 animate-pulse rounded bg-surface-sunken" />
                <div className="h-3 w-3/4 animate-pulse rounded bg-surface-sunken" />
                <div className="h-3 w-1/2 animate-pulse rounded bg-surface-sunken" />
              </CardContent>
            </Card>
          ))}
          <span className="sr-only">Loading the dashboard…</span>
        </div>
      </PageBody>
    </>
  );
}
