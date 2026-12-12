/**
 * A client for Microsoft Graph, reading one client's Microsoft 365 (0990).
 *
 * AUTHENTICATION is the OAuth 2.0 client-credentials grant against the
 * client's Entra tenant, with an app registration's client id and secret. The
 * app needs these APPLICATION permissions, admin-consented in that tenant:
 *
 *   Organization.Read.All   the tenant's name, and its subscriptions
 *   User.Read.All           users, for contacts
 *   Domain.Read.All         domains
 *
 * And one that is optional: without it the rest of the sync still runs, and
 * the run says what is missing.
 *
 *   GroupMember.Read.All    groups, and who is in each (1060)
 *
 * WHAT IS READ — the sync writes nothing:
 *
 *   POST login.microsoftonline.com/{tenant}/oauth2/v2.0/token
 *   GET  /v1.0/organization       the tenant's display name (the connection test)
 *   GET  /v1.0/users              paged by @odata.nextLink
 *   GET  /v1.0/subscribedSkus
 *   GET  /v1.0/domains
 *   GET  /v1.0/groups              and /v1.0/groups/{id}/members, both paged
 *
 * AND ONE THING IS SENT, only from the MSP's own connection and only when
 * email is set to go through Microsoft 365 (1010):
 *
 *   POST /v1.0/users/{mailbox}/sendMail    needs Mail.Send (application)
 *
 * THE TOKEN GOES TO GRAPH ONLY. A nextLink is followed only when it is a Graph
 * URL: a page that pointed somewhere else would otherwise receive the bearer.
 *
 * THROTTLING. Graph answers 429 when an app reads too fast, and 503 or 504
 * when it is busy, usually with Retry-After. Microsoft's guidance is to wait
 * that long and try again, or back off exponentially when there is no
 * Retry-After. A read (and a $batch of reads) does that up to five times,
 * waiting at most two minutes each time, before the part of the run fails.
 * sendMail does not wait: the mail queue already tries again later.
 *
 * GROUP MEMBERS IN BATCHES. One request per group made a tenant with 1,500
 * groups cost 1,500 sequential reads, exactly the pattern Graph throttles.
 * Members are read through JSON batching, 20 groups per request; a throttled
 * group inside a batch is tried again in a later batch after the longest
 * Retry-After, as Microsoft's batching guidance says.
 *
 * TOKENS EXPIRE. An access token lasts about an hour, and a large tenant's
 * sync or a long mail batch can outlast it. A 401 signs in again once and
 * repeats the request. Only a 401 after that, or a 403, is reported, and the
 * two say different things: a 403 is a missing permission, a 401 means
 * Microsoft would not accept the app's sign-in at all.
 */

export const GRAPH_URL = 'https://graph.microsoft.com';
const LOGIN_URL = 'https://login.microsoftonline.com';

/** Stop a paging loop that never ends: 100 pages of 999 users. */
const MAX_PAGES = 100;
const DEFAULT_TIMEOUT_MS = 20_000;

/** Statuses Graph uses for "not now": throttled, busy, or a gateway timeout. */
const BUSY_STATUSES = new Set([429, 503, 504]);
/** Waits before a read gives up on a busy Graph. */
const MAX_BUSY_WAITS = 5;
/** The longest single wait, whatever Retry-After says. */
const MAX_WAIT_MS = 120_000;
/** JSON batching takes at most 20 requests per call. */
const BATCH_SIZE = 20;

export const GRAPH_PERMISSIONS = ['Organization.Read.All', 'User.Read.All', 'Domain.Read.All'] as const;

/** Group memberships (1060). Optional: the rest of the sync runs without it. */
export const GROUP_PERMISSION = 'GroupMember.Read.All';

/** An Entra tenant: a GUID, or one of its domains. It goes into a URL path. */
export const ENTRA_TENANT = /^[A-Za-z0-9][A-Za-z0-9.-]{1,252}$/;

export class GraphError extends Error {
  constructor(
    message: string,
    readonly kind: 'unreachable' | 'unauthorized' | 'forbidden' | 'not_found' | 'malformed' | 'http_error',
    readonly remedy?: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'GraphError';
  }
}

export interface GraphTarget {
  readonly tenant: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly timeoutMs?: number;
}

export interface GraphUser {
  id: string;
  displayName?: string | null;
  givenName?: string | null;
  surname?: string | null;
  jobTitle?: string | null;
  mail?: string | null;
  userPrincipalName?: string | null;
  businessPhones?: string[] | null;
  mobilePhone?: string | null;
  accountEnabled?: boolean | null;
  userType?: string | null;
  assignedLicenses?: { skuId?: string }[] | null;
  department?: string | null;
  officeLocation?: string | null;
  companyName?: string | null;
  streetAddress?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
  country?: string | null;
  /** `SMTP:` the primary address, `smtp:` an alias; other prefixes are not email. */
  proxyAddresses?: string[] | null;
}

export interface GraphGroup {
  id: string;
  displayName?: string | null;
  mail?: string | null;
  groupTypes?: string[] | null;
  mailEnabled?: boolean | null;
  securityEnabled?: boolean | null;
}

/** A group's member, which may be a user, a device, a contact or a group. */
export interface GraphMember {
  id: string;
  '@odata.type'?: string;
}

export interface GraphSku {
  skuId: string;
  skuPartNumber?: string;
  capabilityStatus?: string;
  consumedUnits?: number;
  prepaidUnits?: { enabled?: number; suspended?: number; warning?: number };
}

export interface GraphDomain {
  id: string;
  isVerified?: boolean;
  isDefault?: boolean;
  isInitial?: boolean;
}

/* ------------------------------------------------------------------------- *
 * Transport: fetch in production, replaceable in tests.
 * ------------------------------------------------------------------------- */

export interface GraphRequest {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
}

export interface GraphResponse {
  status: number;
  body: string;
  /** The Retry-After header, when Graph sent one. */
  retryAfter?: string | null;
}

export type GraphTransport = (url: string, request: GraphRequest) => Promise<GraphResponse>;

const fetchTransport: GraphTransport = async (url, request) => {
  const response = await fetch(url, {
    method: request.method,
    headers: request.headers,
    ...(request.body !== undefined ? { body: request.body } : {}),
    signal: AbortSignal.timeout(request.timeoutMs),
    redirect: 'error',
  });
  return { status: response.status, body: await response.text(), retryAfter: response.headers.get('retry-after') };
};

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
let transport: GraphTransport = fetchTransport;
let sleep: (ms: number) => Promise<void> = realSleep;

/** For tests. `null` puts fetch back; `wait` replaces the real waiting. */
export function useGraphTransport(next: GraphTransport | null, wait?: (ms: number) => Promise<void>): void {
  transport = next ?? fetchTransport;
  sleep = wait ?? realSleep;
}

/**
 * How long to wait before trying again. Retry-After is seconds (what Graph
 * sends) or an HTTP date; without one, 2, 4, 8, 16, 32 seconds.
 */
export function retryDelayMs(retryAfter: string | null | undefined, attempt: number, now = Date.now()): number {
  const fallback = Math.min(2 ** attempt * 1000, MAX_WAIT_MS);
  if (!retryAfter) return fallback;
  const value = retryAfter.trim();
  if (/^\d+$/.test(value)) return Math.min(Number(value) * 1000, MAX_WAIT_MS);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.min(Math.max(at - now, 0), MAX_WAIT_MS) : fallback;
}

/**
 * One app's sign-in to one tenant: the current token, and a way to get a new
 * one. `signIn` is fetchToken by default; a caller that does not keep the
 * client secret in memory (mail) passes its own.
 */
export class GraphSession {
  #token: string | null = null;

  constructor(
    readonly target: GraphTarget,
    private readonly signIn: () => Promise<string> = () => fetchToken(target),
  ) {}

  async token(): Promise<string> {
    if (this.#token === null) this.#token = await this.signIn();
    return this.#token;
  }

  async renew(): Promise<string> {
    this.#token = null;
    return this.token();
  }
}

async function send(url: string, request: GraphRequest) {
  try {
    return await transport(url, request);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new GraphError(`Microsoft did not answer (${reason})`, 'unreachable',
      'Check this server can reach login.microsoftonline.com and graph.microsoft.com.');
  }
}

function parse(response: { status: number; body: string }, what: string): unknown {
  try {
    return JSON.parse(response.body);
  } catch {
    throw new GraphError(`Microsoft's answer for ${what} was not JSON`, 'malformed', undefined, response.status);
  }
}

/** Entra's own error text, which names the problem precisely (AADSTS…). */
function entraMessage(payload: unknown): string | null {
  const p = payload as { error_description?: unknown; error?: { message?: unknown } | unknown };
  if (typeof p?.error_description === 'string') return p.error_description.split('\r\n')[0]!.slice(0, 300);
  const inner = (p?.error as { message?: unknown } | undefined)?.message;
  return typeof inner === 'string' ? inner.slice(0, 300) : null;
}

/* ------------------------------------------------------------------------- */

export async function fetchToken(target: GraphTarget): Promise<string> {
  if (!ENTRA_TENANT.test(target.tenant)) {
    throw new GraphError(`${target.tenant} is not an Entra tenant id or domain`, 'malformed');
  }
  const form = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: target.clientId,
    client_secret: target.clientSecret,
    scope: `${GRAPH_URL}/.default`,
  });
  const response = await send(`${LOGIN_URL}/${encodeURIComponent(target.tenant)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
    timeoutMs: target.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });

  if (response.status >= 400 && response.status < 500) {
    const detail = entraMessage(safeParse(response.body));
    throw new GraphError(
      `Microsoft refused the sign-in${detail ? `: ${detail}` : ''}`,
      response.status === 400 && detail?.includes('AADSTS90002') ? 'not_found' : 'unauthorized',
      'Check the tenant, the application (client) ID and a current client secret value — the secret\'s Value, not its ID.',
      response.status,
    );
  }
  if (response.status < 200 || response.status >= 300) {
    throw new GraphError(`Microsoft answered ${response.status} to the sign-in`, 'http_error', undefined, response.status);
  }
  const token = (parse(response, 'the token') as { access_token?: unknown }).access_token;
  if (typeof token !== 'string' || token === '') throw new GraphError('Microsoft answered without a token', 'malformed');
  return token;
}

function safeParse(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/**
 * A request to Graph with the session's token: waits out a busy Graph (reads
 * only, see the header) and signs in again once on a 401. What comes back is
 * the final answer, for the caller to judge.
 */
async function call(
  session: GraphSession,
  url: string,
  init: { method: 'GET' | 'POST'; body?: string; waitWhenBusy: boolean },
): Promise<GraphResponse> {
  let renewed = false;
  let waits = 0;
  for (;;) {
    const token = await session.token();
    const response = await send(url, {
      method: init.method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
      timeoutMs: session.target.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    if (response.status === 401 && !renewed) {
      renewed = true;
      await session.renew();
      continue;
    }
    if (init.waitWhenBusy && BUSY_STATUSES.has(response.status) && waits < MAX_BUSY_WAITS) {
      waits += 1;
      await sleep(retryDelayMs(response.retryAfter, waits));
      continue;
    }
    return response;
  }
}

/** A 401 that signing in again did not fix. */
function notAccepted(what: string, status: number): GraphError {
  return new GraphError(
    `Microsoft 365 did not accept the app's sign-in when reading ${what}`,
    'unauthorized',
    'Signing in again did not help. Check that the app registration still exists in this client\'s tenant, '
      + 'that its client secret is current, and that its application permissions have admin consent.',
    status,
  );
}

function refused(what: string, permission: string, status: number): GraphError {
  return new GraphError(
    `Microsoft 365 would not let the app read ${what}`,
    'forbidden',
    `Give the app the ${permission} application permission and grant admin consent in this client's tenant.`,
    status,
  );
}

function failed(what: string, response: GraphResponse): GraphError {
  const detail = entraMessage(safeParse(response.body));
  const busy = BUSY_STATUSES.has(response.status)
    ? ` (still busy after ${MAX_BUSY_WAITS} waits; the next sync tries again)`
    : '';
  return new GraphError(`Microsoft 365 answered ${response.status} for ${what}${detail ? `: ${detail}` : ''}${busy}`,
    'http_error', undefined, response.status);
}

async function get(session: GraphSession, url: string, what: string, permission: string): Promise<unknown> {
  const response = await call(session, url, { method: 'GET', waitWhenBusy: true });
  if (response.status === 401) throw notAccepted(what, response.status);
  if (response.status === 403) throw refused(what, permission, response.status);
  if (response.status < 200 || response.status >= 300) throw failed(what, response);
  return parse(response, what);
}

/** One page of a collection: its items, and the next page's URL if it is within Graph. */
function page<T>(payload: unknown, what: string): { items: T[]; next: string | null } {
  const p = payload as { value?: unknown; '@odata.nextLink'?: unknown } | null;
  if (!Array.isArray(p?.value)) {
    throw new GraphError(`Microsoft 365 returned ${what} in a shape Helm does not read`, 'malformed');
  }
  const next = p['@odata.nextLink'];
  if (typeof next !== 'string') return { items: p.value as T[], next: null };
  if (!next.startsWith(`${GRAPH_URL}/`)) {
    throw new GraphError(`Microsoft 365 pointed the next page of ${what} outside Graph`, 'malformed');
  }
  return { items: p.value as T[], next };
}

/** Every page of a Graph collection, following nextLink only within Graph. */
async function collect<T>(
  session: GraphSession, path: string, what: string, permission: string, first?: { items: T[]; next: string | null },
): Promise<T[]> {
  const all: T[] = [...(first?.items ?? [])];
  let url: string | null = first ? first.next : `${GRAPH_URL}${path}`;
  for (let n = 0; url && n < MAX_PAGES; n += 1) {
    const { items, next } = page<T>(await get(session, url, what, permission), what);
    all.push(...items);
    url = next;
  }
  if (url) throw new GraphError(`Microsoft 365 kept paging ${what} past ${MAX_PAGES} pages`, 'malformed');
  return all;
}

/** The tenant's display name: what the connection test shows. */
export async function readOrganization(session: GraphSession): Promise<{ id: string; displayName: string }> {
  const [org] = await collect<{ id: string; displayName?: string }>(
    session, '/v1.0/organization?$select=id,displayName', 'the organisation', 'Organization.Read.All');
  if (!org) throw new GraphError('Microsoft 365 returned no organisation', 'malformed');
  return { id: org.id, displayName: org.displayName ?? org.id };
}

export function listUsers(session: GraphSession): Promise<GraphUser[]> {
  const select = [
    'id', 'displayName', 'givenName', 'surname', 'jobTitle', 'mail', 'userPrincipalName',
    'businessPhones', 'mobilePhone', 'accountEnabled', 'userType', 'assignedLicenses',
    'department', 'officeLocation', 'companyName', 'streetAddress', 'city', 'state', 'postalCode', 'country',
    'proxyAddresses',
  ].join(',');
  return collect<GraphUser>(session, `/v1.0/users?$select=${select}&$top=999`, 'users', 'User.Read.All');
}

export function listSubscribedSkus(session: GraphSession): Promise<GraphSku[]> {
  return collect<GraphSku>(session, '/v1.0/subscribedSkus', 'subscriptions', 'Organization.Read.All');
}

export function listDomains(session: GraphSession): Promise<GraphDomain[]> {
  return collect<GraphDomain>(session, '/v1.0/domains', 'domains', 'Domain.Read.All');
}

export function listGroups(session: GraphSession): Promise<GraphGroup[]> {
  const select = 'id,displayName,mail,groupTypes,mailEnabled,securityEnabled';
  return collect<GraphGroup>(session, `/v1.0/groups?$select=${select}&$top=999`, 'groups', GROUP_PERMISSION);
}

const membersPath = (groupId: string) => `/groups/${encodeURIComponent(groupId)}/members?$select=id&$top=999`;

interface BatchAnswer {
  id?: unknown;
  status?: unknown;
  headers?: Record<string, unknown> | null;
  body?: unknown;
}

/**
 * Each group's direct members (a person in a nested group is shown in the
 * group they were added to), read 20 groups per $batch request.
 *
 * Inside a batch each request is judged on its own: a throttled one comes back
 * 429 with its own Retry-After while the batch is a 200. Those are asked for
 * again in a later batch, after the longest Retry-After among them. A group
 * deleted between listing and reading (404) has no members. A group with more
 * than 999 members continues from its nextLink outside the batch.
 */
export async function listGroupMembersBatched(
  session: GraphSession, groupIds: readonly string[],
): Promise<Map<string, GraphMember[]>> {
  const what = 'group members';
  const result = new Map<string, GraphMember[]>();
  for (let start = 0; start < groupIds.length; start += BATCH_SIZE) {
    let pending = groupIds.slice(start, start + BATCH_SIZE);
    let waits = 0;
    let renewed = false;
    while (pending.length > 0) {
      const ids = pending;
      const response = await call(session, `${GRAPH_URL}/v1.0/$batch`, {
        method: 'POST',
        body: JSON.stringify({
          requests: ids.map((groupId, i) => ({ id: String(i), method: 'GET', url: membersPath(groupId) })),
        }),
        waitWhenBusy: true,
      });
      if (response.status === 401) throw notAccepted(what, response.status);
      if (response.status === 403) throw refused(what, GROUP_PERMISSION, response.status);
      if (response.status < 200 || response.status >= 300) throw failed(what, response);
      const answers = (parse(response, what) as { responses?: unknown }).responses;
      if (!Array.isArray(answers)) {
        throw new GraphError(`Microsoft 365 returned ${what} in a shape Helm does not read`, 'malformed');
      }

      const throttled: string[] = [];
      const lapsed: string[] = [];
      let longest: string | null = null;
      for (const answer of answers as BatchAnswer[]) {
        const index = Number(answer.id);
        const groupId = Number.isInteger(index) ? ids[index] : undefined;
        if (groupId === undefined) {
          throw new GraphError('Microsoft 365 answered a batch with an id Helm did not send', 'malformed');
        }
        const status = typeof answer.status === 'number' ? answer.status : 0;
        if (status >= 200 && status < 300) {
          result.set(groupId, await collect<GraphMember>(
            session, '', what, GROUP_PERMISSION, page<GraphMember>(answer.body, what)));
        } else if (status === 404) {
          result.set(groupId, []);
        } else if (status === 403) {
          throw refused(what, GROUP_PERMISSION, status);
        } else if (status === 401) {
          lapsed.push(groupId);
        } else if (BUSY_STATUSES.has(status)) {
          throttled.push(groupId);
          const header = Object.entries(answer.headers ?? {})
            .find(([name]) => name.toLowerCase() === 'retry-after')?.[1];
          const value = typeof header === 'string' || typeof header === 'number' ? String(header) : null;
          if (value !== null && (longest === null || retryDelayMs(value, 1) > retryDelayMs(longest, 1))) longest = value;
        } else {
          const detail = entraMessage(answer.body);
          throw new GraphError(`Microsoft 365 answered ${status} for ${what}${detail ? `: ${detail}` : ''}`,
            'http_error', undefined, status);
        }
      }

      const unanswered = ids.filter((id) => !result.has(id) && !throttled.includes(id) && !lapsed.includes(id));
      if (unanswered.length > 0) {
        throw new GraphError(`Microsoft 365 left ${unanswered.length} request(s) out of a batch answer`, 'malformed');
      }
      if (lapsed.length > 0) {
        // The token lapsed between the batch being accepted and some of its
        // requests running. Once per batch; a second time is not a lapse.
        if (renewed) throw notAccepted(what, 401);
        renewed = true;
        await session.renew();
      }
      if (throttled.length > 0) {
        waits += 1;
        if (waits > MAX_BUSY_WAITS) {
          throw new GraphError(
            `Microsoft 365 kept throttling ${what} (still busy after ${MAX_BUSY_WAITS} waits; the next sync tries again)`,
            'http_error', undefined, 429);
        }
        await sleep(retryDelayMs(longest, waits));
      }
      pending = [...lapsed, ...throttled];
    }
  }
  return result;
}

/** One plain-text message, as EmailBatch hands it over. */
export interface GraphMail {
  to: string;
  subject: string;
  text: string;
}

/**
 * Send one message as `mailbox`, which must be a user or shared mailbox in
 * this tenant. Graph answers 202 with no body; nothing is kept in Sent Items,
 * because a notification is not a conversation.
 *
 * Only `X-` headers may be set through Graph, so Auto-Submitted cannot be;
 * X-Auto-Response-Suppress is Exchange's own way of saying "do not answer
 * this", which is what Auto-Submitted is for on the relay path.
 */
export async function sendMail(session: GraphSession, mailbox: string, mail: GraphMail): Promise<void> {
  // A 401 is a token that lapsed partway through a batch: call() signs in
  // again and repeats it once, safe because a 401 means nothing was sent.
  // Busy answers are not waited out here; the queue tries the message again.
  const response = await call(session, `${GRAPH_URL}/v1.0/users/${encodeURIComponent(mailbox)}/sendMail`, {
    method: 'POST',
    waitWhenBusy: false,
    body: JSON.stringify({
      message: {
        subject: mail.subject,
        body: { contentType: 'Text', content: mail.text },
        toRecipients: [{ emailAddress: { address: mail.to } }],
        internetMessageHeaders: [
          { name: 'X-Helm-Notification', value: '1' },
          { name: 'X-Auto-Response-Suppress', value: 'All' },
        ],
      },
      saveToSentItems: false,
    }),
  });
  if (response.status === 202 || response.status === 200) return;

  const detail = entraMessage(safeParse(response.body));
  if (response.status === 401) {
    throw new GraphError(
      `Microsoft 365 did not accept the app's sign-in when sending as ${mailbox}${detail ? `: ${detail}` : ''}`,
      'unauthorized',
      'Signing in again did not help. Check that the app registration still exists and its client secret is current.',
      response.status,
    );
  }
  if (response.status === 403) {
    throw new GraphError(
      `Microsoft 365 would not let the app send as ${mailbox}${detail ? `: ${detail}` : ''}`,
      'forbidden',
      'Give the app the Mail.Send application permission and grant admin consent; if an application access '
        + 'policy limits the app, include this mailbox in it.',
      response.status,
    );
  }
  if (response.status === 404) {
    throw new GraphError(
      `Microsoft 365 has no mailbox for ${mailbox}${detail ? `: ${detail}` : ''}`,
      'not_found',
      'The sending address must be a licensed user or a shared mailbox in your Microsoft 365 tenant.',
      response.status,
    );
  }
  throw new GraphError(`Microsoft 365 answered ${response.status} to sendMail${detail ? `: ${detail}` : ''}`,
    'http_error', undefined, response.status);
}
