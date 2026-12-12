/**
 * The credential behind the current request, for helm.set_session_context().
 *
 * Since 1580 the database opens a context for the web app (helm_app) only for
 * the person or service account whose sign-in the request carried: the
 * session cookie's token, or the API token. It checks that credential against
 * the actor it is asked for, so code that opens a context for anybody else,
 * whether by a bug or by injected SQL, gets a refusal instead of their access.
 * See docs/architecture/01-security-model.md §7.1.
 *
 * withTenant() looks the credential up here rather than taking it on the
 * actor object, so a raw token never travels with actors through services,
 * logs and error payloads. Two places supply it:
 *
 *   * the API route wrappers (api/handler.ts) run each request inside
 *     runWithCredential(), reading it from the request they were given;
 *   * a source registered at start-up answers for everything else: in the web
 *     app the request being rendered (auth/credential.ts, through
 *     next/headers), in tests a sign-in minted for the actor.
 *
 * The worker, key administration and the auditor are not asked for one, so
 * withTenant() only looks when the context opens as the web app.
 *
 * WHY globalThis. The same reason as auth/session.ts: a module-level variable
 * is per bundle chunk in a Next.js build, and the API wrappers, the pages and
 * this module can each hold a different copy. Symbol.for puts the slot where
 * every copy finds the same one.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { SessionContextRequest } from './context';

/** Answers "which credential does this request carry?" outside a route wrapper. */
export type CredentialSource = (
  request: SessionContextRequest,
) => Promise<string | undefined> | string | undefined;

/** Read lazily, so a sign-in the route only establishes later still counts. */
type RequestCredential = () => string | undefined;

interface CredentialSlot {
  request: AsyncLocalStorage<RequestCredential>;
  source: CredentialSource | null;
}

const SLOT_KEY = Symbol.for('helm.db.request-credential');

function slot(): CredentialSlot {
  const host = globalThis as typeof globalThis & { [SLOT_KEY]?: CredentialSlot };
  host[SLOT_KEY] ??= { request: new AsyncLocalStorage(), source: null };
  return host[SLOT_KEY];
}

/** Run `fn` with the credential its request carries. */
export function runWithCredential<T>(credential: RequestCredential, fn: () => T): T {
  return slot().request.run(credential, fn);
}

/** Where a credential comes from when no route wrapper has said. */
export function useCredentialSource(source: CredentialSource | null): void {
  slot().source = source;
}

export function hasCredentialSource(): boolean {
  return slot().source !== null;
}

/**
 * The credential to prove `request` with, or undefined when there is none.
 * Undefined is not an error here: the database decides, and refuses the web
 * app a context it cannot prove.
 */
export async function credentialFor(request: SessionContextRequest): Promise<string | undefined> {
  const current = slot();
  const fromRequest = current.request.getStore()?.();
  if (fromRequest) return fromRequest;
  return (await current.source?.(request)) ?? undefined;
}
