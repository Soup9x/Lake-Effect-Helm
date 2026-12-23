/**
 * Which of NetBox's addresses and ranges are in a prefix, and how full it is
 * (1640). Pure, and shared by the worker and the network page.
 *
 * IN A PREFIX means inside it and in the same VRF, which is what NetBox's own
 * prefix page lists. So a network and a smaller one within it both show an
 * address in the smaller one.
 */

export interface Ip { family: 4 | 6; value: bigint }

/** An address, with or without a mask after it. Null when it is not one. */
export function parseIp(input: string): Ip | null {
  const text = input.split('/')[0]!.trim();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) {
    let value = 0n;
    for (const part of text.split('.')) {
      if (Number(part) > 255) return null;
      value = (value << 8n) | BigInt(part);
    }
    return { family: 4, value };
  }
  if (!text.includes(':') || !/^[0-9a-fA-F:.]+$/.test(text)) return null;
  let v6 = text;
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const v4 = parseIp(dotted[2]!);
    if (!v4) return null;
    v6 = `${dotted[1]}${(v4.value >> 16n).toString(16)}:${(v4.value & 0xffffn).toString(16)}`;
  }
  const halves = v6.split('::');
  if (halves.length > 2) return null;
  const groups = (half: string | undefined) => (half ? half.split(':') : []);
  const [head, tail] = [groups(halves[0]), groups(halves[1])];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  let value = 0n;
  for (const group of [...head, ...Array<string>(missing).fill('0'), ...tail]) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    value = (value << 16n) | BigInt(`0x${group}`);
  }
  return { family: 6, value };
}

export interface Bounds { family: 4 | 6; length: number; first: bigint; last: bigint }

export function cidrBounds(cidr: string): Bounds | null {
  const ip = parseIp(cidr);
  const mask = /\/(\d{1,3})$/.exec(cidr.trim());
  if (!ip || !mask) return null;
  const bits = ip.family === 4 ? 32 : 128;
  const length = Number(mask[1]);
  if (length > bits) return null;
  const size = 1n << BigInt(bits - length);
  const first = (ip.value / size) * size;
  return { family: ip.family, length, first, last: first + size - 1n };
}

export interface Usage {
  /** Addresses that can be given out: an IPv4 subnet's own and broadcast addresses cannot. */
  usable: number;
  /** Listed one by one in NetBox. */
  used: number;
  /** Inside a range, such as a DHCP pool, and not listed one by one. */
  inRanges: number;
  /** Neither. */
  free: number;
}

/** Null for IPv6, where counting what is free says nothing. */
export function usageOf(cidr: string, rows: readonly { first: string; last: string | null }[]): Usage | null {
  const bounds = cidrBounds(cidr);
  if (bounds?.family !== 4) return null;
  const edge = bounds.length < 31 ? 1 : 0;
  const low = Number(bounds.first) + edge;
  const high = Number(bounds.last) - edge;

  const used = new Set<number>();
  const ranges: [number, number][] = [];
  for (const row of rows) {
    const first = parseIp(row.first);
    const last = row.last === null ? first : parseIp(row.last);
    if (first?.family !== 4 || last?.family !== 4) continue;
    if (row.last === null) {
      const at = Number(first.value);
      if (at >= low && at <= high) used.add(at);
    } else {
      const from = Math.max(low, Number(first.value));
      const to = Math.min(high, Number(last.value));
      if (from <= to) ranges.push([from, to]);
    }
  }

  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [from, to] of ranges) {
    const previous = merged.at(-1);
    if (previous && from <= previous[1] + 1) previous[1] = Math.max(previous[1], to);
    else merged.push([from, to]);
  }
  let inRanges = merged.reduce((sum, [from, to]) => sum + to - from + 1, 0);
  // Both sorted, so one pass finds the listed addresses inside a range.
  let at = 0;
  for (const address of [...used].sort((a, b) => a - b)) {
    while (at < merged.length && merged[at]![1] < address) at += 1;
    if (at < merged.length && merged[at]![0] <= address) inRanges -= 1;
  }
  const usable = high - low + 1;
  return { usable, used: used.size, inRanges, free: usable - used.size - inRanges };
}

interface Placed<T> { item: T; first: bigint; last: bigint }

/**
 * Finds what is inside a prefix without looking at everything for each one:
 * a NetBox can hold a hundred thousand addresses and thousands of prefixes.
 */
export class AddressIndex<T> {
  private readonly groups = new Map<string, Placed<T>[]>();

  constructor(items: readonly T[], place: (item: T) => { vrf: number | null; first: string; last: string } | null) {
    for (const item of items) {
      const at = place(item);
      const first = at && parseIp(at.first);
      const last = at && parseIp(at.last);
      if (!at || !first || !last || first.family !== last.family || last.value < first.value) continue;
      const key = `${at.vrf ?? ''}/${first.family}`;
      const group = this.groups.get(key);
      const placed = { item, first: first.value, last: last.value };
      if (group) group.push(placed);
      else this.groups.set(key, [placed]);
    }
    for (const group of this.groups.values()) group.sort((a, b) => (a.first < b.first ? -1 : a.first > b.first ? 1 : 0));
  }

  within(vrf: number | null, cidr: string): T[] {
    const bounds = cidrBounds(cidr);
    const group = bounds && this.groups.get(`${vrf ?? ''}/${bounds.family}`);
    if (!bounds || !group) return [];
    let low = 0;
    let high = group.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (group[middle]!.first < bounds.first) low = middle + 1;
      else high = middle;
    }
    const found: T[] = [];
    for (let i = low; i < group.length && group[i]!.first <= bounds.last; i += 1) {
      if (group[i]!.last <= bounds.last) found.push(group[i]!.item);
    }
    return found;
  }
}
