import { HardDrive } from 'lucide-react';
import { withTenant } from '@/lib/db/client';
import { actorOf, getServerIdentity } from '@/lib/auth/server-identity';
import { PageBody, PageHeader } from '@/components/app-shell';
import { AdminNav } from '@/components/admin-nav';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { DiskSpaceList } from '@/components/disk-space';
import { DiskSpaceSettingsForm } from '@/components/disk-space-settings';
import { readHostDisk } from '@/lib/system/disk';

/**
 * Administration → Disk space (1510): how much room is left on the server
 * Helm runs on, and when to warn.
 *
 * Measured from inside Helm's own containers, so it needs no access to the
 * host beyond what Helm already has: see lib/system/disk.ts.
 */
export default async function DiskSpacePage() {
  const identity = await getServerIdentity();

  const { view, canManage } = await withTenant(actorOf(identity), async (tx, session) => ({
    view: await readHostDisk(tx),
    canManage: session.permissions.includes('tenant:write'),
  }));

  return (
    <>
      <PageHeader
        title="Disk space"
        description="How much room is left on the server Helm runs on, and when to warn that it is running out."
        trail={[{ label: 'Administration', href: '/settings' }]}
      />
      <PageBody>
        <AdminNav />

        {!view && (
          <Card>
            <CardContent className="text-sm text-ink-muted">
              The server&rsquo;s disk space is shown to administrators.
            </CardContent>
          </Card>
        )}

        {view && (
          <>
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <HardDrive className="size-4 text-ink-faint" aria-hidden /> On the Helm server
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <DiskSpaceList view={view} />
                <p className="max-w-3xl text-xs text-ink-faint">
                  Helm&rsquo;s database, documents and exports are Docker volumes, so they sit with Docker&rsquo;s
                  images and containers on whichever disk holds Docker&rsquo;s storage (usually /var/lib/docker).
                  The backups folder is a plain folder on the server and may be on another disk. Disks that turn out
                  to be the same are shown once. Measured from inside Helm&rsquo;s own containers: Helm needs no
                  extra access to the server for this.
                </p>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>When to warn</CardTitle>
              </CardHeader>
              <CardContent>
                <DiskSpaceSettingsForm
                  initial={{ warnPercent: view.setting.warnPercent, warnGb: view.setting.warnGb, notify: view.setting.notify }}
                  canManage={canManage}
                />
              </CardContent>
            </Card>
          </>
        )}
      </PageBody>
    </>
  );
}

export const dynamic = 'force-dynamic';
