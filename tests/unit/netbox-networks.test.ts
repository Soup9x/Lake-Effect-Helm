/** What NetBox's prefixes and VLANs become (1630), and how its API is addressed. */
import { describe, expect, it } from 'vitest';
import { BASE_URL, authorizationFor, cleanToken, type NetBoxPrefix, type NetBoxVlan } from '../../src/lib/netbox/client';
import { planNetworks, siteRecord } from '../../src/lib/netbox/networks';

const ACME = { id: 1, name: 'Acme' };
const GLOBEX = { id: 2, name: 'Globex' };
const clients = new Map([['1', 'org-acme']]);

const plan = (prefixes: NetBoxPrefix[], vlans: NetBoxVlan[] = []) => planNetworks({
  sites: [
    { id: 10, name: 'HQ', tenant: ACME },
    { id: 11, name: 'Shared rack' },
    { id: 12, name: 'Globex HQ', tenant: GLOBEX },
  ],
  locations: [{ id: 100, site: { id: 10 } }],
  vlanGroups: [{ id: 5, scope_type: 'dcim.site', scope_id: 10 }, { id: 6, scope_type: 'dcim.region', scope_id: 10 }],
  prefixes, vlans,
}, clients);

describe('whose a prefix is', () => {
  it('is its own tenant, before its site\'s', () => {
    const p = plan([{ id: 1, prefix: '10.0.0.0/24', tenant: ACME, scope_type: 'dcim.site', scope_id: 12 }]);
    expect(p.networks).toMatchObject([{ nbTenantId: '1', nbSiteId: '12' }]);
  });

  it('is its site\'s when it has none, also through a location', () => {
    const p = plan([
      { id: 1, prefix: '10.0.0.0/24', scope_type: 'dcim.site', scope_id: 10 },
      { id: 2, prefix: '10.0.1.0/24', scope_type: 'dcim.location', scope_id: 100 },
    ]);
    expect(p.networks.map((n) => [n.nbTenantId, n.nbSiteId])).toEqual([['1', '10'], ['1', '10']]);
  });

  it('is nobody\'s when neither has one, and a region says nothing', () => {
    const p = plan([
      { id: 1, prefix: '10.0.0.0/24', scope_type: 'dcim.site', scope_id: 11 },
      { id: 2, prefix: '10.0.1.0/24', scope_type: 'dcim.region', scope_id: 10 },
      { id: 3, prefix: '10.0.2.0/24' },
    ]);
    expect(p.networks).toEqual([]);
    expect(p.unassigned).toEqual({ count: 3, examples: ['10.0.0.0/24', '10.0.1.0/24', '10.0.2.0/24'] });
  });

  it('is left out, and not called unassigned, when its tenant is not imported', () => {
    const p = plan([{ id: 1, prefix: '10.0.0.0/24', tenant: GLOBEX }]);
    expect(p).toMatchObject({ networks: [], notMapped: 1, unassigned: { count: 0 } });
  });
});

describe('what it is called', () => {
  it('leaves out containers', () => {
    const p = plan([{ id: 1, prefix: '10.0.0.0/8', tenant: ACME, status: { value: 'container' } }]);
    expect(p).toMatchObject({ networks: [], containers: 1 });
  });

  it('prefers the VLAN\'s name, then the description, then the prefix', () => {
    const p = plan([
      { id: 1, prefix: '10.0.0.0/24', tenant: ACME, vlan: { id: 7, vid: 20, name: 'Voice' }, description: 'Phones' },
      { id: 2, prefix: '10.0.1.0/24', tenant: ACME, description: 'Cameras' },
      { id: 3, prefix: '10.0.2.0/24', tenant: ACME, vrf: { id: 1, name: 'lab' } },
    ]);
    expect(p.networks.map((n) => n.name)).toEqual(['Voice', 'Cameras', '10.0.2.0/24 (lab)']);
    expect(p.networks[0]!.values).toEqual({ cidr: '10.0.0.0/24', kind: 'vlan', vlan_id: 20 });
    expect(p.networks[1]!.values.kind).toBe('subnet');
  });

  it('tells two prefixes on one VLAN apart', () => {
    const vlan = { id: 7, vid: 20, name: 'Voice' };
    const p = plan([
      { id: 1, prefix: '10.0.0.0/24', tenant: ACME, vlan },
      { id: 2, prefix: 'fd00::/64', tenant: ACME, vlan },
    ]);
    expect(p.networks.map((n) => n.name)).toEqual(['Voice 10.0.0.0/24', 'Voice fd00::/64']);
  });
});

describe('VLANs', () => {
  it('import alone only when no prefix of the client is on them', () => {
    const p = plan(
      [{ id: 1, prefix: '10.0.0.0/24', tenant: ACME, vlan: { id: 7, vid: 20, name: 'Voice' } }],
      [{ id: 7, vid: 20, name: 'Voice', tenant: ACME }, { id: 8, vid: 30, name: 'Guest', tenant: ACME }],
    );
    expect(p.networks.map((n) => [n.kind, n.name])).toEqual([['prefix', 'Voice'], ['vlan', 'Guest']]);
  });

  it('take a tenant and site from the site their group is scoped to, not from a region', () => {
    const p = plan([], [{ id: 8, vid: 30, name: 'Guest', group: { id: 5 } }, { id: 9, vid: 31, name: 'Lab', group: { id: 6 } }]);
    expect(p.networks).toMatchObject([{ name: 'Guest', nbSiteId: '10', nbTenantId: '1' }]);
    expect(p.unassigned.examples).toEqual(['VLAN 31 Lab']);
  });
});

describe('the API', () => {
  it('sends a v2 token as Bearer and a v1 token as Token', () => {
    expect(authorizationFor('nbt_abc.def')).toBe('Bearer nbt_abc.def');
    expect(authorizationFor('0123456789abcdef')).toBe('Token 0123456789abcdef');
    expect(cleanToken('  Bearer nbt_abc.def ')).toBe('nbt_abc.def');
  });

  it('takes an https address, with a path or without', () => {
    for (const ok of ['https://netbox.example.com', 'https://10.0.0.5:8443', 'https://tools.example.com/netbox', 'https://[fd00::1]']) {
      expect(BASE_URL.test(ok), ok).toBe(true);
    }
    for (const bad of ['http://netbox.example.com', 'https://a@b.com', 'https://x.com/../y', 'https://x.com/?a=1', 'https://x.com/', 'https://x.com//y']) {
      expect(BASE_URL.test(bad), bad).toBe(false);
    }
  });

  it('puts a site\'s address on one line', () => {
    expect(siteRecord({ id: 1, name: 'HQ', physical_address: '1 Main St,\r\nBuffalo, NY\n' }).address).toBe('1 Main St, Buffalo, NY');
  });
});
