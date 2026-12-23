# Helm — Security Model

This document states what Helm guarantees, how, and — importantly — what it
does not guarantee. A credential platform that overstates its protections is
worse than one that is honest about them, because the operator plans around the
claim.

---

## 1. What Helm is

A multi-tenant documentation and credential vault for an IT Managed Service
Provider. One deployment serves one or more **MSP tenants**; each tenant
documents many **client organisations**; each organisation has **sites**,
**assets**, and **credentials**.

The threat that shapes every decision below: an MSP's Helm instance holds
privileged access to every one of its clients. It is a supply-chain target. A
single compromised technician account should not yield every client's domain
admin password, and if it does, the record of it happening must survive the
attacker.

---

## 2. Isolation: three layers, in order of trustworthiness

### 2.1 Structural (strongest)

Every scoping table declares `UNIQUE (id, tenant_id)`, and every child table
references it with a **composite foreign key**:

```sql
CONSTRAINT asset_node_org_fk FOREIGN KEY (organization_id, tenant_id)
  REFERENCES organization (id, tenant_id) ON DELETE CASCADE
```

A row therefore cannot reference a parent in another tenant. Not "is prevented
from" — *cannot*. This holds if every RLS policy were dropped, if the
application were rewritten, and if someone connected with psql as the table
owner. The test suite asserts it directly (`db/tests/security.sql` §9).

The same technique pins asset subtypes to their supertype's kind: `device`
carries `node_type` with a `CHECK` and an FK to `asset_node (id, node_type)`, so
a device row cannot attach to a node declared as an SSL certificate.

### 2.2 Row-Level Security

Every table carrying `tenant_id` has RLS **enabled and forced**, with per-command
policies resolving against the transaction's sealed session context (§3).

Two conventions, both load-bearing:

**Separate policies per command.** A single `FOR ALL` policy reuses its `USING`
clause as the `WITH CHECK` for writes, which permits an `UPDATE` that moves a row
*out* of your tenant. Helm declares `SELECT`, `INSERT`, `UPDATE` and `DELETE`
policies separately, and `UPDATE` carries both clauses.

**Reads fail quiet, writes fail loud.** `USING` calls
`helm.current_tenant_id()`, which returns `NULL` when unset — so a connection
that skipped `set_session_context()` matches no rows. `WITH CHECK` calls
`helm.require_tenant_id()`, which raises. A forgotten context produces an empty
list on read and an exception on write, never a cross-tenant leak.

`FORCE ROW LEVEL SECURITY` matters as much as `ENABLE`: without it, the table
owner — which is the role migrations run as — bypasses every policy.

A catalog assertion at the end of `0200_rls_policies.sql` fails the migration if
any table carrying `tenant_id` lacks either. The failure mode that matters is not
a badly written policy; it is a table added six months from now that nobody
remembered to wire up. The catalog cannot forget.

### 2.3 Application (weakest — convenience, not a boundary)

Drizzle query helpers add tenant predicates for query performance and clarity.
Nothing relies on them for correctness.

---

## 3. Session context

```
BEGIN;
SELECT helm.set_session_context(tenant_id, actor_id, 'user', request_id, ip, ua,
                                api_token_id, proof);
  ... all request queries ...
COMMIT;
```

`helm.set_session_context()` is `SECURITY DEFINER` and derives role, rank,
organisation scope and the effective permission set **from the database**. The
caller supplies only an identity, the credential that proves it, and request
metadata. It cannot assert "I am a
super admin" or "my scope is every organisation" — those come from the
`membership` row.

**The context is sealed (1570).** The resolved context is written to
`helm.session_seal`, one row per connection, which no runtime role can read or
write; only `set_session_context()` writes it and only `helm.sealed()` reads it.
A row counts only for the transaction that wrote it (`pg_current_xact_id()`) on
the server run that wrote it (`pg_postmaster_start_time()`), so the context ends
at `COMMIT` or `ROLLBACK`, cannot reach the next request on a pooled connection,
and a row restored from a backup matches nothing. Before 1570 the context was a
set of `helm.*` custom settings, which any statement could `SET`; those settings
are no longer written or read.

**It opens only for the request's own sign-in (1590).** The last argument is
the credential the request arrived with: the session cookie's token, or the
API token. Called by the web app (`helm_app`), `set_session_context()` opens a
context only for whoever that credential belongs to: the user of an unexpired
`auth_session` row, or the user or service account of a live API token in that
tenant. With a token, the context is narrowed to the token's scopes even when
the caller did not pass the token's id. The database keeps only SHA-256
digests of both (§7.6), so injected SQL has no way to produce one for somebody
else. Every failure gets the same refusal, so a caller learns nothing about
which check it failed. The worker, key administration and the auditor are not
asked (§6).

In the application, `withTenant()` sends the credential
(`src/lib/db/credential.ts`): the API route wrappers record the request's
bearer token or session cookie, and pages and server actions read them from
`next/headers`. The development sign-in bypass mints a real session for the
same reason (`src/lib/auth/bootstrap.ts`).

It refuses to run outside an explicit transaction, because a context opened by a
single statement would end with that statement. The check
(`helm.assert_in_transaction()`) compares `xact_start` to `query_start` in
`pg_stat_activity`.

Everything reads the context through the accessors: `helm.current_tenant_id()`,
`current_actor_id()`, `has_permission()`, `org_in_scope()`, `is_tenant_wide()`
and the rest. **Policies read it once per statement**, as an InitPlan:

```sql
tenant_id = (SELECT helm.current_tenant_id())
AND helm.org_visible((SELECT helm.is_tenant_wide()),
                     (SELECT helm.current_org_ids()), organization_id)
```

A policy that called the accessors directly would call them for every row it
looked at; on 100,000 assets that was 285 ms against 10 ms. `db/tests/security.sql`
fails on a policy written the per-row way.

Organisation scope uses an explicit sentinel rather than NULL:

| Scope | Meaning |
| --- | --- |
| none, or `''` | **No organisations.** Fail closed. |
| `'*'` | Every organisation in the tenant (MSP staff). |
| `'uuid,uuid'` | Exactly those organisations (co-managed client users). |

"NULL means everything" is one accidental outer join away from a breach.

### 3.0 Custom roles

Besides the built-in ladder, a tenant can define its own roles (0830): a name,
MSP staff or client-side, an access level, and an exact set of permissions,
chosen from the catalogue on the People screen. A custom role is an `app_role`
row with a `tenant_id`, its permissions in `role_permission`, so
`set_session_context()` builds a holder's permissions exactly as for a built-in
role, and an edit reaches every holder on their next request.

| Rule | Why |
| --- | --- |
| **Only `tenant:write` defines roles**, through `create_custom_role` / `update_custom_role` / `delete_custom_role`; the request role still cannot write the catalogue | Changing what a role means is a change to the authority model — the same call 0480 made for overrides |
| **A role is visible and assignable only in its own tenant.** `app_role` and `role_permission` gained RLS (built-in rows visible to all), and a trigger on `membership` and `service_account` refuses another tenant's role even from a `SECURITY DEFINER` path or the superuser | Several functions look roles up by key past RLS |
| **Nobody gives out a permission they do not hold** — when defining a role, and when assigning one to a person or a service account (`helm.enforce_role_assignment()`, every column, like 0350) | Rank alone protected the built-in ladder because every role that can manage people holds everything below it. A custom role breaks that: rank 40 with `tenant:write` would be one click from `tier3` assigning it to itself |
| **The access level is bounded**: at most your own; at least 40 for MSP staff; at most 30 for a client-side role | Rank still gates RLS writes and each secret's `min_role_rank`; a customer login must not clear a rank-40 gate |
| **MSP-only permissions stay off client-side roles**, and the kind of role is fixed at creation | The 0020 trigger already enforces the first; flipping the kind later would strand tenant-wide memberships |
| **A role somebody holds cannot be deleted** | The audit log names it, and a membership must always resolve to a role |

`helm.grantable_roles()` is the one answer to "what may I assign", used by the
People screen, the users API and the service-account form, so the pickers never
offer what the triggers would refuse.

### 3.1 Per-user permission overrides

A role carries a permission set. `membership_permission` adds to it or subtracts
from it for one person: `set_session_context()` unions the grants, subtracts the
denies and honours `expires_at`. Each row carries a reason and who wrote it.

Three acts, deliberately distinct, because they read differently six months
later:

| | Effect |
| --- | --- |
| **Grant** | Adds a permission the role does not carry. |
| **Deny** | Removes one the role does carry. The row stays, pinned off. |
| **Remove** | Deletes the override, so the role decides again. |

A deny and a removal look identical from outside and are opposite intentions.

**Who may write one: `tenant:write`**, raised from `user:write` in 0480.
`user:write` is "manage the people in this tenant" — invite somebody, change
their role, end their membership. An override changes what the role catalogue
*means* for one person, which is a change to the authority model rather than to
somebody's job. In the shipped catalogue `tenant:write` belongs to `super_admin`
alone.

**Two rules the API does not enforce**, because they belong beside the data
where they hold for every writer — a route, a maintenance script, a psql
session (the argument 0350 makes for `membership`):

- **Nobody grants a permission they do not hold themselves.** Without this,
  `tier3` (rank 80, holds `user:write`, does not hold `tenant:write`) could
  write itself a `tenant:write` grant here and be rank-100 in effect on its next
  request. That was live until 0480 and is reproduced in `db/tests/security.sql`
  §40.
- **An MSP-only permission never reaches a client-side role.** `permission.msp_only`
  marks the fifteen a co-managed customer may never hold, and a trigger on
  `role_permission` (0020) has always enforced it there. `membership_permission`
  had no equivalent, so `secret:export` could be pinned straight onto a
  `client_admin` and was honoured in full — which is exactly the precondition for
  the export escalation described in
  [05-workers-and-exports.md](./05-workers-and-exports.md).

Both are enforced by `helm.enforce_membership_permission_authority()`, which
fires `BEFORE INSERT OR UPDATE` on every column and is deliberately **not**
`SECURITY DEFINER` — it reads the caller's own context. Denies are exempt from
both rules: a deny only ever subtracts, and refusing one would mean an
administrator could not withdraw a permission they may not hand out.

The table carries policies for all four commands. Until 0480 it had SELECT and
INSERT only, so `UPDATE` and `DELETE` matched zero rows and reported success —
a grant could be made and never taken back through the request path, and a
revoke button over that would have said "done" and changed nothing.

The write path is `/api/users/[userId]/permissions` (GET, POST, DELETE), surfaced
on the People page. You cannot edit your own overrides, for the same reason you
cannot edit your own membership: the useful things you could do are the ones
that lock you out.

---

## 4. Secrets

### 4.1 Key hierarchy

```
KEK — the master key. On-premises: HashiCorp Vault, or a key file on this host.
 └─ DEK — one per tenant per generation, stored only wrapped (tenant_data_key)
     └─ AES-256-GCM ciphertext — one row per secret version
```

Postgres never sees a plaintext secret or an unwrapped DEK. The database stores
an opaque envelope; the application unwraps the DEK and decrypts in-process.

Helm is deployed **on-premises with no cloud KMS**, so the master key comes from
one of two places, and the difference between them is worth stating plainly
because it is the difference in what a breach costs:

| Provider | Where the master key lives | Root on the Helm host can… |
| --- | --- | --- |
| `vault-transit` | HashiCorp Vault's transit engine, on another host | …use Helm's Vault token until it is revoked. Every unwrap is a Vault audit entry. |
| `local-keyfile` | A mode-0400 file on the Helm host | …read the master key and decrypt the entire database offline, leaving no trace. |

Both defeat the threat the envelope scheme is really aimed at — a stolen
database dump, replica or backup tape yields wrapped DEKs and ciphertext and
nothing else. They differ on host compromise, and `vault-transit` is preferred
precisely because it gives you a revocation point and a record.

`tenant_data_key.host_held_kek` is a generated column recording which case each
key falls under, so "could someone with root on the app server have read this"
is a query rather than an exercise in reconstructing deployment history.

`local-dev` is refused when `NODE_ENV=production`. It is not a third production
option: its key is unversioned, so the master key could never be rotated without
stranding every tenant DEK.

**Master key rotation** is a distinct, much cheaper operation than data key
rotation: the DEK does not change, so no field ciphertext is touched. See
`docs/architecture/03-crypto-operations.md` §4.

pgcrypto is deliberately **not** used for field encryption. Passing a key as a
SQL literal puts it in `pg_stat_activity`, in `log_statement` output, and in any
query sampler that happens to be running.

### 4.2 Envelope integrity

| Control | Mechanism |
| --- | --- |
| Nonce uniqueness | `UNIQUE (data_key_id, nonce)`. GCM nonce reuse is not degradation, it is a total break — two messages under one `(key, nonce)` leak their XOR and allow tag forgery. A duplicate-key error is a far better outcome. |
| Context binding | `aad` binds ciphertext to `tenant\|secret\|field\|version`. A blob lifted from one row fails authentication in another rather than decrypting to a different client's password. |
| Parameter pinning | `CHECK octet_length(nonce) = 12` and `octet_length(auth_tag) = 16` — the only GCM parameters with a clean security proof and the only ones Node and WebCrypto agree on. |
| Append-only | `secret_version` rejects `UPDATE`/`DELETE` by trigger. Rotation writes a new version. |

### 4.3 Reads cannot outrun the audit log

This is the central mechanism, and it is worth being precise about:

- `secret_version` has RLS enabled and **no SELECT policy at all**. Not a
  restrictive one — none. Every direct read returns zero rows for every role.
- `helm_app` additionally holds **no SELECT privilege** on the table.
- The only route to ciphertext is `helm.reveal_secret()`, which is
  `SECURITY DEFINER` and writes its audit row **in the same transaction** as the
  read.

There is no ordering in which material is returned and the access is not
recorded: either both commit or neither does. This is the difference between
"the application logs secret access" — a code-review promise that a new developer
with a raw query can break — and "the database cannot hand out a secret without
logging it".

Denials are recorded too. PostgreSQL has no autonomous transactions, so raising
on refusal would roll back the record of the refusal — and a denied attempt is
exactly what an investigation needs. `reveal_secret()` therefore *returns*
`granted = false`, leaving the audit insert committed; the application turns that
into a 403.

The application half of that is easy to get wrong, and was: throwing inside the
transaction wrapper rolls the audit row back and silently undoes the guarantee.
`SecretService.reveal()` commits first and throws afterwards, and
`tests/integration/secrets.test.ts` asserts the denial row survives.

Refused **writes** are a different shape — a write that is refused cannot return
a value, so `write_secret_version()` raises, and the raise rolls back the audit
row it wrote first. The application records those from a separate transaction
instead, so "every denied attempt is logged" holds on both paths.

### 4.4 Authorisation ladder

Evaluated in order, most specific refusal first:

1. Visibility — `helm.secret_node_visible()`, for client-side actors only
2. `secret:reveal` permission
3. `current_role_rank() >= secret.min_role_rank`
4. Step-up verification, if `requires_step_up`
5. A justification of at least 10 characters, if `requires_reason`
6. `secret:export` for export purposes
7. Sensitivity gate for autofill — elevated and critical credentials are never
   auto-filled into a browser

A `critical` secret is constrained by `CHECK` to always require both step-up and
a reason. That is an invariant, not a default an admin can quietly clear.

Visibility leads rather than trails because the audit row records the reason,
and "your rank is too low" is a different fact from "you may not see this at
all" — the second is the one an MSP needs when a client asks why.

### 4.4.1 Which secrets a client-side actor may know exist

`helm.secret_node_visible(secret_id)` answers one question: may a client-side
role know this secret exists at all? It gates both the ladder's first rung and
`secret`'s own SELECT policy, and it is skipped entirely for MSP-side actors —
the caller short-circuits on `helm.is_tenant_wide()` first, so nothing below
applies to the operator's own view of their data.

The rule is `bool_or(NOT is_internal_only)` across **every** asset node that
references the secret. One ordinary reference is enough: a secret documented on
both an internal-only asset and a client-visible one stays visible, because the
client-visible one is a legitimate reason for the client to know it exists.

Four reference paths reach a secret, and all four are resolved:

| Path | Column |
| --- | --- |
| Credential, and its TOTP seed | `credential.secret_id`, `credential.totp_secret_id` |
| Secret field on a flexible asset record | `flexible_asset_secret.secret_id` |
| Certificate private key | `ssl_certificate.private_key_secret_id` |
| Licence key | `license.license_key_secret_id` |

**A secret with no referencing node is not visible.** 0390 defaulted the other
way, reasoning that such a secret was never part of the credential model and
stayed governed by organisation scope, `secret:reveal`, rank and step-up. 0460
flipped it, for two reasons:

- That premise was false even when written — `flexible_asset_secret` already
  existed — so the permissive default was standing for two different things at
  once: "genuinely unattached" and "attached by a path the function does not
  know about". The second is a silent leak of an internal-only secret's label,
  kind, sensitivity and rotation state.
- The failure mode has now happened twice (flexible assets, then the UniFi
  integration). A permissive default turns a forgotten reference path into an
  exposure nobody sees; a fail-closed one turns it into "why can't the client
  see this", which is the direction this class of mistake should fail in.

The default is not relied on to be remembered: 0460 carries a migration-time
guard that reads `pg_constraint`, and a **new** foreign key into `secret` from a
table the function does not name fails the migration. Two references are exempt
by name — `secret_version` (a secret's own versions, not a reference to it) and
`unifi_site_mapping.api_key_secret_id` (integration configuration with no asset
node behind it, so there is no flag to consult; it falls to the default and is
therefore MSP-side only, which is what it should be).

In practice the flip affects legacy and integration material only. Every secret
created through `POST /api/secrets` is written with a credential row in the same
transaction, and every secret created through a flexible asset record is written
with a `flexible_asset_secret` row.

### 4.4.2 Step-up verification

A step-up is a person proving, again, that they are the one holding the session.
`POST /api/auth/step-up` takes the caller's **local password**, verifies it
through the ordinary sign-in path, and calls `helm.record_step_up()` to write a
`step_up_verification` row valid for **15 minutes** by default — the session
policy's step-up window (0890), which an administrator may set between 1 and 60.

Three properties are load-bearing:

- **It reuses `attemptLocalLogin()`**, so it inherits the sign-in throttle, the
  lockout and the `auth_attempt` ledger. Without that, a stolen session cookie
  becomes an unthrottled password oracle at an endpoint the login form's limits
  never see. `establishSession: false`: it proves knowledge, it does not mint a
  session.
- **It is refused to API tokens.** `helm.record_step_up()` rejects service
  accounts, but a token issued to a *user* carries `actor_type = 'user'` and
  would pass that check. The route refuses anything that did not arrive on a
  browser session.
- **It resolves its tenant exactly as the reveal does** (the `X-Helm-Tenant`
  header, via `resolveIdentity()`), because `set_session_context()` matches
  `step_up_verification` on `(user_id, tenant_id)`. A step-up recorded against
  the wrong tenant is written, audited, and silently useless.

The verification is **not a token handed back to the client**. It is a row the
database reads when the *next* request opens its session context — which is why
the interface retries the original action as a new request rather than replaying
one (`src/lib/ui/step-up.ts`).

RADIUS users can step up: `attemptLocalLogin()` tries the directory first, and
the recorded method is `password` either way. An account linked to a sign-in
provider (the OpenID Connect card, or Entra from `.env`) can instead **sign in to
that provider again** (1270, `src/lib/auth/sso-reauth.ts`):

- The prompt opens `/api/auth/reauth/sso/start?t=<ticket>` in a small window. It
  sends the person to the provider with `prompt=login`, `max_age=0`, PKCE and a
  nonce, on the **same redirect URI as sign-in**, so nothing new is registered at
  the provider. state, nonce, verifier and user ride in an AES-GCM cookie keyed
  from `AUTH_SECRET`, scoped to `/api/auth/callback`.
- The Auth.js catch-all hands a callback to `finishSsoReauth()` first; it claims
  it only when that cookie is present and its state matches. The code is swapped
  for an id_token, whose signature (provider JWKS), issuer, audience, expiry and
  nonce are checked; its `sub` must be an `auth_account` already linked to the
  session's user; and `auth_time` must be present and after the button was pressed. A token
  without `auth_time` is refused: `iat` only says when the token was issued,
  which is always now, so it is no evidence of a fresh sign-in. Helm asks for
  the claim by name (`claims={"id_token":{"auth_time":{"essential":true}}}`) as
  well as with `max_age=0`; in Microsoft Entra, add `auth_time` as an optional
  ID-token claim on the app registration if it is still left out.
- Then `helm.record_sso_reauth(ticket)` writes an ordinary step-up row with method
  `sso_reauth`, so a protected reveal is satisfied exactly as by the password.
- The one-shot actions (Field view upgrade, update request, extension pairing)
  pass `ssoTicket` instead of `password`; `helm.consume_sso_reauth()` spends it
  once, within five minutes. When the action asks for the authenticator code and
  the person has one set up in Helm, it is still required.

An account with no local password, no RADIUS and no linked provider cannot step
up, and the route says so specifically rather than answering "wrong password"
forever. `webauthn` and `totp` remain permitted methods with no writer.

**An asymmetry worth knowing.** The two gates do not key on the same column:

| | Gate | Column |
| --- | --- | --- |
| Reveal | `helm.reveal_secret()` | `secret.requires_step_up` |
| Write / rotate | `helm.write_secret_version()` | `secret.sensitivity = 'critical'` |

So a `standard` secret flagged `requires_step_up` cannot be read without a
step-up but *can* be rotated without one. A `critical` secret needs one for
both — and, because of the `CHECK`, always carries `requires_step_up` anyway.
This is stated because two code comments previously asserted the stronger,
untrue rule.

### 4.4.3 Session policy (0890)

How long a session lives is a tenant setting, under Global → Settings →
Sessions and sign-in, and needs `tenant:write`:

- **Idle timeout** (default 480 minutes). `auth_session.last_seen_at` moves
  forward, at most once a minute, whenever the session is resolved; a session
  unused for longer is deleted the next time it is read. The shell warns a
  minute before and, while somebody is active on a page, pings so that reading
  is not idleness.
- **Absolute lifetime** (default none). Measured from `created_at`, which
  nothing moves: sign in again every N hours, however active.
- **Step-up window** (default 15 minutes) and the **local lockout** threshold
  and ceiling (default 5 and 15 minutes).

A person with memberships in several tenants is held to the strictest of
their tenants' policies (`helm.session_policy_for_user`). The enforcement runs
on `helm_auth` in the Auth.js adapter, so it covers SSO, OIDC, RADIUS and local
sessions alike, and it fails closed: a policy that cannot be read is a sign-in
prompt. **Sign everybody else out** ends every session of every member of the
tenant but the caller's, and is audited as `session.ended_all`.

### 4.5 Password reuse detection

`secret_version.reuse_hmac` is an HMAC of the plaintext under a per-deployment
blind-index key that is **not** derived from the KEK. It answers "this password
is reused across four clients" without storing anything that helps crack it.

Stated plainly: an attacker holding both this column and the blind-index key
gains an offline verification oracle for guessed plaintexts. The column is
nullable; deployments that do not want that tradeoff leave
`HELM_BLIND_INDEX_KEY_B64` unset and get no reuse detection.

### 4.6 The browser extension (1120, 1121, 1200)

A Chrome, Edge and Brave extension that looks up the credentials for the site
in front of a technician, and copies or fills a username, a standard password
or a one-time code. The code is in `extension/`; the server
side is `src/lib/extension/` and `/api/extension/*`.

**What the extension holds.** A P-256 device key it made itself, the private
half a non-extractable WebCrypto key in IndexedDB, and a `helm_be_` token. The
token is half a credential: `resolveIdentity()` refuses an extension token on
any request not signed by the device key over the method, path and query, a
timestamp within five minutes, and a SHA-256 of the body
(`src/lib/extension/signature.ts`). `helm.authenticate_api_token()` returns the
key of the token's live pairing for this, and nothing else changed at the
pre-context boundary; the guard still counts three functions. A token lifted
from the extension's storage, a log or a proxy is therefore not usable on its
own. What this does not defend: somebody with the browser profile on disk has
both halves, because non-extractable means "not exportable by script", not
"not on disk".

**Who may pair, and how.** A person, from a browser session, holding a
tenant-wide (MSP-side) role, in the tab the extension opens. The page shows the
key's fingerprint, which the extension's settings also show, and pairing is
the person pressing Pair. The token goes from that response to the extension
by `window.postMessage` to Helm's own origin, received by a listener the
extension injected into that one tab and checked against a random state; it is
never in a URL or the person's hands (`src/lib/extension/pairing-protocol.ts`).
`helm.pair_browser_extension()` refuses a client-side role, a service account
and a token-authenticated request, and every `/api/extension/*` route checks
the tenant-wide scope again on each request. Since 1121 pairing also takes the person's
password again, and their authenticator code when they have one, checked
through the sign-in path (throttle and lockout included) and recorded as a
step-up immediately before the pairing; `helm.pair_browser_extension()`
refuses without `helm.step_up_verified()`. A session left open is therefore
not enough to mint a 30-day credential from it.

**What it may reveal.** `helm.reveal_secret()` has one more rung: an
extension token may reveal for `copy`, `autofill` and `totp` only, and a
password only when its secret is `standard`. Elevated and critical credentials
are listed with "Open in Helm" and refused if asked for anyway
(`not_permitted_for_extension`). Step-up was already unreachable to any token.
The personal vault is readable by the owner's extension, for `copy`, `autofill`
and codes, and not writable by it.

**Filling.** A click on a credential in the popup fills the sign-in form on the
tab (`extension/src/fill.ts`), with the password revealed for `autofill`, so
the audit log tells a fill from a copy. Nothing fills on page load. The script
runs in the extension's isolated world through `activeTab`, which reaches only
the tab's own origin, so a form in another site's frame is never filled, and
the fill is pinned to the document it found the form in. A credential Helm
matched to the tab's site fills at once; one from a search or the suggestions
first names the site Helm has it for and asks, which is the defence against a
lookalike page. A named site over plain http is refused; an IP address or an
internal name is allowed, since a device's admin page often has nothing else.
These are the honest extension's checks, not a server boundary: an extension
token could already copy the same password, so the server's limits are the
copy limits above.

**Locking.** A person can lock the extension behind a PIN or a password
(`extension/src/lock.ts`). Locked, the token is stored only encrypted, under
AES-GCM with a key from PBKDF2-SHA-256 (600,000 rounds) over the PIN or
password; unlocked, the plaintext token is held in `chrome.storage.session`,
which is memory only, so closing the browser or restarting the computer always
locks it, and the timeout (below) can lock it sooner. Five wrong tries in a
row forget the pairing. This is a local control: the PIN never reaches Helm,
Helm does not know which browsers are locked, and a copy of the browser
profile can be guessed against offline (a short PIN quickly, a password far
more slowly), so it defends against somebody at an unattended browser, not
against a stolen profile; revoking the browser in Helm is still the answer to
that.

**Lifetime.** An extension token lives 30 days and the extension renews it in
its last week (`helm.renew_browser_extension_token()`, which revokes the old
one in the same statement). Unused for 30 days, it lapses. Unpairing under
Personal → Browser extension, revocation by somebody holding `user:write` under
Administration → Browser extensions (`helm.revoke_browser_extension()`, from a
session, audited with whose browser it was), disabling the person or ending
their membership stops it on the next request.

**Lookup is not access.** The match and search routes return metadata only and
write no audit row, as 0210 decided for autofill: merely visiting a page must
not count as opening a credential. Each copy is a reveal with purpose `copy`,
audited exactly as the web interface's quick copy is. When nothing matches, the popup offers the
person's recent copies and, for MSP staff, the most copied client credentials:
`helm.extension_credential_activity()` reads those from the audit log, which the
extension's token cannot, and returns ids and counts only. The route resolves
them under RLS, so nothing the person could not open is listed.

**A personal API token cannot read the personal vault.** 1030's header said no
token could, relying on a token's actor never being a person; a personal token
(0750) is one. The owner policy now requires a request with no token, and the
extension's read-only policy admits only its own token type.

**Saving and updating (1200).** The extension offers to save a login after a
sign-in, to update a password that changed, and to add one from the popup. It
is a write path from a browser, so it is narrow, and each limit is enforced in
the database, not only the routes:

- *Write comes with a new pairing.* Pairings from 1200 carry `secret:write` and
  `asset:write`, narrowed to what the person holds; renewal copies a token's
  scopes, so a browser paired before keeps read-only until it is paired again,
  with the password.
- *Its own routes only.* `resolveIdentity()` refuses an extension token on any
  path not in `src/lib/extension/routes.ts` (match, search, the reveal and code
  routes, and the extension's save, update and check routes), so its write
  scopes never reach Helm's other write routes.
- *Standard passwords only.* Triggers on `secret` and `secret_version` refuse,
  for an extension token, a secret that is not standard (or that asks for a
  step-up, a reason, a higher rank, or is a TOTP seed), any change to a
  secret's protection, client or deletion, and a new version of anything but a
  standard password. An update is a new version, audited with the site as its
  reason, and only of a login the server itself matches to the page.
- *"Same password?" without a reveal.* `helm.extension_password_state()`
  compares the blind index of what was typed with the current version's and
  returns same, changed or unknown, only for a standard secret the person could
  reveal anyway. Nothing is decrypted, so a sign-in is not an audited reveal.
- *The personal vault.* The extension may insert and update its person's
  entries (two policies) and still cannot delete one. Saves are audited as
  `personal_vault.saved`, without the entry's name.
- *Exporting the personal vault* is the owner's alone and never the extension's:
  `POST /api/personal/vault/export` refuses every token and Field view, asks for
  the password (or sign-in provider) and any enrolled authenticator code each
  time, and writes one `personal_vault.exported` audit row with counts and no
  names. The file is plain text, so other password managers can read it, and
  Helm keeps no copy.

In the browser, a script runs on https pages only once the person turns on the
field icon or the save prompt, and is trusted no further than the page: it can
report a sign-in form or a sign-in, and never asks for a credential. The list
of logins and the save prompt are extension pages in frames
(`web_accessible_resources` with `use_dynamic_url`), so the page cannot read
them; clicks in them are ignored while the browser reports them hidden or
covered (`IntersectionObserver` with `trackVisibility`). Filling is asked for by
the list frame and done by the background into the frame it was opened over,
after the frame reports the same host. A typed login is held in
`chrome.storage.session` (memory, not readable by content scripts) until the
person answers, five minutes, or the tab closes. Nothing fills on page load, and
nothing presses Sign in.

**The timeout.** Settings choose how long unused (a page asking does not count)
and what then happens: lock, with a PIN or password set, or sign out, which
revokes the pairing in Helm and forgets it locally.

**Requiring the lock (1300).** The lock lives in the browser, so Helm cannot
see it. From 0.7.0 the extension states it on every request
(`X-Helm-Extension-Lock: pin | password | off`), and when an administrator
turns on *Require a PIN or password lock* (Administration → Browser
extensions, `user:write`), `tenantRoute` and `serviceRoute` refuse an
extension token that does not report a lock, or reports nothing, on every
route but "who am I", sign out and renew (`src/lib/extension/policy.ts`). This
is the extension's word, not proof: it makes every honest copy set a lock, and
does not stop somebody who already holds an unsealed pairing and edits the
extension. Revoking the browser is the answer to that.

### 4.7 Cross-site requests

The session cookie is `SameSite=Lax`, which keeps it off a request from another
*site* but not from another origin on the same site: with Helm at
helm.example.com, a page on any other *.example.com gets the cookie attached to
its POST. Every route wrapper (`tenantRoute`, `serviceRoute`, `publicRoute`)
therefore refuses a non-read request whose browser-set `Sec-Fetch-Site` is
`same-site` or `cross-site` (`src/lib/api/cross-site.ts`). A request carrying a
bearer token is exempt, because no page can attach one to another origin
without a preflight Helm never answers; so is a request with no
`Sec-Fetch-Site` at all (a server, or a browser older than Safari 16.4), which
keeps SameSite as its only defence.

### 4.8 Content Security Policy

Every page is served with a Content Security Policy carrying a fresh nonce
(`src/proxy.ts`, `src/lib/ui/csp.ts`). Scripts run only with that nonce, or
when loaded by one that has it (`'strict-dynamic'`); there is no
`'unsafe-inline'` or `'unsafe-eval'` for scripts in a production build. A page
may connect and post forms only to Helm, load images only from Helm (plus
`data:` and `blob:`), and be framed by nothing. Styles keep `'unsafe-inline'`
because React writes `style` attributes, which a nonce cannot cover.

Helm has no known way to get a script into a page; this is the second lock. The
API's file responses and the Homarr page (`/embed/`) set their own, stricter
policies and are not touched by the proxy.

### 4.9 Field view is read-only in two places

A Field view session (1250) is refused every write by the API's identity
resolver. Three account routes authenticate through `getServerIdentity()`
instead (an administrator's reset link, the authenticator, change password);
each calls `refuseFieldWrite()` first, and `tests/unit/field-routes.test.ts`
fails if a new route of that kind forgets. Export downloads are a GET and are
refused for Field view by the route itself.

---

## 5. Audit log

Monthly RANGE partitions, per-tenant SHA-256 hash chain, immutable by trigger and
by revoked privilege.

```
row_hash = sha256(prev_hash || canonical(row))
```

The canonical form is pinned field by field rather than derived from
`to_jsonb(NEW)`, so a later `ALTER TABLE` adding a column does not silently
change every hash computed afterwards and make history unverifiable across the
schema change.

`audit_chain_head` is both the serialisation point (the insert trigger takes a
row lock on it, which is what makes `chain_seq` gap-free) and the anchor point.

**What the chain gives you:** `helm.verify_audit_chain()` locates the exact
break. The test suite proves three attacks are detected: editing a row, deleting
a row, and the sophisticated case — editing a row *and recomputing its hash* so
it is internally consistent, which still fails because every later row's
`prev_hash` was computed from the original.

**And it constrains what a bug fix may do.** `node_id` is inside the canonical
form, so a migration that "corrected" a stored `node_id` would invalidate every
hash after it. When the secret rows turned out to carry the wrong `node_id`
(0610 — `helm.audit()`'s sixth parameter received the secret's id, so
`helm.node_visible(node_id)` was false for every one of them and a scoped
reader saw none of its own credential history), the fix had to be to the
*policy* rather than to the data. The predicate now asks
`helm.secret_node_visible(entity_id)` for `secret.created` and
`secret.rotated` — the question a row about a secret can answer — and the rows
already written are unchanged, so the chain still verifies. A log you can
retroactively tidy up is not evidence.

**What it does not give you:** protection from someone with superuser or
filesystem access, who can disable triggers and recompute the whole chain
forward. Tamper *evidence* requires the head to be witnessed somewhere Postgres
cannot reach. The anchoring worker writes witnessed heads to
`HELM_AUDIT_ANCHOR_DIR`, one JSON line each; `anchored_seq` records how far
that has got. The directory is only a witness if Helm cannot rewrite it — a
WORM mount, an append-only share, a path your backups snapshot — so the choice
of directory is an operational control, and without it the chain only detects
careless tampering.

---

## 6. Privilege separation

Four database roles, none of them superuser and **none with `BYPASSRLS`** — a
migration assertion fails the deploy if any helm role acquires it, because that
one attribute silently disables every policy in the system.

| Role | Can | Cannot |
| --- | --- | --- |
| `helm_app` | Serve requests | Read `secret_version`, read auth tokens, modify audit history, write keys |
| `helm_auth` | Run the Auth.js adapter | Touch any tenant data |
| `helm_key_admin` | Rotate keys, maintain partitions | Read documentation |
| `helm_auditor` | Read audit history | Write anything |

The table says five roles' worth of the model; `helm_worker` is a member of
`helm_app` and adds only the cross-tenant backlog enumerators.

**Who must show a sign-in (1590).** `set_session_context()` asks `helm_app`
for the request's credential (§3). It does not ask `helm_worker`,
`helm_key_admin`, `helm_auditor` or a superuser, which open contexts for jobs,
scripts and reports that nobody is signed in to. It tells them apart by
`session_user`, the role the connection logged in as, which `SET ROLE` cannot
change, and `helm_app` is a member of none of the three. So the worker process
serves the default pool from `helm_worker` (`src/workers/main.ts`), and the
UniFi webhook, which the controller's signature authenticates rather than a
sign-in, applies its events as the worker, the same way the poll does.

Assertions at the end of `0220_grants.sql` verify each of these negatives at
migration time rather than leaving them to a penetration test.

**Functions are granted by name.** Since `1540` a function a migration creates
is executable only by its owner until that migration grants it. Before, the
default was PostgreSQL's own (PUBLIC may execute anything new), because the
"revoke from PUBLIC" at the end of `0220` was per schema, and a per-schema entry
can add to the global default but never take from it. Seven `SECURITY DEFINER`
functions had been left executable by every role that way. The rules now:

* A `SECURITY DEFINER` function is never executable by PUBLIC. It carries its
  owner's privileges, so PUBLIC on one is a grant to every login.
* A helper that a policy, CHECK constraint, column default, index or view calls
  must be granted to the roles that reach the table, because PostgreSQL checks
  EXECUTE as the querying role. `CREATE OR REPLACE` keeps existing grants;
  `DROP` and `CREATE` starts from nothing.
* A function only the worker calls is granted to `helm_worker`, not to
  `helm_app`. `helm_worker` is a member of `helm_app`, so anything granted to
  `helm_app` is also reachable from an HTTP request.

`db/tests/security.sql` §54 fails on the first and second, and
`db/tests/tamper.sql` Case 8 proves the check catches a forgotten grant.

**Columns where the table is shared.** `helm_app` may update only `name`,
`first_name`, `last_name`, `timezone`, `theme` and `updated_at` on `app_user`
(`1540`). The account page writes nothing else; email, sign-in times and
`disabled_at` are written by `helm_auth` or by `SECURITY DEFINER` functions.

### The migrating role is the exception, and it has to be

Everything above is about roles that must NOT bypass RLS. The role that applies
the migrations must, and that is not a contradiction — it is the hinge the rest
turns on.

Every sensitive table is `FORCE ROW LEVEL SECURITY`, which subjects the table
**owner** to its own policies, and every `SECURITY DEFINER` function runs as
whoever owns it: the role that ran the migrations. So if migrations run as a
role RLS applies to, those functions match zero rows. `helm.reveal_secret()`
returns NULL instead of the credential. Nothing raises, nothing logs, and the
deployment looks healthy until somebody tries to read a password.

`db/migrate.ts` therefore refuses to run as such a role, and proves it
empirically — it creates a temporary `FORCE RLS` table and checks whether it can
read its own row — rather than trusting a `rolsuper` lookup that inheritance and
`BYPASSRLS` can both make wrong. `tests/integration/migrate-guard.test.ts`
asserts both directions.

None of this widens what the runtime roles can do. The migrating connection is
used by `pnpm db:migrate` and by nothing at request time.

---

## 7. Known limitations

Stated because planning around an overstated guarantee is worse than planning
around a known gap.

### 7.1 The session context and SQL injection

The session context defends against **application logic errors** — a forgotten
`WHERE`, a mis-scoped join, an ORM helper that ignores the tenant. Against an
attacker who can execute arbitrary SQL as the request role, it now holds in the
two ways it once did not:

* **The context cannot be overwritten (since 1570).** Until 1570 the context was
  a set of ordinary `helm.*` session settings, and a later `SET LOCAL` in the
  same transaction could replace any of them: tenant, actor, organisation scope,
  permissions, step-up. The deep review of 2026-12-11 (D3) reproduced it: two
  `SET LOCAL` lines, and a reveal in another tenant was granted and audited
  under that tenant's administrator. The context is now sealed (§3), and
  `db/tests/security.sql` section 55 repeats that reproduction and expects
  nothing to change.
* **The actor must be the one signed in (since 1590).** Until 1590
  `set_session_context()` checked that the actor was an active member and
  derived role, scope and permissions from the database, but took the actor id
  itself on trust: injected SQL could open a genuine context for any member
  whose id it could find, a rival MSP's administrator included. It now asks
  the web app for the request's own session or API token and opens a context
  only for that credential's owner (§3). Injected SQL can still act as the
  person whose request it arrived in, which that person could do anyway; it
  can no longer become anybody else. `db/tests/security.sql` section 56 tries
  a missing, invented, expired and borrowed credential, and a token from
  another tenant, and expects each to be refused.

What still holds against injected SQL as `helm_app`:

* `helm_app` has no privilege at all on `secret_version`, `auth_session`,
  `auth_account` and the other sign-in tables (0220). Ciphertext comes out only
  through `reveal_secret()`, and tokens not at all.
* A granted reveal returns ciphertext and a wrapped data key, not a password.
  The master key is not in the database (§4.1), so unwrapping needs the
  application process itself.
* The audit log is append-only and hash-chained (§5). An injected action can be
  recorded under the wrong name, but not removed or edited unnoticed.
* Since `1540`, no `SECURITY DEFINER` function is executable by every role, the
  web tier cannot run the worker's functions, and `helm_app` can change only the
  name, time zone and theme on a person's row (§6).

Mitigations in force: parameterised queries everywhere (postgres.js tagged
templates and Drizzle; the two `tx.unsafe()` calls take a column name from a
fixed map), and no `BYPASSRLS`.

Closing this needed both halves: seal the context (1570) and bind
`set_session_context()` to the sign-in (1590), so it opens a context only for
whoever actually authenticated. Both are done. What is left is the reach of the
request itself: injected SQL runs with the signed-in person's own permissions,
and the roles that are not asked for a sign-in (the worker, key administration
and the auditor) are trusted to name their actor correctly.

For deployments that want a harder boundary, the options are a database role per
tenant with `SET ROLE`, or a data-access proxy. Both cost operational complexity
that a single-MSP deployment usually should not pay.

### 7.2 "Zero-knowledge" is not what this is

Helm uses envelope encryption with a server-accessible per-tenant DEK. The server
*can* decrypt. That is a deliberate choice, because the product requires it:
browser-extension autofill, RMM/PSA credential sync, server-side TOTP generation
and compliance exports are all impossible over data the server cannot read.

Compromise of the application **and** KMS authorisation exposes secrets. If
genuine end-to-end encryption is wanted for a subset of items (break-glass
accounts, domain admin, DR keys), the schema can carry it as a per-item flag —
those items would be opaque to the server and excluded from autofill, sync and
export. That is a deliberate future extension, not something silently assumed.

### 7.3 Audit write serialisation

The hash chain serialises audit writes per tenant via the row lock on
`audit_chain_head`. At MSP volumes (thousands of events a day) this is the right
trade for a chain that proves something. A deployment writing millions of events
per second would need a different design — batched Merkle trees rather than a
linear chain.

### 7.4 Search index

`search_document` is the least protected copy of the data: denormalised, widely
read, and cached. Secret material
never enters it — credentials contribute label, username, type and URL only, and
flexible-asset fields are indexed **only** when explicitly allow-listed at schema
publish time, with `CHECK (NOT (secret_fields && searchable_fields))` preventing
a field being both.

### 7.5 Autofill matching

Match types are exact-host and registrable-domain subtree only. There is
deliberately **no regex or wildcard type**: hand-written `*.example.com` patterns
reliably end up matching `example.com.attacker.tld`. The extension sends the
browser-reported origin, never a page-supplied string, and the server resolves
candidates — the extension never holds a searchable copy of the vault.

The lookup that exists (§4.6) matches a credential's URL field by its host
(`helm.url_host()`) and any `credential_domain` rule, exactly or under the same
registrable domain, which the server computes from the Public Suffix List with
its private section. The tab's URL is parsed with `new URL()`, so a Unicode
lookalike arrives as punycode and never equals an ASCII host; an IP address or
intranet name only ever matches exactly.

### 7.6 Session tokens are stored as hashes; provider tokens are not

API tokens, password-reset tokens and, since `1290`, session tokens are stored
as SHA-256 digests, so a copy of those tables yields nothing a browser or a
client can present. The cookie carries the session token; `auth_session` holds
`sha256(token)`, and every statement that names the column goes through
`storedSessionToken()` (`src/lib/auth/session-cookie.ts`), including the
Auth.js adapter's, which is wrapped. A CHECK constraint refuses anything that
is not a 64-character hash, so a code path that forgot would fail rather than
store a token.

What remains: `auth_account` holds identity-provider access and refresh tokens
in the clear, as the Auth.js adapter writes them. Helm does not use them after
sign-in. A database dump of the `helm_auth`-owned tables therefore yields those
until the provider expires them. `helm_app` cannot read the table (§6), so this
is about backups and database-host compromise, not about a request-path bug.

---

## 8. Verification

```bash
pnpm test:sql    # the SQL security suite, against a real Postgres 16 cluster
pnpm verify      # typecheck + migration manifest + every vitest suite + schema drift
```

The SQL suite covers fail-closed defaults, tenant isolation, organisation
scoping, the full reveal authorisation ladder, audit immutability, three tamper
scenarios, GCM nonce reuse, cross-tenant FK rejection, expiry projection, graph
traversal across the isolation boundary, inline-secret rejection, and the export
controls that survived the removal of two-person approval in `0400` (§15, §35).

The TypeScript suite adds the real cryptographic path end to end: RFC 6238
vectors, AAD replay across tenant/secret/field/version, KEK context binding, DEK
cache semantics, audit coupling on reveal and denial, key rotation with backlog
convergence, and the stale-version guard that stops a rotation worker reverting
a credential.

Integration tests connect as the real non-superuser roles, which is what made
three otherwise-invisible bugs findable: a deferred constraint trigger reading
`secret_version` as the invoker (only fires at COMMIT, so a rolling-back suite
never reached it), the denial-audit rollback above, and a graph traversal that
duplicated every node downstream of a pair joined by two relations.
