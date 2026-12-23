/**
 * A stub NetBox over real TLS with a self-signed certificate. It pages, orders
 * and refuses the way NetBox does: 403 with a `detail` both for a bad token and
 * for a missing permission, and a `next` link that names the wrong host, as one
 * behind a misconfigured proxy does.
 */
import { createServer, type Server } from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { X509Certificate } from 'node:crypto';
import type { AddressInfo } from 'node:net';

type Row = { id: number } & Record<string, unknown>;

export class FakeNetBox {
  version = '4.7.8';
  /** NetBox's MAX_PAGE_SIZE. */
  maxPageSize = 1000;
  /** '/api/ipam/prefixes/' -> rows. */
  readonly lists = new Map<string, Row[]>();
  /** Paths the token has no permission for. */
  readonly refuse = new Set<string>();
  /** Called after each list request, to change things mid-read. */
  onList: ((path: string) => void) | null = null;
  readonly requests: { method: string; url: string }[] = [];
  readonly authorizations: string[] = [];

  private constructor(
    private readonly server: Server,
    private readonly dir: string,
    readonly url: string,
    readonly sha256: string,
    private readonly authorization: string,
  ) {}

  static async start(authorization: string): Promise<FakeNetBox> {
    const dir = mkdtempSync(join(tmpdir(), 'helm-netbox-'));
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
      '-days', '1', '-subj', '/CN=netbox.test',
      '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    ], { stdio: 'ignore' });
    const certPem = readFileSync(join(dir, 'cert.pem'));
    const sha256 = new X509Certificate(certPem).fingerprint256.replace(/:/g, '').toLowerCase();

    let self: FakeNetBox | null = null;
    const server = createServer({ cert: certPem, key: readFileSync(join(dir, 'key.pem')) }, (req, res) => {
      const fake = self!;
      fake.requests.push({ method: req.method ?? '', url: req.url ?? '' });
      const auth = req.headers.authorization;
      if (typeof auth === 'string') fake.authorizations.push(auth);
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const url = new URL(req.url ?? '/', 'https://x');
      if (auth !== fake.authorization) return send(403, { detail: 'Invalid v2 token' });
      if (url.pathname === '/api/status/') return send(200, { 'netbox-version': fake.version });
      if (fake.refuse.has(url.pathname)) return send(403, { detail: 'You do not have permission to perform this action.' });
      const rows = fake.lists.get(url.pathname);
      if (!rows) return send(404, { detail: 'Not found.' });

      const limit = Math.min(Number(url.searchParams.get('limit') ?? 50), fake.maxPageSize);
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const fields = url.searchParams.get('fields')?.split(',');
      const results = [...rows].sort((a, b) => a.id - b.id).slice(offset, offset + limit)
        .map((r) => (fields ? Object.fromEntries(fields.filter((f) => f in r).map((f) => [f, r[f]])) : r));
      send(200, {
        count: rows.length,
        next: offset + limit < rows.length ? `http://wrong.internal${url.pathname}?limit=${limit}&offset=${offset + limit}` : null,
        previous: null,
        results,
      });
      fake.onList?.(url.pathname);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    self = new FakeNetBox(server, dir, `https://127.0.0.1:${port}`, sha256, authorization);
    self.reset();
    return self;
  }

  reset(): void {
    this.version = '4.7.8';
    this.maxPageSize = 1000;
    this.onList = null;
    this.refuse.clear();
    this.requests.length = 0;
    this.authorizations.length = 0;
    for (const path of ['/api/tenancy/tenants/', '/api/dcim/sites/', '/api/dcim/locations/',
      '/api/ipam/vlan-groups/', '/api/ipam/prefixes/', '/api/ipam/vlans/',
      '/api/ipam/ip-addresses/', '/api/ipam/ip-ranges/', '/api/circuits/circuits/', '/api/circuits/providers/']) this.lists.set(path, []);
  }

  stop(): void {
    this.server.closeAllConnections?.();
    this.server.close();
    rmSync(this.dir, { recursive: true, force: true });
  }
}
