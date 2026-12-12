/**
 * A stub Entra sign-in and Microsoft Graph, answering in-process through
 * useGraphTransport(). Requests keep their real URLs, so a test can assert on
 * exactly what Helm would have sent where.
 *
 * It also pushes back the way Graph does, on request:
 *
 *   throttle()         429 (or 503/504) with a Retry-After, for a path, a set
 *                      number of times, directly or inside a $batch
 *   expireTokensOn()   every token issued so far lapses when a path is asked
 *                      for, so the request carrying it gets 401
 *   memberPageSize     group members come back in pages, to exercise a
 *                      group's nextLink after a batch
 *
 * JSON batching (POST /v1.0/$batch) answers each request as if it had been
 * sent on its own, refuses more than 20, and answers in reverse order, because
 * Graph does not promise to keep the order.
 *
 * Pass `graph.wait` as useGraphTransport's second argument: Helm's waits are
 * recorded in `waits` (milliseconds) instead of slept.
 */
import type { GraphTransport } from '../../src/lib/m365/client';

export interface FakeGraphTenant {
  clientSecret: string;
  displayName: string;
  users: Record<string, unknown>[];
  skus: Record<string, unknown>[];
  domains: Record<string, unknown>[];
  /** Graph paths answered 403, as an app missing a permission. */
  forbidden?: string[];
  /** Mailboxes sendMail will send as; any other address is a 404. */
  mailboxes?: string[];
  /** Groups, each with the ids of its direct members. None when absent. */
  groups?: { group: Record<string, unknown>; members: { id: string; '@odata.type': string }[] }[];
}

/** A message the fake accepted through sendMail. */
export interface FakeGraphSent {
  tenant: string;
  mailbox: string;
  message: {
    subject: string;
    body: { contentType: string; content: string };
    toRecipients: { emailAddress: { address: string } }[];
    internetMessageHeaders?: { name: string; value: string }[];
  };
  saveToSentItems: boolean;
}

export interface FakeGraphRequest {
  method: string;
  url: string;
  authorization: string | null;
  form: Record<string, string> | null;
  /** Asked for inside a $batch rather than on its own. */
  batched?: boolean;
}

interface Answer {
  status: number;
  body: string;
  retryAfter?: string | null;
}

interface Throttle {
  path: string;
  times: number;
  status: number;
  retryAfter: string | null;
  where: 'direct' | 'batch' | 'either';
}

const GRAPH = 'https://graph.microsoft.com';
const json = (status: number, payload: unknown): Answer => ({ status, body: JSON.stringify(payload) });
const BUSY_CODES: Record<number, string> = { 429: 'TooManyRequests', 503: 'serviceNotAvailable', 504: 'gatewayTimeout' };

export class FakeGraph {
  readonly tenants = new Map<string, FakeGraphTenant>();
  readonly requests: FakeGraphRequest[] = [];
  readonly sent: FakeGraphSent[] = [];
  /** How long Helm asked to wait, in order, when `wait` is its sleep. */
  readonly waits: number[] = [];
  /** Users per page, to exercise nextLink. */
  pageSize = 999;
  /** Members per page; a group with more continues from its nextLink. */
  memberPageSize = 999;
  /** When set, the users nextLink points here instead of Graph. */
  hostileNextLink: string | null = null;

  /** Tokens that still work, and whose tenant they are for. */
  #valid = new Map<string, string>();
  #issued = 0;
  #throttles: Throttle[] = [];
  #lapses: string[] = [];

  readonly wait = async (ms: number): Promise<void> => {
    this.waits.push(ms);
  };

  reset(): void {
    this.tenants.clear();
    this.requests.length = 0;
    this.sent.length = 0;
    this.waits.length = 0;
    this.pageSize = 999;
    this.memberPageSize = 999;
    this.hostileNextLink = null;
    this.#valid.clear();
    this.#issued = 0;
    this.#throttles = [];
    this.#lapses = [];
  }

  /** Answer the next `times` requests for paths starting with `path` as busy. */
  throttle(path: string, options: {
    times?: number; status?: 429 | 503 | 504; retryAfter?: string | null; where?: 'direct' | 'batch';
  } = {}): void {
    this.#throttles.push({
      path,
      times: options.times ?? 1,
      status: options.status ?? 429,
      retryAfter: options.retryAfter === undefined ? '1' : options.retryAfter,
      where: options.where ?? 'either',
    });
  }

  /** The first request for a path starting with `path` finds every token lapsed. */
  expireTokensOn(path: string): void {
    this.#lapses.push(path);
  }

  /** Sign-ins Entra answered with a token. */
  get signIns(): number {
    return this.#issued;
  }

  transport(): GraphTransport {
    return async (url, request) => {
      const isJson = request.headers['content-type'] === 'application/json';
      const form = request.body && !isJson ? Object.fromEntries(new URLSearchParams(request.body)) : null;
      const authorization = request.headers.authorization ?? null;
      this.requests.push({ method: request.method, url, authorization, form });
      const parsed = new URL(url);

      if (parsed.host === 'login.microsoftonline.com') return this.signIn(parsed, form);
      if (parsed.host !== 'graph.microsoft.com') return json(404, { error: 'unknown host' });

      const answer = this.answer(parsed, request.method, authorization, request.body, 'direct');
      return answer ?? this.batch(authorization, request.body);
    };
  }

  private signIn(parsed: URL, form: Record<string, string> | null): Answer {
    const tenantKey = decodeURIComponent(parsed.pathname.split('/')[1] ?? '');
    const tenant = this.tenants.get(tenantKey);
    if (!tenant) {
      return json(400, { error: 'invalid_request', error_description: `AADSTS90002: Tenant '${tenantKey}' not found.` });
    }
    if (form?.client_secret !== tenant.clientSecret || form?.grant_type !== 'client_credentials') {
      return json(401, { error: 'invalid_client', error_description: 'AADSTS7000215: Invalid client secret provided.' });
    }
    this.#issued += 1;
    const token = `token-for-${tenantKey}~${this.#issued}`;
    this.#valid.set(token, tenantKey);
    return json(200, { access_token: token, token_type: 'Bearer', expires_in: 3599 });
  }

  /**
   * One Graph request, sent directly or inside a batch. Null for a $batch
   * whose own token and throttling have passed: batch() answers that.
   */
  private answer(
    parsed: URL, method: string, authorization: string | null, body: string | undefined, where: 'direct' | 'batch',
  ): Answer | null {
    const lapse = this.#lapses.findIndex((p) => parsed.pathname.startsWith(p));
    if (lapse >= 0) {
      this.#lapses.splice(lapse, 1);
      this.#valid.clear();
    }
    const token = (authorization ?? '').replace(/^Bearer /, '');
    const tokenKey = this.#valid.get(token);
    if (tokenKey === undefined) {
      return json(401, {
        error: {
          code: 'InvalidAuthenticationToken',
          message: token.startsWith('token-for-') ? 'Lifetime validation failed, the token is expired.' : 'Access token is empty.',
        },
      });
    }
    const tenant = this.tenants.get(tokenKey)!;

    const throttle = this.#throttles.find((t) => t.times > 0 && parsed.pathname.startsWith(t.path)
      && (t.where === 'either' || t.where === where));
    if (throttle) {
      throttle.times -= 1;
      return {
        ...json(throttle.status, { error: { code: BUSY_CODES[throttle.status], message: 'Please retry again later.' } }),
        retryAfter: throttle.retryAfter,
      };
    }

    if (tenant.forbidden?.some((p) => parsed.pathname.startsWith(p))) {
      return json(403, { error: { code: 'Authorization_RequestDenied', message: 'Insufficient privileges to complete the operation.' } });
    }
    if (parsed.pathname === '/v1.0/$batch' && method === 'POST') {
      return where === 'direct'
        ? null
        : json(400, { error: { code: 'BadRequest', message: 'A batch cannot contain a batch.' } });
    }

    const sendMail = parsed.pathname.match(/^\/v1\.0\/users\/([^/]+)\/sendMail$/);
    if (sendMail && method === 'POST') {
      const mailbox = decodeURIComponent(sendMail[1]!);
      if (!tenant.mailboxes?.includes(mailbox)) {
        return json(404, { error: { code: 'ErrorInvalidUser', message: `The requested user '${mailbox}' is invalid.` } });
      }
      this.sent.push({ tenant: tokenKey, mailbox, ...(JSON.parse(body ?? '{}') as Omit<FakeGraphSent, 'tenant' | 'mailbox'>) });
      return { status: 202, body: '' };
    }

    const members = parsed.pathname.match(/^\/v1\.0\/groups\/([^/]+)\/members$/);
    if (members) {
      const groupId = decodeURIComponent(members[1]!);
      const found = tenant.groups?.find((g) => g.group.id === groupId);
      if (!found) return json(404, { error: { code: 'Request_ResourceNotFound', message: 'no group' } });
      const skip = Number(parsed.searchParams.get('$skiptoken') ?? 0);
      const more = skip + this.memberPageSize < found.members.length;
      return json(200, {
        value: found.members.slice(skip, skip + this.memberPageSize),
        ...(more ? {
          '@odata.nextLink': `${GRAPH}/v1.0/groups/${encodeURIComponent(groupId)}/members?$select=id&$top=999`
            + `&$skiptoken=${skip + this.memberPageSize}`,
        } : {}),
      });
    }

    switch (parsed.pathname) {
      case '/v1.0/groups':
        return json(200, { value: (tenant.groups ?? []).map((g) => g.group) });
      case '/v1.0/organization':
        return json(200, { value: [{ id: 'org-guid', displayName: tenant.displayName }] });
      case '/v1.0/subscribedSkus':
        return json(200, { value: tenant.skus });
      case '/v1.0/domains':
        return json(200, { value: tenant.domains });
      case '/v1.0/users': {
        const skip = Number(parsed.searchParams.get('$skiptoken') ?? 0);
        const page = tenant.users.slice(skip, skip + this.pageSize);
        const more = skip + this.pageSize < tenant.users.length;
        return json(200, {
          value: page,
          ...(more ? {
            '@odata.nextLink': this.hostileNextLink
              ?? `${GRAPH}/v1.0/users?$skiptoken=${skip + this.pageSize}`,
          } : {}),
        });
      }
      default:
        return json(404, { error: { code: 'Request_ResourceNotFound', message: 'not found' } });
    }
  }

  /** JSON batching: each request answered on its own, in reverse order. */
  private batch(authorization: string | null, body: string | undefined): Answer {
    const requests = (JSON.parse(body ?? '{}') as { requests?: { id?: unknown; method?: unknown; url?: unknown }[] }).requests;
    if (!Array.isArray(requests) || requests.length === 0 || requests.length > 20) {
      return json(400, { error: { code: 'BadRequest', message: 'A batch takes between 1 and 20 requests.' } });
    }
    const ids = new Set(requests.map((r) => r.id));
    if (ids.size !== requests.length || requests.some((r) => typeof r.id !== 'string' || typeof r.url !== 'string'
      || !r.url.startsWith('/') || r.method !== 'GET')) {
      return json(400, { error: { code: 'BadRequest', message: 'Each request needs a unique id, GET and a relative url.' } });
    }
    const responses = requests.map((r) => {
      const url = `${GRAPH}/v1.0${r.url as string}`;
      this.requests.push({ method: 'GET', url, authorization, form: null, batched: true });
      const answer = this.answer(new URL(url), 'GET', authorization, undefined, 'batch')!;
      return {
        id: r.id,
        status: answer.status,
        headers: { 'Content-Type': 'application/json', ...(answer.retryAfter ? { 'Retry-After': answer.retryAfter } : {}) },
        ...(answer.body ? { body: JSON.parse(answer.body) as unknown } : {}),
      };
    });
    return json(200, { responses: responses.reverse() });
  }
}
