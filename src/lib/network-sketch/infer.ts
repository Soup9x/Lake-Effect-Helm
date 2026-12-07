/**
 * A client's networks, as its machines report them.
 *
 * SentinelOne (and NinjaOne / Action1) tell Helm each machine's public IP, its
 * LAN addresses and, from SentinelOne, each network card's default gateway.
 * Grouped, those say a lot about a site: machines behind the same public IP
 * are in the same building, machines sharing a gateway are on the same LAN,
 * and a building with several gateways has several LAN ranges (often VLANs).
 *
 * THESE ARE SUGGESTIONS. Nothing here writes. A person adds a range as a
 * Network entry, adds a public IP to a location, or says "not this one"; the
 * route does that. The same way the domain checker's registry details are
 * pulled automatically and confirmed by hand.
 *
 * WHAT IT CANNOT KNOW. Agents report addresses without a mask, so a range is
 * a guess: the /24 around the gateway, widened only as far as the machines
 * that use that gateway need (never wider than /16). VLAN numbers are not
 * reported at all. Laptops report wherever they are, so a public IP seen only
 * from one or two laptops is set aside as "probably someone working remotely"
 * rather than offered as a site.
 *
 * Pure, so every rule is a unit test.
 */

export interface SketchInterface {
  name?: string;
  ips: string[];
  gateway?: string;
  gatewayMac?: string;
}

export interface SketchDevice {
  id: string;
  name: string;
  siteId: string | null;
  deviceType: string;
  lastSeenAt: string | null;
  primaryIp: string | null;
  /** From every integration that reports one; usually one address. */
  publicIps: string[];
  domain: string | null;
  interfaces: SketchInterface[];
  /** Which integrations reported it: sentinelone, ninjaone, action1. */
  sources: string[];
}

export interface SketchSite {
  id: string;
  name: string;
  /** site.public_ips: single addresses or blocks. */
  publicIps: string[];
}

export interface SketchNetwork {
  id: string;
  name: string;
  cidr: string | null;
  gateway: string | null;
  siteId: string | null;
}

export type SubnetStatus = 'new' | 'recorded' | 'differs' | 'overlaps';

export interface SketchSubnet {
  /** Stable across runs: what "Not this one" remembers. */
  key: string;
  cidr: string;
  gateway: string | null;
  gatewayMac: string | null;
  deviceCount: number;
  /** Servers and VMs on it, by name: what a diagram draws as its own boxes. */
  servers: { id: string; name: string; ip: string }[];
  /** A few of the others, for the "e.g." line. */
  sample: { id: string; name: string; ip: string }[];
  status: SubnetStatus;
  /** The Network entry it matches or overlaps, when there is one. */
  existing: SketchNetwork | null;
  dismissed: boolean;
}

export interface SketchPublicIp {
  key: string;
  ip: string;
  deviceCount: number;
  /** Already on a location's public IPs. */
  recordedAt: { siteId: string; siteName: string } | null;
  dismissed: boolean;
}

export interface SketchLocation {
  /** wan:<first public ip>, or wan:none for machines that reported none. */
  key: string;
  publicIps: SketchPublicIp[];
  /** Which Helm location this most likely is, and why. */
  site: { id: string; name: string; reason: 'public_ip' | 'devices' } | null;
  subnets: SketchSubnet[];
  domains: { name: string; deviceCount: number }[];
  deviceCount: number;
  /** Laptops only, few of them: someone working from home or a hotel. */
  remote: boolean;
}

export interface Sketch {
  locations: SketchLocation[];
  /** Machines that reported nothing usable, or not lately. */
  skipped: { noAddress: number; stale: number };
  /** Machines that reported gateways (SentinelOne): ranges are firmer with them. */
  withGateway: number;
  deviceCount: number;
}

export const STALE_DAYS = 30;

/* ------------------------------------------------------------------ IPv4 */

export function ipToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim());
  if (!m) return null;
  const o = m.slice(1).map(Number);
  if (o.some((n) => n > 255)) return null;
  return ((o[0]! << 24) >>> 0) + (o[1]! << 16) + (o[2]! << 8) + o[3]!;
}

export function intToIp(n: number): string {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

const maskOf = (prefix: number) => (prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0);

export function networkOf(ip: number, prefix: number): number {
  return (ip & maskOf(prefix)) >>> 0;
}

export function parseCidr(value: string): { base: number; prefix: number } | null {
  const [addr, p] = value.trim().split('/');
  const ip = addr ? ipToInt(addr) : null;
  if (ip === null) return null;
  const prefix = p === undefined ? 32 : Number(p);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
  return { base: networkOf(ip, prefix), prefix };
}

export function cidrContains(cidr: { base: number; prefix: number }, ip: number): boolean {
  return networkOf(ip, cidr.prefix) === cidr.base;
}

const fmtCidr = (base: number, prefix: number) => `${intToIp(base)}/${prefix}`;

/** RFC 1918 only: the addresses a LAN uses. */
export function isPrivate(ip: number): boolean {
  return networkOf(ip, 8) === ipToInt('10.0.0.0')!
    || networkOf(ip, 12) === ipToInt('172.16.0.0')!
    || networkOf(ip, 16) === ipToInt('192.168.0.0')!;
}

/** Routable on the internet: not private, loopback, link-local, CGNAT or multicast. */
export function isPublic(ip: number): boolean {
  if (isPrivate(ip)) return false;
  const first = ip >>> 24;
  if (first === 0 || first === 127 || first >= 224) return false;
  if (networkOf(ip, 16) === ipToInt('169.254.0.0')!) return false;
  if (networkOf(ip, 10) === ipToInt('100.64.0.0')!) return false;
  return true;
}

/**
 * Network cards that are not the building's LAN: hypervisor and container
 * switches, VPN and overlay adapters. Their ranges exist on one machine only.
 */
const VIRTUAL_CARD = /vethernet|hyper-v|vmware|virtualbox|vboxnet|docker|br-[0-9a-f]|veth|wsl|tailscale|zerotier|wireguard|\bwg\d|tun\d|tap\d|utun|fortinet|forticlient|anyconnect|cisco|globalprotect|pangp|openvpn|nordlynx|loopback/i;

/* --------------------------------------------------------------- the sketch */

interface Point {
  device: SketchDevice;
  ip: number;
  gateway: number | null;
  gatewayMac: string | null;
}

function pointsOf(device: SketchDevice): Point[] {
  const points: Point[] = [];
  for (const card of device.interfaces) {
    if (card.name && VIRTUAL_CARD.test(card.name)) continue;
    const gw = card.gateway ? ipToInt(card.gateway) : null;
    for (const raw of card.ips) {
      const ip = ipToInt(raw);
      if (ip === null || !isPrivate(ip)) continue;
      // A gateway outside the card's own /16 is not this card's router.
      const gateway = gw !== null && isPrivate(gw) && networkOf(gw, 16) === networkOf(ip, 16) && gw !== ip ? gw : null;
      points.push({ device, ip, gateway, gatewayMac: gateway !== null ? card.gatewayMac ?? null : null });
    }
  }
  if (points.length === 0 && device.primaryIp) {
    const ip = ipToInt(device.primaryIp);
    if (ip !== null && isPrivate(ip)) points.push({ device, ip, gateway: null, gatewayMac: null });
  }
  return points;
}

/** The public address most machines-worth of evidence points to, else null. */
function publicIpOf(device: SketchDevice): string | null {
  for (const raw of device.publicIps) {
    const n = ipToInt(raw);
    if (n !== null && isPublic(n)) return intToIp(n);
  }
  return null;
}

function mostCommon<T>(values: T[]): T | null {
  const counts = new Map<T, number>();
  let best: T | null = null;
  let bestCount = 0;
  for (const v of values) {
    const c = (counts.get(v) ?? 0) + 1;
    counts.set(v, c);
    if (c > bestCount) {
      best = v;
      bestCount = c;
    }
  }
  return best;
}

const SERVERISH = new Set(['server', 'virtual_machine', 'hypervisor', 'nas', 'san']);

function subnetsOf(points: Point[], networks: SketchNetwork[], dismissed: Set<string>): SketchSubnet[] {
  // 1. Machines that know their gateway: one range per gateway.
  const byGateway = new Map<number, Point[]>();
  const loose: Point[] = [];
  for (const p of points) {
    if (p.gateway === null) loose.push(p);
    else byGateway.set(p.gateway, [...(byGateway.get(p.gateway) ?? []), p]);
  }

  interface Range { base: number; prefix: number; gateway: number | null; points: Point[] }
  const ranges: Range[] = [];
  for (const [gateway, members] of byGateway) {
    // The /24 around the gateway, widened only as far as its machines need.
    let prefix = 24;
    while (prefix > 16 && members.some((m) => networkOf(m.ip, prefix) !== networkOf(gateway, prefix))) prefix -= 1;
    // Machines further away than a /16 are not really behind this gateway.
    const near = members.filter((m) => networkOf(m.ip, prefix) === networkOf(gateway, prefix));
    loose.push(...members.filter((m) => !near.includes(m)));
    ranges.push({ base: networkOf(gateway, prefix), prefix, gateway, points: near });
  }

  // 2. The rest join the range they fall in, else a /24 of their own.
  for (const p of loose) {
    const home = ranges.find((r) => networkOf(p.ip, r.prefix) === r.base);
    if (home) home.points.push(p);
    else {
      const base = networkOf(p.ip, 24);
      const own = ranges.find((r) => r.gateway === null && r.base === base && r.prefix === 24);
      if (own) own.points.push(p);
      else ranges.push({ base, prefix: 24, gateway: null, points: [p] });
    }
  }

  // Two gateways in one range (an HA pair, or a wide range): keep the busier.
  ranges.sort((a, b) => b.points.length - a.points.length || a.base - b.base);
  const kept: Range[] = [];
  for (const r of ranges) {
    const overlap = kept.find((k) => (r.prefix >= k.prefix ? networkOf(r.base, k.prefix) === k.base : networkOf(k.base, r.prefix) === r.base));
    if (overlap) overlap.points.push(...r.points);
    else kept.push(r);
  }

  return kept
    .map((r): SketchSubnet => {
      const cidr = fmtCidr(r.base, r.prefix);
      const byDevice = new Map<string, Point>();
      for (const p of r.points) if (!byDevice.has(p.device.id)) byDevice.set(p.device.id, p);
      const members = [...byDevice.values()].sort((a, b) => a.ip - b.ip);
      const gatewayMac = mostCommon(r.points.map((p) => p.gatewayMac).filter((m): m is string => m !== null));

      const exact = networks.find((n) => n.cidr && parseCidr(n.cidr)?.base === r.base && parseCidr(n.cidr)?.prefix === r.prefix);
      const overlapping = exact ? null : networks.find((n) => {
        const c = n.cidr ? parseCidr(n.cidr) : null;
        if (!c) return false;
        return c.prefix <= r.prefix ? networkOf(r.base, c.prefix) === c.base : networkOf(c.base, r.prefix) === r.base;
      });
      const gateway = r.gateway !== null ? intToIp(r.gateway) : null;
      let status: SubnetStatus = 'new';
      if (exact) {
        const helmGw = exact.gateway?.replace(/\/32$/, '') ?? null;
        status = gateway && helmGw !== gateway ? 'differs' : 'recorded';
      } else if (overlapping) status = 'overlaps';

      const key = `subnet:${cidr}`;
      const gatewayKey = exact && gateway ? `gateway:${exact.id}:${gateway}` : null;
      return {
        key,
        cidr,
        gateway,
        gatewayMac,
        deviceCount: members.length,
        servers: members
          .filter((m) => SERVERISH.has(m.device.deviceType))
          .slice(0, 12)
          .map((m) => ({ id: m.device.id, name: m.device.name, ip: intToIp(m.ip) })),
        sample: members
          .filter((m) => !SERVERISH.has(m.device.deviceType))
          .slice(0, 5)
          .map((m) => ({ id: m.device.id, name: m.device.name, ip: intToIp(m.ip) })),
        status: status === 'differs' && gatewayKey && dismissed.has(gatewayKey) ? 'recorded' : status,
        existing: exact ?? overlapping ?? null,
        dismissed: status === 'new' && dismissed.has(key),
      };
    })
    .sort((a, b) => b.deviceCount - a.deviceCount || a.cidr.localeCompare(b.cidr));
}

export function buildSketch(input: {
  devices: SketchDevice[];
  sites: SketchSite[];
  networks: SketchNetwork[];
  dismissed: Iterable<string>;
  now?: Date;
}): Sketch {
  const now = (input.now ?? new Date()).getTime();
  const dismissed = new Set(input.dismissed);
  const skipped = { noAddress: 0, stale: 0 };
  let withGateway = 0;

  // Which public IP each machine is behind; and its LAN points.
  const live: { device: SketchDevice; wan: string | null; points: Point[] }[] = [];
  for (const device of input.devices) {
    if (device.lastSeenAt) {
      const age = now - Date.parse(device.lastSeenAt);
      if (Number.isFinite(age) && age > STALE_DAYS * 86_400_000) {
        skipped.stale += 1;
        continue;
      }
    }
    const wan = publicIpOf(device);
    const points = pointsOf(device);
    if (!wan && points.length === 0) {
      skipped.noAddress += 1;
      continue;
    }
    if (points.some((p) => p.gateway !== null)) withGateway += 1;
    live.push({ device, wan, points });
  }

  // Machines without a public IP join the location whose LAN they share.
  const lanHome = new Map<number, string>();
  for (const l of live) if (l.wan) for (const p of l.points) lanHome.set(networkOf(p.ip, 24), l.wan);
  const groups = new Map<string, typeof live>();
  for (const l of live) {
    const wan = l.wan ?? l.points.map((p) => lanHome.get(networkOf(p.ip, 24))).find(Boolean) ?? 'none';
    groups.set(wan, [...(groups.get(wan) ?? []), l]);
  }

  // A site with two internet lines shows up as two public IPs whose machines
  // share a LAN. Fold the smaller into the larger.
  const wans = [...groups.keys()].filter((k) => k !== 'none').sort((a, b) => groups.get(b)!.length - groups.get(a)!.length);
  const merged = new Map<string, string[]>(); // leader -> public IPs
  const leaderOf = new Map<string, string>();
  for (const wan of wans) {
    const lans = new Set(groups.get(wan)!.flatMap((l) => l.points.filter((p) => p.gateway !== null).map((p) => p.gateway!)));
    const leader = [...merged.keys()].find((lead) =>
      groups.get(lead)!.some((l) => l.points.some((p) => p.gateway !== null && lans.has(p.gateway))));
    if (leader) {
      merged.get(leader)!.push(wan);
      groups.get(leader)!.push(...groups.get(wan)!);
      groups.delete(wan);
      leaderOf.set(wan, leader);
    } else {
      merged.set(wan, [wan]);
      leaderOf.set(wan, wan);
    }
  }
  if (groups.has('none')) merged.set('none', []);

  const siteById = new Map(input.sites.map((s) => [s.id, s]));
  const siteForIp = (ip: string) => {
    const n = ipToInt(ip);
    if (n === null) return null;
    return input.sites.find((s) => s.publicIps.some((p) => {
      const c = parseCidr(p);
      return c !== null && cidrContains(c, n);
    })) ?? null;
  };

  const locations: SketchLocation[] = [];
  for (const [leader, publicIps] of merged) {
    const members = groups.get(leader) ?? [];
    if (members.length === 0) continue;
    const devices = members.map((m) => m.device);
    const ipCounts = (ip: string) => members.filter((m) => m.wan === ip).length;

    const ipRows: SketchPublicIp[] = publicIps.map((ip) => {
      const at = siteForIp(ip);
      const key = `wan:${ip}`;
      return {
        key,
        ip,
        deviceCount: ipCounts(ip),
        recordedAt: at ? { siteId: at.id, siteName: at.name } : null,
        dismissed: !at && dismissed.has(key),
      };
    }).sort((a, b) => b.deviceCount - a.deviceCount);

    // Which location: a public IP already recorded on one wins; else where
    // most of these machines are filed (NinjaOne locations, or by hand).
    let site: SketchLocation['site'] = null;
    const byIp = ipRows.find((r) => r.recordedAt);
    if (byIp?.recordedAt) site = { id: byIp.recordedAt.siteId, name: byIp.recordedAt.siteName, reason: 'public_ip' };
    else {
      const filed = mostCommon(devices.map((d) => d.siteId).filter((s): s is string => s !== null && siteById.has(s)));
      if (filed) site = { id: filed, name: siteById.get(filed)!.name, reason: 'devices' };
    }

    const domainCounts = new Map<string, number>();
    for (const d of devices) if (d.domain) domainCounts.set(d.domain.toLowerCase(), (domainCounts.get(d.domain.toLowerCase()) ?? 0) + 1);
    const domains = [...domainCounts]
      .filter(([name]) => name !== 'workgroup')
      .map(([name, deviceCount]) => ({ name, deviceCount }))
      .sort((a, b) => b.deviceCount - a.deviceCount);

    const remote = leader !== 'none'
      && site?.reason !== 'public_ip'
      && devices.length <= 2
      && devices.every((d) => d.deviceType === 'laptop');

    locations.push({
      key: `wan:${leader}`,
      publicIps: ipRows,
      site,
      subnets: subnetsOf(members.flatMap((m) => m.points), input.networks, dismissed),
      domains,
      deviceCount: devices.length,
      remote,
    });
  }

  // Busiest first; remote workers and "no public IP" last.
  locations.sort((a, b) =>
    Number(a.remote) - Number(b.remote)
    || Number(a.key === 'wan:none') - Number(b.key === 'wan:none')
    || b.deviceCount - a.deviceCount);

  return { locations, skipped, withGateway, deviceCount: input.devices.length };
}

/** For the route: every key a person may dismiss in this sketch. */
export function dismissableKeys(sketch: Sketch): Set<string> {
  const keys = new Set<string>();
  for (const l of sketch.locations) {
    for (const ip of l.publicIps) keys.add(ip.key);
    for (const s of l.subnets) {
      keys.add(s.key);
      if (s.existing && s.gateway) keys.add(`gateway:${s.existing.id}:${s.gateway}`);
    }
  }
  return keys;
}
