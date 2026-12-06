/**
 * Links into a SentinelOne console. The console address is the connection's
 * own (1340), already held to *.sentinelone.net.
 *
 * The agent page path is a guess from how consoles have addressed endpoints
 * (Sentinels → Endpoints → an agent's Overview); it has not been checked
 * against a live console. If it is wrong the link lands on the console, which
 * still opens.
 */
const ID = /^[A-Za-z0-9_-]{1,100}$/;

export function sentinelOneConsoleUrl(baseUrl: string): string {
  return `${baseUrl}/`;
}

export function sentinelOneAgentUrl(baseUrl: string, agentId: string | null | undefined): string | null {
  return agentId && ID.test(agentId) ? `${baseUrl}/sentinels/devices/${encodeURIComponent(agentId)}/overview` : null;
}

/**
 * A threat's page. Also a guess (Incidents → Threats → a threat's Overview),
 * unchecked against a live console; a wrong path still lands in the console.
 */
export function sentinelOneThreatUrl(baseUrl: string, threatId: string | null | undefined): string | null {
  return threatId && ID.test(threatId) ? `${baseUrl}/incidents/threats/${encodeURIComponent(threatId)}/overview` : null;
}
