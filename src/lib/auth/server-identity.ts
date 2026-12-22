/**
 * Identity for server components.
 *
 * The API layer resolves identity from a NextRequest. A React Server Component
 * has no request object, so this is the equivalent for the page render path —
 * and it is the same shape, deliberately: the tenant is checked against the
 * user's actual memberships here, and then checked AGAIN by
 * helm.set_session_context() from the membership row, which is what actually
 * enforces it.
 *
 * The tenant selection differs in one way. The API takes `X-Helm-Tenant`
 * because an API client sends headers; a browser navigating between pages sends
 * cookies, so the switcher writes one. A cookie is a client-controlled value —
 * which is fine, because it is only ever a *request* for a tenant, and a
 * request for one the user does not belong to is refused here and refused again
 * by the database.
 */
import { cache } from 'react';
import { cookies } from 'next/headers';
import { withoutTenantContext } from '../db/client';
import { installSessionResolver } from './bootstrap';
import { getSessionUser } from './session';
import { setRequestDisplayZone } from '../ui/display-zone';

export const TENANT_COOKIE = 'helm_tenant';

export interface TenantMembership {
  tenantId: string;
  tenantName: string;
  roleKey: string;
  roleName: string;
  orgScopeAll: boolean;
}

export interface ServerIdentity {
  actorId: string;
  actorType: 'user';
  email: string;
  name: string;
  tenantId: string;
  tenantName: string;
  roleKey: string;
  /** Every tenant this user may switch to. Drives the client switcher. */
  memberships: TenantMembership[];
  /**
   * The zone dates are shown in: the person's own choice, else the active
   * tenant's team default (1580). Already applied to this render's
   * formatDate/formatDateTime; the layout hands it to client components.
   */
  displayTimezone: string;
}

export class NotAuthenticatedError extends Error {
  constructor() {
    super('not authenticated');
    this.name = 'NotAuthenticatedError';
  }
}

export class NoMembershipError extends Error {
  constructor() {
    super('your account has no active tenant membership');
    this.name = 'NoMembershipError';
  }
}

interface MembershipRow {
  tenant_id: string;
  tenant_name: string;
  role_key: string;
  role_name: string;
  org_scope_all: boolean;
  display_timezone: string;
}

/**
 * Resolve the signed-in user and the tenant they are looking at.
 *
 * Throws rather than redirecting, so the layout decides what an unauthenticated
 * render looks like. A helper that redirected would make this untestable and
 * would hide the difference between "not signed in" (re-auth helps) and "no
 * membership" (it does not).
 *
 * Installs the session resolver first, and that line is load-bearing. The
 * layout under (app) also installs it, which looks like enough — but Next
 * renders a layout and its page CONCURRENTLY, and every page calls this
 * directly. On a cold process the page's call would reach getSessionUser()
 * before the layout's await had finished, and the render would fail with "no
 * session resolver registered" on a request carrying a perfectly good cookie.
 * Only on the first request after a restart, which is exactly the kind of bug
 * that reaches production.
 *
 * Making this the choke point removes the race and the chance of a new page
 * forgetting: installSessionResolver() is idempotent and memoised on its
 * promise, so a hundred concurrent callers share one dynamic import.
 *
 * ONCE PER RENDER. The app layout, the client layout and the page each ask, and
 * each answer cost a session read, a policy check and a membership read. React's
 * cache() shares one answer within a single server render and never between
 * requests; in a route handler it does nothing, so those still ask every time.
 * It is guarded because some React builds have no `cache` (see display-zone.ts).
 */
export const getServerIdentity: () => Promise<ServerIdentity> =
  typeof cache === 'function' ? cache(resolveServerIdentity) : resolveServerIdentity;

async function resolveServerIdentity(): Promise<ServerIdentity> {
  await installSessionResolver();

  const user = await getSessionUser();
  if (!user) throw new NotAuthenticatedError();

  // The role's name comes from memberships_for_user itself. Joining app_role
  // here, before any tenant is chosen, would hide a tenant's custom roles
  // (0830 gives app_role RLS) and their holders would match no membership.
  const rows = await withoutTenantContext(
    (tx) => tx<MembershipRow[]>`
      SELECT m.tenant_id, m.tenant_name, m.role_key, m.role_name, m.org_scope_all, m.display_timezone
      FROM helm.memberships_for_user(${user.id}::uuid) m
      ORDER BY m.tenant_name
    `,
  );

  if (rows.length === 0) throw new NoMembershipError();

  const memberships: TenantMembership[] = rows.map((r) => ({
    tenantId: r.tenant_id,
    tenantName: r.tenant_name,
    roleKey: r.role_key,
    roleName: r.role_name,
    orgScopeAll: r.org_scope_all,
  }));

  const requested = (await cookies()).get(TENANT_COOKIE)?.value;
  // An unrecognised cookie — a stale one from a revoked membership, or one
  // somebody typed — falls back to the first tenant rather than erroring. The
  // API is stricter because a wrong tenant in an API call is a bug worth
  // surfacing; in a browser it is a person whose access changed.
  const active =
    memberships.find((m) => m.tenantId === requested) ?? memberships[0]!;
  const displayTimezone =
    rows.find((r) => r.tenant_id === active.tenantId)?.display_timezone ?? 'UTC';
  // Every page calls this before it reads anything to render, so the zone is
  // in place before the first date is formatted. See lib/ui/display-zone.ts.
  setRequestDisplayZone(displayTimezone);

  return {
    actorId: user.id,
    actorType: 'user',
    email: user.email,
    name: user.name ?? user.email,
    tenantId: active.tenantId,
    tenantName: active.tenantName,
    roleKey: active.roleKey,
    memberships,
    displayTimezone,
  };
}

/** The shape withTenant() and the service layer expect. */
export function actorOf(identity: ServerIdentity): {
  tenantId: string;
  actorId: string;
  actorType: 'user';
} {
  return { tenantId: identity.tenantId, actorId: identity.actorId, actorType: 'user' };
}
