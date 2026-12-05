import { Users } from 'lucide-react';
import { withTenant } from '@/lib/db/client';
import { actorOf, getServerIdentity } from '@/lib/auth/server-identity';
import { EmptyState, PageBody, PageHeader } from '@/components/app-shell';
import { AdminNav } from '@/components/admin-nav';
import { Card, CardContent } from '@/components/ui/card';
import { PeopleManager } from '@/components/people-manager';
import { avatarUrls } from '@/lib/avatars/service';
import { RolesManager } from '@/components/roles-manager';
import { ACCESS_LEVELS, grantableRoles, listPermissions, listRoles } from '@/lib/roles/catalogue';

interface MemberRow {
  user_id: string;
  email: string;
  name: string | null;
  role_key: string;
  role_name: string;
  rank: number;
  status: string;
  org_scope_all: boolean;
  org_scope: string[] | null;
  last_login_at: Date | null;
  revoked_at: Date | null;
  revoked_reason: string | null;
}

/**
 * Who has access, and as what.
 *
 * Read in the page rather than fetched from /api/users, like every other page
 * here: one authorisation path, not two. The route exists for the writes the
 * client component makes.
 *
 * `grantableRoles` comes from helm.grantable_roles(): the caller's own rank and
 * every permission they hold, which is what the database enforces (0350, 0830). Sending the full list and filtering in the browser
 * would put a second, weaker copy of that rule where anybody can edit it.
 */
export default async function PeoplePage() {
  const identity = await getServerIdentity();

  const data = await withTenant(actorOf(identity), async (tx, session) => {
    const [me] = await tx<{ rank: number }[]>`
      SELECT r.rank
      FROM membership m JOIN app_role r ON r.key = m.role_key
      WHERE m.user_id = ${identity.actorId}::uuid
    `;
    const myRank = me?.rank ?? 0;

    const [members, roles, organizations, catalogue, permissions] = await Promise.all([
      tx<MemberRow[]>`
        SELECT m.user_id, u.email, u.name, m.role_key, r.name AS role_name, r.rank,
               m.status::text AS status, m.org_scope_all, m.org_scope, u.last_login_at,
               m.revoked_at, m.revoked_reason
        FROM membership m
        JOIN app_user u ON u.id = m.user_id
        JOIN app_role r ON r.key = m.role_key
        ORDER BY r.rank DESC, u.email
      `,
      grantableRoles(tx),
      tx<{ id: string; name: string }[]>`
        SELECT id, name FROM organization
        WHERE deleted_at IS NULL AND NOT is_msp_internal
        ORDER BY name
      `,
      listRoles(tx),
      listPermissions(tx),
    ]);
    // Who has an authenticator for local sign-in (0960): yes or no, never more.
    const withTotp = new Set((await tx<{ user_id: string }[]>`
      SELECT user_id FROM helm.members_with_totp()
    `).map((r) => r.user_id));
    // Local password or not, and how the last account email went (1000).
    const signIn = new Map((await tx<{
      user_id: string; has_local_password: boolean; must_change: boolean;
      email_kind: string | null; email_status: string | null; email_error: string | null; email_at: Date | null;
    }[]>`SELECT * FROM helm.member_sign_in_state()`).map((r) => [r.user_id, r]));

    // People whose access here was revoked. app_user_rls_select hides anybody
    // without an active membership, so the join above cannot return them; this
    // function reads them for user:read holders only (1320).
    const revoked = await tx<MemberRow[]>`
      SELECT user_id, email, name, role_key, role_name, rank,
             'revoked' AS status, org_scope_all, org_scope, NULL::timestamptz AS last_login_at,
             revoked_at, revoked_reason
      FROM helm.revoked_members()
    `;
    const seen = new Set(members.map((m) => m.user_id));
    members.push(...revoked.filter((m) => !seen.has(m.user_id)));

    // Everybody's picture (1040), one query for the whole list.
    const avatars = await avatarUrls(tx);

    return {
      members, roles, organizations, myRank, catalogue, permissions, withTotp, signIn, avatars,
      myPermissions: session.permissions,
      canWrite: session.permissions.includes('user:write'),
      canManageRoles: session.permissions.includes('tenant:write'),
    };
  });

  const grantable = new Set(data.roles.map((r) => r.key));

  return (
    <>
      <PageHeader
        title="People"
        description="Who can reach this tenant, and what they can do once they are in."
      />
      <PageBody>
        <AdminNav />
        {data.members.length === 0 ? (
          <Card>
            <CardContent className="p-0">
              <EmptyState
                icon={Users}
                title="Nobody is visible"
                description="Your membership does not permit reading this tenant's people."
              />
            </CardContent>
          </Card>
        ) : (
          <PeopleManager
            canWrite={data.canWrite}
            members={data.members.map((m) => ({
              userId: m.user_id,
              email: m.email,
              name: m.name,
              roleKey: m.role_key,
              roleName: m.role_name,
              rank: m.rank,
              status: m.status,
              orgScopeAll: m.org_scope_all,
              orgScope: m.org_scope ?? [],
              lastLoginAt: m.last_login_at?.toISOString() ?? null,
              revoked: m.revoked_at !== null || m.status === 'revoked',
              revokedAt: m.revoked_at?.toISOString() ?? null,
              revokedReason: m.revoked_reason,
              hasTotp: data.withTotp.has(m.user_id),
              avatarUrl: data.avatars.get(m.user_id) ?? null,
              signIn: (() => {
                const state = data.signIn.get(m.user_id);
                return {
                  hasLocalPassword: state?.has_local_password ?? false,
                  mustChange: state?.must_change ?? false,
                  lastEmail: state?.email_kind ? {
                    kind: state.email_kind,
                    status: state.email_status ?? 'pending',
                    error: state.email_error,
                    at: state.email_at?.toISOString() ?? null,
                  } : null,
                };
              })(),
              // Nobody edits their own membership, or one whose role outranks
              // them or carries a permission they lack (0350, 0830).
              editable: m.rank <= data.myRank && grantable.has(m.role_key) && m.user_id !== identity.actorId,
              isSelf: m.user_id === identity.actorId,
            }))}
            grantableRoles={data.roles}
            organizations={data.organizations}
          />
        )}
        <RolesManager
          roles={data.catalogue}
          permissions={data.permissions}
          levels={ACCESS_LEVELS}
          canManage={data.canManageRoles}
          myRank={data.myRank}
          myPermissions={data.myPermissions}
        />
      </PageBody>
    </>
  );
}

export const dynamic = 'force-dynamic';
