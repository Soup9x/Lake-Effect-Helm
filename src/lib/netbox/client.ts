/**
 * A client for the NetBox REST API, read-only.
 *
 * REST and not GraphQL: GraphQL can be switched off in NetBox
 * (GRAPHQL_ENABLED), and its filters and enums change between releases.
 *
 * AUTHENTICATION is an API token. NetBox 4.5 brought v2 tokens, sent as
 *   Authorization: Bearer nbt_<key>.<token>
 * and kept v1 tokens, sent as `Authorization: Token <token>`, until 5.0. The
 * nbt_ prefix says which one it is. Every call here is a GET, so a token with
 * "write enabled" off is enough.
 *
 * WHAT IS READ
 *
 *   /api/status/             NetBox's version
 *   /api/tenancy/tenants/    the clients, as NetBox names them
 *   /api/dcim/sites/         their sites
 *   /api/dcim/locations/     which site a location is in, for things scoped to one
 *   /api/ipam/vlan-groups/   which site a VLAN group is scoped to
 *   /api/ipam/prefixes/
 *   /api/ipam/vlans/
 *
 * VERSION. A prefix has been scoped (scope_type, scope_id) rather than given a
 * site since NetBox 4.2, so that is the oldest this reads.
 *
 * PAGING is by offset, ordered by id. NetBox 4.6's cursor would be faster and
 * does not exist before it. `next` is not followed: it is built from the
 * request's host, which a reverse proxy can get wrong, and the token would go
 * wherever it pointed.
 *
 * REFUSALS. NetBox answers 403 both for a bad token and for one without
 * permission, and says which in `detail`; that text is kept in the message.
 */
import { PinnedHttpsError, inspectCertificate, pinnedGet, type CertificateInfo } from '../net/pinned-https';

export class NetBoxError extends Error {
  constructor(
    message: string,
    readonly kind: 'unreachable' | 'tls_untrusted' | 'tls_pin_mismatch' | 'unauthorized' | 'forbidden'
      | 'not_found' | 'too_old' | 'malformed' | 'http_error',
    /** What a person should change. Shown next to the failure. */
    readonly remedy?: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'NetBoxError';
  }
}

export interface NetBoxTarget {
  /** https://host, with NetBox's BASE_PATH if it has one. No trailing slash. */
  readonly baseUrl: string;
  readonly token: string;
  /** sha256 of the one certificate accepted, or null for ordinary verification. */
  readonly pinnedSha256: string | null;
  readonly timeoutMs?: number;
}

/** The same rule as helm.netbox_base_url_ok (1630). */
export const BASE_URL = /^https:\/\/([A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])(:\d{1,5})?(\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*$/;

const DEFAULT_TIMEOUT_MS = 30_000;
/** NetBox allows 1000 by default. A smaller MAX_PAGE_SIZE just means more pages. */
const PAGE_SIZE = 500;
/** Stop a pagination loop that never ends. */
const MAX_PAGES = 1000;
const MIN_VERSION: [number, number] = [4, 2];

const REMEDY = {
  unreachable: 'Check the address, and that this server can reach NetBox on it. NetBox has to be served over https.',
  tls_untrusted: 'If NetBox uses a self-signed certificate, fetch its fingerprint in the connection form and save it, or give NetBox a certificate this server trusts.',
  tls_pin_mismatch: 'The certificate changed since it was trusted. If you renewed or replaced it, fetch the new fingerprint and save it with the token. If you did not, find out why before trusting it.',
  unauthorized: 'Check the token was copied whole, is enabled and has not expired. If it has allowed IPs, they must include this server.',
  forbidden: 'Give the token\'s user permission to view tenants, sites, locations, prefixes, VLANs and VLAN groups.',
} as const;

function fromTransport(error: unknown): NetBoxError {
  if (error instanceof PinnedHttpsError) {
    const kind = error.kind === 'too_large' ? 'malformed' : error.kind;
    return new NetBoxError(`NetBox: ${error.message}`, kind, kind === 'malformed' ? undefined : REMEDY[kind]);
  }
  return new NetBoxError(`NetBox did not answer (${error instanceof Error ? error.message : String(error)})`,
    'unreachable', REMEDY.unreachable);
}

/** The token as pasted, without a scheme somebody copied with it. */
export function cleanToken(raw: string): string {
  return raw.trim().replace(/^(bearer|token)\s+/i, '');
}

export function authorizationFor(token: string): string {
  return token.startsWith('nbt_') ? `Bearer ${token}` : `Token ${token}`;
}

/** NetBox's own words for a refusal, one line, bounded. */
function detailOf(body: string): string | null {
  try {
    const detail = (JSON.parse(body) as { detail?: unknown } | null)?.detail;
    return typeof detail === 'string' && detail.trim() ? detail.trim().replace(/\s+/g, ' ').slice(0, 200) : null;
  } catch {
    return null;
  }
}

async function get(target: NetBoxTarget, path: string): Promise<Record<string, unknown>> {
  let response: { status: number; body: string };
  try {
    response = await pinnedGet(`${target.baseUrl}${path}`, {
      headers: {
        authorization: authorizationFor(target.token),
        accept: 'application/json',
        'user-agent': 'havron-helm/1 (+netbox-networks)',
      },
      pinnedSha256: target.pinnedSha256,
      timeoutMs: target.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
  } catch (error) {
    throw fromTransport(error);
  }

  const { status, body } = response;
  const where = path.split('?')[0]!;
  const detail = detailOf(body);
  const said = detail ? `: "${detail}"` : '';
  if (status === 401 || (status === 403 && detail !== null && !/permission/i.test(detail))) {
    throw new NetBoxError(`NetBox refused the API token${said}`, 'unauthorized', REMEDY.unauthorized, status);
  }
  if (status === 403) {
    throw new NetBoxError(`NetBox says the token may not read ${where}${said}`, 'forbidden', REMEDY.forbidden, 403);
  }
  if (status >= 300 && status < 400) {
    throw new NetBoxError(`${target.baseUrl} redirects somewhere else`, 'http_error',
      'Use the address NetBox itself is served at. A sign-in page in front of it also does this.', status);
  }
  if (status === 404) {
    throw new NetBoxError(`there is nothing at ${where}`, 'not_found',
      'If NetBox is served under a path, include it, like https://tools.example.com/netbox.', 404);
  }
  if (status < 200 || status >= 300) {
    throw new NetBoxError(`NetBox answered ${status} for ${where}${said}`, 'http_error', undefined, status);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new NetBoxError(`the answer for ${where} was not JSON`, 'malformed',
      'Something other than NetBox may be answering at that address, such as a reverse proxy or a sign-in page.');
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new NetBoxError(`NetBox answered ${where} in a shape Helm does not read`, 'malformed');
  }
  return payload as Record<string, unknown>;
}

/** NetBox's version, refusing one too old to read. */
export async function readVersion(target: NetBoxTarget): Promise<string> {
  const version = (await get(target, '/api/status/'))['netbox-version'];
  const parsed = typeof version === 'string' ? /^(\d+)\.(\d+)/.exec(version) : null;
  if (typeof version !== 'string' || !parsed) {
    throw new NetBoxError('the answer did not say which NetBox version this is', 'malformed',
      'Check this is the address of NetBox itself.');
  }
  const [major, minor] = [Number(parsed[1]), Number(parsed[2])];
  if (major < MIN_VERSION[0] || (major === MIN_VERSION[0] && minor < MIN_VERSION[1])) {
    throw new NetBoxError(`this is NetBox ${version}; Helm reads ${MIN_VERSION.join('.')} and newer`, 'too_old',
      'Upgrade NetBox, then connect it.');
  }
  return version;
}

export interface NetBoxList<T> {
  items: T[];
  /**
   * Whether everything NetBox counted was read. Something added or deleted
   * while paging shifts the pages, and what was missed is not "gone".
   */
  complete: boolean;
}

async function list<T extends { id: number }>(target: NetBoxTarget, path: string, fields: string): Promise<NetBoxList<T>> {
  const byId = new Map<number, T>();
  let offset = 0;
  let count: number | null = null;
  let steady = true;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer = await get(target, `${path}?fields=${fields}&ordering=id&limit=${PAGE_SIZE}&offset=${offset}`);
    if (!Array.isArray(answer.results)) {
      throw new NetBoxError(`NetBox answered ${path} in a shape Helm does not read`, 'malformed');
    }
    const now = typeof answer.count === 'number' ? answer.count : null;
    if (now === null || (count !== null && now !== count)) steady = false;
    count = now;
    for (const row of answer.results) {
      if (row && typeof row === 'object' && typeof (row as T).id === 'number') byId.set((row as T).id, row as T);
    }
    offset += answer.results.length;
    if (!answer.next || answer.results.length === 0) {
      return { items: [...byId.values()], complete: steady && byId.size === count };
    }
  }
  throw new NetBoxError(`NetBox never stopped listing ${path}`, 'malformed');
}

/** A related object, as NetBox nests it: brief fields only. */
export interface Ref { id: number; name?: string; display?: string }
export interface Choice { value?: string; label?: string }

export interface NetBoxTenant { id: number; name?: string; group?: Ref | null; prefix_count?: number }
export interface NetBoxSite { id: number; name?: string; tenant?: Ref | null; physical_address?: string }
export interface NetBoxLocation { id: number; site?: Ref | null }
export interface NetBoxVlanGroup { id: number; scope_type?: string | null; scope_id?: number | null }
export interface NetBoxPrefix {
  id: number;
  prefix?: string;
  status?: Choice | null;
  tenant?: Ref | null;
  vrf?: Ref | null;
  vlan?: (Ref & { vid?: number }) | null;
  role?: Ref | null;
  scope_type?: string | null;
  scope_id?: number | null;
  description?: string;
}
export interface NetBoxVlan {
  id: number;
  vid?: number;
  name?: string;
  status?: Choice | null;
  tenant?: Ref | null;
  site?: Ref | null;
  group?: Ref | null;
  role?: Ref | null;
  description?: string;
}

export const listTenants = (t: NetBoxTarget) =>
  list<NetBoxTenant>(t, '/api/tenancy/tenants/', 'id,name,group,prefix_count');
export const listSites = (t: NetBoxTarget) =>
  list<NetBoxSite>(t, '/api/dcim/sites/', 'id,name,tenant,physical_address');
export const listLocations = (t: NetBoxTarget) =>
  list<NetBoxLocation>(t, '/api/dcim/locations/', 'id,site');
export const listVlanGroups = (t: NetBoxTarget) =>
  list<NetBoxVlanGroup>(t, '/api/ipam/vlan-groups/', 'id,scope_type,scope_id');
export const listPrefixes = (t: NetBoxTarget) =>
  list<NetBoxPrefix>(t, '/api/ipam/prefixes/',
    'id,prefix,status,tenant,vrf,vlan,role,scope_type,scope_id,description');
export const listVlans = (t: NetBoxTarget) =>
  list<NetBoxVlan>(t, '/api/ipam/vlans/', 'id,vid,name,status,tenant,site,group,role,description');

/** That the token may read everything a sync reads, before it is saved. */
export async function checkReadable(target: NetBoxTarget): Promise<void> {
  for (const path of ['/api/dcim/locations/', '/api/ipam/vlan-groups/', '/api/ipam/prefixes/', '/api/ipam/vlans/']) {
    await get(target, `${path}?fields=id&limit=1`);
  }
}

/** Connect, read the certificate, hang up. Nothing is sent. */
export async function readCertificate(baseUrl: string): Promise<CertificateInfo> {
  try {
    return await inspectCertificate(baseUrl);
  } catch (error) {
    throw fromTransport(error);
  }
}
