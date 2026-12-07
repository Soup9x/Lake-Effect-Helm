import { describe, expect, it } from 'vitest';
import {
  assessDevice, classifyOs, windows11Cpu, type LifecycleInput,
} from '../../src/lib/lifecycle/classify';
import { csvCell, lifecycleCsv } from '../../src/lib/lifecycle/csv';
import { matchesFilter, summarise, type LifecycleDevice } from '../../src/lib/lifecycle/queries';

const TODAY = new Date('2026-12-07T12:00:00Z');
const os = (name: string | null, version: string | null = null) => classifyOs(name, version, TODAY);

describe('operating systems, as each integration reports them', () => {
  it('Windows 10 is out of support whatever the source says', () => {
    for (const [name, version] of [
      ['Windows 10 Pro', '19045'],                // SentinelOne
      ['Windows 10', '22H2'],                     // Action1
      ['Windows 10 Pro Edition', '22H2 (19045)'], // NinjaOne
      ['Windows 10 Home', null],
      ['Windows 10 Pro', '20H2'],
    ] as const) {
      const v = os(name, version);
      expect(v.status, `${name} ${version}`).toBe('eol');
      expect(v.isWindows10).toBe(true);
    }
    expect(os('Windows 10 Pro', '19045').endsOn).toBe('2025-10-14');
  });

  it('Windows 10 LTSC runs to its own date', () => {
    expect(os('Windows 10 Enterprise LTSC 2019', '17763')).toMatchObject({ status: 'ok', endsOn: '2029-01-09' });
    expect(os('Windows 10 Enterprise LTSC', '19044')).toMatchObject({ status: 'soon', endsOn: '2027-01-12' });
    expect(os('Windows 10 Enterprise LTSC', '19044').isWindows10).toBe(false);
  });

  it('Windows 11 is judged per version and edition', () => {
    expect(os('Windows 11 Pro', '22631')).toMatchObject({ status: 'eol', label: 'Windows 11 23H2 (Home/Pro)' });
    expect(os('Windows 11 Enterprise', '22631')).toMatchObject({ status: 'eol', endsOn: '2026-11-10' });
    expect(os('Windows 11', '24H2')).toMatchObject({ status: 'eol', endsOn: '2026-10-13' });
    expect(os('Windows 11 Enterprise', '24H2').status).toBe('ok');
    expect(os('Windows 11 Pro', '26200')).toMatchObject({ status: 'ok', endsOn: '2027-10-12' });
    expect(os('Windows 11 Pro', '25H2 (26200)').status).toBe('ok');
  });

  it('never calls an unidentified Windows 11 version supported', () => {
    expect(os('Windows 11 Pro', null).status).toBe('unknown');
    expect(os('Windows 11 Pro', '27H1').status).toBe('unknown');
  });

  it('Windows Server by name or by build', () => {
    expect(os('Windows Server 2012 R2 Standard').status).toBe('eol');
    expect(os('Windows Server 2016 Datacenter')).toMatchObject({ status: 'soon', endsOn: '2027-01-12' });
    expect(os('Windows Server 2022 (21H2)').status).toBe('ok');
    expect(os('Windows Server Standard', '17763')).toMatchObject({ label: 'Windows Server 2019' });
    expect(os('Windows Server Standard', null).status).toBe('unknown');
  });

  it('old Windows', () => {
    expect(os('Windows 7 Professional').status).toBe('eol');
    expect(os('Microsoft Windows 8.1 Pro')).toMatchObject({ label: 'Windows 8.1', status: 'eol' });
  });

  it('a Proxmox guest type is judged only when every member has ended', () => {
    expect(os('Windows 10 / Server 2016–2019').status).toBe('unknown');
    expect(os('Windows 7 / Server 2008 R2').status).toBe('eol');
    expect(os('Windows 11 / Server 2022 or later').status).toBe('unknown');
  });

  it('macOS, Linux and Proxmox', () => {
    expect(os('macOS', '14.6.1')).toMatchObject({ status: 'eol', estimated: true });
    expect(os('macOS Sonoma').status).toBe('eol');
    expect(os('macOS', '15.7').status).toBe('ok');
    expect(os('Linux', 'Ubuntu 20.04.6 LTS 5.4.0-190-generic').status).toBe('eol');
    expect(os('Ubuntu 22.04.4 LTS')).toMatchObject({ status: 'soon', endsOn: '2027-06-01' });
    expect(os('Ubuntu 24.04.1 LTS').status).toBe('ok');
    expect(os('Ubuntu', '24.10')).toMatchObject({ status: 'eol', estimated: true });
    expect(os('Debian GNU/Linux 11 (bullseye)').status).toBe('eol');
    expect(os('Debian GNU/Linux', '12')).toMatchObject({ status: 'ok' });
    expect(os('Proxmox VE', '8.2.4')).toMatchObject({ status: 'eol', endsOn: '2026-08-31' });
    expect(os('Proxmox VE', '9.0.3').status).toBe('ok');
  });

  it('nothing recorded is not a finding; something unknown is not "fine"', () => {
    expect(os(null, null).status).toBe('none');
    expect(os('FortiOS', '7.2').status).toBe('unknown');
  });
});

describe('Windows 11 processor rule of thumb', () => {
  it.each([
    ['Intel(R) Core(TM) i5-7500 CPU @ 3.40GHz', 'no'],
    ['Intel(R) Core(TM) i7-8650U CPU @ 1.90GHz', 'yes'],
    ['11th Gen Intel(R) Core(TM) i5-1135G7 @ 2.40GHz', 'yes'],
    ['Intel(R) Core(TM) i7-4790 CPU @ 3.60GHz', 'no'],
    ['Intel(R) Core(TM) i5-1235U', 'yes'],
    ['Intel(R) Core(TM) i5-2400 CPU @ 3.10GHz', 'no'],
    ['Intel(R) Core(TM) Ultra 7 155H', 'yes'],
    ['Intel(R) Core(TM) 5 120U', 'yes'],
    ['Intel(R) Core(TM)2 Duo CPU E8400', 'no'],
    ['AMD Ryzen 5 1600 Six-Core Processor', 'no'],
    ['AMD Ryzen 7 PRO 4750U with Radeon Graphics', 'yes'],
    ['AMD Ryzen 5 2600 Six-Core Processor', 'yes'],
    ['AMD FX(tm)-8350 Eight-Core Processor', 'no'],
    ['Intel(R) Xeon(R) CPU E5-2630 v4', 'unknown'],
    [null, 'unknown'],
  ] as const)('%s → %s', (cpu, expected) => {
    expect(windows11Cpu(cpu)).toBe(expected);
  });
});

const input = (over: Partial<LifecycleInput>): LifecycleInput => ({
  deviceType: 'workstation', operatingSystem: null, osVersion: null, cpu: null,
  purchasedAt: null, warrantyExpiresAt: null, endOfLifeAt: null,
  reportedWarrantyStart: null, reportedWarrantyEnd: null, ...over,
});

describe('one device', () => {
  it('Windows 10 on an old processor: replace', () => {
    const l = assessDevice(input({ operatingSystem: 'Windows 10 Pro', osVersion: '19045', cpu: 'Intel(R) Core(TM) i5-6500' }), TODAY);
    expect(l.issues.map((i) => i.key)).toEqual(['os_eol', 'win11_cpu']);
    expect(l.advice).toMatch(/^Replace/);
  });

  it('Windows 10 on a new processor: upgrade', () => {
    const l = assessDevice(input({ operatingSystem: 'Windows 10 Pro', cpu: 'Intel(R) Core(TM) i5-10500' }), TODAY);
    expect(l.win11Cpu).toBe('yes');
    expect(l.advice).toMatch(/^Upgrade to Windows 11; the processor/);
  });

  it('age from purchase, else from the warranty start an integration reported', () => {
    expect(assessDevice(input({ purchasedAt: new Date('2020-06-01') }), TODAY))
      .toMatchObject({ ageYears: 6, ageFrom: 'purchase' });
    const l = assessDevice(input({ reportedWarrantyStart: '2022-03-01T00:00:00.000Z' }), TODAY);
    expect(l).toMatchObject({ ageYears: 4, ageFrom: 'warranty start' });
    expect(l.issues.map((i) => i.key)).toEqual(['hw_aging']);
  });

  it('warranty: the device’s own date wins over the integration’s', () => {
    const l = assessDevice(input({
      warrantyExpiresAt: new Date('2027-01-15'), reportedWarrantyEnd: '2025-01-01T00:00:00Z',
    }), TODAY);
    expect(l).toMatchObject({ warrantyEnds: '2027-01-15', warrantyFrom: 'device', warrantyDays: 39 });
    expect(l.issues.map((i) => i.key)).toEqual(['warranty_soon']);
  });

  it('a VM has no hardware age or warranty', () => {
    const l = assessDevice(input({ deviceType: 'virtual_machine', operatingSystem: 'Windows 10 Pro',
      purchasedAt: new Date('2015-01-01'), cpu: 'Intel(R) Core(TM) i5-4590' }), TODAY);
    expect(l.issues.map((i) => i.key)).toEqual(['os_eol']);
    expect(l.ageYears).toBeNull();
    expect(l.win11Cpu).toBeNull();
  });
});

const device = (name: string, org: string, over: Partial<LifecycleInput>): LifecycleDevice => ({
  id: name, name, organizationId: org, organizationName: org.toUpperCase(), siteName: null,
  deviceType: over.deviceType ?? 'workstation', operatingSystem: over.operatingSystem ?? null,
  osVersion: over.osVersion ?? null, manufacturer: 'Dell', model: 'OptiPlex 7050',
  serialNumber: null, cpu: over.cpu ?? null, lastSeenAt: null, sources: ['sentinelone'],
  lifecycle: assessDevice(input(over), TODAY),
});

describe('counting and filtering', () => {
  const devices = [
    device('a', 'acme', { operatingSystem: 'Windows 10 Pro', cpu: 'Intel(R) Core(TM) i5-7500' }),
    device('b', 'acme', { operatingSystem: 'Windows 10 Pro', cpu: 'Intel(R) Core(TM) i5-9500' }),
    device('c', 'acme', { operatingSystem: 'Windows 11 Pro', osVersion: '26200' }),
    device('d', 'beta', { operatingSystem: 'Windows Server 2012 R2' }),
  ];

  it('totals and per client, worst client first', () => {
    const { total, clients } = summarise(devices);
    expect(total).toMatchObject({ devices: 4, atRisk: 3, win10Upgradable: 1 });
    expect(total.byIssue.os_eol).toBe(3);
    expect(total.byIssue.win11_cpu).toBe(1);
    expect(clients.map((c) => c.organizationId)).toEqual(['acme', 'beta']);
  });

  it('filters', () => {
    expect(devices.filter((d) => matchesFilter(d, 'risk')).map((d) => d.id)).toEqual(['a', 'b', 'd']);
    expect(devices.filter((d) => matchesFilter(d, 'win11_ok')).map((d) => d.id)).toEqual(['b']);
    expect(devices.filter((d) => matchesFilter(d, 'all'))).toHaveLength(4);
  });

  it('CSV quotes and defuses formulas', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
    expect(csvCell('a,b')).toBe('"a,b"');
    const csv = lifecycleCsv(devices);
    expect(csv.startsWith('﻿Client,')).toBe(true);
    expect(csv.split('\r\n')).toHaveLength(6);
    expect(csv).toContain('Replace: the hardware is unlikely to run Windows 11.');
  });
});
