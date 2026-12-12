/**
 * Turning an HTTP request into "who is this, in which tenant".
 *
 * Two authentication paths, deliberately kept separate because they have
 * different threat models:
 *
 *   SESSION  — a technician in a browser. Cookie-borne, CSRF-relevant,
 *              step-up-capable.
 *   TOKEN    — an RMM/PSA integration or the browser extension. Bearer,
 *              IP-restrictable, never step-up-capable.
 *
 * What this module does NOT do is decide what the identity may do. It answers
 * "who", and helm.set_session_context() then derives role, rank, scope and
 * permissions from the membership row. An identity resolver that also granted
 * authority would be a place to accidentally grant too much.
 */
import type { NextRequest } from 'next/server';
import { withoutTenantContext } from '../db/client';
import { ApiError } from '../api/errors';
import { bearerFrom, verifyToken, type TokenKind, type TokenRejection } from './tokens';
import { verifyDeviceSignature } from './device-signature';
import { extensionMayCall } from '../extension/routes';
import { getSessionUser } from './session';
import { sessionCookieName } from './session-cookie';
import { FIELD_READ_ONLY_MESSAGE, fieldMayCall, markFieldUserAgent, sessionIsField } from './field-session';
import { isIP } from 'node:net';
import { envInt } from '../env';

export interface RequestIdentity {
  tenantId: string;
  actorId: string;
  actorType: 'user' | 'service_account';
  method: 'session' | 'api_token';
  apiTokenId?: string;
  /** Which kind of token, when authenticated by one. */
  tokenType?: TokenKind;
  /** Token scopes, when authenticated by token. Narrows the role's permissions. */
  scopes?: string[];
  ip?: string;
  userAgent?: string;
  /** A Field view (phone) session: read-only until upgraded (1250). */
  fieldMode?: boolean;
}

/** Header a browser client sends when the user belongs to more than one tenant. */
const TENANT_HEADER = 'x-helm-tenant';

export async function resolveIdentity(request: NextRequest): Promise<RequestIdentity> {
  const ip = clientIp(request);
  const userAgent = request.headers.get('user-agent') ?? undefined;

  const bearer = bearerFrom(request.headers);
  if (bearer) {
    return resolveTokenIdentity(request, bearer, ip, userAgent);
  }

  return resolveSessionIdentity(request, ip, userAgent);
}

async function resolveTokenIdentity(
  request: NextRequest,
  bearer: string,
  ip: string | undefined,
  userAgent: string | undefined,
): Promise<RequestIdentity> {
  // No tenant context yet — this call is what establishes one.
  const result = await withoutTenantContext((tx) => verifyToken(tx, bearer, ip ?? null));

  if (!result.ok) {
    logRejection(result.reason);
    // One flat 401 for every rejection, and a message that names no cause.
    // Even "invalid or expired" invites the reader to infer which, and
    // confirming that a token was real-but-expired is itself information.
    throw ApiError.unauthenticated('invalid API token');
  }

  const { identity } = result;

  // An extension token proves nothing alone: the request must be signed by the
  // device key of the browser it was paired to (1120). Checked before the use
  // is recorded, so a stolen token being tried shows as rejections in the log
  // and not as activity on the person's paired browser.
  if (identity.tokenType === 'browser_extension') {
    const signed = await verifyDeviceSignature(
      request,
      request.nextUrl.pathname + request.nextUrl.search,
      identity.devicePublicKey ?? Buffer.alloc(0),
    );
    if (!signed.ok) {
      logRejection(`device_signature_${signed.reason}`);
      throw ApiError.unauthenticated('invalid API token');
    }
    // And only to the routes the extension itself calls (1200): its scopes
    // include writing credentials, which every write route would accept.
    if (!extensionMayCall(request.method, request.nextUrl.pathname)) {
      throw ApiError.forbidden('the browser extension cannot call this');
    }
  }

  // Accounting is best-effort: a failure to record usage must not fail an
  // otherwise valid request.
  void withoutTenantContext((tx) =>
    tx`SELECT helm.record_api_token_use(${identity.tokenId}::uuid, ${ip ?? null}::inet)`,
  ).catch((error: unknown) => {
    console.warn('failed to record API token use', error);
  });

  const actorId = identity.serviceAccountId ?? identity.userId;
  if (!actorId) {
    // The CHECK on api_token guarantees exactly one subject; reaching here means
    // the schema was changed without updating this.
    throw ApiError.unauthenticated('token has no subject');
  }

  return {
    tenantId: identity.tenantId,
    actorId,
    actorType: identity.serviceAccountId ? 'service_account' : 'user',
    method: 'api_token',
    apiTokenId: identity.tokenId,
    tokenType: identity.tokenType,
    scopes: identity.scopes,
    ...(ip ? { ip } : {}),
    ...(userAgent ? { userAgent } : {}),
  };
}

async function resolveSessionIdentity(
  request: NextRequest,
  ip: string | undefined,
  userAgent: string | undefined,
): Promise<RequestIdentity> {
  const user = await getSessionUser();
  if (!user) throw ApiError.unauthenticated();

  const requested = request.headers.get(TENANT_HEADER)?.trim();
  const memberships = await withoutTenantContext(
    (tx) => tx<{ tenant_id: string }[]>`
      SELECT tenant_id FROM helm.memberships_for_user(${user.id}::uuid)
    `,
  );

  if (memberships.length === 0) {
    // Authenticated but with no active membership anywhere: a former employee
    // whose account still exists. 403, not 401 — re-authenticating will not help.
    throw ApiError.forbidden('your account has no active tenant membership');
  }

  const tenantId = selectTenant(memberships.map((m) => m.tenant_id), requested);

  /*
   * FIELD VIEW IS READ-ONLY HERE, before any handler runs (1250). The pages a
   * phone session is shown only link to reads, but the cookie can call any
   * route; this is what makes "read-only" true rather than a layout choice.
   * Its user agent is marked so the audit rows its reveals write say so.
   */
  const token = request.cookies.get(sessionCookieName())?.value;
  const fieldMode = token ? await sessionIsField(token) : false;
  if (fieldMode && !fieldMayCall(request.method, request.nextUrl.pathname)) {
    throw ApiError.forbidden(FIELD_READ_ONLY_MESSAGE);
  }

  return {
    tenantId,
    actorId: user.id,
    actorType: 'user',
    method: 'session',
    ...(ip ? { ip } : {}),
    ...(fieldMode
      ? { userAgent: markFieldUserAgent(userAgent), fieldMode: true }
      : userAgent ? { userAgent } : {}),
  };
}

/**
 * Pick the tenant for this request.
 *
 * A requested tenant must be one the user actually belongs to. Checking here is
 * belt-and-braces — set_session_context() would refuse anyway — but it produces
 * a clear 403 rather than an opaque database exception.
 */
function selectTenant(available: string[], requested: string | undefined): string {
  if (requested) {
    if (!available.includes(requested)) {
      throw ApiError.forbidden('you do not have access to that tenant');
    }
    return requested;
  }

  if (available.length === 1) return available[0]!;

  // Ambiguous rather than guessed. Silently picking the first membership is how
  // a technician ends up writing documentation into the wrong MSP.
  throw ApiError.invalid(
    `you belong to ${available.length} tenants; specify one with the ${TENANT_HEADER} header`,
    { tenants: available },
  );
}

/**
 * The client address.
 *
 * X-Forwarded-For is client-controlled unless a trusted proxy overwrites it, so
 * this is only trustworthy behind one that does. HELM_TRUSTED_PROXY_HOPS says
 * how many trailing entries the infrastructure appends, and we count back from
 * the right — taking the leftmost entry, the common mistake, lets a caller
 * forge any address they like and defeats IP allowlisting entirely.
 *
 * HELM_CLIENT_IP_HEADER names a header that carries the address outright,
 * for an edge that sets one — Cloudflare's CF-Connecting-IP, a load balancer's
 * True-Client-IP. It wins when set and valid, and only a deployment where the
 * edge OVERWRITES that header on every request should set it: anything that
 * reaches Helm without passing through the edge can then name any address it
 * likes, which is the same forgery hop counting exists to prevent. Behind a
 * tunnel whose origin port is not otherwise reachable, that condition holds.
 */
export function clientIp(request: { headers: Headers }): string | undefined {
  const named = process.env.HELM_CLIENT_IP_HEADER?.trim().toLowerCase();
  if (named) {
    const value = request.headers.get(named)?.trim();
    if (value && isIP(value)) return value;
  }

  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    // Validated: a non-numeric value used to become NaN, and NaN hops fell
    // through to parts[0] — the leftmost, client-controlled entry.
    const hops = envInt('HELM_TRUSTED_PROXY_HOPS', process.env.HELM_TRUSTED_PROXY_HOPS, 1, {
      min: 1,
      max: 10,
    });
    const parts = forwarded.split(',').map((p) => p.trim()).filter(Boolean);
    const index = parts.length - hops;
    // Fewer entries than trusted hops means the request skipped part of the
    // chain. The rightmost entry is the one the nearest proxy wrote; the
    // leftmost may be whatever the caller sent.
    const candidate = index >= 0 ? parts[index] : parts[parts.length - 1];
    // An address or nothing: whatever is returned is cast to inet when the
    // session context is set, and a value that is not one fails the request.
    if (candidate && isIP(candidate)) return candidate;
  }
  const real = request.headers.get('x-real-ip')?.trim();
  return real && isIP(real) ? real : undefined;
}

function logRejection(reason: TokenRejection | `device_signature_${string}`): void {
  // Server-side only. Useful for spotting a leaked token being probed; never
  // returned to the caller.
  console.warn(`api token rejected: ${reason}`);
}
