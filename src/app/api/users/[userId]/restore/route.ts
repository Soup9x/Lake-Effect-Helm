import { z } from 'zod';
import { tenantRoute } from '@/lib/api/handler';
import { ApiError } from '@/lib/api/errors';
import { translate } from '../../route';

/**
 * POST /api/users/[userId]/restore — give a revoked person their access back,
 * with the role and scope they had when it was taken away.
 *
 * Revoking keeps the membership row (see DELETE on the parent route), so this
 * is the same row made active again rather than a new one. Their password,
 * authenticator and permission exceptions come back with it; to start them
 * over with a different role, add them again from the People page instead,
 * which reuses this row too (POST /api/users).
 *
 * An expiry that has already passed is cleared: restoring somebody only for
 * them to be refused at sign-in by a date in the past is not what was meant.
 *
 * Rank is the trigger's, as everywhere (0350): an administrator cannot restore
 * somebody whose role outranks their own.
 */
export const POST = tenantRoute(
  async ({ tx, identity, params }) => {
    const userId = z.guid().safeParse(params.userId);
    if (!userId.success) throw ApiError.invalid('not a user id');

    if (userId.data === identity.actorId) {
      throw ApiError.forbidden('you cannot change your own access — ask another administrator');
    }

    try {
      const [restored] = await tx<{ user_id: string; role_key: string }[]>`
        UPDATE membership SET
          status         = 'active',
          revoked_at     = NULL,
          revoked_reason = NULL,
          expires_at     = CASE WHEN expires_at <= now() THEN NULL ELSE expires_at END,
          updated_at     = now()
        WHERE user_id = ${userId.data}::uuid
          AND (revoked_at IS NOT NULL OR status = 'revoked')
        RETURNING user_id, role_key
      `;
      if (!restored) throw ApiError.invalid('that person has not had their access revoked here');
      return { userId: restored.user_id, roleKey: restored.role_key, restored: true };
    } catch (error) {
      throw translate(error);
    }
  },
  { permissions: ['user:write'] },
);

export const dynamic = 'force-dynamic';
