/** Which addresses are in a prefix and how full it is, and what a circuit becomes (1640). */
import { describe, expect, it } from 'vitest';
import { AddressIndex, cidrBounds, parseIp, usageOf } from '../../src/lib/netbox/addresses';
import { addressRecord, planCircuits } from '../../src/lib/netbox/circuits';
import type { NetBoxCircuit } from '../../src/lib/netbox/client';

const one = (first: string) => ({ first, last: null });

describe('reading addresses', () => {
  it('takes IPv4 and every way of writing IPv6', () => {
    expect(parseIp('10.0.0.5/24')).toEqual({ family: 4, value: 0x0a000005n });
    expect(parseIp('fd00::1')).toEqual(parseIp('fd00:0:0:0:0:0:0:1/64'));
    expect(parseIp('::')).toEqual({ family: 6, value: 0n });
    expect(parseIp('::ffff:10.0.0.5')).toEqual({ family: 6, value: 0xffff0a000005n });
    for (const bad of ['', '10.0.0', '10.0.0.256', '1::2::3', 'fd00:1', 'fd00::12345', '1:2:3:4:5:6:7:8::', 'host']) {
      expect(parseIp(bad), bad).toBeNull();
    }
  });

  it('bounds a prefix', () => {
    expect(cidrBounds('10.0.1.0/24')).toMatchObject({ family: 4, first: 0x0a000100n, last: 0x0a0001ffn });
    expect(cidrBounds('10.0.1.0')).toBeNull();
    expect(cidrBounds('10.0.1.0/33')).toBeNull();
  });
});

describe('how full a network is', () => {
  it('leaves out the subnet\'s own and broadcast addresses, except where there are none', () => {
    expect(usageOf('10.0.0.0/24', [])).toMatchObject({ usable: 254, free: 254 });
    expect(usageOf('10.0.0.0/24', [one('10.0.0.0'), one('10.0.0.255')])).toMatchObject({ used: 0, free: 254 });
    expect(usageOf('10.0.0.0/31', [one('10.0.0.0')])).toEqual({ usable: 2, used: 1, inRanges: 0, free: 1 });
    expect(usageOf('10.0.0.1/32', [one('10.0.0.1')])).toEqual({ usable: 1, used: 1, inRanges: 0, free: 0 });
  });

  it('counts nothing twice: repeated addresses, overlapping ranges, addresses in a range', () => {
    expect(usageOf('10.0.0.0/24', [
      one('10.0.0.5'), one('10.0.0.5'), one('10.0.0.110'), one('10.0.0.150'),
      { first: '10.0.0.100', last: '10.0.0.119' }, { first: '10.0.0.110', last: '10.0.0.129' },
    ])).toEqual({ usable: 254, used: 3, inRanges: 29, free: 222 });
  });

  it('says nothing of IPv6', () => {
    expect(usageOf('fd00::/64', [one('fd00::1')])).toBeNull();
  });
});

describe('what is in a prefix', () => {
  const index = new AddressIndex([
    { ip: '10.0.0.5', vrf: null }, { ip: '10.0.1.5', vrf: null }, { ip: '10.0.0.6', vrf: 3 },
    { ip: '10.0.0.0', vrf: null }, { ip: 'fd00::1', vrf: null }, { ip: 'nonsense', vrf: null },
    { ip: '10.0.0.250', to: '10.0.1.4', vrf: null },
  ], (i) => ({ vrf: i.vrf, first: i.ip, last: 'to' in i && i.to ? i.to : i.ip }));
  const within = (vrf: number | null, cidr: string) => index.within(vrf, cidr).map((i) => i.ip);

  it('is inside it, in the same VRF, and wholly', () => {
    expect(within(null, '10.0.0.0/24')).toEqual(['10.0.0.0', '10.0.0.5']);
    expect(within(null, '10.0.0.0/16')).toEqual(['10.0.0.0', '10.0.0.5', '10.0.0.250', '10.0.1.5']);
    expect(within(3, '10.0.0.0/24')).toEqual(['10.0.0.6']);
    expect(within(null, 'fd00::/64')).toEqual(['fd00::1']);
    expect(within(9, '10.0.0.0/24')).toEqual([]);
  });
});

describe('whose address it is', () => {
  const clients = new Map([['1', 'org-a'], ['2', 'org-b'], ['3', 'org-a']]);
  const of = (tenant?: { id: number; name: string }) =>
    addressRecord({ kind: 'address', row: { id: 1, address: '10.0.0.5/24', tenant: tenant ?? null } }, 'org-a', clients).otherTenant;
  it('is said only when it is not the network\'s own client', () => {
    expect(of()).toBeNull();
    expect(of({ id: 1, name: 'A' })).toBeNull();
    expect(of({ id: 3, name: 'A too' })).toBeNull();
    expect(of({ id: 2, name: 'B' })).toBe('B');
    expect(of({ id: 9, name: 'Nobody' })).toBe('Nobody');
  });
});

describe('a circuit', () => {
  const ACME = { id: 1, name: 'Acme' };
  const plan = (c: Partial<NetBoxCircuit>) => planCircuits({
    sites: [{ id: 10, name: 'HQ', tenant: ACME }, { id: 11, name: 'Colo', tenant: { id: 2 } }, { id: 12, name: 'Shared' }],
    locations: [{ id: 100, site: { id: 10 } }],
    circuits: [{ id: 1, cid: 'X-1', status: { value: 'active' }, ...c }],
  }, new Map([['1', 'org-acme']]));
  const at = (type: string, id: number, more = {}) => ({ id: 1, termination_type: type, termination_id: id, ...more });

  it('takes its tenant from the site it ends at', () => {
    expect(plan({ termination_a: at('dcim.location', 100) }).circuits).toMatchObject([{ nbTenantId: '1', nbSiteId: '10', name: 'X-1' }]);
    expect(plan({ termination_a: at('dcim.site', 12) }).unassigned).toEqual({ count: 1, examples: ['Circuit X-1'] });
    expect(plan({ termination_a: at('dcim.site', 11) })).toMatchObject({ circuits: [], notMapped: 1 });
  });

  it('is described by its client\'s own end', () => {
    const [c] = plan({
      tenant: ACME,
      termination_a: at('dcim.site', 11, { port_speed: 10_000_000 }),
      termination_z: at('dcim.site', 10, { port_speed: 200_000 }),
    }).circuits;
    expect(c).toMatchObject({ nbSiteId: '10', values: { download_mbps: 200, upload_mbps: 200 } });
  });

  it('leaves out a speed below 1 Mbps and never calls the committed rate one', () => {
    const [c] = plan({ tenant: ACME, commit_rate: 20_000, termination_a: at('dcim.site', 10, { port_speed: 768 }) }).circuits;
    expect(c!.values).toEqual({ circuit_id: 'X-1' });
    expect(c!.profile.committed).toBe('20 Mbps');
  });

  it('is made only when in service', () => {
    const made = (value: string) => plan({ tenant: ACME, status: { value } }).circuits[0]!.create;
    expect(['active', 'provisioning', 'offline', 'planned', 'decommissioned'].map(made)).toEqual([true, true, true, false, false]);
  });
});
