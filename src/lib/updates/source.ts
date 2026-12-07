/**
 * Where updates come from: the GitHub repository Helm checks, the host
 * updater pulls from, and the extension download links point at (1430).
 *
 * Set on Administration → Updates by a Super Administrator, with their
 * password. Until somebody sets it, HELM_UPDATE_REPO from .env (or the
 * built-in repository) is used and nothing on the server changes.
 */
import type { HelmTx } from '../db/client';

export const DEFAULT_REPO = 'Soup9x/Lake-Effect-Helm';

/** GitHub's own rules for an owner and a repository name (see 1430). */
const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;

export function isRepoName(value: string): boolean {
  const [owner, name, ...rest] = value.split('/');
  return rest.length === 0 && owner !== undefined && name !== undefined
    && OWNER.test(owner) && NAME.test(name) && name !== '.' && name !== '..' && !/\.git$/i.test(name);
}

/**
 * "owner/name" from whatever a person pastes: the name itself, the page's
 * address, the clone address, or the SSH form. Anything that is not on
 * github.com is refused (null), because the updater only ever talks to GitHub.
 */
export function parseRepo(input: string): string | null {
  let value = input.trim();
  const ssh = /^git@github\.com:(.+)$/i.exec(value);
  if (ssh) value = ssh[1]!;
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^(www\.)?github\.com\//i.test(value)) {
    let url: URL;
    try {
      url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
    } catch {
      return null;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (!/^(www\.)?github\.com$/i.test(url.hostname) || url.port || url.username || url.password) return null;
    // https://github.com/owner/name, and the same with /tree/main or the like
    // after it: keep the first two parts.
    value = url.pathname.split('/').filter(Boolean).slice(0, 2).join('/');
  }
  value = value.replace(/\/+$/, '').replace(/\.git$/i, '');
  return isRepoName(value) ? value : null;
}

/** HELM_UPDATE_REPO from .env when it is a valid name, else the built-in one. */
export function defaultRepo(): string {
  const fromEnv = (process.env.HELM_UPDATE_REPO ?? '').trim();
  return isRepoName(fromEnv) ? fromEnv : DEFAULT_REPO;
}

/** The repository in use: the saved one, or the default. Any signed-in session. */
export async function readRepo(tx: HelmTx): Promise<string> {
  const [row] = await tx<{ repo: string | null }[]>`SELECT helm.helm_update_repo() AS repo`;
  return row?.repo ?? defaultRepo();
}

export type SourceState = 'default' | 'pending' | 'applied' | 'failed';

export interface UpdateSource {
  repo: string;
  /** 'default': nobody has set one here, so .env (or the built-in) applies. */
  state: SourceState;
  previousRepo: string | null;
  setAt: string | null;
  setBy: string | null;
  checkedAt: string | null;
  error: string | null;
}

interface Row {
  repo: string;
  previous_repo: string | null;
  set_at: Date;
  set_by: string | null;
  state: 'pending' | 'applied' | 'failed';
  checked_at: Date | null;
  error: string | null;
}

async function toSource(tx: HelmTx, row: Row | undefined): Promise<UpdateSource> {
  if (!row) {
    return { repo: defaultRepo(), state: 'default', previousRepo: null, setAt: null, setBy: null, checkedAt: null, error: null };
  }
  let setBy: string | null = null;
  if (row.set_by) {
    const [user] = await tx<{ name: string | null; email: string }[]>`
      SELECT name, email FROM app_user WHERE id = ${row.set_by}::uuid
    `;
    setBy = user ? user.name ?? user.email : null;
  }
  return {
    repo: row.repo,
    state: row.state,
    previousRepo: row.previous_repo,
    setAt: row.set_at.toISOString(),
    setBy,
    checkedAt: row.checked_at?.toISOString() ?? null,
    error: row.error,
  };
}

/** The whole picture, for the Updates page. tenant:write. */
export async function readSource(tx: HelmTx): Promise<UpdateSource> {
  const [row] = await tx<Row[]>`SELECT * FROM helm.helm_update_source()`;
  return toSource(tx, row);
}

/** Save a new repository. Needs tenant:write and a fresh step-up; audited. */
export async function setSource(tx: HelmTx, repo: string): Promise<UpdateSource> {
  const [row] = await tx<Row[]>`SELECT * FROM helm.set_helm_update_repo(${repo})`;
  return toSource(tx, row);
}

// --- Asking GitHub before saving ---------------------------------------------

export type RepoCheck =
  | { ok: true; repo: string; renamedFrom: string | null }
  | { ok: false; message: string };

const TIMEOUT_MS = 10_000;

function headers(token: string | null): Record<string, string> {
  const h: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'Havron-Helm-update-check',
  };
  if (token) h.authorization = `Bearer ${token}`;
  return h;
}

/**
 * May Helm switch from `current` to `repo`? Only when GitHub says they are THE
 * SAME REPOSITORY: the same numeric id, which a rename or a transfer keeps and
 * a fork (or anything else) does not. That is what this setting is for, and it
 * means a stolen administrator session cannot point the root-run updater at
 * somebody's fork. The host updater asks GitHub the same question itself, about
 * the address the checkout really pulls from, before it switches.
 *
 * It must also have the branch updates follow. Asking for an old name follows
 * GitHub's redirect, so the answer carries the current name, which is what
 * gets saved.
 */
export async function checkRepoOnGitHub(
  repo: string,
  options: { current: string; branch: string; token: string | null },
): Promise<RepoCheck> {
  const get = (path: string) => fetch(`https://api.github.com/repos/${path}`, {
    headers: headers(options.token), signal: AbortSignal.timeout(TIMEOUT_MS), cache: 'no-store',
  });

  const lookup = async (name: string): Promise<{ id: number; fullName: string } | { message: string }> => {
    let response: Response;
    try {
      response = await get(name);
    } catch (error) {
      return { message: `Could not reach GitHub (${error instanceof Error ? error.message : String(error)}).` };
    }
    if (response.status === 404) {
      return { message: `GitHub has no public repository called ${name}. Check the spelling, and that it is public.` };
    }
    if (response.status === 403 || response.status === 429) {
      return { message: 'GitHub is rate-limiting this address. Try again in a few minutes.' };
    }
    if (!response.ok) return { message: `GitHub answered ${response.status} about ${name}.` };
    try {
      const body = (await response.json()) as { id?: unknown; full_name?: unknown };
      if (typeof body.id !== 'number') return { message: 'GitHub answered with something Helm could not read.' };
      return { id: body.id, fullName: typeof body.full_name === 'string' && isRepoName(body.full_name) ? body.full_name : name };
    } catch {
      return { message: 'GitHub answered with something Helm could not read.' };
    }
  };

  const asked = await lookup(repo);
  if ('message' in asked) return { ok: false, message: asked.message };
  const now = await lookup(options.current);
  if ('message' in now) {
    return { ok: false, message: `Helm could not look up the repository it updates from now (${options.current}): ${now.message}` };
  }
  if (asked.id !== now.id) {
    return {
      ok: false,
      message: `${asked.fullName} is a different GitHub repository from ${now.fullName}, not the same one renamed or moved. `
        + 'This setting only follows a rename or transfer. Pointing Helm at another repository is done on the server '
        + '(git remote set-url origin, and HELM_UPDATE_REPO in .env).',
    };
  }

  const branch = await get(`${asked.fullName}/branches/${encodeURIComponent(options.branch)}`).catch(() => null);
  if (!branch) return { ok: false, message: 'Could not reach GitHub.' };
  if (branch.status === 404) {
    return { ok: false, message: `${asked.fullName} has no ${options.branch} branch, which is the branch Helm updates from.` };
  }
  if (!branch.ok) return { ok: false, message: `GitHub answered ${branch.status} when asked for the ${options.branch} branch.` };

  return { ok: true, repo: asked.fullName, renamedFrom: asked.fullName.toLowerCase() === repo.toLowerCase() ? null : repo };
}
