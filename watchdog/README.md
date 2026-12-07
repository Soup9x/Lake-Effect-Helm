# Helm watchdog (Cloudflare Worker)

A small Cloudflare Worker that checks Helm **from outside** every 5 minutes and
emails you when something changes:

- Helm is down or unreachable (server, Docker or Cloudflare tunnel down).
- Helm's background worker has gone quiet, or a job in it is hung, starved of
  slots, or locked out. This is the "Docker says healthy but nothing syncs" case.
- An integration sync is more than an hour overdue, stuck, or failing 3+ times in a row.
- Everything is OK again (with how long it was down and what was wrong).

It alerts **once per change**, not every 5 minutes. A new problem has to be seen
on 2 checks in a row (about 5 to 10 minutes) so a blip doesn't wake you up. While a
problem lasts it reminds you every 12 hours. The first run sends a "watchdog is on"
email, so you know the alerts reach you.

It runs on Cloudflare, not on the Helm server. It keeps working when Helm, Docker
or the server is down. It sends email through Microsoft 365 (Graph), not through
Helm, for the same reason.

`worker.js` is one file with no build step. You can paste it straight into the
Cloudflare dashboard.

## What Helm gives it

`GET /api/watchdog` with `Authorization: Bearer helm_wd_…`. You make the token in
**Administration → Integrations → Watchdog**. The answer is JSON:

```json
{ "status": "problem", "checkedAt": "…",
  "problems": [{ "code": "worker_silent", "severity": "critical",
                 "message": "Helm's background worker has not checked in for 9 minutes. …" }],
  "worker": { "lastSeenSecondsAgo": 540, "upSince": "…", "jobs": [{ "name": "m365.sync", "phase": "running", "minutes": 3 }] },
  "syncs": [{ "provider": "action1", "connections": 1, "lateMinutes": 0, "failing": 0 }] }
```

It never names a client, connection, device or person. A missing, wrong or revoked
token gets a plain 401. Add `?strict=1` and a problem answers 503, for uptime
monitors that only look at the status code.

| Code | Severity | Means |
|---|---|---|
| `worker_never` | critical | No worker has ever checked in. |
| `worker_silent` | critical | The worker hasn't checked in for 2+ minutes (it ticks every 15 s). |
| `job_stuck` | critical | A job has been running (or waiting for a DB connection) for 60+ minutes. |
| `job_waiting` | critical | A due job has had no free slot for 15+ minutes. |
| `job_locked_out` | critical | Another process has held a job's lock for 30+ minutes. |
| `sync_late` | warning | A sync is 60+ minutes overdue and hasn't started. |
| `sync_stuck` | warning | A sync run has been open for 2+ hours. |
| `sync_failing` | warning | A connection has failed 3+ times in a row. |
| `database` | critical | Helm is up but can't reach Postgres (HTTP 503). |

The Worker adds its own codes when it can't get an answer: `unreachable` (timeout,
or Cloudflare 52x), `down` (other 5xx), `access_blocked` (Cloudflare Access login
page or a 403), `token_rejected` (401 from Helm), `not_found` (Helm too old, or
wrong `HELM_URL`), `config` (a setting is missing).

## Settings

| Name | Type | Example / default |
|---|---|---|
| `STATE` | KV namespace binding | required |
| `HELM_URL` | text | `https://helm.havrontechnology.com` |
| `HELM_WATCHDOG_TOKEN` | secret | `helm_wd_…` from Helm |
| `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | secret | only if Helm sits behind Cloudflare Access |
| `EMAIL_FROM` | text | `helm@havrontechnology.com` |
| `EMAIL_TO` | text | `vendors@havrontechnology.com` (comma separated for more) |
| `M365_TENANT_ID` | text | `havrontechnology.com` |
| `M365_CLIENT_ID` | text | the app registration's Application (client) ID |
| `M365_CLIENT_SECRET` | secret | that app's client secret **Value** |
| `NTFY_TOPIC`, `TEAMS_WEBHOOK_URL`, `DISCORD_WEBHOOK_URL`, `SLACK_WEBHOOK_URL` | secret | other places to alert, all optional |
| `CONFIRM_RUNS` | text | `2` |
| `REMIND_HOURS` | text | `12` (`0` = never remind) |
| `ALERT_WARNINGS` | text | `true`; `false` = only critical problems |
| `IGNORE` | text | e.g. `sync_failing` |
| `TEST_KEY` | secret | optional; turns on the test page |
| `NAME` | text | `Helm` |

## Test page

When `TEST_KEY` is set, the Worker's own address answers:

- `https://helm-watchdog.<you>.workers.dev/?key=<TEST_KEY>` shows what Helm answers right now and what the watchdog remembers.
- `…&send=test` also sends a test email.
- `…&send=run` runs one check exactly as the timer does.

Without `TEST_KEY` (or with the wrong key) it answers 404.

## Deploying

Step by step in the Cloudflare dashboard, with no command line: [SETUP.md](SETUP.md).
From a terminal instead:

```sh
cd watchdog
npx wrangler kv namespace create helm-watchdog   # put the id in wrangler.jsonc
# edit HELM_URL and the other vars in wrangler.jsonc
npx wrangler secret put HELM_WATCHDOG_TOKEN
npx wrangler secret put M365_CLIENT_SECRET
npx wrangler deploy
```

Run it locally against a Helm with `npx wrangler dev --test-scheduled`, then open
`http://localhost:8787/__scheduled`.
