import { z } from 'zod';
import { readJson, tenantRoute } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { grantableRoles } from '@/lib/roles/catalogue';
import { checkPasswordPolicy, hashPassword } from '@/lib/auth/password';

interface MemberRow {
  user_id: string;
  email: string;
  name: string | null;
  disabled_at: Date | null;
  role_key: string;
  role_name: string;
  rank: number;
  status: string;
  org_scope_all: boolean;
  org_scope: string[] | null;
  require_step_up: boolean;
  expires_at: Date | null;
  last_login_at: Date | null;
  created_at: Date;
}

/**
 * GET /api/users — who has access to this tenant, and as what.
 *
 * Returns memberships, not users. A person is a deployment-level row that may
 * belong to several tenants; what this tenant's administrator may see is who
 * can reach THIS tenant. `membership`'s policy already scopes it, and
 * `user:read` is what widens it beyond your own row.
 *
 * `grantableRoles` comes back with the list: every role at or below the
 * caller's own rank whose permissions the caller holds (helm.grantable_roles,
 * 0830). The interface needs it to populate a picker, and deriving it in the
 * database means one answer rather than two that can disagree — the triggers
 * refuse anything outside it regardless (0350, 0830).
 */
export const GET = tenantRoute(
  async ({ tx, identity }) => {
    const [me] = await tx<{ rank: number }[]>`
      SELECT r.rank
      FROM membership m JOIN app_role r ON r.key = m.role_key
      WHERE m.user_id = ${identity.actorId}::uuid AND m.tenant_id = ${identity.tenantId}::uuid
    `;
    const myRank = me?.rank ?? 0;

    const [members, roles] = await Promise.all([
      tx<MemberRow[]>`
        SELECT m.user_id, u.email, u.name, u.disabled_at,
               m.role_key, r.name AS role_name, r.rank,
               m.status::text AS status, m.org_scope_all, m.org_scope,
               m.require_step_up, m.expires_at, u.last_login_at, m.created_at
        FROM membership m
        JOIN app_user u ON u.id = m.user_id
        JOIN app_role r ON r.key = m.role_key
        ORDER BY r.rank DESC, u.email
      `,
      grantableRoles(tx),
    ]);
    const grantable = new Set(roles.map((r) => r.key));

    return {
      members: members.map((m) => ({
        userId: m.user_id,
        email: m.email,
        name: m.name,
        disabled: m.disabled_at !== null,
        roleKey: m.role_key,
        roleName: m.role_name,
        rank: m.rank,
        status: m.status,
        orgScopeAll: m.org_scope_all,
        orgScope: m.org_scope ?? [],
        requireStepUp: m.require_step_up,
        expiresAt: m.expires_at,
        lastLoginAt: m.last_login_at,
        createdAt: m.created_at,
        // What the interface may offer for THIS row. Nobody edits a membership
        // whose role outranks them or carries a permission they lack — the
        // same rules the triggers apply to every column (0350, 0830).
        editable: m.rank <= myRank && grantable.has(m.role_key) && m.user_id !== identity.actorId,
      })),
      grantableRoles: roles,
      myRank,
    };
  },
  { permissions: ['user:read'] },
);

const inviteSchema = z
  .object({
    email: z.email('a valid email address is required').max(254),
    name: z.string().trim().max(200).optional(),
    roleKey: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/, 'not a role key'),
    /** Tenant-wide, or pinned to these organisations. Never both. */
    orgScopeAll: z.boolean().default(false),
    orgScope: z.array(z.guid()).max(200).default([]),
    requireStepUp: z.boolean().default(true),
    expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
    /**
     * How they will sign in (1000).
     *   sso         their identity provider; `notify` emails them that they
     *               have access
     *   email_link  a local account, with a link emailed to choose a password
     *   password    a local account with a password set here, handed over by
     *               the administrator; `mustChange` makes them replace it
     */
    signIn: z.enum(['sso', 'email_link', 'password']).default('sso'),
    notify: z.boolean().default(true),
    password: z.string().max(256).optional(),
    mustChange: z.boolean().default(true),
  })
  .refine((v) => v.orgScopeAll !== (v.orgScope.length > 0), {
    message: 'give either tenant-wide scope or at least one organisation, not both and not neither',
    path: ['orgScope'],
  })
  .refine((v) => v.signIn !== 'password' || (v.password ?? '') !== '', {
    message: 'a password is needed to create a local account with one',
    path: ['password'],
  });

/**
 * POST /api/users — give somebody access to this tenant.
 *
 * A person is deployment-level and a membership is per tenant, so inviting an
 * address that already has an account attaches a membership to that account
 * rather than creating a second one. Two `app_user` rows for one human would
 * mean two audit trails for one person, which defeats the point of having one.
 *
 * Nothing here checks rank. The trigger added in 0350 does, for every writer —
 * this route, a future one, a maintenance script, a psql session as helm_app.
 * The insufficient_privilege it raises is translated below into something an
 * administrator can act on, and that translation is the only thing this route
 * contributes to the decision.
 *
 * `is_platform_admin` is absent from the schema deliberately. It is a
 * deployment-level flag that crosses tenants, so no tenant's administrator can
 * grant it — not even their own tenant's most senior one.
 */
export const POST = tenantRoute(
  async ({ tx, request, identity }) => {
    const body = await readJson(request, (raw) => {
      const result = inviteSchema.safeParse(raw);
      if (!result.success) {
        throw ApiError.invalid('invalid invitation', {
          issues: zodIssues(result.error),
        });
      }
      return result.data;
    });

    const email = body.email.trim().toLowerCase();

    // Find or create the person.
    //
    // Through a function rather than an INSERT, because helm_app cannot see an
    // app_user with no membership in THIS tenant (app_user_rls_select) and has
    // no INSERT policy on the table at all. helm.upsert_invitee() is
    // SECURITY DEFINER, requires a session context, and checks user:write
    // itself — see 0350.
    let person: { id: string } | undefined;
    try {
      [person] = await tx<{ id: string }[]>`
        SELECT helm.upsert_invitee(${email}::citext, ${body.name ?? null}) AS id
      `;
    } catch (error) {
      throw translate(error);
    }
    if (!person?.id) throw ApiError.conflict('the account could not be created');

    // A revoked membership is kept, not deleted (DELETE /api/users/[userId]),
    // so the unique (tenant, person) key would refuse adding them again. Adding
    // somebody whose access was revoked therefore REUSES that row: same person,
    // same audit trail, with the role, scope and sign-in chosen now. Anybody
    // whose access is not revoked is still a conflict — that is a second
    // membership, not a return.
    let rejoined = false;
    try {
      const [membership] = await tx<{ id: string; rejoined: boolean }[]>`
        INSERT INTO membership (
          tenant_id, user_id, role_key, org_scope_all, org_scope,
          require_step_up, expires_at, invited_by
        )
        VALUES (
          ${identity.tenantId}::uuid, ${person.id}::uuid, ${body.roleKey},
          ${body.orgScopeAll}, ${body.orgScopeAll ? null : body.orgScope},
          ${body.requireStepUp}, ${body.expiresAt ?? null}, ${identity.actorId}::uuid
        )
        ON CONFLICT ON CONSTRAINT membership_user_tenant_uk DO UPDATE SET
          role_key        = EXCLUDED.role_key,
          org_scope_all   = EXCLUDED.org_scope_all,
          org_scope       = EXCLUDED.org_scope,
          require_step_up = EXCLUDED.require_step_up,
          expires_at      = EXCLUDED.expires_at,
          invited_by      = EXCLUDED.invited_by,
          status          = 'active',
          revoked_at      = NULL,
          revoked_reason  = NULL,
          updated_at      = now()
        WHERE membership.revoked_at IS NOT NULL OR membership.status = 'revoked'
        RETURNING id, (xmax <> 0) AS rejoined
      `;
      // No row back means the conflict's WHERE said no: they have access now.
      if (!membership) throw ApiError.conflict('that person already has access to this tenant');
      rejoined = membership.rejoined;

      // A fresh start: the exceptions they held last time do not come back on
      // their own. The policy lets only tenant:write remove them (0480); for a
      // caller without it they stay, and the Permissions dialog shows them.
      if (rejoined) {
        await tx`DELETE FROM membership_permission WHERE membership_id = ${membership.id}::uuid`;
      }
    } catch (error) {
      throw translate(error);
    }

    // How they get in. In this transaction, so a refusal — a password the
    // policy rejects, an account that belongs to another MSP — leaves no
    // half-made member behind.
    let emailQueued: 'access_granted' | 'password_setup' | 'password_reset' | null = null;
    if (body.signIn === 'password') {
      const policy = checkPasswordPolicy(body.password ?? '', { email, name: body.name ?? '' });
      if (!policy.ok) {
        throw ApiError.invalid(`the password ${policy.problems.join('; ')}`, { problems: policy.problems });
      }
      const phc = await hashPassword(body.password ?? '');
      await tx`SELECT helm.admin_set_local_password(${person.id}::uuid, ${phc}, ${body.mustChange})`;
    } else if (body.signIn === 'email_link') {
      // Somebody coming back may still have the password they had before; the
      // email they get is then a reset rather than a first-time setup.
      const [state] = await tx<{ has_local_password: boolean }[]>`
        SELECT has_local_password FROM helm.member_sign_in_state() WHERE user_id = ${person.id}::uuid
      `;
      const kind = state?.has_local_password ? 'password_reset' : 'password_setup';
      await tx`SELECT helm.queue_account_email(${person.id}::uuid, ${kind})`;
      emailQueued = kind;
    } else if (body.notify) {
      await tx`SELECT helm.queue_account_email(${person.id}::uuid, 'access_granted')`;
      emailQueued = 'access_granted';
    }

    return { userId: person.id, email, signIn: body.signIn, emailQueued, rejoined };
  },
  { permissions: ['user:write'] },
);

/**
 * Turn the trigger's and the constraints' errors into something actionable.
 *
 * Re-thrown unchanged if unrecognised: inventing a friendly message for an
 * error nobody anticipated is how a real failure gets reported as a typo.
 */
export function translate(error: unknown): unknown {
  const e = error as { code?: string; message?: string; constraint_name?: string };
  // insufficient_privilege (the rank guard in 0350) is not here: the handler
  // maps it, with the same `helm:` wording, for every route.
  switch (e.code) {
    case '23514': // check_violation — a client role given tenant-wide scope
      return ApiError.invalid(
        e.message?.replace(/^helm: /, '') ??
          'that role must be pinned to specific organisations',
      );
    case '23505': // unique_violation — membership_user_tenant_uk
      return ApiError.conflict('that person already has access to this tenant');
    case '23503': // foreign_key_violation — no such role, or no such organisation
      return ApiError.invalid(e.message?.replace(/^helm: /, '') ?? 'no such role or organisation');
    default:
      return error;
  }
}

export const dynamic = 'force-dynamic';
