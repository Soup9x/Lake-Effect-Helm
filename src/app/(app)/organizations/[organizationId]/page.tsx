import Link from 'next/link';
import { notFound } from 'next/navigation';
import { isUuid } from '@/lib/ids';
import { Boxes, CalendarClock, Cloud, ExternalLink, KeyRound, MapPin, Users } from 'lucide-react';
import { ninjaOrganizationUrl } from '@/lib/ninja/links';
import { action1OrganizationUrl } from '@/lib/action1/links';
import { sentinelOneConsoleUrl } from '@/lib/sentinelone/links';
import { withTenant } from '@/lib/db/client';
import { actorOf, getServerIdentity } from '@/lib/auth/server-identity';
import { PageBody, PageHeader } from '@/components/app-shell';
import { SiteForm } from '@/components/site-form';
import { siteValuesFrom } from '@/lib/sites/values';
import { ArchivedClientBanner, ClientArchiveButton } from '@/components/client-archive-control';
import { siteAddress } from '@/lib/sites/address';
import { CredentialEditForm } from '@/components/credential-edit-form';
import { readCredentialUrls } from '@/lib/credentials/urls';
import { InlineRename } from '@/components/inline-rename';
import { RelationshipPicker } from '@/components/relationship-picker';
import { TagEditor } from '@/components/tag-editor';
import { SectionBrowser } from '@/components/section-browser';
import { DocumentsCard } from '@/components/documents-card';
import { SectionBoundary } from '@/components/section-boundary';
import { maxUploadBytes } from '@/lib/documents/limits';
import { listPages } from '@/lib/documents/pages';
import type { DocumentRow, FolderRow } from '@/lib/ui/documents';
import { isClientRole } from '@/lib/ui/roles';
import {
  countStrength, isWeakStrength, strengthBucket, strengthLabel,
} from '@/lib/ui/strength';
import { FavoriteStar } from '@/components/favorite-star';
import { NotesCard } from '@/components/notes-card';
import { DocumentationHealthCard } from '@/components/documentation-health';
import { ClientLifecycleCard } from '@/components/client-lifecycle-card';
import { loadLifecycleDevices, summarise } from '@/lib/lifecycle/queries';
import { LogoControl } from '@/components/logo-control';
import { readDocumentationHealth } from '@/lib/health/queries';
import { logoSrc } from '@/lib/ui/logo';
import { HealthDot } from '@/components/ui/health-dot';
import { isFavorite, listRecentInOrganization, recordView } from '@/lib/workspace/queries';
import { listClientActivity, listRecentlyUpdated } from '@/lib/clients/activity';
import {
  listAssets, listContacts, listCredentials, listDocumentFolders, listDocuments, listExpiries,
  listSites, readClientHealth, readOrganization,
} from '@/lib/clients/queries';
import { listRunsForOrganization } from '@/lib/sops/queries';
import { ChecklistRunsCard } from '@/components/checklist-runs-card';
import {
  ActivityFeedWidget, ClientRecentlyViewedWidget, CredentialStrengthWidget,
  ImportantContactsWidget,
  PopularCredentialsWidget, RecentlyUpdatedWidget, type PopularCredential,
} from '@/components/client-widgets';
import { Badge, severityTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { RevealButton } from '@/components/reveal-button';
import { formatDate, formatDateTime, humanise, relativeDays } from '@/lib/ui/format';

/**
 * One client, everything Helm knows about them.
 *
 * The reads are in src/lib/clients/queries.ts; this page composes them on one
 * transaction. Each is RLS-scoped in its own right, so an organisation the
 * actor cannot see produces `notFound()` at the first read rather than an
 * empty page that looks like a data problem.
 */
export default async function OrganizationPage({
  params,
}: {
  params: Promise<{ organizationId: string }>;
}) {
  const identity = await getServerIdentity();
  const { organizationId } = await params;
  if (!isUuid(organizationId)) notFound();

  const data = await withTenant(actorOf(identity), async (tx, session) => {
    const organization = await readOrganization(tx, organizationId);
    if (!organization) return null;

    // Recorded before the rest, and only once the organisation has been proven
    // readable: an id that RLS refuses returns above, so nothing lands in
    // somebody's history for a client they cannot see.
    await recordView(tx, { organizationId });

    const [
      sites, contacts, assets, credentials, expiries, health, pinned, folders, documents, pages,
      recentlyUpdated, recentlyViewed, activity, runs, documentationHealth,
    ] = await Promise.all([
      listSites(tx, organizationId),
      listContacts(tx, organizationId),
      listAssets(tx, organizationId),
      listCredentials(tx, organizationId),
      listExpiries(tx, organizationId),
      readClientHealth(tx, organizationId),
      isFavorite(tx, organizationId),
      listDocumentFolders(tx, organizationId),
      listDocuments(tx, organizationId),
      listPages(tx, organizationId),
      /*
       * The three widget reads. In the same Promise.all as everything else and
       * on the same transaction, so they add round trips rather than a second
       * connection hold, and they see exactly the rows RLS gave the queries
       * above.
       *
       * listClientActivity returns [] for an actor without `audit:read` —
       * the policy filters every row and the query still succeeds. That is why
       * `canReadAudit` is read from the session below and passed to the widget:
       * from the array alone, "no permission" and "nothing happened" are the
       * same empty list.
       */
      listRecentlyUpdated(tx, organizationId),
      listRecentInOrganization(tx, organizationId),
      listClientActivity(tx, organizationId),
      /*
       * Checklist runs for this client, open ones first.
       *
       * Added in F1, which is also when anything could create one: the model in
       * 0090 was complete and no code path had ever written sop_run. Read
       * through v_sop_run_progress so the counts come from one place rather than
       * being recomputed per card.
       */
      listRunsForOrganization(tx, organizationId),
      /*
       * The health ring's counts, from v_documentation_health. One aggregate
       * over this client's nodes, on the same transaction as everything else,
       * and it returns null for an organisation RLS does not show — which
       * cannot happen here, because the read above already returned.
       */
      readDocumentationHealth(tx, organizationId),
    ]);

    // The NinjaOne organisations that import here (0980, 1090). Tenant-wide
    // actors only, by ninja_organization's RLS; anybody else gets none.
    const ninja = await tx<{ ninja_org_id: string; name: string; seen_at: Date; portal: string }[]>`
      SELECT n.ninja_org_id, n.name, n.seen_at, coalesce(c.config ->> 'portal_url', c.base_url) AS portal
      FROM ninja_organization n
      JOIN integration_connection c ON c.id = n.connection_id
      WHERE n.organization_id = ${organizationId}::uuid
      ORDER BY lower(n.name)
    `;

    // The Action1 organizations that import here (1160). Tenant-wide actors
    // only, by action1_organization's RLS; anybody else gets none.
    const action1 = await tx<{ action1_org_id: string; name: string; seen_at: Date; base_url: string }[]>`
      SELECT a.action1_org_id, a.name, a.seen_at, c.base_url
      FROM action1_organization a
      JOIN integration_connection c ON c.id = a.connection_id
      WHERE a.organization_id = ${organizationId}::uuid
      ORDER BY lower(a.name)
    `;

    // The SentinelOne sites that import here (1340), with how many of this
    // client's machines the sync keeps. Tenant-wide actors only, by
    // sentinelone_site's RLS; anybody else gets none.
    const sentinelone = await tx<{ s1_site_id: string; name: string; account_name: string | null;
                                    seen_at: Date; base_url: string; agents: number }[]>`
      SELECT s.s1_site_id, s.name, s.account_name, s.seen_at, c.base_url,
             (SELECT count(*)::int FROM external_identity ei
              JOIN asset_node n ON n.id = ei.node_id
              WHERE ei.connection_id = c.id AND ei.external_type = 'sentinelone_agent'
                AND n.organization_id = ${organizationId}::uuid) AS agents
      FROM sentinelone_site s
      JOIN integration_connection c ON c.id = s.connection_id
      WHERE s.organization_id = ${organizationId}::uuid
      ORDER BY lower(s.name)
    `;

    // The Proxmox clusters that import here (1110). integration_connection is
    // tenant-wide actors' only, so anybody else gets none.
    const proxmox = await tx<{ id: string; display_name: string; base_url: string; last_success_at: Date | null }[]>`
      SELECT id, display_name, base_url, last_success_at FROM integration_connection
      WHERE provider = 'proxmox' AND organization_id = ${organizationId}::uuid
      ORDER BY lower(display_name)
    `;

    // The NetBox tenants that import here (1630), and how many of this client's
    // networks and circuits the sync keeps. Tenant-wide actors only, by netbox_tenant's RLS.
    const [netbox] = await tx<{ tenants: string; base_url: string; last_success_at: Date | null; networks: number; circuits: number }[]>`
      SELECT string_agg(t.name, ', ' ORDER BY lower(t.name)) AS tenants, c.base_url, c.last_success_at,
             (SELECT count(*)::int FROM external_identity ei
              JOIN asset_node n ON n.id = ei.node_id
              WHERE ei.connection_id = c.id AND ei.external_type IN ('netbox_prefix', 'netbox_vlan')
                AND n.organization_id = ${organizationId}::uuid) AS networks,
             (SELECT count(*)::int FROM external_identity ei
              JOIN asset_node n ON n.id = ei.node_id
              WHERE ei.connection_id = c.id AND ei.external_type = 'netbox_circuit'
                AND n.organization_id = ${organizationId}::uuid) AS circuits
      FROM netbox_tenant t
      JOIN integration_connection c ON c.id = t.connection_id
      WHERE t.organization_id = ${organizationId}::uuid
      GROUP BY c.id
    `;

    // Device lifecycle (1460): judged in TypeScript, so read after the rest.
    const lifecycleDevices = await loadLifecycleDevices(tx, { organizationId });
    const lifecycle = lifecycleDevices.length === 0 ? null : {
      counts: summarise(lifecycleDevices).total,
      windows10: lifecycleDevices.filter((d) => d.lifecycle.os.isWindows10).length,
    };

    return {
      organization, sites, contacts, assets, credentials, expiries, lifecycle,
      health, pinned, folders, documents, pages,
      recentlyUpdated, recentlyViewed, activity, runs, documentationHealth, ninja, action1, sentinelone, proxmox, netbox: netbox ?? null,
      canWriteOrganization: session.permissions.includes('organization:write'),
      canDeleteOrganization: session.permissions.includes('organization:delete'),
      canDeleteDocuments: session.permissions.includes('asset:delete'),
      canReadAudit: session.permissions.includes('audit:read'),
      /*
       * Who may see HOW OFTEN a credential has been read.
       *
       * Not gated by RLS, and that is the point of gating it here.
       * secret_rls_select admits any actor in the organisation's scope whose
       * credential node is visible — it does not consult `secret:read`, let
       * alone `secret:reveal` — so v_secret_metadata hands access_count and
       * last_accessed_at to a client_read_only actor as readily as to a
       * technician. The columns were always readable; until this card they had
       * nowhere to surface.
       *
       * `secret:reveal` is the right gate because it is the permission that
       * PRODUCES the number. Every increment happens inside
       * helm.reveal_secret(), which refuses an actor without it, so "how many
       * times was this revealed" is answerable only by somebody who could have
       * done the revealing. In the shipped catalogue that is super_admin,
       * tier1, tier2 and api_service — and notably NOT client_admin, which
       * holds secret:read and audit:read but not secret:reveal.
       */
      canSeeAccessCounts: session.permissions.includes('secret:reveal'),
    };
  });

  // RLS makes "not yours" and "not there" the same answer; so does this page.
  if (!data) notFound();

  const {
    organization, sites, contacts, assets, credentials, expiries, lifecycle, health, pinned,
    folders, documents, pages, recentlyUpdated, recentlyViewed, activity, runs,
    canDeleteDocuments, canReadAudit, canSeeAccessCounts,
    documentationHealth, canWriteOrganization, canDeleteOrganization, ninja, action1, sentinelone, proxmox, netbox,
  } = data;

  // Which image the avatar loads, and the same rule the clients list and the
  // recents strip use — see src/lib/ui/logo.ts for why there are two sources
  // and why an upload wins.
  const logo = logoSrc(organization.id, organization.logo_version, organization.logo_url);
  const canWrite = !isClientRole(identity.roleKey);

  const folderRows: FolderRow[] = folders.map((f) => ({
    id: f.id,
    parentId: f.parent_id,
    name: f.name,
    isInternalOnly: f.is_internal_only,
  }));
  /*
   * Two widgets out of rows the page already had.
   *
   * The credentials list was fetched above with its strength and access columns
   * joined in; bucketing and sorting it here costs no query and, more to the
   * point, guarantees the figures on the cards describe exactly the list
   * underneath them. A second query with its own WHERE would eventually
   * disagree with the first, and the card would be blamed for the discrepancy.
   */
  const withSecret = credentials.filter((c) => c.secret_id !== null);
  const strengthCounts = countStrength(withSecret.map((c) => c.strength_score));

  /*
   * THE GATE IS ON THE DATA, not on the rendering, and the difference is the
   * whole point. This is a server component: whatever it hands a child is
   * serialised into the RSC payload and travels to the browser whether or not
   * anything draws it. Building the list and then hiding the card would ship
   * every read count to exactly the actor it was being withheld from, where
   * the network tab is one keypress away. So an actor without secret:reveal
   * gets an empty array, and the numbers never leave the server.
   */
  const popularCredentials: PopularCredential[] = !canSeeAccessCounts
    ? []
    : withSecret
        .map((c) => ({
          nodeId: c.node_id,
          name: c.name,
          accessCount: Number(c.access_count ?? 0),
          lastAccessedAt: c.last_accessed_at,
        }))
        // Never-read credentials are not "least popular", they are absent from
        // the question. access_count is a bigint, so it arrives as a string
        // and Number() above is what makes this a numeric sort rather than a
        // lexical one — '9' > '10' is true for strings and would put nine
        // reads above ten.
        .filter((c) => c.accessCount > 0)
        .sort((a, b) => b.accessCount - a.accessCount)
        .slice(0, 5);

  const documentRows: DocumentRow[] = documents.map((d) => ({
    id: d.id,
    folderId: d.folder_id,
    filename: d.filename,
    contentType: d.content_type,
    byteSize: Number(d.byte_size),
    isInternalOnly: d.is_internal_only,
    archived: d.archived_at !== null,
    uploadedAt: d.uploaded_at.toISOString(),
    uploadedBy: d.uploaded_by_name,
  }));

  return (
    <>
      <PageHeader
        title={organization.name}
        trail={[{ label: 'Clients', href: '/organizations' }]}
        description={
          [organization.legal_name, organization.industry, organization.timezone]
            .filter(Boolean)
            .join(' · ') || undefined
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {/*
              The logo sits in the header rather than in a settings panel,
              because this is the page where somebody notices it is missing.
              Read-only roles see the avatar with no controls, which is why the
              component takes canWrite rather than being conditionally
              rendered: a client user should still see their own logo.
            */}
            <LogoControl
              organizationId={organization.id}
              name={organization.name}
              src={logo}
              canWrite={canWriteOrganization}
            />
            <RelationshipPicker
              organizationId={organization.id}
              relationship={organization.relationship}
              canWrite={canWriteOrganization}
            />
            <HealthDot
              showLabel
              organizationId={organization.id}
              health={{
                health: health?.health ?? 'green',
                expiredCount: health?.expired_count ?? 0,
                criticalCount: health?.critical_count ?? 0,
                warningCount: health?.warning_count ?? 0,
                threatCount: health?.threat_count ?? 0,
                quietDeviceCount: health?.quiet_device_count ?? 0,
                reasons: health?.reasons ?? null,
              }}
            />
            <FavoriteStar
              organizationId={organization.id}
              pinned={pinned}
              label={organization.name}
            />
            {canWrite && (
              // The slug stays: it is in URLs and in the mappings that
              // correlate this client with an RMM or PSA.
              <InlineRename
                currentName={organization.name}
                endpoint={`/api/organizations/${organization.id}`}
                inputId="rename-org"
                label="Client name"
                hint="The slug and every existing link stay as they are."
              />
            )}
            <Button asChild variant="secondary" size="sm">
              <Link href={`/exports?organizationId=${organization.id}`}>Export documentation</Link>
            </Button>
            {/*
              Archive, then (Super Administrator) delete from the banner below.
              Not offered on the MSP's own organisation, which holds every
              integration's secrets.
            */}
            {canWriteOrganization && !organization.archived_at && !organization.is_msp_internal && (
              <ClientArchiveButton organizationId={organization.id} name={organization.name} />
            )}
          </div>
        }
      />
      <PageBody>
        {organization.archived_at && (
          <ArchivedClientBanner
            organizationId={organization.id}
            name={organization.name}
            canRestore={canWriteOrganization}
            canDelete={canDeleteOrganization}
            counts={{
              assets: assets.length,
              secrets: credentials.length,
              sites: sites.length,
              contacts: contacts.length,
            }}
          />
        )}
        {/*
          The client's own tags, which were displayed nowhere but the client
          LIST — the one place you cannot act on a single client. Adding a tag
          was possible through the bulk bar; taking one off was not possible
          anywhere, because nothing rendered a control over them.
        */}
        {ninja.length > 0 && (
          <p className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-muted"
            title="Kept current by the NinjaOne sync">
            <span className="flex items-center gap-1.5 text-ink">
              <Cloud className="size-3.5 text-ink-faint" aria-hidden />
              NinjaOne · synced {formatDateTime(
                new Date(Math.max(...ninja.map((n) => n.seen_at.getTime()))).toISOString())}
            </span>
            {ninja.map((n) => {
              const href = ninjaOrganizationUrl(n.portal, n.ninja_org_id);
              return href ? (
                <a key={n.ninja_org_id} href={href} target="_blank" rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-xs text-brand hover:underline">
                  {ninja.length === 1 ? 'Open in NinjaOne' : n.name} <ExternalLink className="size-3" aria-hidden />
                </a>
              ) : null;
            })}
          </p>
        )}
        {action1.length > 0 && (
          <p className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-muted"
            title="Kept current by the Action1 sync">
            <span className="flex items-center gap-1.5 text-ink">
              <Cloud className="size-3.5 text-ink-faint" aria-hidden />
              Action1 · synced {formatDateTime(
                new Date(Math.max(...action1.map((a) => a.seen_at.getTime()))).toISOString())}
            </span>
            {action1.map((a) => {
              const href = action1OrganizationUrl(a.base_url, a.action1_org_id);
              return href ? (
                <a key={a.action1_org_id} href={href} target="_blank" rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-xs text-brand hover:underline">
                  {action1.length === 1 ? 'Open in Action1' : a.name} <ExternalLink className="size-3" aria-hidden />
                </a>
              ) : null;
            })}
          </p>
        )}
        {sentinelone.length > 0 && (
          <p className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-muted"
            title={`Kept current by the SentinelOne sync, from ${sentinelone.map((s) => s.account_name ? `${s.account_name} › ${s.name}` : s.name).join(', ')}`}>
            <span className="flex items-center gap-1.5 text-ink">
              <Cloud className="size-3.5 text-ink-faint" aria-hidden />
              SentinelOne · synced {formatDateTime(
                new Date(Math.max(...sentinelone.map((s) => s.seen_at.getTime()))).toISOString())}
            </span>
            <span className="text-xs">
              {sentinelone[0]!.agents} {sentinelone[0]!.agents === 1 ? 'agent' : 'agents'}
            </span>
            <a href={sentinelOneConsoleUrl(sentinelone[0]!.base_url)} target="_blank" rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-xs text-brand hover:underline">
              Open in SentinelOne <ExternalLink className="size-3" aria-hidden />
            </a>
          </p>
        )}
        {proxmox.length > 0 && (
          <p className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-muted"
            title="Kept current by the Proxmox sync">
            <span className="flex items-center gap-1.5 text-ink">
              <Cloud className="size-3.5 text-ink-faint" aria-hidden />
              Proxmox · {(() => {
                const times = proxmox.flatMap((p) => (p.last_success_at ? [p.last_success_at.getTime()] : []));
                return times.length > 0 ? `synced ${formatDateTime(new Date(Math.max(...times)).toISOString())}` : 'not synced yet';
              })()}
            </span>
            {proxmox.map((p) => (
              <a key={p.id} href={p.base_url} target="_blank"
                rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs text-brand hover:underline">
                {proxmox.length === 1 ? 'Open in Proxmox' : p.display_name} <ExternalLink className="size-3" aria-hidden />
              </a>
            ))}
          </p>
        )}
        {netbox && (
          <p className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-muted"
            title={`Kept current by the NetBox sync, from ${netbox.tenants}`}>
            <span className="flex items-center gap-1.5 text-ink">
              <Cloud className="size-3.5 text-ink-faint" aria-hidden />
              NetBox · {netbox.last_success_at ? `synced ${formatDateTime(netbox.last_success_at.toISOString())}` : 'not synced yet'}
            </span>
            <span className="text-xs">{netbox.networks} {netbox.networks === 1 ? 'network' : 'networks'}
              {netbox.circuits > 0 && ` · ${netbox.circuits} ${netbox.circuits === 1 ? 'circuit' : 'circuits'}`}</span>
            <a href={netbox.base_url} target="_blank" rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-xs text-brand hover:underline">
              Open in NetBox <ExternalLink className="size-3" aria-hidden />
            </a>
          </p>
        )}
        <div className="mb-4">
          <TagEditor
            target="client"
            id={organization.id}
            tags={organization.tags}
            canWrite={canWrite}
          />
        </div>
        {/*
          No create buttons here. Add a site, Store a credential and Document an
          asset used to sit in a row under the tags; each category page under
          the client has its own + New, which is where somebody creating a thing
          already is, and the overview is for finding what exists.
        */}
        <NotesCard
          endpoint={`/api/organizations/${organization.id}`}
          notes={organization.notes}
          canEdit={canWrite}
        />
        {/*
          THE WIDGET ROWS, above the sections rather than beside them.

          A right-hand column was the other option and it is what the reference
          product does, but the five sections below are already three-up and
          two-up grids: squeezing a sidebar next to them leaves the credentials
          table about forty characters wide on a laptop. Across the top, the
          cards are glanceable on the way to the thing somebody came for, and
          they collapse to one column on a phone like everything else here.

          Three compact cards, then two lists. All five take data the server
          component fetched; none of them queries. See client-widgets.tsx.
        */}
        <div className="grid gap-4 lg:grid-cols-3">
          <CredentialStrengthWidget
            counts={strengthCounts}
            withoutSecret={credentials.length - withSecret.length}
          />
          <PopularCredentialsWidget
            credentials={popularCredentials}
            canSeeAccessCounts={canSeeAccessCounts}
          />
          <ClientRecentlyViewedWidget items={recentlyViewed} />
          {/*
            Group L. Near the top, which is the whole difference it makes: the
            full contacts table has always been further down and already badges
            Primary and Emergency, but somebody on a call should not have to
            scroll past every asset to find a phone number.
          */}
          <ImportantContactsWidget
            organizationId={organization.id}
            totalContacts={contacts.length}
            // listSites is already primary first, then by name.
            sitePhones={sites.flatMap((site) => {
              const phone = site.main_phone?.trim();
              return site.phone_on_overview && phone
                ? [{
                    id: site.id,
                    name: site.name,
                    phone,
                    afterHoursPhone: site.after_hours_phone?.trim() || null,
                    isPrimary: site.is_primary,
                  }]
                : [];
            })}
            contacts={contacts.map((contact) => ({
              id: contact.id,
              name: [contact.first_name, contact.last_name].filter(Boolean).join(' '),
              title: contact.title,
              email: contact.email,
              phone: contact.phone,
              isPrimary: contact.is_primary,
              isTechnical: contact.is_technical,
              isBilling: contact.is_billing,
              isEmergency: contact.is_emergency,
              isAuthorised: contact.is_authorised,
            }))}
          />
        </div>
        <div className="grid gap-4 lg:grid-cols-2">
          <RecentlyUpdatedWidget items={recentlyUpdated} organizationId={organization.id} />
          <ActivityFeedWidget activity={activity} canReadAudit={canReadAudit} />
        </div>
        {/*
          The health ring, beside Recently updated on purpose: the two read the
          same column from opposite ends. Recently updated says what moved;
          this says what has not. Rendered whenever the view returned a row,
          including a client with nothing documented — the card says so itself
          rather than being hidden, because "nothing is documented here" is the
          most actionable thing it could tell somebody.
        */}
        {documentationHealth && (
          <DocumentationHealthCard
            health={documentationHealth}
            organizationId={organization.id}
            viewsRecorded={documentationHealth.lastViewedAt !== null}
          />
        )}
        {/*
          Checklist runs. Rendered only when there are any, rather than as a
          permanent empty card: a client with no runs is the common case while
          procedures are being written, and a card that says "none" on every
          client is furniture. Starting one happens on the procedure, which is
          where the version being run is visible.
        */}
        {lifecycle && (
          <ClientLifecycleCard
            organizationId={organization.id}
            counts={lifecycle.counts}
            windows10={lifecycle.windows10}
          />
        )}
        {runs.length > 0 && <ChecklistRunsCard runs={runs} />}
        {/*
          FIVE SECTIONS, FIVE CARDS, and the lists themselves in modals.
          Each of these used to render inline and in full: every credential,
          every asset, every site, every contact, one after another. On a client
          with real documentation the page became a scroll, and whatever
          somebody came for was under three lists they were not reading.

          The rows are built here, in the server component, and handed to
          SectionBrowser as data — SelectableRow is {id, label, cells} and every
          cell is already a node, so filtering happens in the browser without a
          second description of what a row looks like. Bulk selection comes
          along unchanged for the two sections that had it.
        */}
        <div className="grid gap-4 lg:grid-cols-3">
          <SectionBrowser
            title="Sites"
            icon={<MapPin className="size-4 text-ink-faint" aria-hidden />}
            emptyTitle="No sites documented."
            columns={['Site', 'Address', 'Phone']}
            rows={sites.map((site) => ({
              id: site.id,
              label: site.name,
              search: [site.name, site.code, site.address_line1, site.city, site.region,
                       site.main_phone, site.notes]
                .filter(Boolean).join(' ').toLowerCase(),
              cells: [
                <div key="name" className="flex items-center gap-2">
                  <Link href={`/locations/${site.id}`} className="font-medium text-ink hover:underline">
                    {site.name}
                  </Link>
                  {site.is_primary && <Badge tone="brand">Primary</Badge>}
                  {canWrite && (
                    <SiteForm
                      organizationId={organization.id}
                      site={{ id: site.id, values: siteValuesFrom(site) }}
                    />
                  )}
                </div>,
                <div key="addr" className="text-ink-muted">
                  {siteAddress(site) ?? '—'}
                  {site.notes && (
                    <p className="mt-1 whitespace-pre-wrap break-words border-l-2 border-border pl-2 text-xs">
                      {site.notes}
                    </p>
                  )}
                </div>,
                <span key="phone" className="text-ink-faint">{site.main_phone ?? '—'}</span>,
              ],
            }))}
          />

          <SectionBrowser
            title="Contacts"
            icon={<Users className="size-4 text-ink-faint" aria-hidden />}
            emptyTitle="No contacts documented."
            columns={['Contact', 'Title', 'Reach them']}
            filters={[{ key: 'role', label: 'Role' }]}
            rows={contacts.map((contact) => ({
              id: contact.id,
              label: `${contact.first_name} ${contact.last_name}`,
              search: [contact.first_name, contact.last_name, contact.title,
                       contact.email, contact.phone]
                .filter(Boolean).join(' ').toLowerCase(),
              // Emergency and primary are the two reasons somebody opens this
              // list looking for a particular person rather than a name.
              facets: {
                role: contact.is_emergency ? 'emergency' : contact.is_primary ? 'primary' : 'other',
              },
              cells: [
                <div key="name" className="flex items-center gap-2">
                  <span className="font-medium text-ink">
                    {contact.first_name} {contact.last_name}
                  </span>
                  {contact.is_emergency && <Badge tone="critical">Emergency</Badge>}
                  {contact.is_primary && <Badge tone="brand">Primary</Badge>}
                </div>,
                <span key="title" className="text-ink-muted">{contact.title ?? '—'}</span>,
                <span key="reach" className="text-ink-faint">
                  {[contact.email, contact.phone].filter(Boolean).join(' · ') || '—'}
                </span>,
              ],
            }))}
          />

          <SectionBrowser
            title="Expiring"
            icon={<CalendarClock className="size-4 text-ink-faint" aria-hidden />}
            emptyTitle="Nothing tracked."
            columns={['Item', 'Kind', 'Expires', 'Severity']}
            filters={[{ key: 'kind', label: 'Kind' }]}
            showWindows
            rows={expiries.map((expiry) => ({
              id: expiry.id,
              label: expiry.label,
              search: [expiry.label, expiry.kind, expiry.severity]
                .filter(Boolean).join(' ').toLowerCase(),
              facets: { kind: expiry.kind, severity: expiry.severity },
              days: expiry.days_remaining,
              cells: [
                <span key="label" className="truncate text-ink">{expiry.label}</span>,
                <span key="kind" className="text-ink-muted">{humanise(expiry.kind)}</span>,
                <span key="when" className="text-ink-faint">
                  {formatDate(expiry.expires_at)} ({relativeDays(expiry.days_remaining)})
                </span>,
                <Badge key="sev" tone={severityTone(expiry.severity)}>{expiry.severity}</Badge>,
              ],
            }))}
          />
        </div>

        <div className="grid gap-4 lg:grid-cols-2">
          <SectionBrowser
            title="Credentials"
            icon={<KeyRound className="size-4 text-ink-faint" aria-hidden />}
            emptyTitle="No credentials documented"
            emptyDescription="Credentials stored here are encrypted per tenant and every read is recorded."
            bulk={{ target: 'node', selectable: canWrite }}
            filters={[
              { key: 'type', label: 'Account type' },
              { key: 'sensitivity', label: 'Sensitivity' },
              // The strength card above counts these buckets; this is how you
              // get from a count to the rows behind it. Same strengthBucket(),
              // so the filter cannot disagree with the number.
              { key: 'strength', label: 'Strength' },
            ]}
            columns={[
              'Credential',
              'Username',
              'Sensitivity',
              <span key="s" className="w-96">Secret</span>,
              <span key="e" className="sr-only">Edit</span>,
            ]}
            rows={credentials.map((credential) => ({
              id: credential.node_id,
              label: credential.name,
              search: [credential.name, credential.username,
                       ...readCredentialUrls(credential.urls, credential.url).map((u) => u.uri),
                       credential.credential_type, credential.secret_label,
                       ...credential.tags]
                .filter(Boolean).join(' ').toLowerCase(),
              facets: {
                type: credential.credential_type,
                sensitivity: credential.sensitivity ?? 'unknown',
                // A credential with no stored secret has no strength to filter
                // on; the card counts those separately for the same reason.
                strength: credential.secret_id
                  ? strengthBucket(credential.strength_score)
                  : 'no_secret',
              },
              cells: [
                <div key="name">
                  <Link
                    href={`/assets/${credential.node_id}`}
                    className="font-medium text-ink hover:text-brand"
                  >
                    {credential.name}
                  </Link>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                    <span className="text-xs text-ink-faint">
                      {humanise(credential.credential_type)}
                    </span>
                    {credential.is_break_glass && <Badge tone="critical">Break glass</Badge>}
                    {isWeakStrength(credential.strength_score) && (
                      <Badge tone="warning">{strengthLabel(credential.strength_score)}</Badge>
                    )}
                    {credential.tags.map((tag) => (
                      <Badge key={tag} tone="neutral">
                        {tag}
                      </Badge>
                    ))}
                  </div>
                </div>,
                <span key="user" className="font-mono text-xs text-ink-muted">
                  {credential.username ?? '—'}
                </span>,
                <Badge
                  key="sens"
                  tone={
                    credential.sensitivity === 'critical'
                      ? 'critical'
                      : credential.sensitivity === 'elevated'
                        ? 'warning'
                        : 'neutral'
                  }
                >
                  {credential.sensitivity ?? 'unknown'}
                </Badge>,
                credential.secret_id ? (
                  <RevealButton
                    key="reveal"
                    secretId={credential.secret_id}
                    label={credential.name}
                    requiresReason={credential.requires_reason}
                    requiresStepUp={credential.requires_step_up}
                  />
                ) : (
                  <span key="reveal" className="text-xs text-ink-faint">No stored secret</span>
                ),
                <CredentialEditForm
                  key="edit"
                  secretId={credential.secret_id ?? ''}
                  nodeId={credential.node_id}
                  tags={credential.tags}
                  hasTotp={credential.has_totp}
                  urls={readCredentialUrls(credential.urls, credential.url)}
                  canEdit={canWrite && credential.secret_id !== null}
                  values={{
                    label: credential.secret_label ?? credential.name,
                    name: credential.name,
                    username: credential.username ?? '',
                    url: credential.url ?? '',
                    notes: credential.notes ?? '',
                    sensitivity: credential.sensitivity ?? 'standard',
                    credentialType: credential.credential_type,
                    requiresStepUp: credential.requires_step_up,
                    requiresReason: credential.requires_reason,
                    isBreakGlass: credential.is_break_glass,
                    criticality: credential.criticality,
                  }}
                />,
              ],
            }))}
          />

          <SectionBrowser
            title="Assets"
            icon={<Boxes className="size-4 text-ink-faint" aria-hidden />}
            emptyTitle="No assets documented"
            bulk={{ target: 'node', selectable: canWrite }}
            filters={[
              { key: 'type', label: 'Type' },
              { key: 'status', label: 'Status' },
              { key: 'criticality', label: 'Criticality' },
            ]}
            columns={['Name', 'Type', 'Status', 'Criticality']}
            rows={assets.map((asset) => ({
              id: asset.id,
              label: asset.name,
              search: [asset.name, asset.node_type, asset.status]
                .filter(Boolean).join(' ').toLowerCase(),
              facets: {
                type: asset.node_type,
                status: asset.status,
                criticality: String(asset.criticality),
              },
              cells: [
                <Link key="name" href={`/assets/${asset.id}`} className="font-medium hover:text-brand">
                  {asset.name}
                </Link>,
                <span key="type" className="text-ink-muted">{humanise(asset.node_type)}</span>,
                <span key="status" className="text-ink-muted">{asset.status}</span>,
                <span key="crit" className="tabular-nums text-ink-muted">{asset.criticality}</span>,
              ],
            }))}
          />

          {/*
            Documents, the sixth card. Not a SectionBrowser: the other five
            filter a flat list, and a folder tree is navigation rather than
            filtering. Everything it renders arrived through RLS, so an
            internal-only subtree is absent from these props entirely rather
            than hidden by the component.

            Wrapped, because it is the newest and busiest section here — a
            file browser with uploads, a tree and six actions per row. A throw
            inside it now costs this card, not the credentials somebody opened
            this page to read. It does NOT catch a serialisation failure;
            nothing does. See src/app/(app)/error.tsx.
          */}
          <SectionBoundary title="Documents">
            <DocumentsCard
              organizationId={organization.id}
              folders={folderRows}
              documents={documentRows}
              pages={pages.map((p) => ({
                id: p.id, folderId: p.folderId, title: p.title, isInternalOnly: p.isInternalOnly, archived: p.archived,
              }))}
              canWrite={canWrite}
              canDelete={canDeleteDocuments}
              maxBytes={maxUploadBytes()}
            />
          </SectionBoundary>
        </div>
      </PageBody>
    </>
  );
}
