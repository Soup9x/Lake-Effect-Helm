import { z } from 'zod';
import { actorFor, publicRoute, readJson } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { installSessionResolver } from '@/lib/auth/bootstrap';
import { resolveIdentity } from '@/lib/auth/identity';
import { hasReauth, reauthenticate, reauthFields } from '@/lib/auth/reauthenticate';
import { withTenant } from '@/lib/db/client';
import { renderVaultExport, VAULT_EXPORT_FORMATS } from '@/lib/personal/export';
import { requirePerson } from '@/lib/personal/http';
import { readVaultForExport } from '@/lib/personal/vault';

/**
 * POST /api/personal/vault/export — the signed-in person's own vault as one
 * plain-text file.
 *
 * THE PASSWORD EVERY TIME, and the authenticator code if they have one, not a
 * step-up left over from something else: this is every password they keep, and
 * an unlocked browser should not be enough to walk off with it.
 *
 * A POST, so Field view's read-only rule refuses it before it gets here, and
 * requirePerson refuses API tokens and the browser extension.
 *
 * NOTHING IS KEPT. The file is made in memory for this response; unlike a
 * client's export there is no job and no stored copy.
 *
 * Verify first, then open the transaction, as the step-up route explains.
 */
const bodySchema = z.object({
  ...reauthFields,
  format: z.enum(VAULT_EXPORT_FORMATS),
  /** Also write the seeds one-time codes are made from. */
  includeTotp: z.boolean().default(true),
}).refine(hasReauth, { message: 'your password, or a confirmation with your sign-in provider', path: ['password'] });

export const POST = publicRoute(async (request, requestId) => {
  await installSessionResolver();
  const identity = await resolveIdentity(request);
  requirePerson(identity);

  const body = await readJson(request, (raw) => {
    const result = bodySchema.safeParse(raw);
    if (!result.success) throw ApiError.invalid('your password and a file format', { issues: zodIssues(result.error) });
    return result.data;
  });

  await reauthenticate(request, identity, {
    password: body.password, ssoTicket: body.ssoTicket, code: body.code, secondFactor: 'if_enrolled',
  });

  const entries = await withTenant(actorFor(identity, requestId), (tx) =>
    readVaultForExport(tx, identity.tenantId, { format: body.format, includeTotp: body.includeTotp }));

  const day = new Date().toISOString().slice(0, 10);
  return new Response(renderVaultExport(body.format, entries), {
    status: 200,
    headers: {
      'content-type': body.format === 'json' ? 'application/json; charset=utf-8' : 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="helm-my-passwords-${day}.${body.format}"`,
      'cache-control': 'no-store, max-age=0',
    },
  });
});

export const dynamic = 'force-dynamic';
