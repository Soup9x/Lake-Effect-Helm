import { z } from 'zod';
import { actorFor, publicRoute, readJson } from '@/lib/api/handler';
import { ApiError, zodIssues } from '@/lib/api/errors';
import { installSessionResolver } from '@/lib/auth/bootstrap';
import { resolveIdentity } from '@/lib/auth/identity';
import { hasReauth, reauthenticate, reauthFields } from '@/lib/auth/reauthenticate';
import { withTenant } from '@/lib/db/client';
import { readUpdateConfig, resetUpdateCache } from '@/lib/updates/check';
import { checkRepoOnGitHub, parseRepo, readSource, setSource } from '@/lib/updates/source';

/**
 * PUT /api/tenant/updates/source — change the GitHub repository Helm updates
 * from (1430).
 *
 * Whoever sets this decides what code the host updater, running as root,
 * installs next. So: tenant:write; the password (and authenticator code) every
 * time, which records the step-up helm.set_helm_update_repo() insists on;
 * github.com only; and GitHub must say the new name is THE SAME REPOSITORY as
 * the current one (same numeric id: a rename or transfer, never a fork) and
 * that it has the branch. The host updater asks GitHub the same about the
 * address the checkout really pulls from before it switches anything.
 *
 * Permission first (cheap, and nobody else should be able to make Helm probe
 * GitHub), then GitHub, then the password, then the write.
 */
const bodySchema = z.object({
  ...reauthFields,
  repo: z.string().trim().min(3).max(300),
}).refine(hasReauth, { message: 'your password, or a confirmation with your sign-in provider', path: ['password'] });

export const PUT = publicRoute(async (request, requestId) => {
  await installSessionResolver();
  const identity = await resolveIdentity(request);
  const actor = actorFor(identity, requestId);

  const body = await readJson(request, (raw) => {
    const result = bodySchema.safeParse(raw);
    if (!result.success) throw ApiError.invalid('the repository, and your password', { issues: zodIssues(result.error) });
    return result.data;
  });

  const asked = parseRepo(body.repo);
  if (!asked) {
    throw ApiError.invalid('a GitHub repository, as owner/name or its github.com address', {
      issues: [{ path: 'repo', message: 'Not a GitHub repository. Use owner/name, or https://github.com/owner/name.' }],
    });
  }

  const current = await withTenant(actor, async (tx, session) => {
    if (!session.permissions.includes('tenant:write')) {
      throw ApiError.forbidden('where updates come from is set by tenant administrators');
    }
    return readSource(tx);
  });

  const config = readUpdateConfig();
  const check = await checkRepoOnGitHub(asked, { current: current.repo, branch: config.branch, token: config.token });
  if (!check.ok) throw ApiError.conflict(check.message);
  if (check.repo === current.repo && (current.state === 'pending' || current.state === 'applied')) {
    throw ApiError.conflict(`Helm already updates from ${check.repo}`);
  }

  await reauthenticate(request, identity, { password: body.password,
    ssoTicket: body.ssoTicket, code: body.code, secondFactor: 'if_enrolled' });

  const source = await withTenant(actor, (tx) => setSource(tx, check.repo));
  // The next check asks the new repository.
  resetUpdateCache();
  return { source, renamedFrom: check.renamedFrom };
});

export const dynamic = 'force-dynamic';
