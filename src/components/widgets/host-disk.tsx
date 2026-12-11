import Link from 'next/link';
import { HardDrive } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { DiskSpaceList } from '@/components/disk-space';
import type { HostDiskView } from '@/lib/system/disk';

/**
 * Free space on the Helm server (1510). Administrators and audit readers see
 * the disks; anybody else who adds it is told why it is empty.
 */
export function HostDiskWidget({ view }: { view: HostDiskView | null }) {
  return (
    <Card className="h-full">
      <CardHeader className="flex flex-row items-center justify-between gap-3">
        <CardTitle className="flex items-center gap-2">
          <HardDrive className="size-4 text-ink-faint" aria-hidden /> Server disk space
        </CardTitle>
        {view && (
          <Link href="/settings/disk" className="text-xs text-brand hover:underline">Details</Link>
        )}
      </CardHeader>
      <CardContent className="text-sm">
        {view
          ? <DiskSpaceList view={view} compact />
          : <p className="text-ink-muted">The server&rsquo;s disk space is shown to administrators.</p>}
      </CardContent>
    </Card>
  );
}
