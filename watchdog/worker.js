/**
 * Helm watchdog: a Cloudflare Worker that checks Helm from OUTSIDE.
 *
 * Every few minutes (a Cron Trigger) it calls Helm's GET /api/watchdog with a
 * watchdog token made in Administration → Integrations → Watchdog, and alerts
 * when the answer CHANGES: Helm down, the background worker silent or stuck,
 * syncs late or failing, and again when it all recovers. It remembers the
 * last state in Workers KV, so a problem alerts once, not every run (with an
 * optional reminder while it lasts).
 *
 * One file, no build step and no dependencies, so it can be pasted into the
 * Cloudflare dashboard as it is. Setup: watchdog/SETUP.md.
 *
 * Settings (Worker → Settings → Variables and Secrets; "secret" = encrypt it):
 *   HELM_URL               Helm's address, e.g. https://helm.example.com
 *   HELM_WATCHDOG_TOKEN    secret, helm_wd_…
 *   CF_ACCESS_CLIENT_ID    secret, optional: a Cloudflare Access service token
 *   CF_ACCESS_CLIENT_SECRET  secret, optional: its secret
 *   STATE                  KV namespace binding (required)
 *   Where alerts go (any number of them):
 *   EMAIL_FROM             the Microsoft 365 mailbox alerts are sent from, e.g. helm@example.com
 *   EMAIL_TO               who gets them, comma separated
 *   M365_TENANT_ID         the Entra tenant (id or domain)
 *   M365_CLIENT_ID         an Entra app with the Mail.Send application permission
 *   M365_CLIENT_SECRET     secret: that app's client secret VALUE
 *   NTFY_TOPIC             secret: ntfy topic name (push to the ntfy phone app)
 *   NTFY_SERVER            optional, default https://ntfy.sh
 *   NTFY_TOKEN             secret, optional: ntfy access token
 *   TEAMS_WEBHOOK_URL      secret: Teams Workflows "webhook request" URL
 *   DISCORD_WEBHOOK_URL    secret: Discord channel webhook URL
 *   SLACK_WEBHOOK_URL      secret: Slack incoming webhook URL
 *   Tuning (all optional):
 *   NAME                   what alerts call Helm, default "Helm"
 *   CONFIRM_RUNS           runs in a row a NEW problem must be seen before it alerts, default 2
 *   REMIND_HOURS           remind every this many hours while a problem lasts, default 12 (0 = never)
 *   ALERT_WARNINGS         "false" to alert only on critical problems (Helm or its worker), default true
 *   IGNORE                 problem codes never to alert on, comma separated, e.g. sync_failing
 *   TEST_KEY               secret, optional: turns on the test page (see fetch below)
 */

const STATE_KEY = 'state';
const TIMEOUT_MS = 20_000;

export default {
  /** The Cron Trigger. */
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(this.run(env));
  },

  /**
   * Off unless TEST_KEY is set. Then:
   *   /?key=<TEST_KEY>             what Helm answers now and what the watchdog remembers
   *   /?key=<TEST_KEY>&send=test   also sends a test alert to every channel
   *   /?key=<TEST_KEY>&send=run    runs one check exactly like the timer does
   */
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!env.TEST_KEY || !this.sameText(url.searchParams.get('key') ?? '', env.TEST_KEY)) {
      return new Response('Not found', { status: 404 });
    }
    const send = url.searchParams.get('send');
    if (send === 'run') {
      const outcome = await this.run(env);
      return Response.json(outcome);
    }
    const check = await this.probe(env);
    const state = env.STATE ? await env.STATE.get(STATE_KEY, 'json') : null;
    let sent = null;
    if (send === 'test') {
      sent = await this.notify(env, {
        kind: 'test',
        title: `${this.name(env)} watchdog: test alert`,
        body: `This is a test from the ${this.name(env)} watchdog. Right now: ${check.problems.length ? check.problems.map((p) => p.message).join(' ') : 'everything is OK.'}`,
      });
    }
    return Response.json({ check, state, sent, channels: this.channels(env) });
  },

  /** One check: ask Helm, compare with last time, alert on a change. */
  async run(env, now = Date.now()) {
    if (!env.STATE) throw new Error('The STATE KV namespace binding is missing.');
    const check = await this.probe(env);
    const problems = this.relevant(env, check.problems);
    const previous = (await env.STATE.get(STATE_KEY, 'json')) ?? null;
    const { state, alert } = this.decide(env, previous, problems, now);

    let delivered = null;
    if (alert) {
      delivered = await this.notify(env, alert);
      // Nothing got through: keep the old state so the next run tries again.
      if (delivered.length > 0 && delivered.every((d) => !d.ok)) {
        console.log('no alert channel accepted the alert; will retry next run', JSON.stringify(delivered));
        return { check, alert, delivered, saved: false };
      }
    }
    if (JSON.stringify(state) !== JSON.stringify(previous)) {
      await env.STATE.put(STATE_KEY, JSON.stringify(state));
    }
    return { check, alert, delivered, saved: true };
  },

  /** Asks Helm, and turns every kind of failure into problems in the same shape Helm uses. */
  async probe(env) {
    const target = this.checkUrl(env);
    if (!target) {
      return this.fail('config', 'HELM_URL is not set on the watchdog Worker.');
    }
    if (!env.HELM_WATCHDOG_TOKEN) {
      return this.fail('config', 'HELM_WATCHDOG_TOKEN is not set on the watchdog Worker.');
    }
    const headers = {
      Authorization: `Bearer ${env.HELM_WATCHDOG_TOKEN}`,
      Accept: 'application/json',
      'User-Agent': 'helm-watchdog/1',
    };
    if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
      headers['CF-Access-Client-Id'] = env.CF_ACCESS_CLIENT_ID;
      headers['CF-Access-Client-Secret'] = env.CF_ACCESS_CLIENT_SECRET;
    }

    let response;
    const started = Date.now();
    try {
      response = await fetch(target, { headers, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      return this.fail('unreachable', timedOut
        ? `${this.name(env)} did not answer within ${TIMEOUT_MS / 1000} seconds.`
        : `${this.name(env)} could not be reached (${String(error?.message ?? error)}).`);
    }
    const ms = Date.now() - started;
    const text = await response.text().catch(() => '');
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return this.classify(env, response.status, response.headers, body, ms);
  },

  /** Pure: a response from Helm (or from Cloudflare in front of it) → a check result. */
  classify(env, status, headers, body, ms = 0) {
    const name = this.name(env);
    const get = (h) => (headers && typeof headers.get === 'function' ? headers.get(h) : null) ?? '';
    // A redirect is Cloudflare Access sending us to its login page.
    if (status >= 300 && status < 400) {
      return this.fail('access_blocked', `Cloudflare Access is blocking the watchdog (redirect to ${get('location').split('?')[0] || 'a login page'}). Give it a service token, or bypass Access for /api/watchdog.`);
    }
    if (status === 401 && /helm-watchdog/.test(get('www-authenticate'))) {
      return this.fail('token_rejected', `${name} refused the watchdog token. It was revoked or mistyped; make a new one in Administration → Integrations → Watchdog.`);
    }
    if (status === 401 || status === 403) {
      return this.fail('access_blocked', `The watchdog was refused (HTTP ${status}) before reaching ${name}, most likely by Cloudflare Access or a firewall rule.`);
    }
    if (status === 404) {
      return this.fail('not_found', `${name} has no /api/watchdog (HTTP 404). Is HELM_URL right, and is ${name} updated to a version with the watchdog?`);
    }
    if (body && Array.isArray(body.problems) && (status === 200 || status === 503)) {
      return {
        reachable: true,
        status: body.status === 'ok' ? 'ok' : body.status === 'down' ? 'down' : 'problem',
        httpStatus: status,
        ms,
        problems: body.problems.map((p) => ({
          code: String(p.code),
          severity: p.severity === 'warning' ? 'warning' : 'critical',
          message: String(p.message),
        })),
        worker: body.worker ?? null,
      };
    }
    if (status >= 520 && status <= 530) {
      return this.fail('unreachable', `Cloudflare cannot reach ${name}'s server (HTTP ${status}). The server, Docker or the Cloudflare tunnel is down.`);
    }
    if (status >= 500) {
      return this.fail('down', `${name} is answering with errors (HTTP ${status}).`);
    }
    if (status === 200) {
      return this.fail('access_blocked', `${name} answered with something other than the watchdog's JSON, most likely a Cloudflare Access login page.`);
    }
    return this.fail('down', `${name} answered HTTP ${status}.`);
  },

  fail(code, message) {
    return { reachable: false, status: 'down', problems: [{ code, severity: 'critical', message }] };
  },

  /** Drops what the settings say not to alert on. */
  relevant(env, problems) {
    const ignore = new Set(String(env.IGNORE ?? '').split(',').map((s) => s.trim()).filter(Boolean));
    const warnings = String(env.ALERT_WARNINGS ?? 'true').toLowerCase() !== 'false';
    return problems.filter((p) => !ignore.has(p.code) && (warnings || p.severity === 'critical'));
  },

  /**
   * Pure: last state + this run's problems → the state to keep, and the alert to
   * send if any. A problem's identity is its code, so "running 61 minutes" and
   * "running 66 minutes" are the same problem, not a new alert every run.
   */
  decide(env, previous, problems, now) {
    const confirmRuns = Math.max(1, Number.parseInt(env.CONFIRM_RUNS ?? '2', 10) || 2);
    const remindHours = Math.max(0, Number(env.REMIND_HOURS ?? '12') || 0);
    const signature = [...new Set(problems.map((p) => p.code))].sort().join(',');
    const name = this.name(env);
    const iso = new Date(now).toISOString();

    if (!previous) {
      // First run ever: say so, which also proves the alert channel works.
      const state = { signature, since: iso, alertedAt: iso, pending: null, lastProblems: problems };
      return {
        state,
        alert: {
          kind: signature ? 'problem' : 'started',
          title: signature ? `${name} has a problem` : `${name} watchdog is on`,
          body: signature
            ? this.describe(problems)
            : `The watchdog checked ${name} and everything is OK. You will hear from it again only when that changes.`,
        },
      };
    }

    if (signature === previous.signature) {
      const state = { ...previous, pending: null, lastProblems: problems };
      if (signature && remindHours > 0 && now - Date.parse(previous.alertedAt) >= remindHours * 3_600_000) {
        state.alertedAt = iso;
        return {
          state,
          alert: {
            kind: 'reminder',
            title: `${name} still has a problem`,
            body: `Still not fixed, ${this.duration(now - Date.parse(previous.since))} on. ${this.describe(problems)}`,
          },
        };
      }
      // Messages change every run ("61 minutes", "66 minutes"); keep the stored
      // copy from the alert so KV is written only when something changes.
      return { state: { ...state, lastProblems: previous.lastProblems }, alert: null };
    }

    // Something changed. Recovery counts at once; a new problem must be seen
    // confirmRuns times in a row, so a single blip does not wake anybody.
    const seen = previous.pending && previous.pending.signature === signature ? previous.pending.count + 1 : 1;
    if (signature && seen < confirmRuns) {
      return { state: { ...previous, pending: { signature, count: seen } }, alert: null };
    }

    const state = { signature, since: iso, alertedAt: iso, pending: null, lastProblems: problems };
    if (!signature) {
      return {
        state,
        alert: {
          kind: 'recovered',
          title: `${name} is OK again`,
          body: `Everything is OK again after ${this.duration(now - Date.parse(previous.since))}. It was: ${this.describe(previous.lastProblems ?? [])}`,
        },
      };
    }
    const critical = problems.some((p) => p.severity === 'critical');
    return {
      state,
      alert: {
        kind: critical ? 'problem' : 'warning',
        title: previous.signature ? `${name}: the problem changed` : critical ? `${name} has a problem` : `${name} needs a look`,
        body: this.describe(problems),
      },
    };
  },

  describe(problems) {
    if (!problems.length) return 'nothing.';
    return problems.map((p) => `- ${p.message}`).join('\n');
  },

  duration(ms) {
    const m = Math.max(1, Math.round(ms / 60_000));
    if (m < 120) return `${m} minute${m === 1 ? '' : 's'}`;
    const h = Math.round(m / 60);
    if (h < 48) return `${h} hours`;
    return `${Math.round(h / 24)} days`;
  },

  name(env) {
    return (env.NAME && String(env.NAME).trim()) || 'Helm';
  },

  /** HELM_URL may be Helm's address or the full check address. */
  checkUrl(env) {
    const raw = String(env.HELM_URL ?? '').trim();
    if (!raw) return null;
    const url = new URL(raw);
    if (!url.pathname.replace(/\/+$/, '').endsWith('/api/watchdog')) {
      url.pathname = `${url.pathname.replace(/\/+$/, '')}/api/watchdog`;
    }
    return url.toString();
  },

  /** Helm's own address, for "open Helm" links in alerts. */
  helmBase(env) {
    const target = this.checkUrl(env);
    if (!target) return null;
    const url = new URL(target);
    return `${url.origin}${url.pathname.replace(/\/api\/watchdog\/?$/, '')}`;
  },

  channels(env) {
    const list = [];
    if (env.NTFY_TOPIC) list.push('ntfy');
    if (env.TEAMS_WEBHOOK_URL) list.push('teams');
    if (env.DISCORD_WEBHOOK_URL) list.push('discord');
    if (env.SLACK_WEBHOOK_URL) list.push('slack');
    if (env.M365_TENANT_ID && env.M365_CLIENT_ID && env.M365_CLIENT_SECRET && env.EMAIL_FROM && env.EMAIL_TO) list.push('email');
    return list;
  },

  /** Sends to every configured channel; one failing does not stop the others. */
  async notify(env, alert) {
    const channels = this.channels(env);
    console.log(`alert (${alert.kind}): ${alert.title}\n${alert.body}`);
    const results = [];
    for (const channel of channels) {
      try {
        const response = await this.sendTo(channel, env, alert);
        results.push({ channel, ok: !response || response.ok, status: response ? response.status : null });
        if (response && !response.ok) {
          console.log(`${channel} refused the alert: HTTP ${response.status} ${(await response.text().catch(() => '')).slice(0, 300)}`);
        }
      } catch (error) {
        results.push({ channel, ok: false, error: String(error?.message ?? error) });
        console.log(`${channel} failed: ${String(error)}`);
      }
    }
    return results;
  },

  async sendTo(channel, env, alert) {
    const link = this.helmBase(env);
    const good = alert.kind === 'recovered' || alert.kind === 'started' || alert.kind === 'test';
    const text = `${alert.body}${link ? `\n\n${link}` : ''}`;
    const json = (url, payload) => fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    switch (channel) {
      case 'ntfy': {
        const server = String(env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/+$/, '');
        const headers = {
          // ntfy reads non-ASCII titles only when encoded; keep them plain.
          Title: this.ascii(alert.title),
          Priority: alert.kind === 'problem' ? 'urgent' : alert.kind === 'reminder' || alert.kind === 'warning' ? 'high' : 'default',
          Tags: good ? 'white_check_mark' : alert.kind === 'warning' ? 'warning' : 'rotating_light',
        };
        if (link) headers.Click = link;
        if (env.NTFY_TOKEN) headers.Authorization = `Bearer ${env.NTFY_TOKEN}`;
        return fetch(`${server}/${encodeURIComponent(env.NTFY_TOPIC)}`, {
          method: 'POST', headers, body: alert.body, signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      }
      case 'teams':
        // A Teams Workflows "When a Teams webhook request is received" flow
        // posts the Adaptive Card it is given.
        return json(env.TEAMS_WEBHOOK_URL, {
          type: 'message',
          attachments: [{
            contentType: 'application/vnd.microsoft.card.adaptive',
            contentUrl: null,
            content: {
              $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
              type: 'AdaptiveCard',
              version: '1.4',
              body: [
                { type: 'TextBlock', text: alert.title, weight: 'Bolder', size: 'Medium', wrap: true, color: good ? 'Good' : 'Attention' },
                { type: 'TextBlock', text: alert.body.replace(/\n/g, '\n\n'), wrap: true },
              ],
              ...(link ? { actions: [{ type: 'Action.OpenUrl', title: `Open ${this.name(env)}`, url: link }] } : {}),
            },
          }],
        });
      case 'discord':
        return json(env.DISCORD_WEBHOOK_URL, {
          username: `${this.name(env)} watchdog`,
          content: `**${alert.title}**\n${text}`.slice(0, 1990),
          allowed_mentions: { parse: [] },
        });
      case 'slack':
        return json(env.SLACK_WEBHOOK_URL, { text: `*${alert.title}*\n${text}` });
      case 'email': {
        // Microsoft Graph sendMail, as the EMAIL_FROM mailbox, with an app's
        // own credentials (client credentials). Independent of Helm, so it
        // still works when Helm is the thing that is down.
        const tenant = encodeURIComponent(String(env.M365_TENANT_ID).trim());
        const tokenResponse = await fetch(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: String(env.M365_CLIENT_ID).trim(),
            client_secret: String(env.M365_CLIENT_SECRET),
            scope: 'https://graph.microsoft.com/.default',
          }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!tokenResponse.ok) return tokenResponse;
        const { access_token: token } = await tokenResponse.json();
        const from = String(env.EMAIL_FROM).trim();
        const to = String(env.EMAIL_TO).split(/[,;\s]+/).map((a) => a.trim()).filter(Boolean);
        return fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(from)}/sendMail`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: {
              subject: alert.title,
              body: { contentType: 'Text', content: `${text}\n\n(Sent by the ${this.name(env)} watchdog, a Cloudflare Worker.)` },
              toRecipients: to.map((address) => ({ emailAddress: { address } })),
              importance: good ? 'normal' : 'high',
              internetMessageHeaders: [{ name: 'X-Auto-Response-Suppress', value: 'All' }],
            },
            saveToSentItems: false,
          }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      }
      default:
        return null;
    }
  },

  ascii(text) {
    return String(text).replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/→/g, '>').replace(/[^\x20-\x7E]/g, '');
  },

  sameText(a, b) {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
  },
};
