import { describe, expect, it } from 'vitest';
import { baselineFor, compareRoles, type ComparableRole } from '../../src/lib/roles/compare';

const role = (
  key: string, rank: number, permissions: string[], opts: { msp?: boolean; custom?: boolean } = {},
): ComparableRole => ({
  key, name: key, rank, permissions,
  isTenantWide: opts.msp ?? true, isCustom: opts.custom ?? false,
});

const ROLES = [
  role('super_admin', 100, ['a', 'b', 'tenant:write']),
  role('tier3', 80, ['a', 'b']),
  role('tier1', 40, ['a']),
  role('client_admin', 30, ['a', 'c'], { msp: false }),
  role('client_read_only', 20, ['c'], { msp: false }),
  role('custom_t3', 80, ['a', 'x'], { custom: true }),
];

describe('role comparison', () => {
  it('compares a built-in role with the one below it on the same side', () => {
    expect(compareRoles(ROLES[0]!, ROLES)).toEqual({
      base: { key: 'tier3', name: 'tier3' }, added: ['tenant:write'], missing: [],
    });
    expect(baselineFor(ROLES[1]!, ROLES)?.key).toBe('tier1');
    expect(baselineFor(ROLES[3]!, ROLES)?.key).toBe('client_read_only');
  });

  it('gives the bottom of each ladder nothing to compare with', () => {
    expect(compareRoles(ROLES[2]!, ROLES)).toBeNull();
    expect(compareRoles(ROLES[4]!, ROLES)).toBeNull();
  });

  it('compares a custom role with the built-in role at its level, both ways', () => {
    expect(compareRoles(ROLES[5]!, ROLES)).toEqual({
      base: { key: 'tier3', name: 'tier3' }, added: ['x'], missing: ['b'],
    });
  });

  it('never measures against another custom role', () => {
    const custom = role('custom_low', 90, ['a'], { custom: true });
    expect(baselineFor(custom, [...ROLES, role('custom_mid', 85, ['a'], { custom: true })])?.key).toBe('tier3');
  });
});
