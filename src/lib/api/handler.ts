/**
 * The route handler wrapper.
 *
 * This is the single most important file in the API layer, and its job is to
 * make one failure mode impossible: a route that queries tenant data without
 * first establishing the RLS session context.
 *
 * The defence is structural rather than procedural. A handler written with
 * `tenantRoute()` is *given* a transaction that already has the context set; it
 * is never given a pool, a connection, or any way to reach one. Forgetting the
 * context is not a mistake you can make here — there is no code path that
 * reaches the database without it.
 *
 * Everything else the wrapper does — request ids, error mapping, audit
 * correlation — follows from having one place all requests pass through.
 */
import { randomUUID } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { withTenant, type DbRole, type HelmTx } from '../db/client';
import type { ResolvedSessionContext, SessionContextRequest } from '../db/context';
import { runWithCredential } from '../db/credential';
import { requestCredential } from '../auth/credential';
import { SecretAccessDeniedError, StaleSecretVersionError } from '../secrets/errors';
import { HelmCryptoError } from '../crypto/errors';
import { ApiError, toErrorBody, type ErrorCode } from './errors';
import { resolveIdentity, type RequestIdentity } from '../auth/identity';
import { assertExtensionLock } from '../extension/policy';
import { installSessionResolver } from '../auth/bootstrap';
import { readTextBounded } from './body';
import { assertNotCrossSite } from './cross-site';
import { helmMessage, mapDatabaseError, postgresError } from './pg-errors';

export interface RouteContext {
  /** Tenant-scoped transaction. The only database handle a route ever sees. */
  tx: HelmTx;
  /** Role, rank, scope and permissions as the DATABASE resolved them. */
  session: ResolvedSessionContext;
  /** How this request authenticated. */
  identity: RequestIdentity;
  request: NextRequest;
  requestId: string;
  /** Path parameters, already awaited. */
  params: Record<string, string>;
}

export type RouteHandler<T> = (ctx: RouteContext) => Promise<T>;

export interface TenantRouteOptions {
  /**
   * Permissions the actor must hold. Checked before the handler body runs.
   *
   * This is a fast fail and a clear error message, NOT the security boundary —
   * that is RLS and the SECURITY DEFINER functions, which run regardless of
   * what is declared here. A route that forgets to declare a permission is
   * still safe; it just returns an uglier error.
   */
  permissions?: string[];
  /** Minimum role rank. Same caveat as `permissions`. */
  minRoleRank?: number;
  role?: DbRole;
}

/** Next.js 15+ passes params as a promise. */
type RouteArgs = { params?: Promise<Record<string, string>> };

/**
 * Wrap a handler that needs tenant data.
 *
 * Failure ordering matters and is deliberate: authenticate, then open the
 * context, then check declared permissions, then run. An unauthenticated caller
 * never reaches the database at all.
 */
export function tenantRoute<T>(
  handler: RouteHandler<T>,
  options: TenantRouteOptions = {},
): (request: NextRequest, args?: RouteArgs) => Promise<Response> {
  return withRequestCredential(async (request: NextRequest, args?: RouteArgs) => {
    const requestId = request.headers.get('x-request-id') ?? randomUUID();

    try {
      // Install the session resolver before resolving identity.
      //
      // Registration used to happen as a side effect of importing
      // auth/config.ts, which only runs when the /api/auth route module is
      // loaded — so a request that reached any other route first found no
      // resolver and failed with a bare 500. Idempotent and memoised, so this
      // costs one boolean check per request after the first.
      assertNotCrossSite(request);
      await installSessionResolver();

      const identity = await resolveIdentity(request);
      const params = args?.params ? await args.params : {};

      const result = await withTenant(
        actorFor(identity, requestId),
        async (tx, session) => {
          assertPermitted(session, options);
          await assertExtensionLock(tx, identity, request);
          return handler({ tx, session, identity, request, requestId, params });
        },
        options.role ? { role: options.role } : {},
      );

      // A handler that built its own Response — a file download, a redirect —
      // gets it back untouched. Without this it is JSON-serialised, and a
      // Response has no enumerable own properties, so the caller receives the
      // two bytes `{}` and a 200. Silent, and exactly the shape of bug that
      // reaches production: the status is right and the body is empty.
      if (result instanceof Response) {
        result.headers.set('x-request-id', requestId);
        return result;
      }

      return json(result, 200, requestId);
    } catch (error) {
      return errorResponse(error, requestId);
    }
  });
}

export interface ServiceRouteContext {
  /**
   * The caller's full session-context request — tenant, actor, request id, IP,
   * user agent and API token. Pass it to a service, which opens its own
   * transaction with it, so the audit row that transaction writes carries the
   * request it came from and an API token's scopes still narrow it.
   */
  actor: SessionContextRequest;
  /** Role, rank, scope and permissions as the DATABASE resolved them. */
  session: ResolvedSessionContext;
  identity: RequestIdentity;
  request: NextRequest;
  requestId: string;
  params: Record<string, string>;
}

/**
 * Wrap a handler whose work happens in services that manage their own
 * transaction — SecretService, ExportService, DocumentService, LogoService,
 * the link engine.
 *
 * WHY NOT tenantRoute. tenantRoute holds a transaction for the whole handler.
 * A handler that ignored it and called such a service held that connection
 * idle while the service checked out a SECOND one: at pool size N, N concurrent
 * requests could each hold one and wait forever for another, taking
 * /api/health down with them. The service's transaction was also opened with
 * only {tenantId, actorId}, so reveal, rotate, copy and download audit rows
 * lost the request id, IP and user agent, and an API token's scopes — which
 * only narrow a session when the token id is passed — did not apply.
 *
 * Here the declared permissions are checked in a short transaction that is
 * committed before the handler runs, and the handler gets no transaction at
 * all, only `actor` to hand on. Same failure ordering as tenantRoute: an
 * unauthenticated caller never reaches the database. A handler that needs its
 * own reads opens them with `withTenant(actor, ...)`.
 */
export function serviceRoute<T>(
  handler: (ctx: ServiceRouteContext) => Promise<T>,
  options: Omit<TenantRouteOptions, 'role'> = {},
): (request: NextRequest, args?: RouteArgs) => Promise<Response> {
  return withRequestCredential(async (request: NextRequest, args?: RouteArgs) => {
    const requestId = request.headers.get('x-request-id') ?? randomUUID();

    try {
      assertNotCrossSite(request);
      await installSessionResolver();
      const identity = await resolveIdentity(request);
      const params = args?.params ? await args.params : {};
      const actor = actorFor(identity, requestId);

      const session = await withTenant(actor, async (tx, resolved) => {
        assertPermitted(resolved, options);
        await assertExtensionLock(tx, identity, request);
        return resolved;
      });

      const result = await handler({ actor, session, identity, request, requestId, params });
      if (result instanceof Response) {
        result.headers.set('x-request-id', requestId);
        return result;
      }
      return json(result, 200, requestId);
    } catch (error) {
      return errorResponse(error, requestId);
    }
  });
}

/** Everything withTenant() can record about who is asking and from where. */
export function actorFor(identity: RequestIdentity, requestId: string): SessionContextRequest {
  return {
    tenantId: identity.tenantId,
    actorId: identity.actorId,
    actorType: identity.actorType,
    requestId,
    ...(identity.ip ? { ip: identity.ip } : {}),
    ...(identity.userAgent ? { userAgent: identity.userAgent } : {}),
    ...(identity.apiTokenId ? { apiTokenId: identity.apiTokenId } : {}),
  };
}

/**
 * Wrap a handler that must NOT have a tenant context: health checks, login,
 * anything pre-authentication.
 *
 * Named to be conspicuous. It hands the handler no database access at all — a
 * public route that needs to read tenant data is a design error, not something
 * to unlock with a flag.
 */
export function publicRoute<T>(
  handler: (request: NextRequest, requestId: string) => Promise<T>,
): (request: NextRequest) => Promise<Response> {
  return withRequestCredential(async (request: NextRequest) => {
    const requestId = request.headers.get('x-request-id') ?? randomUUID();
    try {
      // Login, password reset, step-up and pairing are public routes too, and
      // the ones a forged request would most like to reach.
      assertNotCrossSite(request);
      const result = await handler(request, requestId);
      // Same pass-through as tenantRoute: a handler that built its own Response
      // must not be JSON-serialised into an empty object.
      if (result instanceof Response) {
        result.headers.set('x-request-id', requestId);
        return result;
      }
      return json(result, 200, requestId);
    } catch (error) {
      return errorResponse(error, requestId);
    }
  });
}

/**
 * Every context a route opens carries the credential its request signed in
 * with (1590): the API token, or the session cookie. Read lazily, at the
 * moment a context opens, so the development bypass's own sign-in, made while
 * the identity is resolved, is there by then. A public route that opens no
 * context never reads it.
 */
function withRequestCredential<A extends unknown[]>(
  route: (request: NextRequest, ...rest: A) => Promise<Response>,
): (request: NextRequest, ...rest: A) => Promise<Response> {
  return (request, ...rest) =>
    runWithCredential(
      () => requestCredential(request.headers, (name) => request.cookies.get(name)?.value),
      () => route(request, ...rest),
    );
}

/**
 * A Postgres `insufficient_privilege` (SQLSTATE 42501).
 *
 * Matched structurally rather than with an instanceof: postgres.js does not
 * export its error class, and a duck-typed check here is more robust than
 * reaching into the driver's internals for one that may be renamed.
 */
function isInsufficientPrivilege(error: unknown): boolean {
  return postgresError(error)?.code === '42501';
}

/**
 * A refusal the caller can actually clear by re-authenticating.
 *
 * The READ path has always been able to say this: helm.reveal_secret() returns
 * a denial_reason column, which becomes SecretAccessDeniedError and then
 * `step_up_required` below. The WRITE path could not — helm.write_secret_version()
 * raised a bare insufficient_privilege, so creating or rotating a `critical`
 * secret came back as a flat 403 `forbidden`, identical to "your role is too
 * low". The create form had no way to tell that a prompt would help, so it
 * never offered one, and "Critical" was an option that always failed.
 *
 * 0470 attaches DETAIL = 'step_up_required' to that raise. Read structurally
 * rather than by matching the message, which is prose and not a contract.
 */
function isStepUpRefusal(error: unknown): boolean {
  return (
    isInsufficientPrivilege(error) &&
    (error as { detail?: unknown }).detail === 'step_up_required'
  );
}

/**
 * What a 403 from the database may say.
 *
 * Helm's own refusals are raised as `helm: <sentence>` and written to be read —
 * "user:write is required to invite somebody" — so they pass through without
 * the prefix. Anything else is Postgres's own wording: "permission denied for
 * table secret_version", "new row violates row-level security policy for table
 * membership". Those name the schema to a caller who may be a co-managed
 * client, which errors.ts rule 1 forbids, so they become a plain refusal and
 * the detail stays in the server log.
 */
function refusalMessage(error: unknown): string {
  const pg = postgresError(error);
  return (pg && helmMessage(pg)) ?? 'your role does not permit this operation';
}

function assertPermitted(session: ResolvedSessionContext, options: TenantRouteOptions): void {
  if (options.minRoleRank !== undefined && session.roleRank < options.minRoleRank) {
    throw ApiError.forbidden('your role does not permit this operation');
  }
  for (const permission of options.permissions ?? []) {
    if (!session.permissions.includes(permission)) {
      throw ApiError.forbidden(`missing permission: ${permission}`);
    }
  }
}

function json(body: unknown, status: number, requestId: string): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status: body === undefined ? 204 : status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-request-id': requestId,
      // Belt and braces with next.config.ts: a revealed secret must never be
      // written to a browser or proxy cache.
      'cache-control': 'no-store, max-age=0',
    },
  });
}

/**
 * Map a thrown value to a response.
 *
 * Domain errors from the secret engine carry meaning the client needs — most
 * importantly whether a step-up prompt would help. Everything else collapses to
 * a bare 500 carrying only the request id, which is enough to find the real
 * error in the server log and nothing more.
 */
export function errorResponse(error: unknown, requestId: string): Response {
  if (error instanceof ApiError) {
    return json(toErrorBody(error, requestId), error.status, requestId);
  }

  if (error instanceof SecretAccessDeniedError) {
    const api = mapSecretDenial(error);
    return json(toErrorBody(api, requestId), api.status, requestId);
  }

  if (error instanceof StaleSecretVersionError) {
    return json(
      toErrorBody(
        ApiError.conflict('this secret changed while you were working on it; reload and retry'),
        requestId,
      ),
      409,
      requestId,
    );
  }

  // A refusal raised by the database — a policy that matched nothing, or a
  // SECURITY DEFINER function that checked a permission and said no — is a 403,
  // not a fault. Without this every such guard surfaced as a bare 500 with a
  // stack trace in the log, which reads as "Helm is broken" rather than "you
  // may not do that". Routes that want a more specific message still translate
  // it themselves inside the handler; this is the floor, not the ceiling.
  // Checked BEFORE the general insufficient_privilege branch below, which would
  // otherwise swallow it into a flat 403 — the distinction is the whole point.
  if (isStepUpRefusal(error)) {
    return json(
      toErrorBody(
        new ApiError(
          'step_up_required',
          're-authentication is required before this credential can be written',
        ),
        requestId,
      ),
      403,
      requestId,
    );
  }

  if (isInsufficientPrivilege(error)) {
    return json(
      toErrorBody(ApiError.forbidden(refusalMessage(error)), requestId),
      403,
      requestId,
    );
  }

  // Every other refusal the schema can raise — a `helm:` RAISE, a CHECK, a
  // UNIQUE or FOREIGN KEY constraint, a value that would not cast — used to be
  // a bare 500 here unless the route had translated it by hand. pg-errors.ts
  // decides what each becomes; what it declines stays a fault below. The
  // original is logged under the request id so the detail a client must not
  // see is still one grep away.
  const mapped = mapDatabaseError(error);
  if (mapped) {
    const pg = postgresError(error);
    console.warn(`[${requestId}] database refusal`, {
      code: pg?.code,
      constraint: pg?.constraint,
      message: pg?.message.split('\n')[0],
    });
    return json(toErrorBody(mapped, requestId), mapped.status, requestId);
  }

  if (error instanceof HelmCryptoError) {
    // Decryption failures are operational faults, not client mistakes. The code
    // is safe to expose (it names a class of failure, not any material) and
    // tells an operator where to look.
    console.error(`[${requestId}] crypto failure`, { code: error.code, cause: error.cause });
    return json(
      toErrorBody(new ApiError('internal', 'the secret could not be decrypted'), requestId),
      500,
      requestId,
    );
  }

  console.error(`[${requestId}] unhandled error`, error);
  return json(
    toErrorBody(new ApiError('internal', 'internal error'), requestId),
    500,
    requestId,
  );
}

/**
 * Secret refusals carry the audit event id, which is deliberate: when a
 * technician says "it says I can't see this", support answers with one audit
 * lookup instead of a log trawl.
 *
 * The `not_found` case must stay indistinguishable from a genuinely missing
 * secret — see errors.ts.
 */
function mapSecretDenial(error: SecretAccessDeniedError): ApiError {
  const details = { auditEventUid: error.auditEventUid };

  switch (error.reason) {
    case 'not_found':
      return ApiError.notFound();
    case 'step_up_required':
      return new ApiError(
        'step_up_required',
        're-authentication is required to view this credential',
        details,
      );
    case 'reason_required':
      return new ApiError(
        'reason_required',
        'a justification of at least 10 characters is required to view this credential',
        details,
      );
    case 'insufficient_role_rank':
    case 'missing_permission':
    case 'export_not_permitted':
      return new ApiError('forbidden', 'your role does not permit viewing this credential', details);
    case 'internal_only':
      /*
       * A co-managed client asking for a credential on an asset the MSP marked
       * internal-only. Said plainly rather than as "your role does not permit
       * it", because it is a different fact and it is the one the MSP has to
       * answer for when the client asks — and the audit row says the same.
       */
      return new ApiError(
        'forbidden',
        'this credential is not shared with your organisation',
        details,
      );
    case 'seed_not_directly_revealable':
      /*
       * The seed is never served through this door — see 0590. The message says
       * where the code comes from instead, because the caller is usually our own
       * UI and the next request it should make is the useful thing to say.
       */
      return new ApiError(
        'forbidden',
        'a TOTP seed cannot be read directly — request the current code instead',
        details,
      );
    case 'not_a_totp_seed':
      return new ApiError(
        'forbidden',
        'this credential has no TOTP seed to generate a code from',
        details,
      );
    case 'purpose_not_permitted_for_actor':
    case 'not_an_integration_credential':
    case 'not_in_a_live_export':
      // Only a machine identity can hit these: its reveal purposes are pinned,
      // and for 'integration' and 'export' the scope is re-derived from the
      // database. A human seeing one means a service account token is being
      // replayed somewhere it does not belong, which is worth saying plainly to
      // whoever is holding it.
      return new ApiError(
        'forbidden',
        'this credential is outside what this machine identity may decrypt',
        details,
      );
    case 'autofill_not_permitted_for_sensitivity':
      return new ApiError(
        'forbidden',
        'this credential is too sensitive to be auto-filled; open it in Helm instead',
        details,
      );
    case 'not_permitted_for_extension':
      /*
       * The browser extension copies standard passwords and one-time codes and
       * nothing else (1120). Said so the popup can send the person to Helm,
       * which is where an elevated or critical credential is copied from.
       */
      return new ApiError(
        'forbidden',
        'this credential cannot be copied from the browser extension; open it in Helm instead',
        details,
      );
    case 'no_such_version':
      return ApiError.notFound('no such version of this credential');
    case 'key_destroyed':
      return new ApiError(
        'internal',
        'the encryption key for this credential has been destroyed; it cannot be recovered',
        details,
      );
    default: {
      // Exhaustiveness: a new denial reason added to the SQL API without a
      // mapping here fails the build rather than silently becoming a 500.
      const exhaustive: never = error.reason;
      return new ApiError('forbidden', `access denied: ${String(exhaustive)}`, details);
    }
  }
}

/** Parse and validate a JSON body, or throw a 400 that says what was wrong. */
export async function readJson<T>(
  request: NextRequest,
  parse: (value: unknown) => T,
  maxBytes = JSON_BODY_MAX_BYTES,
): Promise<T> {
  // Bounded while reading: request.json() buffers any size of body first.
  const text = await readTextBounded(request, maxBytes);
  if (text === null) {
    throw ApiError.invalid(`request body is larger than ${Math.floor(maxBytes / 1024)} KB`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw ApiError.invalid('request body is not valid JSON');
  }
  return parse(raw);
}

/**
 * The default cap for a JSON body. The largest legitimate one is a CSV import
 * (2 MiB of text, which JSON escaping can roughly double); everything else is
 * a few kilobytes.
 */
const JSON_BODY_MAX_BYTES = 8 * 1024 * 1024;

export type { ErrorCode };
