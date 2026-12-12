/**
 * A client for the UniFi Network Integration API.
 *
 * WHICH API, AND WHY NOT THE OTHERS
 *
 *   Integration API (this one)  https://{host}/proxy/network/integration/v1
 *                               X-API-KEY header
 *                               UniFi Network 9.x+ on UniFi OS 9.3.43+
 *
 *   Classic controller API      /api/s/{site}/stat/device, /stat/sta
 *                               NOT USED. An API key does not authenticate it
 *                               at all — it wants a cookie session and a CSRF
 *                               header — so a design that stored a key and
 *                               called these would 401 on every poll.
 *
 *   Site Manager (api.ui.com)   NOT USED. Helm is an on-premises product;
 *                               routing a client's inventory through Ubiquiti's
 *                               cloud to read a controller on the same LAN is a
 *                               dependency nobody asked for.
 *
 * The version floor is a real deployment requirement. A controller below it
 * answers 404 on every path here, which is why testConnection() names the
 * requirement instead of reporting "not found".
 *
 * WHY node:https AND NOT fetch
 *
 * Certificate pinning. Node's fetch gives no hook that runs BEFORE the request
 * is written to the socket, and this request carries an API key in a header.
 * The pinning agent (src/lib/net/pinned-https.ts, shared with Proxmox) refuses
 * to hand the socket to the HTTP layer at all until the certificate matches,
 * so the key cannot reach a connection we have not authenticated. That
 * ordering is the whole point and it is not expressible with fetch.
 */
import { request as httpsRequest, type Agent, type RequestOptions } from 'node:https';
import {
  PinnedHttpsError, inspectCertificate as inspectServerCertificate, pinnedAgent, type CertificateInfo, type PinErrors,
} from '../net/pinned-https';

export type { CertificateInfo };

/** Where the Integration API lives under a controller's origin. */
const INTEGRATION_PREFIX = '/proxy/network/integration/v1';

/** The controller's own ceiling. Asking for more is a 400. */
const MAX_PAGE = 200;

/** Stop a runaway pagination loop from walking a hostile or broken controller forever. */
const MAX_PAGES = 200;

export class UnifiError extends Error {
  constructor(
    message: string,
    readonly kind:
      | 'unreachable'
      | 'tls_untrusted'
      | 'tls_pin_mismatch'
      | 'unauthorized'
      | 'not_found'
      | 'version_too_old'
      | 'malformed'
      | 'http_error',
    /** What an operator should change. Rendered next to the failure. */
    readonly remedy?: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'UnifiError';
  }
}

export interface UnifiTarget {
  /** Origin only: https://host[:port], no path, no trailing slash. */
  readonly controllerUrl: string;
  readonly apiKey: string;
  /**
   * The one certificate this mapping accepts, as lowercase hex sha256.
   *
   * Null means ordinary chain verification. A value means the controller
   * presents a self-signed certificate an administrator has explicitly
   * accepted, and ONLY that certificate will be talked to — which still
   * detects interception, where disabling verification would not.
   */
  readonly pinnedSha256: string | null;
  readonly timeoutMs?: number;
}

/**
 * How a refused connection reads for a UniFi mapping: the same checks as every
 * pinned integration (pinnedAgent), in this integration's words.
 *
 * For a pinned target Node's chain verification is off — a self-signed
 * certificate can never satisfy it — and an exact-certificate check takes its
 * place, which is strictly stronger here: a chain check accepts any
 * certificate from any trusted CA, a pin accepts one certificate.
 */
const PIN_ERRORS: PinErrors = {
  noCertificate: () => new UnifiError('the controller presented no certificate', 'tls_untrusted'),
  mismatch: (expected, actual) => new UnifiError(
    `the controller's certificate does not match the pin for this mapping ` +
      `(expected ${expected.slice(0, 16)}…, got ${actual.slice(0, 16)}…)`,
    'tls_pin_mismatch',
    'The certificate changed. If the controller was legitimately ' +
      'rebuilt or renewed, re-run the connection test and accept the ' +
      'new fingerprint. If it did not change on purpose, stop and ' +
      'find out why.',
  ),
  /*
   * The request's own `timeout` only starts once the agent hands over a
   * socket, which is after the handshake. A controller that accepts TCP and
   * never completes TLS therefore hung the sync forever — holding its
   * advisory lock, so polling stopped for every tenant on every replica.
   */
  handshakeTimeout: (seconds) => new UnifiError(
    `no TLS handshake within ${seconds}s`,
    'unreachable',
    'Something accepted the connection but did not complete TLS. Check the ' +
      'address and port point at the console itself.',
  ),
};

function agentFor(target: UnifiTarget, handshakeTimeoutMs = 15_000): Agent {
  return pinnedAgent(target.pinnedSha256, handshakeTimeoutMs, PIN_ERRORS);
}

interface PaginatedResponse<T> {
  data: T[];
  offset: number;
  limit: number;
  count: number;
  totalCount: number;
}

/**
 * One GET against the Integration API.
 *
 * Wraps node:https in a promise. The API key travels as a header, never in a
 * query string, so it does not land in the controller's access log.
 */
async function get<T>(target: UnifiTarget, path: string): Promise<T> {
  let origin: URL;
  try {
    origin = new URL(target.controllerUrl);
  } catch {
    throw new UnifiError(`${target.controllerUrl} is not a URL`, 'malformed');
  }

  const timeoutMs = target.timeoutMs ?? 15_000;
  const agent = agentFor(target, timeoutMs);

  return new Promise<T>((resolve, reject) => {
    const req = httpsRequest(
      {
        protocol: 'https:',
        hostname: origin.hostname,
        port: origin.port || 443,
        path: `${INTEGRATION_PREFIX}${path}`,
        method: 'GET',
        agent,
        headers: {
          'X-API-KEY': target.apiKey,
          accept: 'application/json',
          'user-agent': 'havron-helm/1 (+network-inventory)',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 0;

          if (status === 401 || status === 403) {
            reject(
              new UnifiError(
                `the controller rejected the API key (${status})`,
                'unauthorized',
                'Check the key in the console under Settings → Control Plane → ' +
                  'Integrations → API Keys. A key from the Site Manager does not ' +
                  'authenticate a local controller.',
                status,
              ),
            );
            return;
          }

          if (status === 404) {
            // The single most likely cause, and it is a version problem rather
            // than a typo: the whole prefix is absent below the floor.
            reject(
              new UnifiError(
                `the controller has no Integration API at ${INTEGRATION_PREFIX}`,
                'version_too_old',
                'The Integration API needs UniFi Network 9.x or later on ' +
                  'UniFi OS 9.3.43 or later. Older controllers only expose the ' +
                  'classic API, which an API key cannot authenticate.',
                status,
              ),
            );
            return;
          }

          if (status < 200 || status >= 300) {
            reject(
              new UnifiError(
                `the controller answered ${status}${body ? `: ${body.slice(0, 200)}` : ''}`,
                'http_error',
                undefined,
                status,
              ),
            );
            return;
          }

          try {
            resolve(JSON.parse(body) as T);
          } catch {
            reject(
              new UnifiError(
                `the controller returned something that is not JSON`,
                'malformed',
                'Something other than the controller may be answering on that ' +
                  'address — a reverse proxy or a captive portal, typically.',
              ),
            );
          }
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(
        new UnifiError(
          `no response within ${timeoutMs / 1000}s`,
          'unreachable',
          'Check that this server can reach the controller. On-premises ' +
            'deployments often have egress rules that do not include it.',
        ),
      );
    });

    req.on('error', (error) => {
      if (error instanceof UnifiError) {
        reject(error);
        return;
      }
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (/^(DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_)/.test(code)) {
        reject(
          new UnifiError(
            `the controller's certificate is not trusted by this server (${code})`,
            'tls_untrusted',
            'A local UniFi console ships a self-signed certificate. Run the ' +
              'connection test and accept the fingerprint to pin it for this ' +
              'mapping, or install a certificate that chains to a CA this ' +
              'server trusts.',
          ),
        );
        return;
      }
      reject(new UnifiError(`could not reach the controller: ${error.message}`, 'unreachable'));
    });

    // An absolute bound as well. `timeout` above is an idle timer, and a
    // controller (or something in front of it) that drips a byte every few
    // seconds never trips it.
    const deadline = setTimeout(() => {
      req.destroy(new UnifiError(`no complete response within ${(timeoutMs * 2) / 1000}s`, 'unreachable'));
    }, timeoutMs * 2);
    req.on('close', () => clearTimeout(deadline));

    req.end();
  });
}

/**
 * Walk every page of a list endpoint.
 *
 * The controller caps a page at 200 and reports totalCount, so the loop ends on
 * the count rather than on an empty page — a controller that returns fewer rows
 * than it promised should not spin forever. MAX_PAGES is the backstop for one
 * that misreports totalCount entirely.
 */
async function getAll<T>(target: UnifiTarget, path: string): Promise<T[]> {
  const out: T[] = [];
  let offset = 0;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const sep = path.includes('?') ? '&' : '?';
    const body = await get<PaginatedResponse<T>>(
      target,
      `${path}${sep}offset=${offset}&limit=${MAX_PAGE}`,
    );

    if (!Array.isArray(body?.data)) {
      throw new UnifiError(`${path} did not return a data array`, 'malformed');
    }

    out.push(...body.data);

    const total = Number(body.totalCount ?? out.length);
    offset += body.data.length;
    if (body.data.length === 0 || out.length >= total) break;
  }

  return out;
}

/**
 * A site as the controller reports it.
 *
 * Only `id` and `name` are relied on. Everything else the controller sends is
 * ignored rather than typed, because a field this integration does not use is
 * one more thing to break when Ubiquiti renames it.
 */
export interface UnifiSite {
  id: string;
  name?: string;
}

/**
 * A device or client, read tolerantly.
 *
 * The Integration API uses camelCase where the classic API used snake_case, and
 * field names have moved between versions. Every accessor below tries the
 * shapes seen in the wild and tolerates absence, because a missing `uptime`
 * should cost one null column rather than the whole poll.
 */
export type UnifiRecord = Record<string, unknown>;

export async function listSites(target: UnifiTarget): Promise<UnifiSite[]> {
  return getAll<UnifiSite>(target, '/sites');
}

export async function listDevices(target: UnifiTarget, siteId: string): Promise<UnifiRecord[]> {
  return getAll<UnifiRecord>(target, `/sites/${encodeURIComponent(siteId)}/devices`);
}

export async function listClients(target: UnifiTarget, siteId: string): Promise<UnifiRecord[]> {
  return getAll<UnifiRecord>(target, `/sites/${encodeURIComponent(siteId)}/clients`);
}

/**
 * What a controller's certificate is, without trusting it.
 *
 * Used by the connection test so an administrator can be SHOWN a fingerprint
 * and decide whether to pin it. Deliberately separate from the request path:
 * this connects, reads the certificate and hangs up without sending anything,
 * so no credential is exposed to a certificate nobody has accepted yet.
 */
export async function inspectCertificate(
  controllerUrl: string,
  timeoutMs = 10_000,
): Promise<CertificateInfo> {
  try {
    return await inspectServerCertificate(controllerUrl, timeoutMs);
  } catch (error) {
    if (!(error instanceof PinnedHttpsError)) throw error;
    throw error.kind === 'tls_untrusted'
      ? new UnifiError('the controller presented no certificate', 'tls_untrusted')
      : new UnifiError(error.message, 'unreachable', 'Check that this server can reach the controller on that port.');
  }
}

/**
 * Ask a controller to post events to Helm.
 *
 * THIS IS EXPECTED TO FAIL ON A LOT OF CONSOLES, and the return type says so
 * rather than throwing.
 *
 * Webhook registration is not part of the Integration API surface documented
 * for Network 9.x. Some builds expose it, some do not, and there is no version
 * number that reliably predicts which — so Helm tries the call and believes the
 * answer. A 404, 405 or 501 means "this console does not do this", which is
 * reported as `supported: false` and recorded against the mapping as
 * `unsupported`: not an error, nothing for an operator to fix, and polling is
 * completely unaffected.
 *
 * A genuine fault — unreachable, a rejected key, a pinned certificate that no
 * longer matches — still throws UnifiError, because those are worth fixing and
 * are the same faults the poll would hit.
 */
export interface WebhookRegistration {
  /** False when the controller does not implement registration at all. */
  readonly supported: boolean;
  /** What to tell the operator. Never null when supported is false. */
  readonly message: string | null;
}

export interface WebhookRegistrationTarget extends UnifiTarget {
  readonly siteId: string;
  readonly callbackUrl: string;
}

export async function registerWebhook(
  target: WebhookRegistrationTarget,
): Promise<WebhookRegistration> {
  let origin: URL;
  try {
    origin = new URL(target.controllerUrl);
  } catch {
    throw new UnifiError(`${target.controllerUrl} is not a URL`, 'malformed');
  }

  const payload = JSON.stringify({
    url: target.callbackUrl,
    events: ['device.connected', 'device.disconnected', 'client.connected', 'client.disconnected', 'ids.alert'],
  });

  const timeoutMs = target.timeoutMs ?? 15_000;
  const agent = agentFor(target, timeoutMs);

  return new Promise<WebhookRegistration>((resolve, reject) => {
    const req = httpsRequest(
      {
        protocol: 'https:',
        hostname: origin.hostname,
        port: origin.port || 443,
        path: `${INTEGRATION_PREFIX}/sites/${encodeURIComponent(target.siteId)}/webhooks`,
        method: 'POST',
        agent,
        headers: {
          'X-API-KEY': target.apiKey,
          accept: 'application/json',
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          'user-agent': 'havron-helm/1 (+network-inventory)',
        },
        timeout: timeoutMs,
      } satisfies RequestOptions,
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const status = res.statusCode ?? 0;

          // The expected answer on a console without the feature.
          if (status === 404 || status === 405 || status === 501) {
            resolve({
              supported: false,
              message:
                'This controller does not offer webhook registration over the Integration API. ' +
                'Polling continues normally. If the console has a webhook or alert-forwarding ' +
                'setting, point it at the callback URL by hand and Helm will accept the events.',
            });
            return;
          }

          if (status === 401 || status === 403) {
            reject(
              new UnifiError(
                `the controller rejected the API key (${status})`,
                'unauthorized',
                'Check the key in the console under Settings → Control Plane → Integrations → API Keys.',
                status,
              ),
            );
            return;
          }

          if (status >= 200 && status < 300) {
            resolve({ supported: true, message: null });
            return;
          }

          // Anything else is reported rather than guessed at. Treated as
          // unsupported so the mapping is not left claiming to be listening.
          resolve({
            supported: false,
            message:
              `The controller answered ${status} to the registration request. ` +
              'Polling is unaffected; add the endpoint in the console by hand if it offers one.',
          });
        });
      },
    );

    req.on('error', (error: NodeJS.ErrnoException) => {
      // A refused pin or a stalled handshake, already in this integration's
      // words and with its own kind (tls_pin_mismatch stays tls_pin_mismatch).
      if (error instanceof UnifiError) {
        reject(error);
        return;
      }
      reject(
        new UnifiError(
          `could not reach ${origin.host}: ${error.message}`,
          error.code === 'CERT_HAS_EXPIRED' || error.message.includes('certificate')
            ? 'tls_untrusted'
            : 'unreachable',
          undefined,
        ),
      );
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new UnifiError(`${origin.host} did not answer within ${timeoutMs}ms`, 'unreachable'));
    });

    req.end(payload);
  });
}
