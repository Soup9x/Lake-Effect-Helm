/**
 * Database access.
 *
 * Five roles, five pools. The separation is the point: a bug in the request
 * path cannot reach the auth token store, nothing in the request path can write
 * a key, and nothing in the request path can enumerate tenants.
 * See docs/architecture/01-security-model.md §6.
 *
 * The only supported way to touch tenant data is withTenant(), which opens a
 * transaction, establishes the RLS session context inside it, and guarantees
 * the context dies with the transaction.
 */
import postgres from 'postgres';
import {
  parseResolvedContext,
  type ResolvedSessionContext,
  type SessionContextRequest,
} from './context';
import { credentialFor } from './credential';
import { envInt } from '../env';

/**
 * postgres.js parameterises Sql by a map of custom type parsers. Helm registers
 * none, so the default empty map applies — spelled `{}` because that is
 * literally postgres.js's default type argument, and anything "tidier"
 * (Record<string, never>, Record<string, unknown>) fails to unify with it.
 */
// biome-ignore lint/complexity/noBannedTypes: it has to be exactly postgres.js's default, see above
type NoCustomTypes = {};

export type HelmSql = postgres.Sql<NoCustomTypes>;
export type HelmTx = postgres.TransactionSql<NoCustomTypes>;

/**
 * `worker` is a member of `app`, so it inherits exactly the request path's table
 * privileges and RLS policies. What it adds is EXECUTE on the cross-tenant
 * backlog enumerators in db/sql/0300, which `app` must never hold: anything the
 * request role can execute is reachable from an HTTP request.
 */
export type DbRole = 'app' | 'auth' | 'keyAdmin' | 'auditor' | 'worker';

const ROLE_ENV: Record<DbRole, string> = {
  app: 'DATABASE_URL',
  auth: 'DATABASE_URL_AUTH',
  keyAdmin: 'DATABASE_URL_KEY_ADMIN',
  auditor: 'DATABASE_URL_AUDITOR',
  worker: 'DATABASE_URL_WORKER',
};

const pools = new Map<DbRole, HelmSql>();

/**
 * Roles this process serves from another role's pool. The worker sends 'app'
 * to 'worker' at start-up (workers/main.ts): every context it opens is for a
 * job with no sign-in behind it, which helm.set_session_context() accepts
 * from the worker and refuses the request role (1580). Shared code that asks
 * for the default role then works the same in both processes.
 */
const servedBy = new Map<DbRole, DbRole>();

export function servePoolAs(role: DbRole, by: DbRole): void {
  servedBy.set(role, by);
}

/**
 * Connections per role pool. Exported for the worker runtime, which sizes its
 * job concurrency from it: each running job holds one connection for its
 * advisory lock and needs at least one more to do anything.
 */
export function poolMax(): number {
  return envInt('DATABASE_POOL_MAX', process.env.DATABASE_POOL_MAX, 20, { min: 2, max: 500 });
}

function baseOptions(): postgres.Options<NoCustomTypes> {
  return {
    max: poolMax(),
    idle_timeout: 30,
    connect_timeout: 10,
    connection: {
      // Every request holds a connection for the duration of its transaction
      // (the session context lasts one transaction), so one runaway query
      // starves the pool.
      // Delivered as a startup parameter so it applies to every session.
      statement_timeout: envInt(
        'DATABASE_STATEMENT_TIMEOUT_MS', process.env.DATABASE_STATEMENT_TIMEOUT_MS, 15_000,
        { min: 1_000, max: 3_600_000 },
      ),
      // Shows up in pg_stat_activity and the server log; worth having when
      // four roles connect to the same database.
      application_name: 'havron-helm',
    },
    onnotice: () => {},
  };
}

export function db(requested: DbRole = 'app'): HelmSql {
  const role = servedBy.get(requested) ?? requested;
  const existing = pools.get(role);
  if (existing) return existing;

  const url = process.env[ROLE_ENV[role]];
  if (!url) {
    throw new Error(
      `${ROLE_ENV[role]} is not set. Helm uses a separate database role per ` +
      `subsystem; see .env.example.`,
    );
  }
  const pool = postgres(url, baseOptions());
  pools.set(role, pool);
  return pool;
}

/** Register a pool directly. Used by tests and by unusual deployments. */
export function registerPool(role: DbRole, pool: HelmSql): void {
  pools.set(role, pool);
}

/** Dedicated clients handed out by dedicatedClient(), tracked so they close too. */
const dedicated: HelmSql[] = [];

/**
 * A SEPARATE connection for a role, not the shared pool.
 *
 * Exists for exactly one caller, and the reason is not stylistic. Drizzle's
 * postgres-js driver installs its own type handling on whichever connection it
 * initialises, and postgres.js settles that per connection on first use. Share
 * one client between Drizzle and the tagged-template queries in this codebase
 * and whichever runs FIRST decides how the other one reads its data.
 *
 * When Drizzle won that race, `timestamptz` came back to raw queries as a
 * string. Sign-in then returned 500 on `expires.toISOString()`, and — much
 * worse, because nothing raised — the account lockout compared a string against
 * a Date in `attemptLocalLogin`, which is always false. The lockout failed
 * open, silently, and only in a deployment where something had touched the
 * Auth.js adapter first.
 *
 * So the adapter gets its own connection and nothing else shares it.
 */
export function dedicatedClient(role: DbRole): HelmSql {
  const url = process.env[ROLE_ENV[role]];

  // Small on purpose: this serves the Auth.js adapter, not the request path.
  const options = { ...baseOptions(), max: 5 };

  // A URL wins; otherwise fall back to the standard PG* variables, which
  // postgres.js reads natively. Same fallback db/migrate.ts uses, and it is
  // what makes this work on a managed platform that injects PGHOST/PGUSER
  // rather than a URL — and in tests, which register pools directly.
  if (!url && !process.env.PGHOST && !process.env.PGDATABASE) {
    throw new Error(
      `${ROLE_ENV[role]} is not set. Helm uses a separate database role per ` +
      `subsystem; see .env.example.`,
    );
  }

  const client = url ? postgres(url, options) : postgres(options);
  dedicated.push(client);
  return client;
}

export async function closeAllPools(): Promise<void> {
  const closing = [...pools.values(), ...dedicated].map((p) => p.end({ timeout: 5 }));
  pools.clear();
  dedicated.length = 0;
  await Promise.all(closing);
}

/**
 * Run work inside a tenant-scoped transaction.
 *
 * Everything that reads or writes tenant data goes through here. Three
 * properties, each of which a hand-rolled version tends to lose:
 *
 *  1. The context is established INSIDE the transaction, which is the only
 *     place it lasts: the database seals it for this transaction (1570) and
 *     it ends at COMMIT. helm.set_session_context() refuses to run outside a
 *     transaction, which turns "forgot to open one" into an immediate error
 *     rather than a connection that silently sees nothing.
 *
 *  2. The context cannot leak to the next request on a recycled connection,
 *     because the seal names the transaction that wrote it, and no statement
 *     after it can change it.
 *
 *  3. The RESOLVED context is handed to the callback. Code downstream reads the
 *     actor's real role and permissions rather than whatever the caller
 *     believed them to be.
 *
 *  4. As the web app, the request's own credential goes with it (1580), and
 *     the database opens a context only for the actor that credential belongs
 *     to. It comes from db/credential.ts, never from the request object, so
 *     callers do not handle tokens.
 */
export async function withTenant<T>(
  request: SessionContextRequest,
  fn: (tx: HelmTx, ctx: ResolvedSessionContext) => Promise<T>,
  options: { role?: DbRole } = {},
): Promise<T> {
  const role = options.role ?? 'app';
  const pool = db(role);
  // The worker, key administration and the auditor are not asked for one.
  const proof = role === 'app' ? await credentialFor(request) : undefined;

  return pool.begin(async (tx) => {
    const [row] = await tx<{ ctx: Parameters<typeof parseResolvedContext>[0] }[]>`
      SELECT helm.set_session_context(
        ${request.tenantId}::uuid,
        ${request.actorId}::uuid,
        ${request.actorType ?? 'user'}::actor_type,
        ${request.requestId ?? null},
        ${request.ip ?? null}::inet,
        ${request.userAgent ?? null},
        ${request.apiTokenId ?? null}::uuid,
        ${proof ?? null}::text
      ) AS ctx
    `;

    if (!row) {
      // set_session_context either returns a row or raises; a missing row means
      // something replaced the function.
      throw new Error('helm.set_session_context returned no context');
    }

    return fn(tx as HelmTx, parseResolvedContext(row.ctx));
  }) as Promise<T>;
}

/**
 * Escape hatch for work that legitimately has no tenant: login, provisioning,
 * cross-tenant platform administration.
 *
 * Named to be conspicuous in review. Anything reading tenant data through this
 * sees nothing, because every policy fails closed without a context — which is
 * the intended outcome, not a bug to work around by adding a bypass.
 */
export async function withoutTenantContext<T>(
  fn: (tx: HelmTx) => Promise<T>,
  options: { role?: DbRole } = {},
): Promise<T> {
  const pool = db(options.role ?? 'app');
  return pool.begin(async (tx) => fn(tx as HelmTx)) as Promise<T>;
}
