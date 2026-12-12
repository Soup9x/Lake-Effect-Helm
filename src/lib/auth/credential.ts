/**
 * Which credential a request signed in with, for the database (1580).
 *
 * helm.set_session_context() opens a context for the web app only for the
 * actor whose credential the request carried. This picks the credential the
 * same way resolveIdentity() picks the identity: the API token when there is
 * one, otherwise the session cookie's token. The development bypass has
 * neither, so it signs its person in for real (auth/bootstrap.ts) and that
 * session stands in for the cookie.
 *
 * The database holds only hashes of both, which is the point: SQL that
 * reaches it some other way cannot produce them.
 */
import { sessionCookieName } from './session-cookie';
import { bearerFrom } from './tokens';

const DEV_SESSION_KEY = Symbol.for('helm.auth.dev-session-token');

type Host = typeof globalThis & { [DEV_SESSION_KEY]?: string | undefined };

/** The development bypass's session token, once it has signed its person in. */
export function devSessionToken(): string | undefined {
  return (globalThis as Host)[DEV_SESSION_KEY];
}

export function setDevSessionToken(token: string | undefined): void {
  (globalThis as Host)[DEV_SESSION_KEY] = token;
}

export function requestCredential(
  headers: Headers,
  cookie: (name: string) => string | undefined,
): string | undefined {
  return bearerFrom(headers) ?? devSessionToken() ?? cookie(sessionCookieName());
}

/**
 * The credential source for code that runs inside a Next.js request but
 * outside the API route wrappers: pages, layouts and server actions. Outside a
 * request (a script, a test) there is nothing to read, and the answer is
 * undefined rather than an error.
 */
export async function nextRequestCredential(): Promise<string | undefined> {
  const { cookies, headers } = await import('next/headers');
  let list: Headers;
  try {
    list = await headers();
  } catch {
    return undefined;
  }
  const jar = await cookies();
  return requestCredential(list, (name) => jar.get(name)?.value);
}
