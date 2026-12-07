/**
 * A starter diagram for one location of the network sketch: the internet, the
 * router(s) its LAN ranges go through, one box per range, and the servers on
 * each range. Laid out top to bottom so it opens readable; everything is an
 * ordinary box and line afterwards, to move, rename or delete.
 *
 * Routers are told apart by the gateway's MAC when SentinelOne reports it
 * (one firewall with several VLAN interfaces has one MAC). Gateways without a
 * MAC share one box: a small office's ranges nearly always meet at one
 * firewall, and a second box is easier to add than to notice is spurious.
 *
 * Pure: the route writes what this returns.
 */
import type { SketchLocation } from './infer';

export interface DraftBox {
  ref: string;
  label: string;
  ipAddress?: string;
  subnet?: string;
  deviceType: 'switch' | 'router' | 'firewall' | 'server' | 'access_point' | 'generic';
  assetNodeId?: string;
  x: number;
  y: number;
}

export interface DraftLine {
  from: string;
  to: string;
  label?: string;
}

export interface DraftDiagram {
  boxes: DraftBox[];
  lines: DraftLine[];
}

const COL = 220;
const ROW = 150;
const MAX_SERVERS = 6;

export function draftDiagram(location: SketchLocation, opts: { includeDismissed?: boolean } = {}): DraftDiagram {
  const subnets = location.subnets.filter((s) => opts.includeDismissed || !s.dismissed);
  const boxes: DraftBox[] = [];
  const lines: DraftLine[] = [];

  const ips = location.publicIps.filter((p) => opts.includeDismissed || !p.dismissed).map((p) => p.ip);
  boxes.push({
    ref: 'internet',
    label: 'Internet',
    ...(ips.length ? { ipAddress: ips.slice(0, 3).join(', ').slice(0, 64) } : {}),
    deviceType: 'generic',
    x: 0,
    y: 0,
  });

  // One router per distinct gateway MAC (or address when no MAC is known).
  const routers = new Map<string, { ref: string; gateways: string[] }>();
  const routerOf = new Map<string, string>();
  for (const s of subnets) {
    if (!s.gateway) continue;
    const id = s.gatewayMac ?? 'no-mac';
    let r = routers.get(id);
    if (!r) {
      r = { ref: `router-${routers.size}`, gateways: [] };
      routers.set(id, r);
    }
    r.gateways.push(s.gateway);
    routerOf.set(s.key, r.ref);
  }
  // Ranges with no gateway known still hang off something.
  if (routers.size === 0 || subnets.some((s) => !s.gateway)) {
    const ref = routers.size === 0 ? 'router-0' : 'router-unknown';
    routers.set(ref, { ref, gateways: [] });
    for (const s of subnets) if (!s.gateway) routerOf.set(s.key, ref);
  }

  const routerList = [...routers.values()];
  const routerWidth = (routerList.length - 1) * COL;
  routerList.forEach((r, i) => {
    boxes.push({
      ref: r.ref,
      label: r.gateways.length ? 'Firewall / router' : 'Router (gateway not reported)',
      ...(r.gateways.length ? { ipAddress: r.gateways.join(', ').slice(0, 64) } : {}),
      deviceType: 'firewall',
      x: i * COL - routerWidth / 2,
      y: ROW,
    });
    lines.push({ from: 'internet', to: r.ref, label: 'WAN' });
  });

  // Ranges in a row under the routers; servers in a column under each range.
  const rangeWidth = (subnets.length - 1) * COL;
  subnets.forEach((s, i) => {
    const ref = `range-${i}`;
    const x = i * COL - rangeWidth / 2;
    boxes.push({
      ref,
      // The box shows two short lines: the range, then the machine count.
      label: `LAN ${s.cidr}`,
      subnet: s.cidr,
      ipAddress: `${s.deviceCount} ${s.deviceCount === 1 ? 'machine' : 'machines'}`,
      deviceType: 'switch',
      x,
      y: ROW * 2,
    });
    const router = routerOf.get(s.key);
    if (router) lines.push({ from: router, to: ref, ...(s.gateway ? { label: s.gateway } : {}) });

    s.servers.slice(0, MAX_SERVERS).forEach((srv, j) => {
      const sref = `${ref}-srv-${j}`;
      boxes.push({
        ref: sref,
        label: srv.name.slice(0, 120),
        ipAddress: srv.ip,
        deviceType: 'server',
        assetNodeId: srv.id,
        x,
        y: ROW * 3 + j * 90,
      });
      lines.push({ from: ref, to: sref });
    });
  });

  // The canvas starts at the top-left: shift everything onto positive ground.
  const minX = Math.min(...boxes.map((b) => b.x));
  for (const b of boxes) {
    b.x = b.x - minX + 60;
    b.y += 60;
  }
  return { boxes, lines };
}
