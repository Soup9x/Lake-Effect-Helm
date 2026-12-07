import { afterEach, describe, expect, it } from 'vitest';
import {
  deviceTypeFor, isRetired, mapAgent, mapProfile, mapThreat, memoryGbFromMb, s1Time, serialFor, splitModel,
} from '../../src/lib/sentinelone/devices';
import {
  describeFailureBody, listAgents, listSites, normalizeConsoleUrl, tokenExpiresAt, useSentinelOneTransport, SentinelOneError,
  type SentinelOneAgent, type SentinelOneRequest,
} from '../../src/lib/sentinelone/client';
import { clientNameForSite, siteRecord } from '../../src/lib/sentinelone/sites';
import { sentinelOneAgentUrl } from '../../src/lib/sentinelone/links';

/** Shaped like an agent from SentinelOne's /agents, by its documented attribute names. */
const LAPTOP: SentinelOneAgent = {
  id: '1234567890123456789',
  uuid: 'ff819e70af13be381993075eb0ce5f2f6de05be2',
  computerName: 'ACME-LT-04',
  siteId: '225494730938493804',
  siteName: 'Default site',
  accountName: 'Acme Corp',
  groupName: 'Default Group',
  agentVersion: '24.1.2.6',
  isUpToDate: false,
  isActive: true,
  infected: false,
  activeThreats: 0,
  networkStatus: 'connected',
  mitigationMode: 'protect',
  operationalState: 'na',
  lastActiveDate: '2026-12-05T11:58:31.123456Z',
  osName: 'Windows 11 Pro',
  osRevision: '22631',
  osArch: '64 bit',
  machineType: 'laptop',
  modelName: 'Dell Inc. - Latitude 5440',
  serialNumber: '7XK2LM3',
  cpuId: '13th Gen Intel(R) Core(TM) i5-1345U',
  totalMemory: 16106,
  lastIpToMgmt: '10.2.0.44',
  externalIp: '203.0.113.7',
  networkInterfaces: [
    { name: 'Loopback', inet: ['127.0.0.1'], physical: '00:00:00:00:00:00' },
    { name: 'Wi-Fi', inet: ['10.2.0.44'], physical: '44-34-AB-FA-23-98' },
  ],
  lastLoggedInUserName: 'reception',
  domain: 'ACME',
  scanStatus: 'finished',
  lastSuccessfulScanDate: '2026-11-30T02:00:00Z',
  appsVulnerabilityStatus: 'patch_required',
  firewallEnabled: true,
  encryptedApplications: true,
  userActionsNeeded: ['reboot_needed'],
  threatRebootRequired: false,
};

describe('mapping an agent', () => {
  it('maps what SentinelOne observes onto device columns', () => {
    const mapped = mapAgent(LAPTOP);
    expect(mapped).toMatchObject({
      externalId: LAPTOP.id, siteId: LAPTOP.siteId, name: 'ACME-LT-04', deviceType: 'laptop',
    });
    expect(mapped.values).toEqual({
      hostname: 'ACME-LT-04', operating_system: 'Windows 11 Pro', os_version: '22631',
      manufacturer: 'Dell Inc.', serial_number: '7XK2LM3', cpu: '13th Gen Intel(R) Core(TM) i5-1345U',
      memory_gb: 15.73, primary_ip: '10.2.0.44', primary_mac: '44:34:ab:fa:23:98',
      last_seen_at: '2026-12-05T11:58:31.123Z',
    });
  });

  it('leaves the last-active time out of the change hash', () => {
    const a = mapAgent(LAPTOP);
    const b = mapAgent({ ...LAPTOP, lastActiveDate: '2026-12-06T00:00:00Z', activeThreats: 3 });
    expect(a.sha256.equals(b.sha256)).toBe(true);
    expect(mapAgent({ ...LAPTOP, lastIpToMgmt: '10.2.0.45' }).sha256.equals(a.sha256)).toBe(false);
  });

  it('reports nothing it was not told', () => {
    const mapped = mapAgent({ id: '1' });
    expect(mapped.values).toEqual({});
    expect(mapped.name).toBe('SentinelOne agent 1');
    expect(mapped.deviceType).toBe('workstation');
  });

  it('types machines from machineType, with a virtual maker winning', () => {
    expect(deviceTypeFor({ machineType: 'server' })).toBe('server');
    expect(deviceTypeFor({ machineType: 'desktop' })).toBe('workstation');
    expect(deviceTypeFor({ machineType: 'laptop' })).toBe('laptop');
    expect(deviceTypeFor({ machineType: 'kubernetes node' })).toBe('server');
    expect(deviceTypeFor({ machineType: 'unknown', osName: 'Windows Server 2019 Standard' })).toBe('server');
    expect(deviceTypeFor({ machineType: 'server', modelName: 'VMware, Inc. - VMware Virtual Platform' })).toBe('virtual_machine');
    expect(deviceTypeFor({ machineType: 'desktop', modelName: 'QEMU - Standard PC (Q35 + ICH9, 2009)' })).toBe('virtual_machine');
  });

  it('reads helpers carefully', () => {
    expect(memoryGbFromMb(65536)).toBe(64);
    expect(memoryGbFromMb('8192')).toBe(8);
    expect(memoryGbFromMb(0)).toBeNull();
    expect(splitModel('Dell Inc. - OptiPlex 7090')).toEqual({ maker: 'Dell Inc.', model: 'OptiPlex 7090' });
    expect(splitModel('MacBookPro18,1')).toEqual({ maker: null, model: 'MacBookPro18,1' });
    expect(serialFor({ serialNumber: 'To be filled by O.E.M.' })).toBeNull();
    expect(s1Time('1970-01-01T00:00:00Z')).toBeNull();
    expect(s1Time('yesterday')).toBeNull();
    expect(isRetired({ isDecommissioned: true })).toBe(true);
    expect(isRetired({ isUninstalled: false })).toBe(false);
  });
});

describe('the profile', () => {
  it('keeps what the card shows, and leaves out "na"', () => {
    expect(mapProfile(LAPTOP)).toEqual({
      agentId: LAPTOP.id, siteName: 'Default site', accountName: 'Acme Corp', groupName: 'Default Group',
      agentVersion: '24.1.2.6', agentUpToDate: false, online: true, lastActiveAt: '2026-12-05T11:58:31.123Z',
      infected: false, activeThreats: 0, networkStatus: 'connected', mitigationMode: 'protect',
      rebootRequired: false, userActionsNeeded: ['reboot_needed'], lastLoggedInUser: 'reception',
      machineType: 'laptop', model: 'Dell Inc. - Latitude 5440', domain: 'ACME', publicIp: '203.0.113.7',
      scanStatus: 'finished', lastScanAt: '2026-11-30T02:00:00.000Z', appsVulnerabilityStatus: 'patch_required',
      firewallEnabled: true, diskEncrypted: true, osArch: '64 bit',
      interfaces: [{ name: 'Wi-Fi', ips: ['10.2.0.44'], mac: '44:34:ab:fa:23:98' }],
    });
    expect(mapProfile({ id: '1', operationalState: 'disabled_by_user' })).toEqual({
      agentId: '1', operationalState: 'disabled_by_user',
    });
  });
});

describe('sites', () => {
  it('reads a site and names a new client sensibly', () => {
    expect(siteRecord({ id: '5', name: 'HQ', accountId: '9', accountName: 'Acme', state: 'Active', activeLicenses: 12 }))
      .toEqual({ id: '5', name: 'HQ', accountId: '9', accountName: 'Acme', state: 'active', deviceCount: 12 });
    const all = [{ accountId: '9' }, { accountId: '9' }, { accountId: '10' }];
    expect(clientNameForSite({ name: 'Default site', accountName: 'Acme', accountId: '9' }, all)).toBe('Acme');
    expect(clientNameForSite({ name: 'Initech', accountName: 'MSP clients', accountId: '9' }, all)).toBe('Initech');
    expect(clientNameForSite({ name: 'Main office', accountName: 'Globex', accountId: '10' }, all)).toBe('Globex');
    expect(clientNameForSite({ name: 'Lonely', accountName: null, accountId: null }, all)).toBe('Lonely');
  });
});

describe('the console address', () => {
  it('keeps only an https host under sentinelone.net', () => {
    expect(normalizeConsoleUrl('usea1-acme.sentinelone.net')).toBe('https://usea1-acme.sentinelone.net');
    expect(normalizeConsoleUrl('https://EUCE1-X.sentinelone.net/dashboard?x=1')).toBe('https://euce1-x.sentinelone.net');
    expect(normalizeConsoleUrl('http://usea1-acme.sentinelone.net')).toBeNull();
    expect(normalizeConsoleUrl('https://usea1-acme.sentinelone.net:444')).toBeNull();
    expect(normalizeConsoleUrl('https://sentinelone.net.evil.test')).toBeNull();
    expect(normalizeConsoleUrl('https://user:pw@usea1.sentinelone.net')).toBeNull();
    expect(normalizeConsoleUrl('')).toBeNull();
  });

  it('builds agent links only from plain ids', () => {
    expect(sentinelOneAgentUrl('https://a.sentinelone.net', '123')).toBe('https://a.sentinelone.net/sentinels/devices/123/overview');
    expect(sentinelOneAgentUrl('https://a.sentinelone.net', '../x')).toBeNull();
  });
});

describe('the client', () => {
  const target = { baseUrl: 'https://usea1-acme.sentinelone.net', apiToken: 'tok' };
  afterEach(() => useSentinelOneTransport(null));

  it('pages sites by cursor and sends the token as ApiToken', async () => {
    const seen: { url: string; request: SentinelOneRequest }[] = [];
    useSentinelOneTransport(async (url, request) => {
      seen.push({ url, request });
      const cursor = new URL(url).searchParams.get('cursor');
      return cursor
        ? { status: 200, body: JSON.stringify({ data: { sites: [{ id: 2, name: 'B' }] }, pagination: { nextCursor: null } }) }
        : { status: 200, body: JSON.stringify({ data: { allSites: {}, sites: [{ id: '1', name: 'A' }] }, pagination: { nextCursor: 'abc' } }) };
    });
    const sites = await listSites(target);
    expect(sites.map((s) => s.id)).toEqual(['1', '2']);
    expect(seen[0]!.request.headers.authorization).toBe('ApiToken tok');
    expect(new URL(seen[1]!.url).searchParams.get('cursor')).toBe('abc');
  });

  it('asks for agents by site, in chunks, and none for no sites', async () => {
    const urls: string[] = [];
    useSentinelOneTransport(async (url) => {
      urls.push(url);
      return { status: 200, body: JSON.stringify({ data: [{ id: 'x' }], pagination: { nextCursor: null } }) };
    });
    expect(await listAgents(target, [])).toEqual([]);
    expect(urls).toHaveLength(0);
    const ids = Array.from({ length: 45 }, (_, i) => String(i));
    expect(await listAgents(target, ids)).toHaveLength(2);
    expect(new URL(urls[0]!).searchParams.get('siteIds')!.split(',')).toHaveLength(40);
  });

  it('names a refused token, waits out 429s, and reads expiry best-effort', async () => {
    useSentinelOneTransport(async () => ({ status: 401, body: '{}' }));
    await expect(listSites(target)).rejects.toMatchObject({ kind: 'unauthorized' });
    expect(await tokenExpiresAt(target)).toBeNull();

    let calls = 0;
    const waits: number[] = [];
    useSentinelOneTransport(async () => {
      calls += 1;
      return calls < 3
        ? { status: 429, body: '', retryAfter: '2' }
        : { status: 200, body: JSON.stringify({ data: { sites: [] }, pagination: {} }) };
    }, async (ms) => { waits.push(ms); });
    expect(await listSites(target)).toEqual([]);
    expect(waits).toEqual([2000, 2000]);

    useSentinelOneTransport(async () => ({ status: 200, body: '{"data":"nope"}' }));
    await expect(listSites(target)).rejects.toBeInstanceOf(SentinelOneError);
  });
});

describe('the client meeting a console that is briefly away', () => {
  const target = { baseUrl: 'https://usea1-acme.sentinelone.net', apiToken: 'tok' };
  afterEach(() => useSentinelOneTransport(null));
  const ok = { status: 200, body: JSON.stringify({ data: { sites: [{ id: '1' }] }, pagination: {} }) };

  it('tries a 404 read again when the sync asks it to', async () => {
    const waits: number[] = [];
    let calls = 0;
    useSentinelOneTransport(async () => {
      calls += 1;
      return calls < 3 ? { status: 404, body: '<html>Not Found</html>' } : ok;
    }, async (ms) => { waits.push(ms); });
    expect(await listSites({ ...target, retryPassingFailures: true })).toHaveLength(1);
    expect(waits).toEqual([15_000, 45_000]);
  });

  it('gives up after two more tries and says what SentinelOne said', async () => {
    let calls = 0;
    useSentinelOneTransport(async () => {
      calls += 1;
      return { status: 404, body: JSON.stringify({ errors: [{ code: 4040001, title: 'Resource not found', detail: 'No such path' }] }) };
    }, async () => {});
    const error = await listSites({ ...target, retryPassingFailures: true }).catch((e: unknown) => e);
    expect(calls).toBe(3);
    expect(error).toMatchObject({ kind: 'http_error', status: 404 });
    expect((error as Error).message).toBe('SentinelOne answered 404 for /sites (Resource not found: No such path)');
    expect((error as SentinelOneError).remedy).toMatch(/console address/);
  });

  it('answers a person at once, and notes an answer that was not the API', async () => {
    let calls = 0;
    useSentinelOneTransport(async () => { calls += 1; return { status: 503, body: '<html>maintenance</html>' }; },
      async () => { throw new Error('should not wait'); });
    await expect(listSites(target)).rejects.toThrow("SentinelOne answered 503 for /sites (the answer was not from SentinelOne's API)");
    expect(calls).toBe(1);
  });

  it('reads SentinelOne error bodies', () => {
    expect(describeFailureBody('')).toBeNull();
    expect(describeFailureBody('{}')).toBeNull();
    expect(describeFailureBody('{"errors":[{"title":"A"},{"title":"A"},{"detail":"B"}]}')).toBe('A; B');
    expect(describeFailureBody(JSON.stringify({ errors: [{ title: 'x'.repeat(300) }] }))!.length).toBe(200);
  });
});

describe('mapThreat (1360)', () => {
  it('flattens threatInfo and agentRealtimeInfo, lower-casing the statuses', () => {
    expect(mapThreat({
      id: '7001',
      threatInfo: {
        threatName: ' evil.exe ', classification: 'Ransomware', confidenceLevel: 'MALICIOUS',
        mitigationStatus: 'not_mitigated', incidentStatus: 'Unresolved', analystVerdict: 'undefined',
        filePath: 'C:\\evil.exe', identifiedAt: '2026-12-05T11:00:00.123456Z',
      },
      agentRealtimeInfo: { agentId: '21', agentComputerName: 'PC-1', siteId: '17' },
    })).toEqual({
      id: '7001', siteId: '17', agentId: '21', computerName: 'PC-1', threatName: 'evil.exe',
      classification: 'Ransomware', confidenceLevel: 'malicious', mitigationStatus: 'not_mitigated',
      incidentStatus: 'unresolved', analystVerdict: 'undefined', filePath: 'C:\\evil.exe',
      identifiedAt: '2026-12-05T11:00:00.123Z',
    });
  });

  it('falls back to the detection site and createdAt, and tolerates a bare threat', () => {
    const mapped = mapThreat({
      id: '7002',
      threatInfo: { createdAt: '2026-12-04T10:00:00Z' },
      agentDetectionInfo: { siteId: '18' },
    });
    expect(mapped).toMatchObject({ siteId: '18', identifiedAt: '2026-12-04T10:00:00.000Z', threatName: null });
    expect(mapThreat({ id: '7003' })).toMatchObject({ siteId: null, agentId: null, identifiedAt: null });
  });
});
