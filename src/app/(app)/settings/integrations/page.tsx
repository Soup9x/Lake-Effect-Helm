import { withTenant } from '@/lib/db/client';
import { actorOf, getServerIdentity } from '@/lib/auth/server-identity';
import { PageBody, PageHeader } from '@/components/app-shell';
import { AdminNav } from '@/components/admin-nav';
import { Globe } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { FoldAllButtons, FoldCard } from '@/components/fold-card';
import { Button } from '@/components/ui/button';
import { ExternalChecksForm } from '@/components/external-checks-form';
import { UnifiSettingsCard } from '@/components/unifi-settings';
import { NinjaSettingsCard } from '@/components/ninja-settings';
import { Action1SettingsCard } from '@/components/action1-settings';
import { readAction1Settings } from '@/lib/action1/queries';
import { SentinelOneSettingsCard } from '@/components/sentinelone-settings';
import { readSentinelOneSettings } from '@/lib/sentinelone/queries';
import { M365SettingsCard } from '@/components/m365-settings';
import { ProxmoxSettingsCard } from '@/components/proxmox-settings';
import { NetBoxSettingsCard } from '@/components/netbox-settings';
import { readNetBoxSettings } from '@/lib/netbox/queries';
import { HomarrSettingsCard } from '@/components/homarr-settings';
import { listBoardLinks, type BoardLinkRow } from '@/lib/homarr/board';
import { WatchdogSettingsCard } from '@/components/watchdog-settings';
import { listWatchdogTokens, type WatchdogTokenRow } from '@/lib/watchdog/status';
import { listProxmoxConnections } from '@/lib/proxmox/queries';
import { readNinjaSettings } from '@/lib/ninja/queries';
import { listM365Connections, listM365RecentRuns } from '@/lib/m365/queries';
import { readWorkerLiveness } from '@/lib/integrations/worker-liveness';
import { readExternalCheckSetting } from '@/lib/external/settings';
import { PlaceLookupSettingsCard } from '@/components/place-lookup-settings';
import { DeviceCheckinSettingsCard } from '@/components/device-checkin-settings';
import { readCheckinSetting } from '@/lib/devices/checkins';
import { readPlaceLookupSettings } from '@/lib/places/settings';
import { listOrganizationOptions, listUnifiMappings } from '@/lib/unifi/queries';
import { readTenantSummary } from '@/lib/tenant/queries';
import { requestOrigin } from '@/lib/settings/origin';

/**
 * Administration → Integrations: NinjaOne, Action1, SentinelOne, Microsoft 365, Proxmox, NetBox, Homarr, the watchdog, UniFi, and
 * whether Helm checks domains and certificates itself.
 */
/** The FoldCard ids on this page, in order, for Open all / Fold all. */
const FOLD_IDS = ['ninjaone', 'action1', 'sentinelone', 'device-checkins', 'm365', 'proxmox', 'netbox', 'homarr', 'watchdog', 'unifi', 'address-lookup', 'domain-checks'];

export default async function IntegrationSettingsPage() {
  const identity = await getServerIdentity();
  const origin = await requestOrigin();

  const {
    tenant, unifi, organizations, externalChecks, ninja, action1, sentinelone, m365, m365Runs, worker, proxmox, canManageNetwork, canManageRmm, canManageM365,
    canManageHypervisor, canCreateClients, internalOrganizationId, homarrLinks, watchdogTokens, placeLookup,
    checkinSetting, netbox,
  } = await withTenant(actorOf(identity), async (tx, session) => {
    const [tenant, unifi, organizations, networkRows, externalChecks, ninja, m365, internal, proxmox, action1, sentinelone, m365Runs, worker] = await Promise.all([
      readTenantSummary(tx, identity.actorId),
      listUnifiMappings(tx),
      listOrganizationOptions(tx),
      // Mirrors the route's gate, so the editing controls are only offered to
      // somebody they would work for. The route and the database both check
      // again; this only decides what is rendered.
      tx<{ permitted: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM membership m
          JOIN role_permission rp ON rp.role_key = m.role_key
          WHERE m.user_id = ${identity.actorId}::uuid
            AND rp.permission_key = 'integration:network:manage') AS permitted
      `,
      // Whether Helm may reach outside, and how. Read unconditionally: "off"
      // is what the card needs to say, and an absent row means off.
      readExternalCheckSetting(tx),
      readNinjaSettings(tx),
      listM365Connections(tx),
      tx<{ id: string }[]>`SELECT id FROM organization WHERE is_msp_internal AND deleted_at IS NULL LIMIT 1`,
      listProxmoxConnections(tx),
      readAction1Settings(tx),
      readSentinelOneSettings(tx),
      listM365RecentRuns(tx),
      readWorkerLiveness(tx),
    ]);
    const placeLookup = await readPlaceLookupSettings(tx);
    const checkinSetting = await readCheckinSetting(tx);
    const netbox = await readNetBoxSettings(tx);
    // Board links are tenant:write's to see as well as to make; the function
    // refuses anybody else, so it is only asked for an administrator.
    const homarrLinks: BoardLinkRow[] = session.permissions.includes('tenant:write') ? await listBoardLinks(tx) : [];
    // Watchdog tokens likewise (1440).
    const watchdogTokens: WatchdogTokenRow[] = session.permissions.includes('tenant:write') ? await listWatchdogTokens(tx) : [];
    return {
      tenant, unifi, organizations, externalChecks, ninja, action1, sentinelone, m365, m365Runs, worker, proxmox, homarrLinks,
      watchdogTokens, placeLookup, checkinSetting, netbox,
      canManageNetwork: networkRows[0]?.permitted ?? false,
      canManageRmm: session.permissions.includes('integration:rmm:manage'),
      canManageM365: session.permissions.includes('integration:m365:manage'),
      canManageHypervisor: session.permissions.includes('integration:hypervisor:manage'),
      canCreateClients: session.permissions.includes('organization:write'),
      internalOrganizationId: internal[0]?.id ?? null,
    };
  });

  return (
    <>
      <PageHeader
        title="Integrations"
        description="NinjaOne, Action1, SentinelOne, Microsoft 365, Proxmox, NetBox, Homarr, the watchdog, UniFi, address lookup, and domain and certificate checking."
        trail={[{ label: 'Administration', href: '/settings' }]}
      />
      <PageBody>
        <AdminNav />

        {/* Every card below folds; these open or fold them all at once. */}
        <FoldAllButtons ids={FOLD_IDS} />

        <NinjaSettingsCard
          initial={ninja}
          organizations={organizations}
          canManage={canManageRmm}
          canCreateClients={canCreateClients}
          internalOrganizationId={internalOrganizationId}
        />

        <Action1SettingsCard
          initial={action1}
          organizations={organizations}
          canManage={canManageRmm}
          canCreateClients={canCreateClients}
          internalOrganizationId={internalOrganizationId}
        />

        {/* The dashboard's SentinelOne widget links to #sentinelone (1360); the card carries that id and opens for it. */}
        <SentinelOneSettingsCard
          initial={sentinelone}
          organizations={organizations}
          canManage={canManageRmm}
          canCreateClients={canCreateClients}
          internalOrganizationId={internalOrganizationId}
        />

        <DeviceCheckinSettingsCard initial={checkinSetting} canManage={tenant?.can_write_tenant ?? false} />

        <M365SettingsCard initial={m365} initialRuns={m365Runs} initialWorker={worker} organizations={organizations} canManage={canManageM365} />

        <ProxmoxSettingsCard
          initial={proxmox}
          organizations={organizations}
          canManage={canManageHypervisor}
          internalOrganizationId={internalOrganizationId}
        />

        <NetBoxSettingsCard
          initial={netbox}
          organizations={organizations}
          canManage={canManageNetwork}
          canCreateClients={canCreateClients}
          internalOrganizationId={internalOrganizationId}
        />

        <HomarrSettingsCard initial={homarrLinks} canManage={tenant?.can_write_tenant ?? false} />

        <WatchdogSettingsCard initial={watchdogTokens} canManage={tenant?.can_write_tenant ?? false} origin={origin} />

        <UnifiSettingsCard
          mappings={unifi}
          organizations={organizations}
          canManage={canManageNetwork}
          // Same origin the OIDC redirect URI is built from, and for the same
          // reason: the only thing that knows the address a controller will
          // reach Helm on is the request, and a stored copy would drift.
          callbackBase={origin}
        />

        <PlaceLookupSettingsCard initial={placeLookup} canManage={tenant?.can_write_tenant ?? false} />

        <FoldCard
          id="domain-checks"
          title={<><Globe className="size-4 text-ink-faint" aria-hidden /> Domain and certificate checking</>}
          badge={externalChecks.domainsEnabled || externalChecks.certificatesEnabled
            ? <Badge tone="ok">On</Badge> : <Badge tone="neutral">Off</Badge>}
          contentClassName="flex flex-wrap items-center justify-between gap-3 text-sm"
        >
            <div className="max-w-xl space-y-1">
              <p className="text-ink-muted">
                Refresh what the registry says about a domain&rsquo;s expiry, and what a server is
                actually serving for a certificate. Recorded beside what somebody entered rather
                than over it, so a disagreement is visible on the asset.
              </p>
              <p className="text-ink-faint">
                {/*
                  "Off" is stated as a complete answer, not as something missing.
                  Decision 4: an air-gapped install must keep working with zero
                  configuration, so there is nothing here nudging anybody to
                  enable outbound traffic.
                */}
                {externalChecks.domainsEnabled || externalChecks.certificatesEnabled
                  ? `${[
                      externalChecks.domainsEnabled ? 'domains' : null,
                      externalChecks.certificatesEnabled ? 'certificates' : null,
                    ].filter(Boolean).join(' and ')} every ${externalChecks.intervalHours}h`
                  : 'Off. Nothing leaves this network, and manual entry is the only source.'}
              </p>
            </div>
            {tenant?.can_write_tenant ? (
              <ExternalChecksForm
                setting={externalChecks}
                trigger={
                  <Button variant="secondary" size="sm">
                    {externalChecks.configured ? 'Edit' : 'Set up'}
                  </Button>
                }
              />
            ) : (
              <p className="text-xs text-ink-faint">Requires tenant settings access.</p>
            )}
        </FoldCard>
      </PageBody>
    </>
  );
}

export const dynamic = 'force-dynamic';
