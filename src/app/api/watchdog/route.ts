import type { NextRequest } from 'next/server';
import { assessWatchdog, bearerToken, readWatchdogFacts } from '@/lib/watchdog/status';

/**
 * The watchdog's health check (1440), for a monitor OUTSIDE Helm: the
 * Cloudflare Worker in watchdog/, or any uptime service.
 *
 *   GET /api/watchdog
 *   Authorization: Bearer helm_wd_…
 *
 * NO SESSION. The token is the whole credential and opens this answer only.
 * Every kind of bad token (missing, malformed, unknown, revoked) gets the same
 * 401, so the route cannot be used to learn whether a token was ever real.
 *
 * 200 with status "ok" or "problem" and the problems in words. With
 * ?strict=1 a problem answers 503 instead, for monitors that only look at the
 * status code. 503 "down" when Helm cannot reach its database.
 *
 * The answer names no client, connection, person or device.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const token = bearerToken(request.headers);
  if (!token) return unauthorised();

  let facts: Awaited<ReturnType<typeof readWatchdogFacts>>;
  try {
    facts = await readWatchdogFacts(token);
  } catch {
    return reply(503, {
      status: 'down',
      checkedAt: new Date().toISOString(),
      problems: [{ code: 'database', severity: 'critical', message: 'Helm is running but cannot reach its database.' }],
    });
  }
  if (!facts) return unauthorised();

  const answer = assessWatchdog(facts);
  const strict = request.nextUrl.searchParams.get('strict') === '1';
  return reply(strict && answer.status !== 'ok' ? 503 : 200, answer);
}

function unauthorised(): Response {
  return new Response(JSON.stringify({ error: 'a valid watchdog token is required' }), {
    status: 401,
    headers: { ...HEADERS, 'WWW-Authenticate': 'Bearer realm="helm-watchdog"' },
  });
}

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: HEADERS });
}

const HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store, max-age=0',
  'X-Robots-Tag': 'noindex, nofollow',
};

export const dynamic = 'force-dynamic';
