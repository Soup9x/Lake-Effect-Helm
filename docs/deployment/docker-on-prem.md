# On-Premises Docker Installation Guide

Installing Helm on a single on-premises host with Docker Compose.

**[Quick Start](#quick-start-5-minute-deployment) runs the whole install for
you.** Everything after it is the reference manual: the same five steps done by
hand, plus TLS, backup and restore, verification and troubleshooting. Use the
Quick Start to get running; come back to the manual when you need to know why
something is the way it is, or when something breaks.

> **Which guide is which.** These two sit side by side in this directory and
> do different jobs. This one owns *installation*: getting from a bare host to
> a running stack. [`on-premises.md`](on-premises.md) owns *operation*:
> master-key rotation, Vault for new installs, storage separation,
> upgrades. Where they overlap, this is the more detailed Docker walkthrough
> and that is the runbook. Neither replaces the other.

---

> **Why `lake-effect-helm`?** Helm was first built for Lake Effect Technology,
> now Havron Technology. The install folder (`/opt/lake-effect-helm`) and the
> Docker Compose project name, and so every volume and container name below,
> keep the old name on purpose. Docker cannot rename a volume, so changing the
> project name would start Helm on new, empty volumes beside the old data, and
> backup scripts, cron jobs and the updater all point at these names. They are
> internal names only; nothing a person sees in Helm uses them.

## Quick Start (5-minute deployment)

```bash
git clone <your-fork> /opt/lake-effect-helm
cd /opt/lake-effect-helm
sudo ./deploy/setup.sh
```

That is the whole install. Five minutes of your attention, plus a few minutes
of image build you can walk away from.

### What it asks you

Four questions, each validated as you answer and re-asked if it does not fit:

| | Example | Why it matters |
| --- | --- | --- |
| Public hostname | `helm.internal.example.com` | Must match the certificate and the browser's address bar. §3 |
| MSP name | `Northwind Managed Services` | Your own company — the root tenant |
| URL slug | `northwind` | Offered for you, derived from the name |
| Administrator email and name | `admin@northwind.example.com` | The first account. Must match what Entra asserts, if you later add SSO |

### What it does

| Phase | Equivalent manual section |
| --- | --- |
| 1. Preflight — Docker and Compose versions, root, disk, port conflicts | §1 |
| 2. Secrets — generates the master key ring and every password, then **verifies** the key is mode `0400` and owned by uid 10001 | §2 |
| 3. Configure — this host's LAN address, an optional hostname, ports and edge, into `.env` | §3 |
| 4. Start — builds the images, then `docker compose up -d --wait` until every healthcheck passes | §4 |
| 5. Bootstrap — creates the tenant, the administrator and their local password, and mints the first data key through the KEK provider | §5 |

It finishes by exporting Caddy's root certificate to `./helm-root.crt` and
printing what is left to do.

### What it deliberately will not do

* **Overwrite an existing master key.** That is unrecoverable — every credential
  in the database becomes ciphertext nobody can read. A second run detects an
  existing install, skips ahead, and picks up where the first stopped.
* **Destroy a volume, drop a database, or force anything.** Every destructive
  operation stays something you type yourself.
* **Configure TLS trust or SSO.** Those need decisions a script cannot make —
  §6 and §5.2.

It is safe to re-run. If it stops halfway, fix what it complained about and run
it again.

### Unattended

Supply any answer as a flag to skip its prompt. With all of them and `--yes`,
it runs start to finish with no input — suitable for a provisioning tool:

```bash
sudo ./deploy/setup.sh --yes \
  --host        helm.internal.example.com \
  --tenant      "Northwind Managed Services" \
  --slug        northwind \
  --admin-email admin@northwind.example.com \
  --admin-name  "Dana Whitfield"
```

With `--yes`, anything optional that is not supplied takes its default: the
detected LAN address, no hostname (`--host none`), ports 443 and 80, nothing in
front (`--edge direct`), published to the LAN. Updates from Administration →
Updates stay off on an unattended first install, because they need a service
that runs as root; run the script once without `--yes` to turn them on. A later
`--yes` run keeps whatever `.env` already says. Helm by IP alone, then behind a
Cloudflare Tunnel whose connector runs on the same host:

```bash
sudo ./deploy/setup.sh --yes --host none ...
sudo ./deploy/setup.sh --yes --host helm.example.com --edge cloudflare ...
```

`sudo ./deploy/setup.sh --help` lists every option.

### Two things left when it finishes

1. **Trust the certificate.** `./helm-root.crt` has been exported for you;
   install it as a trusted root on each technician's machine, or browsers warn
   on every visit. Per-OS commands: **§6.1**.
2. **Open it by its IP**, `https://<LAN address>/sign-in`. A hostname is
   optional; if you gave one, make it resolve with an internal DNS A record or
   a `hosts` entry. **§6.1**.

Then open `https://<address>/sign-in` and use the password the bootstrap
printed. Helm will make you change it.

### If something fails

The script stops at the first problem and says which one. **§9** maps the
common symptoms to causes. The reference manual below is the same five steps
done by hand, so you can pick up from wherever it stopped.

---

# Reference manual

The rest of this document is the long form: each step done manually, and the
operational material the Quick Start does not cover.

**Contents**

1. [Prerequisites](#1-prerequisites)
2. [Generate keys and passwords](#2-generate-keys-and-passwords)
3. [Configure `.env`](#3-configure-env)
4. [Start the stack](#4-start-the-stack)
5. [Bootstrap the first tenant and administrator](#5-bootstrap-the-first-tenant-and-administrator)
6. [TLS for an internal hostname or IP](#6-tls-for-an-internal-hostname-or-ip)
7. [Backup and restore](#7-backup-and-restore)
8. [Post-install verification](#8-post-install-verification)
9. [Troubleshooting](#9-troubleshooting)
10. [Reference](#10-reference)

---

## 1. Prerequisites

### 1.1 Software

| | Minimum | Why |
| --- | --- | --- |
| Docker Engine | 24.0 | BuildKit is the default builder |
| Docker Compose | **v2.20+** | `depends_on.condition: service_completed_successfully`, used to gate the app on migrations |
| `openssl` on the host | any | `deploy/init-secrets.sh` generates keys with it |
| Disk | 20 GB free | Images ≈ 2 GB; the rest is database, exports and backups |
| RAM | 4 GB | Postgres is configured for `shared_buffers=256MB`; Argon2id sign-in costs 64 MiB per concurrent attempt |

```bash
docker --version           # Docker version 24.x or newer
docker compose version     # Docker Compose version v2.20.x or newer
```

If `docker compose version` reports **v1.x** or the command is `docker-compose`
(with a hyphen), stop and upgrade. Compose v1 does not understand the
`depends_on` conditions this stack relies on, so at best it refuses the file and
at worst it starts the web tier before the migrations have finished — which
fails in a way that looks like a database problem.

### 1.2 The uid that matters

The runtime image runs as **uid 10001**, and that is not an implementation
detail you can ignore. Helm refuses to start from a master key file that any
other user on the host can read, so the key file must be owned by 10001 and
mode `0400`. `deploy/init-secrets.sh` does this for you — but it means the
script has to run as root, and it means two Docker configurations will fight
you:

> **Rootless Docker and `userns-remap` will break the key file.** Both remap
> container uids to a different range on the host, so the file you chowned to
> 10001 is not the 10001 the container sees, and Helm exits with a permission
> error on start-up. If you must run rootless, chown the key to the *host* uid
> that your remapping assigns to container uid 10001
> (`cat /etc/subuid` will tell you the base) rather than to 10001 literally.
> Standard rootful Docker needs none of this.

### 1.3 Volume mounts and permissions

Six named volumes and four bind mounts. The distinction is not cosmetic — it
decides what your backup tool sees.

**Named volumes** (Docker-managed, under `/var/lib/docker/volumes/`):

| Volume | Mounted into | Holds | Backup? |
| --- | --- | --- | --- |
| `lake-effect-helm_postgres-data` | postgres | The entire database | **Yes** — §7.2 |
| `lake-effect-helm_helm-passphrases` | worker *only* | Passphrases for encrypted export bundles | **Yes, separately** — §7.4 |
| `lake-effect-helm_helm-exports` | web, worker | Rendered export bundles | Optional; regenerable |
| `lake-effect-helm_helm-anchors` | web, worker | Witnessed audit chain heads | Yes, if you rely on anchoring |
| `lake-effect-helm_caddy-data` | caddy | Caddy's internal CA and issued certs | Yes — losing it reissues the CA, and every trusted root you distributed stops matching |
| `lake-effect-helm_caddy-config` | caddy | Caddy's autosaved config | No |

**Bind mounts** (files on your host, visible to your normal backup tooling):

| Host path | Mounted at | Mode | Notes |
| --- | --- | --- | --- |
| `deploy/secrets/master.key` | `/run/helm/master.key` | `0400`, uid 10001, read-only | The one file that makes the database readable |
| `deploy/postgres/10-roles.sh` | `/docker-entrypoint-initdb.d/` | read-only | Runs once, on first init |
| `deploy/Caddyfile`, `deploy/tls/` | `/etc/caddy/`, `/etc/helm/tls/` | read-only | Proxy config and your own certificate, if any |

Two rules that the whole design rests on:

* **The master key is a bind mount, not a Docker/Compose `secret:`.** Outside
  Swarm, Compose ignores the `uid`/`gid`/`mode` fields on a secret and the
  container simply sees the host file's permissions — so writing `mode: 0400`
  there would look like a control and be none. Helm enforces the mode itself at
  start-up instead, and the host file has to be right.
* **`helm-exports` and `helm-passphrases` must never land in the same backup
  archive.** An encrypted bundle and its passphrase travelling together is the
  same as an unencrypted bundle. If your backup tool sweeps every named volume
  into one tarball, exclude one of the two. See §7.4.

`deploy/secrets/` is in `.dockerignore`, so the master key never enters an
image layer even though `deploy/` is inside the build context.

### 1.4 Network and firewall

Only Caddy publishes ports. Postgres, the web tier and the worker are
reachable *only* on the internal Compose network.

| Port | Service | Purpose |
| --- | --- | --- |
| 80/tcp | caddy | Redirect to HTTPS only |
| 443/tcp | caddy | The application |

`setup.sh` asks for both ports and writes `HELM_HTTP_PORT` / `HELM_HTTPS_PORT`
to `.env`; change them there later and `docker compose up -d`. A non-standard
HTTPS port becomes part of the address (`https://helm.example.com:8443`) and of
every link Helm sends, which the script handles. `HELM_BIND_ADDRESS` chooses
the host address the ports are published on: `0.0.0.0` reaches the LAN,
`127.0.0.1` only this host — the choice behind a Cloudflare Tunnel whose
connector runs here (§3.1).

Outbound access is needed only for: pulling images (first run), your RMM/PSA
integrations, Microsoft Entra ID if you use SSO, and Let's Encrypt if you
choose public ACME. An air-gapped install works with `tls internal` and local
accounts.

---

## 2. Generate keys and passwords

*`deploy/setup.sh` does this, and verifies the result. Read on to do it by hand.*

```bash
git clone <your-fork> /opt/lake-effect-helm
cd /opt/lake-effect-helm
sudo ./deploy/init-secrets.sh
```

This writes exactly three things and refuses to overwrite any of them:

* **`deploy/secrets/master.key`** — a versioned JSON key ring, mode `0400`,
  owned by uid 10001:

  ```json
  {
    "current": "v1",
    "keys": { "v1": "<32 random bytes, base64>" }
  }
  ```

  Versioned from the start because rotating a bare key later means editing the
  file by hand. Adding `"v2"` and moving `"current"` is how §8 of the
  operations runbook rotates it.

* **`.env`** — every password and application secret, mode `0600`.

* **`deploy/secrets/backup.pass`** — the passphrase that seals every built-in
  backup set (§7.1a), mode `0400`, owned by uid 10001.

Confirm the permissions before going further; nothing downstream will:

```bash
stat -c '%a %u:%g %n' deploy/secrets/master.key
# 400 10001:10001 deploy/secrets/master.key
```

> **Back all three up off this host now, encrypted.** Without `master.key`
> the database is a pile of ciphertext and there is no recovery path — that is
> the design, not a gap in it. Without `backup.pass` every built-in backup set
> is noise. Without `.env` you will be rebuilding database roles by hand. §7
> covers doing this properly; do it crudely right now regardless.

---

## 3. Configure `.env`

*`deploy/setup.sh` asks for everything in this section and writes it; the rest
of `.env` is yours. Re-running the script re-asks, with the current values as
defaults, so re-addressing an install or moving it behind a tunnel later is the
same command.*

**Helm answers on any address that reaches it.** The host's IP on the LAN, a
name in your DNS, the public name of a tunnel or reverse proxy: Caddy serves
the application on all of them, and sign-in follows whichever address the
browser used. Nothing in Helm has to be configured for a new name, so
publishing it to the web is a matter of pointing your tunnel or proxy at the
host's HTTPS port (§3.1). The variables decide only certificates and links:

```ini
# The host's IP. Typing https://<it> reaches Helm; setup.sh detects it.
HELM_LAN_ADDRESS=192.168.3.14
# Optional hostname. Gets a certificate of its own.
HELM_PUBLIC_HOST=helm.internal.example.com
# Every address Caddy issues a certificate for. It answers all others too,
# with the LAN address's certificate.
HELM_SITE_ADDRESSES=192.168.3.14, helm.internal.example.com
# The address in links Helm EMAILS — password resets, reminders. The hostname
# when there is one, else the LAN address.
HELM_PUBLIC_URL=https://helm.internal.example.com
```

`HELM_PUBLIC_URL` is the one address Helm cannot take from a request: an email
has no browser to ask. It is configuration rather than the request's Host
header on purpose — a reset link built from that header would let anyone who
can request a reset point the emailed link at a domain of their choosing.
Behind a tunnel, set the hostname to the tunnel's public name so those links
work away from the office. `AUTH_URL` is deliberately not set: it would pin
every sign-in to one address and bounce the others. With a non-standard HTTPS
port every address carries it: `https://192.168.3.14:8443`.

### 3.1 What sits in front of Helm

Helm needs to know where the visitor's address comes from: the per-IP
sign-in lockout, the audit log and API token allow-lists all read it.
`setup.sh` asks once and writes the variables that follow from the answer.
None of this is needed for Helm to *answer* through a tunnel or proxy — it
answers on any name — only for it to see who is on the other end.

| Edge | When | What it writes |
| --- | --- | --- |
| `direct` | People reach this host on the LAN or over a VPN | `HELM_TRUSTED_PROXY_HOPS=1`, header blank, published on `0.0.0.0` |
| `cloudflare` | A Cloudflare Tunnel publishes Helm | `HELM_CLIENT_IP_HEADER=cf-connecting-ip`; published on `127.0.0.1` when the connector runs on this host |
| `proxy` | Another reverse proxy or load balancer appends `X-Forwarded-For` | `HELM_TRUSTED_PROXY_HOPS=2`, header blank, published on `0.0.0.0` |

To publish Helm, point the tunnel or proxy at `https://<LAN address>:443` (or
`https://localhost:443` from the same host) and have it accept Caddy's
certificate — Cloudflare's **No TLS Verify**, or trust `helm-root.crt`. The
public name can be anything; Helm needs no change for it. The script prints
Cloudflare's settings when it finishes.

### 3.2 The certificate a browser sees

Caddy issues a certificate from its internal CA for every address in
`HELM_SITE_ADDRESSES`. A browser that connects to an IP sends no server name
in the TLS handshake, and one arriving through a name nobody listed sends a
name Caddy has no certificate for; both get the LAN address's certificate
(`default_sni` / `fallback_sni` in the Caddyfile). On a machine that trusts
`helm-root.crt`, `https://<LAN address>` shows no warning at all. A name
reached only through a tunnel never shows Caddy's certificate to a browser —
the tunnel terminates TLS itself — so it needs no entry here. Change the LAN
address with `sudo ./deploy/setup.sh --lan-address <ip>`.

Everything else has a working default. The settings you are most likely to
touch:

| Variable | Default | Change it when |
| --- | --- | --- |
| `HELM_TLS_DIRECTIVE` | `tls internal` | You have your own certificate — §6 |
| `HELM_HTTPS_PORT` | `443` | 443 is already in use on the host (setup.sh asks) |
| `HELM_EDGE`, `HELM_BIND_ADDRESS` | `direct`, `0.0.0.0` | A tunnel or proxy sits in front — §3.1 (setup.sh asks) |
| `HELM_LAN_ADDRESS` | detected | The host's IP changes — §3.2 (setup.sh asks) |
| `HELM_KEK_PROVIDER` | `local-keyfile` | You want the key off this host — see the Vault section of the operations runbook |
| `AUTH_MICROSOFT_ENTRA_ID_*` | empty | You are wiring Entra SSO |
| `NODE_EXTRA_CA_CERTS` | empty | Your identity provider (or any https service Helm calls) uses a private CA — §6.1 |
| `HELM_RESET_DELIVERY_URL` | empty | You want self-service password reset by email |

**Outbound notifications have no environment variables either.** Discord,
Teams, Slack and generic webhook destinations are configured under
**Settings → Notifications**, with the webhook URL enveloped under this
deployment's master key. Note that the `worker` service is what delivers them —
it is the only role that can read a destination URL — so a deployment running
`web` without `worker` gets no notifications at all.

**A generic OpenID Connect provider has no environment variables.** Authentik,
Keycloak, Okta, Zitadel and anything else that publishes a discovery document
are configured in the application, under **Settings → OpenID Connect**, and
stored in the database — the client secret enveloped under this deployment's
master key and readable only by the sign-in role. The only environmental part
is the trust store below.

Leave `HELM_TRUSTED_PROXY_HOPS=1` alone unless you put another proxy in front
of Caddy. It is how Helm finds the real client address for rate limiting and
API-token IP allowlisting, counted from the *right* of `X-Forwarded-For`.

### Behind a Cloudflare Tunnel, or any proxy in front of Caddy

*`setup.sh --edge cloudflare` (or `proxy`) writes every variable in this
section and prints the tunnel's settings; §3.1 says what it chooses. What
follows is why.*

The client address has to survive two proxies, and by default it does not:
Caddy discards an incoming `X-Forwarded-For` from a source it does not trust
and writes the connector's address instead, so every request Helm sees comes
from the tunnel. The per-IP sign-in lockout then counts everyone together — a
few wrong passwords from anyone lock everyone out — and the audit log's `ip`
column records the tunnel. The bundled Caddyfile trusts private-range sources
for exactly this reason. Then pick one of two settings in `.env`:

```ini
# Either: count the extra hop (Cloudflare appends the client, Caddy appends
# the connector).
HELM_TRUSTED_PROXY_HOPS=2

# Or: read Cloudflare's own header, which it sets on every request.
HELM_CLIENT_IP_HEADER=cf-connecting-ip
```

The header is the more robust choice behind Cloudflare, because it does not
depend on the hop count being right. It is safe only while nothing can reach
Caddy except through the tunnel — a request that arrives another way could
name any address it likes — so do not publish Caddy's ports to the internet
alongside it.

Point the tunnel at Caddy's **https** port (http only redirects) and tell it
to trust Caddy's root certificate, which `setup.sh` writes to `helm-root.crt`,
or to skip verification. The public hostname can be anything: Helm answers on
it without being told.

```yaml
ingress:
  - hostname: helm.example.com
    service: https://localhost:443
    originRequest:
      caPool: /opt/lake-effect-helm/helm-root.crt    # or noTLSVerify: true
  - service: http_status:404
```

In the Cloudflare dashboard the same two things are the Service URL and
**TLS → No TLS Verify / CA Pool** on the public hostname. When the connector runs on the Helm host, `setup.sh` publishes
Caddy's ports on `127.0.0.1` so the tunnel is the only way in, which is what
makes the header trustworthy; `--bind 0.0.0.0` opens the LAN as well, at the
cost that a LAN machine can forge the header.

Confirm after a sign-in, as the superuser:

```sql
SELECT ip, outcome, occurred_at FROM auth_attempt ORDER BY occurred_at DESC LIMIT 3;
```

The address should be the client's, not a `172.x` or `127.0.0.1` one. A vault
on a public hostname also deserves an identity check in front of the sign-in
page; Cloudflare Access on the tunnel's hostname is the usual way.

### Trusting a private certificate authority

On-premises identity providers usually present a certificate from an internal
CA. Helm fetches the OIDC discovery document over https and **verifies it**, so
without the CA in the trust store that fetch fails — the connection test on the
settings page reports a TLS verification error and names this as the remedy.

Mount the CA bundle into the `web` container and point `NODE_EXTRA_CA_CERTS` at
it:

```yaml
    volumes:
      - ./deploy/tls/internal-ca.crt:/etc/ssl/certs/internal-ca.crt:ro
    environment:
      NODE_EXTRA_CA_CERTS: /etc/ssl/certs/internal-ca.crt
```

Node reads it at start-up, so the container has to be recreated rather than
reloaded.

**Do not work around a verification failure by disabling verification.** The
client secret is presented to the token endpoint that this certificate
authenticates; an unverified connection there is the one place in the sign-in
flow where it would matter most.

---

## 4. Start the stack

*`deploy/setup.sh` does this and waits for health. §4.2 is worth reading either way — it explains what each healthcheck proves.*

```bash
docker compose up -d --build
```

The first run builds two images and takes a few minutes. What happens, in
order — Compose enforces this with `depends_on`, so you do not have to:

```
postgres  ──(healthy)──▶  migrate  ──(exited 0)──▶  web  ──(healthy)──▶  caddy
                                               └──▶  worker
```

1. **postgres** initialises the data directory, runs `deploy/postgres/10-roles.sh`
   to create the five runtime roles *with* passwords, and starts.
2. **migrate** waits for postgres to be healthy, applies every file in
   `db/sql/` under an advisory lock, and exits 0. It records a SHA-256 of each
   applied file, so an edited migration is refused rather than silently
   diverging.
3. **web** and **worker** wait for migrate to have *completed successfully*,
   not merely started.
4. **caddy** waits for web to be **healthy**, so the first person to load the
   page does not get a 502 and conclude the install failed.

### 4.1 Watching it come up

```bash
docker compose ps
```

```
NAME                        STATUS
lake-effect-helm-postgres-1 Up 2 minutes (healthy)
lake-effect-helm-migrate-1  Exited (0) 2 minutes ago
lake-effect-helm-web-1      Up 1 minute (healthy)
lake-effect-helm-worker-1   Up 1 minute (healthy)
lake-effect-helm-caddy-1    Up 1 minute (healthy)
```

`migrate` showing **Exited (0)** is success, not a failure. It is a one-shot
job.

To block until everything is healthy rather than polling by eye:

```bash
docker compose up -d --wait --wait-timeout 300
```

### 4.2 The healthchecks, and what each one actually proves

Helm defines a custom check per service rather than taking the defaults,
because the default for most images is nothing at all. Each one is scoped to a
question with a useful answer:

| Service | Check | Proves | Does **not** prove |
| --- | --- | --- | --- |
| `postgres` | `pg_isready -U postgres -d helm` | The server accepts connections | That migrations ran |
| `web` | `GET /api/health`, requires `"status":"ok"` | HTTP is serving **and** the app pool reaches the database | That TLS works, or that Entra is configured |
| `worker` | `SELECT 1` as `helm_worker` | The database is reachable and the worker's own role still authenticates | That jobs are making progress |
| `caddy` | `wget https://127.0.0.1/api/health` with a `Host:` header | TLS terminates **and** Caddy can reach the web tier — the whole browser path | That clients trust the certificate |

Three details worth knowing, because each one was a bug before it was a
feature:

* **`web` checks the flag, not the status code.** `/api/health` deliberately
  answers `200` with `{"status":"degraded"}` when the database is unreachable,
  so that a load balancer can tell "this process is wedged" from "this process
  is fine, its dependency is not". A check that stopped at the status code
  would report the web tier healthy while it could not render a single page.

* **`worker` does not check that its process is alive.** The worker is PID 1 in
  its container, so if it dies the container dies and Docker restarts it — the
  container lifecycle already answers that question. The useful question is
  whether it can still reach the database, so that is what the check asks.

* **`caddy` skips certificate verification, on purpose.** With `tls internal`
  the certificate comes from Caddy's own CA, which nothing inside the container
  trusts. The check is asking "does the request path work", not "is this
  certificate trusted" — the second question is answered from a technician's
  browser (§8), not from inside the container.

### 4.3 An important limitation of Compose healthchecks

`restart: unless-stopped` restarts a container that **exits**. It does not
restart one that is merely **unhealthy**. A container can sit in
`Up (unhealthy)` indefinitely.

That is usually what you want here — a web tier that is up but cannot reach the
database should stay up and keep serving its health endpoint so you can see
*why*, rather than crash-looping and telling you nothing. But it means
**something has to be watching**. Point your monitoring at:

```bash
docker compose ps --format '{{.Service}} {{.Health}}'
```

or, for one service, a plain exit code you can alert on:

```bash
test "$(docker inspect --format '{{.State.Health.Status}}' lake-effect-helm-web-1)" = healthy
```

If you want automatic restarts on unhealthy, that is an orchestrator's job —
the image runs unchanged under Kubernetes or Nomad, both of which act on
liveness probes.

---

## 5. Bootstrap the first tenant and administrator

*`deploy/setup.sh` prompts for these values and runs this for you.*

The migrations leave a schema and nothing in it. Helm is fail-closed, so an
empty database is not half-working — every policy denies, and there is nobody
to sign in as.

The `bootstrap` service sits behind a Compose **profile**, so it never runs on
`up`. Run it once, by hand:

```bash
docker compose --profile bootstrap run --rm bootstrap \
  --tenant "Northwind Managed Services" \
  --slug   northwind \
  --admin-email admin@northwind.example.com \
  --admin-name  "Dana Whitfield"
```

### 5.1 What it does

```
key custody : master key in this process environment
provider    : local-keyfile
note        : this host can read the master key. A database compromise
              alone yields nothing usable, but root on this box can
              decrypt everything offline, with no record.

tenant      : Northwind Managed Services (northwind)
              6826b366-3d83-4b1d-84ba-1d69a3f4d50c
administrator: Dana Whitfield <admin@northwind.example.com>
              f89ec3cd-2db9-485d-b444-69aaf9b166f7
data key    : generation 1, wrapped by helm-master/v1

────────────────────────────────────────────────────────────────────────
  INITIAL PASSWORD — shown once, stored nowhere.

      admin@northwind.example.com
      quarry-silver-trestle-willow-kettle-51

  Sign in with it at /sign-in and change it immediately; Helm will
  insist. It is in this terminal's scrollback, so treat it as
  compromised the moment it has been used.
────────────────────────────────────────────────────────────────────────
```

Five things happen, and the order matters:

1. **Key custody is resolved first.** A misconfigured master key stops the
   bootstrap here, with a legible message, rather than after the tenant and the
   administrator exist and only the key mint fails.
2. The **MSP root tenant** is inserted on the superuser connection. `tenant` has
   no INSERT policy for any runtime role — deliberately, because creating an MSP
   is a deployment act, not something the application should ever do.
3. The **administrator** and a `super_admin` **membership** are created.
4. A **local password** is set, flagged must-change, and printed once.
5. The tenant's **first data key is minted through the KEK provider** — not
   inserted. This is the step that makes the key ring from §2 operational: a
   `tenant_data_key` row written by hand is a wrapped key nothing can unwrap,
   and the failure surfaces much later as "we cannot decrypt anything".

### 5.2 About the printed password

Use it now. It is flagged `must_change`, so Helm sends you straight to the
change-password screen on first sign-in and the account is not useful until you
have replaced it. It is also in your terminal's scrollback and possibly in a
session recording, which is reason enough on its own.

Keeping a local password on at least one administrator **after** you configure
SSO is the point of having local accounts at all: it is what gets you in when
Entra cannot be reached, which is precisely the outage in which you most need a
client's credentials. See [`../architecture/07-local-authentication.md`](../architecture/07-local-authentication.md).

### 5.3 Running it again

It refuses, by design:

```
tenant "northwind" already exists (Northwind Managed Services).
Bootstrap runs once; add further users through the application.
```

Add further tenants and users through the application, not by re-running this.

### 5.4 The other profiles

| Profile | Command | Purpose |
| --- | --- | --- |
| `bootstrap` | `docker compose --profile bootstrap run --rm bootstrap …` | First tenant and administrator |
| `maintenance` | `docker compose --profile maintenance run --rm rotate-kek --reason "…"` | Re-wrap every key the master key protects onto its newest version |

---

## 6. TLS for an internal hostname or IP

**TLS is not optional.** In production Helm names its session cookie
`__Secure-authjs.session-token`, and browsers refuse to send a `__Secure-`
cookie over plain HTTP — with no error worth the name. Over HTTP, sign-in
appears to succeed and every subsequent page reports you as signed out. This is
intended behaviour for a credential vault, and it is why Caddy is a required
service rather than a convenience.

Three options, in the order most on-premises deployments should consider them.

### 6.1 Internal hostname + Caddy's own CA (the default)

Best for an internal network with no public DNS. `HELM_TLS_DIRECTIVE=tls internal`
makes Caddy mint a certificate from a CA it generates on first boot. No ACME,
no internet reachability, no certificate to renew.

**Step 1 — make the name resolve.** Add an A record on your internal DNS:

```
helm.internal.example.com.  IN  A  10.20.30.40
```

No internal DNS? A `hosts` entry on each technician's machine works, though it
does not scale:

```
10.20.30.40  helm.internal.example.com
```

**Step 2 — export Caddy's root certificate.**

```bash
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt ./helm-root.crt
```

**Step 3 — trust it on every machine that will use Helm.**

| OS | Command |
| --- | --- |
| Windows | `certutil -addstore -f Root helm-root.crt` (elevated), or push via Group Policy |
| macOS | `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain helm-root.crt` |
| Linux (Debian/Ubuntu) | `sudo cp helm-root.crt /usr/local/share/ca-certificates/helm-root.crt && sudo update-ca-certificates` |
| Linux (RHEL/Fedora) | `sudo cp helm-root.crt /etc/pki/ca-trust/source/anchors/ && sudo update-ca-trust` |
| Firefox | Trusts its own store — import under Settings → Privacy & Security → Certificates |

> **Back up `caddy-data`.** It holds that CA. Lose the volume and Caddy
> generates a *new* CA on next boot, at which point every root certificate you
> distributed stops matching and every browser shows a warning. §7.5.

### 6.2 Your own internal CA certificate

If you already run an internal PKI — which most MSPs do — issue Helm a
certificate from it and skip the trust distribution entirely, because your
machines already trust that root.

```bash
cp helm.crt helm.key deploy/tls/
chmod 0400 deploy/tls/helm.key
```

```ini
HELM_TLS_DIRECTIVE=tls /etc/helm/tls/helm.crt /etc/helm/tls/helm.key
```

```bash
docker compose up -d caddy
```

The certificate's subject or a SAN must match `HELM_PUBLIC_HOST` exactly. With
your own certificate, also set `HELM_LAN_ADDRESS` to blank unless the
certificate names the IP, so handshakes that send no name are given yours.

### 6.3 IP address only, no DNS at all

The default. `setup.sh --host none` leaves Helm with just its LAN address:
`https://192.168.3.14` reaches it, Caddy's internal CA issues a certificate
with the IP in it, TLS works — so the `__Secure-` cookie works, so sign-in
works. A tunnel or proxy can still publish it under any name later.

What you give up without a hostname:

* **Entra SSO is effectively out.** Microsoft will not register a redirect URI
  on a bare IP for most tenant configurations. Add a hostname when you wire
  Entra, and sign in through that name.
* **Emailed links carry the IP.** Re-addressing the host means re-running
  `setup.sh` so `HELM_PUBLIC_URL` follows; links already sent go stale.
* **Certificate handling is clumsier.** Some clients treat IP-SAN certificates
  from a private CA less gracefully than hostnames.

### 6.4 Public hostname with Let's Encrypt

If the name is publicly resolvable and ports 80/443 reach this host from the
internet, set `HELM_TLS_DIRECTIVE=` (empty) and Caddy obtains and renews a
certificate automatically. Note what this implies: your credential vault is
reachable from the internet. Most MSPs should put it behind a VPN and use
§6.1 or §6.2 instead.

---

## 7. Backup and restore

### 7.1 What has to be backed up, and the rules

| # | Item | Where it lives | If you lose it |
| --- | --- | --- | --- |
| 1 | Database | `lake-effect-helm_postgres-data` | Everything, unless you have a dump |
| 2 | Client documents | `lake-effect-helm_helm-documents` | Every uploaded file, client logo and profile picture. The rows survive and point at nothing. |
| 3 | **Master key** | `deploy/secrets/master.key` (**bind mount, not a volume**) | Every credential, document and personal vault entry is unrecoverable ciphertext. Permanently. |
| 4 | **Backup passphrase** | `deploy/secrets/backup.pass` (**bind mount, not a volume**) | Every built-in backup set (§7.1a) cannot be opened |
| 5 | `.env` | repo root | Database roles, `AUTH_SECRET` and your SSO and Vault settings must be rebuilt by hand |
| 6 | Export passphrases | `lake-effect-helm_helm-passphrases` | Existing encrypted bundles cannot be opened |
| 7 | Caddy CA | `lake-effect-helm_caddy-data` | Every distributed root certificate stops matching |
| 8 | Audit anchors | `lake-effect-helm_helm-anchors` | Historical chain heads lose their witness |

Plus anything you changed by hand: `deploy/tls/` if you supplied your own
certificate (§6.2), and your edits to the `Caddyfile` or a compose override.

> **The master key is a file on your host, not a Docker volume.** A backup job
> that walks `docker volume ls` will not see it, nor `backup.pass` beside it.
> This is the single most common way an on-premises Helm backup turns out to be
> worthless — the database restores perfectly and decrypts nothing.

Two separation rules that are part of the security design, not preferences:

* **(3) and (4) must not live on the same medium as (1) and (2).** The whole
  point of envelope encryption is that a stolen database dump yields nothing.
  Put the key backup somewhere the database backup is not.
* **(6) must not live in the same archive as `helm-exports`.** A bundle and its
  passphrase travelling together is an unencrypted bundle.

And one rule the other way: **(1) and (2) belong in the SAME backup set.** The
filenames, the folder tree and the nonce that opens each document are rows in
the database; restoring one half without the other leaves documents nobody can
open.

### 7.1a Built-in backups

Since `0820` the stack has a `backup` service that does §7.2 and §7.4 for you
on a schedule, and records each run where Settings can show it.

* **Where it is configured:** Settings → Backups, by anyone with
  `tenant:write`. Schedule (cron, UTC, with presets), destination (a folder
  under `HELM_BACKUP_DIR`, or an S3-compatible bucket), retention (keep for N
  days, always keep the newest N), which volumes to include, and the weekday
  of the restore rehearsal. **Back up now** and **Verify now** queue a run.
  Since `1520`, saving a change asks for the password (and authenticator
  code) again: turning backups off, moving them or cutting retention is what
  a stolen session would do first.
* **What lives in `.env` instead:** `HELM_BACKUP_DIR` (the host directory the
  container writes to; point it at a second disk or a NAS) and, for an object
  store, `HELM_BACKUP_S3_ACCESS_KEY_ID` / `HELM_BACKUP_S3_SECRET_ACCESS_KEY`.
  The keys never pass through Settings.
* **What a set contains:** `helm.dump.enc` (a `pg_dump -Fc` of the whole
  database, with its owners and grants since `1520`), one
  `<volume>.tar.gz.enc` per included volume (documents, passphrases, anchors,
  Caddy CA), and a plaintext `manifest.json` naming each file with its size
  and the SHA-256 of its contents before sealing. Every
  file is sealed with AES-256-GCM under a key derived (scrypt) from
  `deploy/secrets/backup.pass`, which `init-secrets.sh` generates.
* **What it never contains:** the master key, `backup.pass` and `.env`. §7.1's
  rule stands: back those up by hand to a different medium (§7.3). The backup container
  does not even mount the key.
* **Opening a set:**

  ```bash
  docker compose run --rm backup node_modules/.bin/tsx scripts/backup.ts decrypt \
    /var/lib/helm/backups/nightly/helm-20261016T020000Z /var/lib/helm/backups/opened
  ```

  which leaves `helm.dump` and the volume archives in `opened/`, ready for
  §7.6. The passphrase file must be present; without it the archives are
  noise, which is the point. A wrong passphrase or a damaged file leaves
  nothing behind in `opened/`.
* **Sets made before `1520` restore without permissions.** Until then the
  service dumped with `--no-owner --no-acl`, so a restore of one of those
  sets has every row but none of the grants Helm's roles need, and Helm
  fails on its first query (`permission denied for schema helm`). Their
  `manifest.json` has no `"grants": true`. They are still complete; §7.6
  step 3a says how to put the permissions back. Run **Back up now** once
  after updating so the newest set has them.
* **The restore rehearsal** restores the newest local set into a scratch
  database on the same cluster, opens a session in it as Helm's application
  role and reads, compares row counts of the main tables with the live
  database, and records the result as a run. A rehearsal that fails shows in
  Settings as a failed run with the reason. A set made before `1520` fails
  it, for the reason above.
* **When it fails:** the run row carries the error, the Settings card turns
  amber once no backup has succeeded for two schedule intervals, and
  `docker compose logs backup` has the detail.
* **An install from before 0820** has a master key and no `backup.pass`.
  Re-run `sudo ./deploy/setup.sh` after pulling: it leaves the key and `.env`
  alone and creates the passphrase file and the `backups/` directory. Doing it
  by hand is three lines:

  ```bash
  sudo sh -c 'umask 077; openssl rand -base64 48 | tr -d "\n" > deploy/secrets/backup.pass'
  sudo chown 10001:10001 deploy/secrets/backup.pass && sudo chmod 0400 deploy/secrets/backup.pass
  sudo install -d -o 10001 -g 10001 -m 0700 backups
  ```

  Without the file, compose mounts an empty directory in its place and every
  run fails with an `EISDIR` error that the Settings card shows.

The cron script in §7.5 remains correct and is still the way to copy the key
material; the built-in service replaces its database and volume steps.

### 7.2 Backing up the database

Use a **logical dump**, not a copy of the volume. Copying `postgres-data` while
Postgres is running produces a torn, unrestorable directory; a dump is
transactionally consistent and needs no downtime.

```bash
docker compose exec -T postgres sh -c \
  'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -U postgres -d helm -Fc' \
  > "helm-$(date -u +%Y%m%dT%H%M%SZ).dump"
```

> **`PGPASSWORD` is not optional, and leaving it out fails confusingly.** This
> stack initialises Postgres with `--auth-local=scram-sha-256`, so even a
> superuser connection over the container's own socket needs a password —
> without it `pg_dump` prints `Password:` and, under `exec -T`, dies with
> `fe_sendauth: no password supplied`. Taking the value from the container's own
> `POSTGRES_PASSWORD` keeps the credential off your command line and out of your
> shell history. Every `psql` and `pg_dump` in this section does the same.

`-Fc` (custom format) is compressed, restores selectively, and is the format
`pg_restore` wants. A round trip preserves everything that matters — this was
verified, not assumed: identical row counts, **byte-identical wrapped DEKs**,
all 203 RLS policies, `FORCE ROW LEVEL SECURITY` still set, all 45 audit
partitions, and the column-level grant that keeps `helm_app` away from password
hashes.

You generally do **not** need `pg_dumpall --globals-only`: on a fresh stack,
`deploy/postgres/10-roles.sh` recreates the five roles from `.env` during
first-time initialisation. If you do capture globals anyway:

> **`pg_dumpall --globals-only` contains credentials.** It emits
> `ALTER ROLE … PASSWORD 'SCRAM-SHA-256$4096:…'` for every role. Protect that
> file exactly as you protect `.env`; do not drop it somewhere your database
> dumps live if those are less carefully guarded.

### 7.3 Backing up the key and `.env`

```bash
tar czf helm-secrets.tar.gz deploy/secrets/master.key deploy/secrets/backup.pass .env
gpg --symmetric --cipher-algo AES256 helm-secrets.tar.gz
rm helm-secrets.tar.gz
# Store helm-secrets.tar.gz.gpg OFF this host.
```

These change only when you rotate something, so this is not a nightly job — but
re-run it after every key rotation and every password change, and verify you
can decrypt it.

### 7.4 Backing up the volumes

The pattern for any named volume — mount it into a throwaway container
alongside a host directory:

```bash
mkdir -p ./backups

# Client documents, logos and profile pictures — WITH the database dump.
docker run --rm \
  -v lake-effect-helm_helm-documents:/src:ro \
  -v "$PWD/backups:/dst" \
  alpine tar czf /dst/helm-documents.tar.gz -C /src .

# Passphrases — its OWN archive, on its OWN backup set.
docker run --rm \
  -v lake-effect-helm_helm-passphrases:/src:ro \
  -v "$PWD/backups:/dst" \
  alpine tar czf /dst/passphrases.tar.gz -C /src .

# Caddy's CA.
docker run --rm \
  -v lake-effect-helm_caddy-data:/src:ro \
  -v "$PWD/backups:/dst" \
  alpine tar czf /dst/caddy-data.tar.gz -C /src .

# Audit anchors.
docker run --rm \
  -v lake-effect-helm_helm-anchors:/src:ro \
  -v "$PWD/backups:/dst" \
  alpine tar czf /dst/anchors.tar.gz -C /src .
```

`helm-exports` is deliberately absent. Export bundles are regenerable from the
database and are the one thing that must not sit next to `passphrases.tar.gz`.
If you do back it up, send it to a different destination.

### 7.5 A complete nightly script

```bash
#!/usr/bin/env bash
# /opt/lake-effect-helm/backup.sh — run from cron as root.
set -euo pipefail
cd /opt/lake-effect-helm

STAMP=$(date -u +%Y%m%dT%H%M%SZ)
DEST=/backup/helm/$STAMP            # database + volumes
VAULT=/backup/helm-keys             # SEPARATE medium — see §7.1
mkdir -p "$DEST" "$VAULT"

# 1. Database (online, consistent)
docker compose exec -T postgres sh -c \
  'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -U postgres -d helm -Fc' > "$DEST/helm.dump"

# 2. Volumes, passphrases in their own archive
for vol in helm-documents helm-passphrases caddy-data helm-anchors; do
  docker run --rm -v "lake-effect-helm_$vol:/src:ro" -v "$DEST:/dst" \
    alpine tar czf "/dst/$vol.tar.gz" -C /src .
done

# 3. Key material, encrypted, to the OTHER medium
tar czf - deploy/secrets/master.key deploy/secrets/backup.pass .env \
  | gpg --batch --yes --symmetric --cipher-algo AES256 \
        --passphrase-file /root/.helm-backup-pass \
        -o "$VAULT/secrets-$STAMP.tar.gz.gpg"

chmod -R 0600 "$DEST"/* "$VAULT"/*
find /backup/helm -maxdepth 1 -type d -mtime +30 -exec rm -rf {} +
echo "backup complete: $DEST"
```

### 7.6 Restoring onto a fresh host

Order matters. Doing this in the wrong order is recoverable, but only if you
still have the backups.

```bash
# 1. Repo and secrets FIRST. The roles are created from .env during the
#    database's first-time initialisation, so .env must be in place before
#    Postgres ever starts.
git clone <your-fork> /opt/lake-effect-helm
cd /opt/lake-effect-helm
gpg -d /backup/helm-keys/secrets-<STAMP>.tar.gz.gpg | tar xzf -

# 2. Permissions. Restoring from an archive does not preserve these reliably.
sudo chown 10001:10001 deploy/secrets/master.key deploy/secrets/backup.pass
sudo chmod 0400 deploy/secrets/master.key deploy/secrets/backup.pass
sudo chmod 0600 .env

# 3. Bring up ONLY the database, so migrate does not race the restore.
docker compose up -d --build postgres
docker compose ps postgres          # wait for (healthy)

# 3a. ONLY for a built-in set made before 1520 (its manifest.json has no
#     "grants": true). Migrate the empty database once and keep its
#     permissions, to put back after the restore. Do this with the Helm
#     version the set was made with: its manifest's schemaVersion names the
#     newest migration in it. If the checkout is newer, first
#       git checkout "$(git log -1 --format=%H --diff-filter=A -- db/sql/<schemaVersion>)"
#     and `git checkout main` again before step 6.
docker compose run --rm migrate
docker compose exec -T postgres sh -c \
  'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -U postgres -d helm --schema-only' \
  | grep -E '^(GRANT|REVOKE|ALTER DEFAULT PRIVILEGES) ' > /tmp/helm-grants.sql

# 4. Restore into the database the init created.
docker compose exec -T postgres sh -c \
  'PGPASSWORD="$POSTGRES_PASSWORD" psql -U postgres -d postgres \
     -c "DROP DATABASE IF EXISTS helm WITH (FORCE);" \
     -c "CREATE DATABASE helm;"'
docker compose exec -T postgres sh -c \
  'PGPASSWORD="$POSTGRES_PASSWORD" pg_restore -U postgres -d helm --exit-on-error' \
  < /backup/helm/<STAMP>/helm.dump

# 4a. ONLY if you made /tmp/helm-grants.sql in 3a: put the permissions back.
docker compose exec -T postgres sh -c \
  'PGPASSWORD="$POSTGRES_PASSWORD" psql -U postgres -d helm -v ON_ERROR_STOP=1' \
  < /tmp/helm-grants.sql

# 5. Volumes.
for vol in helm-documents helm-passphrases caddy-data helm-anchors; do
  docker run --rm -v "lake-effect-helm_$vol:/dst" \
    -v "/backup/helm/<STAMP>:/src:ro" \
    alpine sh -c "rm -rf /dst/* && tar xzf /src/$vol.tar.gz -C /dst"
done

# 6. Everything else. `migrate` will find every migration already applied
#    and no-op.
docker compose up -d --build
```

`--exit-on-error` on step 4 is deliberate: without it `pg_restore` reports
errors and carries on, and a half-restored credential vault that *looks*
restored is worse than a failed restore.

**If `pg_restore` fails with `role "helm_app" does not exist`**, you restored
into a cluster whose roles were never created — the data volume was not
initialised from your `.env`. Drop the volume, let step 3 run again with the
restored `.env` in place, and retry.

### 7.7 Verifying a restore

Do not declare victory on an absence of errors. Check the things that would be
silently wrong:

```bash
# Row counts and schema objects are all present.
docker compose exec -T postgres sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -U postgres -d helm -tAc "$0"' "
SELECT 'tenants='  || (SELECT count(*) FROM tenant)
    || ' users='   || (SELECT count(*) FROM app_user)
    || ' keys='    || (SELECT count(*) FROM tenant_data_key)
    || ' policies='|| (SELECT count(*) FROM pg_policies WHERE schemaname='public');"

# The grants came back at all. MUST print t. A restore without them (a
# built-in set from before 1520, without §7.6 step 3a) prints f, and Helm
# fails on its first query with "permission denied for schema helm". The
# check below cannot tell, because it only asks that two privileges are absent.
docker compose exec -T postgres sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -U postgres -d helm -tAc "$0"' "
SELECT has_schema_privilege('helm_app','helm','USAGE')
   AND has_table_privilege('helm_app','organization','SELECT');"

# The privilege boundaries survived. Both MUST print false.
docker compose exec -T postgres sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -U postgres -d helm -tAc "$0"' "
SELECT has_table_privilege('helm_app','secret_version','SELECT'),
       has_column_privilege('helm_app','local_credential','password_phc','SELECT');"

# The audit hash chain is intact. Needs a session context, inside a
# transaction — verify_audit_chain() refuses to read another tenant's chain.
# (\o /dev/null hides the context blob set_session_context echoes back.)
docker compose exec -T postgres sh -c \
  'PGPASSWORD="$POSTGRES_PASSWORD" psql -U postgres -d helm -tAq' <<'SQL'
BEGIN;
\o /dev/null
SELECT helm.set_session_context(t.id, m.user_id)
FROM tenant t JOIN membership m ON m.tenant_id = t.id LIMIT 1;
\o
SELECT t.slug, v.is_intact, v.verified_rows
FROM tenant t, LATERAL helm.verify_audit_chain(t.id) v;
ROLLBACK;
SQL
# northwind|t|1     <- is_intact must be t
```

Then the only test that really counts — **reveal a secret in the UI**. That
exercises the database, the master key and the envelope decryption in one
action. A restore where the database came back but the key did not will pass
every check above and fail this one.

> **Rehearse it.** A backup you have never restored is a hypothesis. Restore
> into a scratch host once a quarter and reveal a secret. Every organisation
> that has lost data to a bad backup had a backup job that reported success.

---

## 8. Post-install verification

Work down the list; each step depends on the one before.

```bash
# 1. Everything healthy, migrate exited 0.
docker compose ps

# 2. The app answers, and its database is reachable.
docker compose exec -T web node -e \
  "fetch('http://127.0.0.1:3000/api/health').then(r=>r.json()).then(j=>console.log(j))"
# {"status":"ok","database":"ok","time":"..."}

# 3. TLS terminates and the proxy reaches the app.
curl -sS https://helm.internal.example.com/api/health
# If this fails with a certificate error, §6 step 3 is incomplete —
# add -k to confirm the path works, then fix the trust.

# 4. Migrations all applied.
docker compose run --rm migrate node_modules/.bin/tsx db/migrate.ts --status

# 5. The worker is running its jobs.
docker compose logs worker --since 10m | grep -E 'job|lock' | tail
```

**6. Sign in.** Open `https://helm.internal.example.com/sign-in`, use the
address and password the bootstrap printed, change the password when prompted.
If sign-in appears to succeed but every page says you are signed out, you are
on HTTP — see §6.

**7. Store a credential and reveal it.** This is the end-to-end proof that the
master key is wired correctly. Until you have done it, the KEK configuration is
untested.

---

## 9. Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `web` exits: `refusing to read a key file that is group- or world-readable` | Key file mode or owner is wrong | `sudo chown 10001:10001 deploy/secrets/master.key && sudo chmod 0400 …` — and re-read §1.2 if you run rootless Docker |
| Sign-in succeeds, every page says signed out | Reached over HTTP; the browser dropped the `__Secure-` cookie | Use HTTPS. §6 |
| Browser certificate warning | Caddy's internal root is not trusted on that machine | §6.1 step 3 |
| Certificate warnings return after a rebuild | `caddy-data` was recreated, so the CA is new | Restore `caddy-data`, or redistribute the new root. §7.4 |
| `web` is `Up (unhealthy)`, logs show connection refused | Postgres is down or the password in `.env` no longer matches the role | `docker compose logs postgres`; §9.1 |
| `caddy` is unhealthy but the site works in a browser | Its healthcheck could not run — see §9.2 | §9.2 |
| `migrate` exits non-zero: `checksum mismatch` | A migration file was edited after being applied | Never edit an applied migration; add a new one |
| `pg_restore`: `role "helm_app" does not exist` | Restored into a cluster initialised without your `.env` | §7.6 |
| Bootstrap: `tenant "…" already exists` | It already ran | Working as intended — add users in the app |
| `ERR_SSL_PROTOCOL_ERROR` when browsing to the IP | No `HELM_LAN_ADDRESS` (an install set up before it existed) | Re-run `sudo ./deploy/setup.sh` and accept the detected address — §3.2 |
| Entra sign-in loops back to `/sign-in` | Redirect URI or `HELM_PUBLIC_URL` mismatch | Both must be exactly `https://<host>/api/auth/callback/microsoft-entra-id` and `https://<host>` |
| Everything is healthy, reveal fails with a decryption error | Database and master key are from different generations | Restore the matching key. There is no other recovery. |

### 9.1 Rotating a database password

The passwords in `.env` are consumed **only** when the Postgres volume is first
initialised. Changing one in `.env` later does not change it in the database —
it just makes the two disagree, and the service that uses that role starts
failing to authenticate. Change both:

```bash
docker compose exec -T postgres sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -U postgres \
  -c "ALTER ROLE helm_app WITH PASSWORD '"'"'new-value'"'"';"'
sed -i 's/^HELM_DB_PASSWORD_APP=.*/HELM_DB_PASSWORD_APP=new-value/' .env
docker compose up -d web worker
```

### 9.2 If the `caddy` healthcheck is wrong about you

First look at what the check actually said:

```bash
docker inspect --format '{{json .State.Health.Log}}' lake-effect-helm-caddy-1
```

If every entry reads `OCI runtime exec failed ... procReady not received`, the
check never ran. Docker, containerd or runc was updated while the container
kept running, and Docker can no longer start processes inside it. `up` leaves
containers whose configuration has not changed alone, so a long-lived `caddy`
or `postgres` is the usual victim. `setup.sh` recognises this and recreates the
container itself; by hand it is:

```bash
docker compose up -d --force-recreate --wait caddy   # or postgres
```

Certificates and data live in named volumes and survive the recreate.

If the check ran and failed instead, read on.

The check runs `wget --no-check-certificate` inside the Caddy container. Alpine's
BusyBox build supports that flag; if yours does not, the container reports
unhealthy while the site works perfectly — and because `caddy` is what `web`'s
consumers reach, an unhealthy Caddy is alarming for no reason.

Confirm which it is:

```bash
docker compose exec caddy wget --no-check-certificate -q -O - \
  https://localhost/api/health
```

If that prints the health JSON, the check is fine and something else is wrong.
If it errors on the *flag*, replace the `caddy` healthcheck in
`docker-compose.yml` with a listener check, which needs nothing but `grep`:

```yaml
    healthcheck:
      # 0x01BB = 443. Proves Caddy is listening; does not prove it can reach web.
      test: ["CMD-SHELL", "grep -qE ':01BB ' /proc/net/tcp /proc/net/tcp6 2>/dev/null"]
```

### 9.3 Reading logs

```bash
docker compose logs -f web worker          # follow both
docker compose logs --since 1h caddy       # proxy access log, JSON
docker compose exec -T postgres sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" \
  psql -U postgres -d helm -c "SELECT * FROM pg_stat_activity WHERE state <> '"'"'idle'"'"';"'
```

Helm logs JSON at `HELM_LOG_LEVEL` (default `info`). Set `debug` in `.env` and
`docker compose up -d web worker` to raise it. Secrets are never logged —
plaintext credentials do not appear in any log line at any level, by design.

---

## 10. Reference

### Commands

```bash
sudo ./deploy/setup.sh                             # the whole install, start to finish
sudo ./deploy/setup.sh --help                      # every non-interactive option

docker compose up -d --build                       # build and start everything
docker compose up -d --wait --wait-timeout 300     # ...and block until healthy
docker compose ps                                  # status and health
docker compose logs -f web worker                  # follow logs
docker compose down                                # stop, keep all data
docker compose down -v                             # stop and DESTROY every volume
docker compose pull && docker compose up -d --build # upgrade
docker compose --profile bootstrap   run --rm bootstrap  --tenant … --slug … --admin-email …
docker compose --profile maintenance run --rm rotate-kek --reason "quarterly rotation"
```

`docker compose down -v` deletes the database, the passphrases and Caddy's CA.
It does **not** delete `deploy/secrets/master.key`, because that is a bind
mount — which is exactly why a "clean slate" that keeps the key still cannot
read the old data.

### Ports

| Port | Service | Configurable via |
| --- | --- | --- |
| 80 | caddy → redirect | `HELM_HTTP_PORT` |
| 443 | caddy → web:3000 | `HELM_HTTPS_PORT` |
| 5432 | postgres (internal only) | — |
| 3000 | web (internal only) | — |

### Paths inside containers

| Path | Service | Source |
| --- | --- | --- |
| `/run/helm/master.key` | web, worker, bootstrap, rotate-kek | bind mount |
| `/var/lib/helm/exports` | web, worker | `helm-exports` |
| `/var/lib/helm/documents` | web, worker | `helm-documents` |
| `/var/lib/helm/passphrases` | **worker only** | `helm-passphrases` |
| `/var/lib/helm/anchors` | web, worker | `helm-anchors` |
| `/data/caddy/pki/authorities/local/root.crt` | caddy | `caddy-data` |

### Further reading

| Document | |
| --- | --- |
| [`on-premises.md`](on-premises.md) | Operations runbook: key rotation, Vault custody, storage, upgrades |
| [`../architecture/01-security-model.md`](../architecture/01-security-model.md) | Guarantees, mechanisms and stated limitations |
| [`../architecture/03-crypto-operations.md`](../architecture/03-crypto-operations.md) | Key hierarchy and both on-premises KEK providers |
| [`../architecture/07-local-authentication.md`](../architecture/07-local-authentication.md) | Local passwords, lockout, reset, the outage case |
| [`../architecture/08-radius-authentication.md`](../architecture/08-radius-authentication.md) | RADIUS: the third door, shared-secret custody, graceful fallback |
| `.env.example` | Every variable, with the reasoning |
