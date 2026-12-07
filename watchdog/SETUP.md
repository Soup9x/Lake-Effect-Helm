# Helm watchdog: setup (Cloudflare dashboard, no command line)

The watchdog is a Cloudflare Worker that checks Helm every 5 minutes from outside.
It emails you when Helm goes down, when its background worker goes quiet or hangs,
or when syncs fall behind, and again when everything is OK. It emails once per
change, not every 5 minutes. Code and reference: `watchdog/` in the Helm repo.

About 20 minutes. You need: Helm updated to a version with the watchdog (migration
1440), Cloudflare dashboard access, and Entra admin for havrontechnology.com.

Alerts go **from helm@havrontechnology.com to vendors@havrontechnology.com** through
Microsoft 365. They don't go through Helm, so they still arrive when Helm is down.
Your MX records stay as they are. You can change either address later.

---

## 1. Update Helm

Administration → Updates → **Update now**, or on the server
`cd /opt/lake-effect-helm && git pull && sudo ./deploy/setup.sh`.

## 2. Make a watchdog token in Helm

Administration → Integrations → **Watchdog** → **Make a watchdog token** → Make token.
Copy the **token** (`helm_wd_…`) and the **check address**. The token is shown only
once. If you lose it, revoke it and make another.

## 3. An Entra app that can send the email

Use a new app that can only send mail. Don't reuse the Microsoft 365 sync app:
that one can read your whole tenant, and its secret would then sit in Cloudflare.

1. entra.microsoft.com → **App registrations** → **New registration**.
   Name `Helm watchdog`, single tenant, no redirect URI → Register.
2. Copy the **Application (client) ID**.
3. **API permissions** → Add a permission → Microsoft Graph → **Application permissions**
   → `Mail.Send` → Add. Then **Grant admin consent for Havron Technology**.
4. **Certificates & secrets** → New client secret, `watchdog`, 24 months → copy the
   **Value** (not the Secret ID). Put a reminder in your calendar a few weeks before
   it expires. When it expires, the emails stop.

Optional: `Mail.Send` on its own lets the app send as any mailbox. To limit it to
helm@ only, use Exchange Online PowerShell (RBAC for Applications) **instead of**
step 3's Entra permission:

```powershell
Connect-ExchangeOnline
# ObjectId = Enterprise applications → Helm watchdog → Object ID
New-ServicePrincipal -AppId <client id> -ObjectId <enterprise app object id> -DisplayName "Helm watchdog"
New-ManagementScope -Name "Helm mailbox only" -RecipientRestrictionFilter "PrimarySmtpAddress -eq 'helm@havrontechnology.com'"
New-ManagementRoleAssignment -App <client id> -Role "Application Mail.Send" -CustomResourceScope "Helm mailbox only"
```

## 4. If Helm is behind Cloudflare Access

Skip this if you can open Helm without a Cloudflare login page first.

1. Zero Trust → Access → **Service credentials** → Service Tokens → **Create**,
   name `helm-watchdog`. Copy the **Client ID** and **Client Secret** (shown once).
2. Access → Applications → your Helm application → **Policies** → Add a policy:
   Action **Service Auth**, Include **Service Token** = `helm-watchdog`. Save.

## 5. Create the Worker

1. Cloudflare dashboard → **Workers & Pages** → **Create** → Worker →
   "Start with Hello World" → name it `helm-watchdog` → **Deploy**.
2. **Edit code**. Delete everything and paste the whole of
   https://raw.githubusercontent.com/Soup9x/Lake-Effect-Helm/main/watchdog/worker.js
   → **Deploy**.

## 6. Give it somewhere to remember things (KV)

1. **Storage & Databases → KV** (Workers KV) → **Create** → name `helm-watchdog`.
2. Back on the Worker → **Bindings** → Add binding → **KV namespace** →
   Variable name `STATE`, namespace `helm-watchdog` → Add/Deploy.

## 7. Settings

Worker → **Settings → Variables and Secrets** → Add each of these. Use type
**Secret** where it says secret, and **Text** for the rest:

| Name | Type | Value |
|---|---|---|
| `HELM_URL` | Text | `https://helm.havrontechnology.com` (or whichever address you use) |
| `HELM_WATCHDOG_TOKEN` | Secret | the `helm_wd_…` token from step 2 |
| `EMAIL_FROM` | Text | `helm@havrontechnology.com` |
| `EMAIL_TO` | Text | `vendors@havrontechnology.com` (comma separate for more than one) |
| `M365_TENANT_ID` | Text | `havrontechnology.com` |
| `M365_CLIENT_ID` | Text | the Application (client) ID from step 3 |
| `M365_CLIENT_SECRET` | Secret | the client secret Value from step 3 |
| `CF_ACCESS_CLIENT_ID` | Secret | only if you did step 4 |
| `CF_ACCESS_CLIENT_SECRET` | Secret | only if you did step 4 |
| `TEST_KEY` | Secret | any long random text, for the test page (optional, recommended) |

Deploy when it asks.

## 8. Run it every 5 minutes

Worker → **Settings → Trigger Events** (Triggers) → Add → **Cron Triggers** →
"Every 5 minutes" (`*/5 * * * *`) → Add.

## 9. Check it works

- Open `https://helm-watchdog.<your-subdomain>.workers.dev/?key=<TEST_KEY>&send=test`.
  The page shows what Helm answers right now, and a test email should arrive.
  If `check.problems` says `access_blocked`, redo step 4. If it says
  `token_rejected`, redo step 2.
- Within 5 minutes you get **"Helm watchdog is on"**. After that you only hear
  from it when something changes.
- In Helm, the Watchdog card shows "last check" moving every 5 minutes.

If no email arrives: Worker → **Logs** (Observability). A `401` from
`login.microsoftonline.com` means the client ID or secret is wrong. A `403` from
`sendMail` means admin consent (step 3) is missing or the mailbox isn't in the scope.

## What the alerts mean

- **Helm could not be reached / Cloudflare cannot reach Helm's server (52x)**:
  the server, Docker or the tunnel is down.
- **Background worker has not checked in**: the worker container stopped or hung.
  Before restarting, capture what it is stuck on (see `worker-silent-stall` notes):
  in `/opt/lake-effect-helm`:
  `sudo docker compose exec postgres sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -U postgres -d helm -c "SELECT usename, state, wait_event_type, wait_event, now()-state_change, left(query,90) FROM pg_stat_activity WHERE datname='"'"'helm'"'"'"'`
  (or follow runbooks/sync-not-starting.md). Then `sudo docker compose restart worker`.
- **The X job has been running for N minutes / waiting for a free slot**: a job is hung
  and holding a slot. Capture the same query as above, then restart the worker.
- **X sync is overdue / failing**: check Administration → Integrations → that card.

## Changing things later

- Quieter: set `ALERT_WARNINGS` = `false` (only Helm/worker problems), or
  `IGNORE` = `sync_failing` (comma separated codes).
- Faster or slower: `CONFIRM_RUNS` (default 2 checks before alerting),
  `REMIND_HOURS` (default 12; 0 = never).
- Pause: delete the cron trigger. To stop it for good, revoke the token in Helm
  and delete the Worker.
- New version of worker.js: paste it again (step 5.2). Settings and memory stay.
