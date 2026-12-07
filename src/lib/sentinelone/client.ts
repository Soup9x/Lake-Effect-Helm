/**
 * A client for the SentinelOne Management API (v2.1).
 *
 * Written from SentinelOne's published field names (the agent attributes its
 * integrations document, and the PowerShell and Go wrappers people maintain);
 * not yet tried against a live console. Everything read is optional, and a
 * site list that comes back in either of the two shapes seen in the wild is
 * read.
 *
 * AUTHENTICATION is an API token, made in the console under Settings → Users
 * (a service user is best: its token can be given a long expiry, where a
 * console user's lasts 30 days by default). Helm sends it as
 * `Authorization: ApiToken <token>`.
 *
 * WHAT IS READ
 *
 *   POST /web/api/v2.1/users/api-token-details   when the token expires, so
 *                                                the card can warn before it
 *                                                does (best effort)
 *   GET  /web/api/v2.1/sites                     every site the token can see,
 *                                                with its account and licence
 *                                                count, so a person can say
 *                                                which client each is
 *   GET  /web/api/v2.1/agents?siteIds=…          the agents of the mapped sites
 *   GET  /web/api/v2.1/threats?siteIds=…         their unresolved threats
 *        &incidentStatuses=unresolved,in_progress (1360)
 *
 * Both lists page by cursor: `pagination.nextCursor` until it is null.
 *
 * Read-only: Helm never writes to SentinelOne. A token whose user has the
 * Viewer role is enough.
 *
 * RATE. SentinelOne limits requests per token; a 429 is waited out
 * (Retry-After, else 10 seconds) up to three times before the run fails.
 *
 * PASSING TROUBLE. A read answered 404 or 5xx is tried twice more, 15 and
 * then 45 seconds later, before the run fails: a console mid-upgrade has
 * answered 404 for /sites one hour and worked the next (2026-12-06). When it
 * still fails, SentinelOne's own error text, or a note that the answer was
 * not the API's, is kept in the message so the run says why.
 *
 * WHERE. Each MSP has its own console host under sentinelone.net, so the
 * address is typed, and held to that domain here and in the database
 * (helm.sentinelone_base_url_allowed) because the token is sent to it.
 */

const API = '/web/api/v2.1';

/** Items per page. 1000 is the most SentinelOne allows. */
const PAGE_SIZE = 1000;

/** Stop a pagination loop that never ends: 200 pages of 1000. */
const MAX_PAGES = 200;

/** Site ids per agents request, to keep the URL short. */
const SITE_IDS_PER_REQUEST = 40;

const DEFAULT_TIMEOUT_MS = 30_000;

const MAX_RATE_LIMIT_WAITS = 3;

/** Statuses a console gives while it is being upgraded or restarted. */
const PASSING_STATUSES = new Set([404, 500, 502, 503, 504]);

/** Waits before each new try of a read that met a passing status. */
const PASSING_WAITS_MS = [15_000, 45_000];

/** https, a host under sentinelone.net, nothing after it. Same rule as 1340. */
export const SENTINELONE_CONSOLE = /^https:\/\/([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+sentinelone\.net$/;

/** "usea1-acme.sentinelone.net/" or "https://…/dashboard" → https://usea1-acme.sentinelone.net */
export function normalizeConsoleUrl(raw: string): string | null {
  let value = raw.trim();
  if (!value) return null;
  if (!/^[a-z]+:\/\//i.test(value)) value = `https://${value}`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
  const origin = `https://${url.hostname.toLowerCase()}`;
  return SENTINELONE_CONSOLE.test(origin) ? origin : null;
}

export class SentinelOneError extends Error {
  constructor(
    message: string,
    readonly kind: 'unreachable' | 'unauthorized' | 'forbidden' | 'rate_limited' | 'malformed' | 'http_error',
    /** What a person should change. Shown next to the failure. */
    readonly remedy?: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'SentinelOneError';
  }
}

export interface SentinelOneTarget {
  readonly baseUrl: string;
  readonly apiToken: string;
  readonly timeoutMs?: number;
  /**
   * Try a read again after a 404 or 5xx (see PASSING TROUBLE). The scheduled
   * sync sets it; a person pressing Save is told at once instead.
   */
  readonly retryPassingFailures?: boolean;
}

export interface SentinelOneSite {
  id: string;
  name?: string;
  accountId?: string;
  accountName?: string;
  /** active, expired or deleted. */
  state?: string;
  activeLicenses?: number | string;
  [key: string]: unknown;
}

/**
 * The parts of an agent Helm reads, by SentinelOne's attribute names.
 * Everything is optional: SentinelOne omits what it does not know.
 */
export interface SentinelOneAgent {
  id: string;
  uuid?: string;
  computerName?: string;
  siteId?: string;
  siteName?: string;
  accountId?: string;
  accountName?: string;
  groupName?: string;
  agentVersion?: string;
  isUpToDate?: boolean;
  isActive?: boolean;
  isDecommissioned?: boolean;
  isUninstalled?: boolean;
  isPendingUninstall?: boolean;
  infected?: boolean;
  activeThreats?: number | string;
  /** Network isolation: connected, disconnected (isolated), connecting, disconnecting. */
  networkStatus?: string;
  mitigationMode?: string;
  mitigationModeSuspicious?: string;
  operationalState?: string;
  threatRebootRequired?: boolean;
  lastActiveDate?: string;
  registeredAt?: string;
  osName?: string;
  osRevision?: string;
  osType?: string;
  osArch?: string;
  osStartTime?: string;
  machineType?: string;
  modelName?: string;
  serialNumber?: string;
  cpuId?: string;
  coreCount?: number;
  totalMemory?: number | string;
  domain?: string;
  lastIpToMgmt?: string;
  externalIp?: string;
  /**
   * gatewayIp and gatewayMacAddress are the interface's default gateway, as
   * SentinelOne's agent list publishes them; not yet seen from a live console,
   * so both are read as optional strings and anything else is ignored.
   */
  networkInterfaces?: {
    name?: string;
    inet?: string[];
    inet6?: string[];
    physical?: string;
    gatewayIp?: string;
    gatewayMacAddress?: string;
  }[];
  lastLoggedInUserName?: string;
  scanStatus?: string;
  lastSuccessfulScanDate?: string;
  appsVulnerabilityStatus?: string;
  firewallEnabled?: boolean;
  encryptedApplications?: boolean;
  userActionsNeeded?: string[];
  [key: string]: unknown;
}

/**
 * A threat, as /threats returns it (v2.1): the detail is in threatInfo, the
 * machine in agentRealtimeInfo. Field names are SentinelOne's published ones;
 * not yet checked against a live console.
 */
export interface SentinelOneThreat {
  id: string;
  threatInfo?: {
    threatName?: string;
    classification?: string;
    confidenceLevel?: string;
    mitigationStatus?: string;
    incidentStatus?: string;
    analystVerdict?: string;
    filePath?: string;
    identifiedAt?: string;
    createdAt?: string;
    [key: string]: unknown;
  };
  agentRealtimeInfo?: {
    agentId?: string;
    agentComputerName?: string;
    siteId?: string;
    [key: string]: unknown;
  };
  agentDetectionInfo?: { siteId?: string; [key: string]: unknown };
  [key: string]: unknown;
}

/* ------------------------------------------------------------------------- *
 * Transport — one replaceable function, so the tests can answer as a console.
 * ------------------------------------------------------------------------- */

export interface SentinelOneRequest {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
}

export type SentinelOneTransport = (url: string, request: SentinelOneRequest) =>
  Promise<{ status: number; body: string; retryAfter?: string | null }>;

const fetchTransport: SentinelOneTransport = async (url, request) => {
  const response = await fetch(url, {
    method: request.method,
    headers: request.headers,
    ...(request.body !== undefined ? { body: request.body } : {}),
    signal: AbortSignal.timeout(request.timeoutMs),
    redirect: 'error',
  });
  return { status: response.status, body: await response.text(), retryAfter: response.headers.get('retry-after') };
};

let transport: SentinelOneTransport = fetchTransport;
let sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** For tests. `null` puts fetch back. */
export function useSentinelOneTransport(next: SentinelOneTransport | null, wait?: (ms: number) => Promise<void>): void {
  transport = next ?? fetchTransport;
  sleep = wait ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
}

async function send(url: string, request: SentinelOneRequest, retryPassingFailures = false) {
  let rateLimitWaits = 0;
  let passingWaits = 0;
  for (;;) {
    let response;
    try {
      response = await transport(url, request);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new SentinelOneError(
        `SentinelOne did not answer (${reason})`,
        'unreachable',
        'Check the console address is the one you sign in at, and that this server can reach it.',
      );
    }
    if (response.status === 429) {
      if (rateLimitWaits >= MAX_RATE_LIMIT_WAITS) {
        throw new SentinelOneError(
          'SentinelOne kept answering "too many requests"',
          'rate_limited',
          'Something else is using the same token heavily; the next sync will try again.',
          429,
        );
      }
      rateLimitWaits += 1;
      const seconds = Number(response.retryAfter);
      await sleep(Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 120) * 1000 : 10_000);
      continue;
    }
    // Only reads: a POST is not repeated on Helm's say-so.
    if (retryPassingFailures && request.method === 'GET' && PASSING_STATUSES.has(response.status) && passingWaits < PASSING_WAITS_MS.length) {
      await sleep(PASSING_WAITS_MS[passingWaits]!);
      passingWaits += 1;
      continue;
    }
    return response;
  }
}

const headers = (target: SentinelOneTarget) => ({
  authorization: `ApiToken ${target.apiToken}`,
  accept: 'application/json',
});

function refused(status: number): SentinelOneError | null {
  if (status === 401) {
    return new SentinelOneError(
      'SentinelOne refused the API token',
      'unauthorized',
      'Check the token was copied whole, has not expired or been revoked, and was made in this console.',
      401,
    );
  }
  if (status === 403) {
    return new SentinelOneError(
      'SentinelOne says this token may not read that',
      'forbidden',
      'Give the token\'s user at least the Viewer role on every account or site Helm imports.',
      403,
    );
  }
  return null;
}

/**
 * What SentinelOne said about a failure, short enough for a run row:
 * `{ "errors": [{ "code", "title", "detail" }] }` is its API's shape; anything
 * else (an HTML page, an empty body) was not the API answering.
 */
export function describeFailureBody(body: string): string | null {
  const text = body.trim();
  if (!text) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return 'the answer was not from SentinelOne\'s API';
  }
  const errors = isObject(payload) && Array.isArray(payload.errors) ? payload.errors : [];
  const said = errors
    .filter(isObject)
    .map((e) => [e.title, e.detail].filter((v) => typeof v === 'string' && v.trim() !== '').map((v) => String(v).trim()).join(': '))
    .filter((v) => v !== '');
  if (said.length === 0) return null;
  const joined = [...new Set(said)].join('; ');
  return joined.length > 200 ? `${joined.slice(0, 199)}…` : joined;
}

function failureRemedy(status: number): string | undefined {
  if (status === 404) {
    return 'Check the console address is the one you sign in at. If syncs worked before with this address, '
      + 'the console was probably being upgraded; the next sync tries again.';
  }
  if (status >= 500) return 'SentinelOne had trouble answering; the next sync tries again.';
  return undefined;
}

function parse(response: { status: number; body: string }, what: string): unknown {
  const refusal = refused(response.status);
  if (refusal) throw refusal;
  if (response.status < 200 || response.status >= 300) {
    const said = describeFailureBody(response.body);
    throw new SentinelOneError(
      `SentinelOne answered ${response.status} for ${what}${said ? ` (${said})` : ''}`,
      'http_error',
      failureRemedy(response.status),
      response.status,
    );
  }
  try {
    return JSON.parse(response.body);
  } catch {
    throw new SentinelOneError(`SentinelOne's answer for ${what} was not JSON`, 'malformed');
  }
}

async function get(target: SentinelOneTarget, path: string): Promise<unknown> {
  const response = await send(`${target.baseUrl}${API}${path}`, {
    method: 'GET',
    headers: headers(target),
    timeoutMs: target.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  }, target.retryPassingFailures === true);
  return parse(response, path.split('?')[0]!);
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasId = (v: unknown): v is { id: string } =>
  isObject(v) && (typeof v.id === 'string' || typeof v.id === 'number') && String(v.id) !== '';

/**
 * Every item of a cursor-paged collection. `pick` finds the items in `data`:
 * agents are `data` itself, sites are `data.sites`.
 */
async function listPaged<T extends { id: string }>(
  target: SentinelOneTarget, path: string, query: Record<string, string>, what: string,
  pick: (data: unknown) => unknown,
): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | null = null;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const params = new URLSearchParams({ ...query, limit: String(PAGE_SIZE), ...(cursor ? { cursor } : {}) });
    const payload = await get(target, `${path}?${params}`);
    const items = isObject(payload) ? pick(payload.data) : undefined;
    if (!Array.isArray(items)) {
      throw new SentinelOneError(`SentinelOne returned ${what} in a shape Helm does not read`, 'malformed');
    }
    all.push(...items.filter(hasId).map((r) => ({ ...r, id: String(r.id) }) as unknown as T));

    const pagination = isObject(payload) && isObject(payload.pagination) ? payload.pagination : null;
    const next = pagination?.nextCursor;
    if (typeof next !== 'string' || next === '' || items.length === 0) return all;
    cursor = next;
  }
  throw new SentinelOneError(`SentinelOne kept paging past ${MAX_PAGES * PAGE_SIZE} ${what}`, 'malformed');
}

/** Every site the token can see. */
export async function listSites(target: SentinelOneTarget): Promise<SentinelOneSite[]> {
  return listPaged<SentinelOneSite>(target, '/sites', {}, 'sites',
    // { data: { allSites: {...}, sites: [...] } } is the documented shape; a
    // bare array is read too.
    (data) => (Array.isArray(data) ? data : isObject(data) ? data.sites : undefined));
}

/** The agents of these sites. None asked for, none fetched. */
export async function listAgents(target: SentinelOneTarget, siteIds: readonly string[]): Promise<SentinelOneAgent[]> {
  const all: SentinelOneAgent[] = [];
  for (let i = 0; i < siteIds.length; i += SITE_IDS_PER_REQUEST) {
    const chunk = siteIds.slice(i, i + SITE_IDS_PER_REQUEST);
    all.push(...await listPaged<SentinelOneAgent>(target, '/agents', { siteIds: chunk.join(',') }, 'agents',
      (data) => data));
  }
  return all;
}

/**
 * The unresolved threats (incident status unresolved or in progress) of these
 * sites. None asked for, none fetched.
 */
export async function listThreats(target: SentinelOneTarget, siteIds: readonly string[]): Promise<SentinelOneThreat[]> {
  const all: SentinelOneThreat[] = [];
  for (let i = 0; i < siteIds.length; i += SITE_IDS_PER_REQUEST) {
    const chunk = siteIds.slice(i, i + SITE_IDS_PER_REQUEST);
    all.push(...await listPaged<SentinelOneThreat>(target, '/threats', {
      siteIds: chunk.join(','),
      incidentStatuses: 'unresolved,in_progress',
    }, 'threats', (data) => data));
  }
  return all;
}

/**
 * When the token expires, or null if SentinelOne would not say. Never throws
 * for a refusal of this call alone: some roles may not read it, and the sites
 * list is the real test of the token.
 */
export async function tokenExpiresAt(target: SentinelOneTarget): Promise<string | null> {
  try {
    const response = await send(`${target.baseUrl}${API}/users/api-token-details`, {
      method: 'POST',
      headers: { ...headers(target), 'content-type': 'application/json' },
      body: JSON.stringify({ data: { apiToken: target.apiToken } }),
      timeoutMs: target.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    if (response.status < 200 || response.status >= 300) return null;
    const payload = JSON.parse(response.body) as { data?: { expiresAt?: unknown } };
    const value = payload.data?.expiresAt;
    return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null;
  } catch {
    return null;
  }
}
