import { describe, expect, it } from 'vitest';
import { buildSketch, dismissableKeys, isPublic, ipToInt, type SketchDevice } from '../../src/lib/network-sketch/infer';
import { draftDiagram } from '../../src/lib/network-sketch/diagram';
import { mapInterfaces, mapProfile, usableIpv4 } from '../../src/lib/sentinelone/devices';

const NOW = new Date('2026-12-07T12:00:00Z');
let n = 0;
function dev(partial: Partial<SketchDevice> & { ip?: string; gw?: string; gwMac?: string; wan?: string }): SketchDevice {
  n += 1;
  const { ip, gw, gwMac, wan, ...rest } = partial;
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    name: `PC-${n}`,
    siteId: null,
    deviceType: 'workstation',
    lastSeenAt: '2026-12-06T12:00:00Z',
    primaryIp: null,
    publicIps: wan ? [wan] : [],
    domain: null,
    interfaces: ip ? [{ name: 'Ethernet', ips: [ip], ...(gw ? { gateway: gw } : {}), ...(gwMac ? { gatewayMac: gwMac } : {}) }] : [],
    sources: ['sentinelone'],
    ...rest,
  };
}

describe('SentinelOne network cards', () => {
  it('keeps IPv4 addresses, the gateway and its MAC', () => {
    expect(mapInterfaces([
      { name: 'Ethernet', inet: ['192.168.1.20', '169.254.3.4'], inet6: ['fe80::1'], physical: 'AA-BB-CC-DD-EE-01', gatewayIp: '192.168.1.1', gatewayMacAddress: 'aa:bb:cc:00:00:01' },
      { name: 'Loopback', inet: ['127.0.0.1'] },
      'junk',
    ])).toEqual([
      { name: 'Ethernet', ips: ['192.168.1.20'], mac: 'aa:bb:cc:dd:ee:01', gateway: '192.168.1.1', gatewayMac: 'aa:bb:cc:00:00:01' },
    ]);
  });

  it('ignores a missing or odd gateway', () => {
    expect(mapInterfaces([{ inet: ['10.0.0.5'], gatewayIp: 'n/a' }])).toEqual([{ ips: ['10.0.0.5'] }]);
    expect(usableIpv4('10.0.0.5/24')).toBe('10.0.0.5');
    expect(usableIpv4('300.1.1.1')).toBeNull();
  });

  it('puts the cards on the profile', () => {
    const profile = mapProfile({ id: '1', networkInterfaces: [{ inet: ['10.1.2.3'], gatewayIp: '10.1.2.1' }] });
    expect(profile.interfaces).toEqual([{ ips: ['10.1.2.3'], gateway: '10.1.2.1' }]);
  });
});

describe('network sketch', () => {
  it('groups machines by public IP and LAN ranges by gateway', () => {
    const devices = [
      dev({ ip: '192.168.10.20', gw: '192.168.10.1', wan: '203.0.113.5' }),
      dev({ ip: '192.168.10.21', gw: '192.168.10.1', wan: '203.0.113.5' }),
      dev({ ip: '192.168.20.5', gw: '192.168.20.1', wan: '203.0.113.5', deviceType: 'server', name: 'DC01' }),
      dev({ ip: '10.0.0.8', gw: '10.0.0.1', wan: '198.51.100.7' }),
      dev({ ip: '10.0.0.9', gw: '10.0.0.1', wan: '198.51.100.7' }),
      dev({ ip: '10.0.0.10', wan: '198.51.100.7', deviceType: 'server' }),
    ];
    const sketch = buildSketch({ devices, sites: [], networks: [], dismissed: [], now: NOW });
    expect(sketch.locations.map((l) => l.key)).toEqual(['wan:203.0.113.5', 'wan:198.51.100.7']);
    const [hq, branch] = sketch.locations;
    expect(hq!.subnets.map((s) => [s.cidr, s.gateway, s.deviceCount])).toEqual([
      ['192.168.10.0/24', '192.168.10.1', 2],
      ['192.168.20.0/24', '192.168.20.1', 1],
    ]);
    expect(hq!.subnets[1]!.servers.map((s) => s.name)).toEqual(['DC01']);
    // A machine that didn't report a gateway joins the range it falls in.
    expect(branch!.subnets.map((s) => [s.cidr, s.deviceCount])).toEqual([['10.0.0.0/24', 3]]);
    expect(sketch.withGateway).toBe(5);
  });

  it('widens a range only as far as the machines behind its gateway need', () => {
    const devices = [
      dev({ ip: '10.10.0.5', gw: '10.10.0.1', wan: '203.0.113.9' }),
      dev({ ip: '10.10.3.40', gw: '10.10.0.1', wan: '203.0.113.9' }),
      // Another /16 entirely: not behind this gateway.
      dev({ ip: '10.99.0.4', gw: '10.10.0.1', wan: '203.0.113.9' }),
    ];
    const [loc] = buildSketch({ devices, sites: [], networks: [], dismissed: [], now: NOW }).locations;
    expect(loc!.subnets.map((s) => s.cidr)).toEqual(['10.10.0.0/22', '10.99.0.0/24']);
  });

  it('matches a location by its recorded public IP, else by where machines are filed', () => {
    const devices = [
      dev({ ip: '192.168.1.5', gw: '192.168.1.1', wan: '203.0.113.5' }),
      dev({ ip: '192.168.5.5', gw: '192.168.5.1', wan: '198.51.100.7', siteId: 'site-b' }),
      dev({ ip: '192.168.5.6', gw: '192.168.5.1', wan: '198.51.100.7', siteId: 'site-b' }),
    ];
    const sites = [
      { id: 'site-a', name: 'Head office', publicIps: ['203.0.113.0/29'] },
      { id: 'site-b', name: 'Warehouse', publicIps: [] },
    ];
    const sketch = buildSketch({ devices, sites, networks: [], dismissed: [], now: NOW });
    const byKey = new Map(sketch.locations.map((l) => [l.key, l]));
    expect(byKey.get('wan:203.0.113.5')!.site).toEqual({ id: 'site-a', name: 'Head office', reason: 'public_ip' });
    expect(byKey.get('wan:203.0.113.5')!.publicIps[0]!.recordedAt).toEqual({ siteId: 'site-a', siteName: 'Head office' });
    expect(byKey.get('wan:198.51.100.7')!.site).toEqual({ id: 'site-b', name: 'Warehouse', reason: 'devices' });
  });

  it('folds a second internet line into the site whose LAN it shares', () => {
    const devices = [
      dev({ ip: '192.168.1.5', gw: '192.168.1.1', wan: '203.0.113.5' }),
      dev({ ip: '192.168.1.6', gw: '192.168.1.1', wan: '203.0.113.5' }),
      dev({ ip: '192.168.1.7', gw: '192.168.1.1', wan: '198.51.100.7' }),
    ];
    const sketch = buildSketch({ devices, sites: [], networks: [], dismissed: [], now: NOW });
    expect(sketch.locations).toHaveLength(1);
    expect(sketch.locations[0]!.publicIps.map((p) => p.ip)).toEqual(['203.0.113.5', '198.51.100.7']);
  });

  it('sets aside a laptop seen from somewhere else, and stale machines', () => {
    const devices = [
      dev({ ip: '192.168.1.5', gw: '192.168.1.1', wan: '203.0.113.5' }),
      dev({ ip: '192.168.1.6', gw: '192.168.1.1', wan: '203.0.113.5' }),
      dev({ ip: '192.168.0.23', gw: '192.168.0.1', wan: '198.51.100.99', deviceType: 'laptop' }),
      dev({ ip: '192.168.1.9', wan: '203.0.113.5', lastSeenAt: '2026-09-01T00:00:00Z' }),
    ];
    const sketch = buildSketch({ devices, sites: [], networks: [], dismissed: [], now: NOW });
    expect(sketch.locations.map((l) => [l.key, l.remote])).toEqual([
      ['wan:203.0.113.5', false],
      ['wan:198.51.100.99', true],
    ]);
    expect(sketch.skipped.stale).toBe(1);
  });

  it('skips hypervisor and VPN adapters', () => {
    const d = dev({ wan: '203.0.113.5' });
    d.interfaces = [
      { name: 'vEthernet (Default Switch)', ips: ['172.20.112.1'] },
      { name: 'Tailscale', ips: ['10.200.0.4'] },
      { name: 'Ethernet', ips: ['192.168.1.50'], gateway: '192.168.1.1' },
    ];
    const [loc] = buildSketch({ devices: [d], sites: [], networks: [], dismissed: [], now: NOW }).locations;
    expect(loc!.subnets.map((s) => s.cidr)).toEqual(['192.168.1.0/24']);
  });

  it('says which ranges Helm already has, and where its gateway differs', () => {
    const devices = [
      dev({ ip: '192.168.1.5', gw: '192.168.1.254', wan: '203.0.113.5' }),
      dev({ ip: '192.168.2.5', gw: '192.168.2.1', wan: '203.0.113.5' }),
      dev({ ip: '192.168.3.5', gw: '192.168.3.1', wan: '203.0.113.5' }),
      dev({ ip: '10.5.0.5', gw: '10.5.0.1', wan: '203.0.113.5' }),
    ];
    const networks = [
      { id: 'n1', name: 'Office', cidr: '192.168.1.0/24', gateway: '192.168.1.1', siteId: null },
      { id: 'n2', name: 'Voice', cidr: '192.168.2.0/24', gateway: '192.168.2.1', siteId: null },
      { id: 'n3', name: 'Big', cidr: '10.5.0.0/16', gateway: null, siteId: null },
    ];
    const sketch = buildSketch({ devices, sites: [], networks, dismissed: ['subnet:192.168.3.0/24'], now: NOW });
    const status = Object.fromEntries(sketch.locations[0]!.subnets.map((s) => [s.cidr, [s.status, s.dismissed]]));
    expect(status).toEqual({
      '192.168.1.0/24': ['differs', false],
      '192.168.2.0/24': ['recorded', false],
      '192.168.3.0/24': ['new', true],
      '10.5.0.0/24': ['overlaps', false],
    });
    expect(dismissableKeys(sketch).has('gateway:n1:192.168.1.254')).toBe(true);
    // "Keep mine" turns the difference off.
    const kept = buildSketch({ devices, sites: [], networks, dismissed: ['gateway:n1:192.168.1.254'], now: NOW });
    expect(kept.locations[0]!.subnets.find((s) => s.cidr === '192.168.1.0/24')!.status).toBe('recorded');
  });

  it('falls back to the primary IP for machines without SentinelOne', () => {
    const devices = [
      dev({ ip: '192.168.7.10', gw: '192.168.7.1', wan: '203.0.113.5' }),
      dev({ primaryIp: '192.168.7.44', sources: ['ninjaone'] }),
    ];
    const sketch = buildSketch({ devices, sites: [], networks: [], dismissed: [], now: NOW });
    expect(sketch.locations).toHaveLength(1);
    expect(sketch.locations[0]!.subnets[0]!.deviceCount).toBe(2);
  });

  it('knows a public address', () => {
    expect(isPublic(ipToInt('8.8.8.8')!)).toBe(true);
    expect(isPublic(ipToInt('100.72.1.1')!)).toBe(false);
    expect(isPublic(ipToInt('172.20.0.1')!)).toBe(false);
  });
});

describe('starter diagram', () => {
  it('draws internet → firewall → ranges → servers, one router per gateway MAC', () => {
    const devices = [
      dev({ ip: '192.168.10.20', gw: '192.168.10.1', gwMac: 'aa:aa:aa:aa:aa:01', wan: '203.0.113.5' }),
      dev({ ip: '192.168.20.5', gw: '192.168.20.1', gwMac: 'aa:aa:aa:aa:aa:01', wan: '203.0.113.5', deviceType: 'server', name: 'DC01' }),
    ];
    const [loc] = buildSketch({ devices, sites: [], networks: [], dismissed: [], now: NOW }).locations;
    const draft = draftDiagram(loc!);
    expect(draft.boxes.map((b) => [b.ref, b.deviceType])).toEqual([
      ['internet', 'generic'],
      ['router-0', 'firewall'],
      ['range-0', 'switch'],
      ['range-1', 'switch'],
      ['range-1-srv-0', 'server'],
    ]);
    expect(draft.boxes.find((b) => b.ref === 'router-0')!.ipAddress).toBe('192.168.10.1, 192.168.20.1');
    expect(draft.boxes.find((b) => b.ref === 'range-1-srv-0')!.assetNodeId).toBe(devices[1]!.id);
    expect(draft.lines).toContainEqual({ from: 'router-0', to: 'range-1', label: '192.168.20.1' });
    expect(Math.min(...draft.boxes.map((b) => b.x))).toBeGreaterThanOrEqual(0);
  });
});
