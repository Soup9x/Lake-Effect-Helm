/**
 * How one role differs from the role just below it.
 *
 * The built-in roles are a ladder on each side (MSP staff: Super
 * Administrator → Tier 3 → Tier 2 → Tier 1; client: Client Administrator →
 * Client Read Only). Scrolling 32 permissions to find the 3 that Tier 3 lacks
 * is the thing this exists to save, so the Roles pane shows each role against
 * the nearest built-in role beneath it on the same side.
 *
 * A custom role is compared with the built-in role at its own access level
 * (or the nearest one under it), and can both add and lack permissions.
 *
 * Derived from the permission lists the page already holds, never written
 * down by hand, so it cannot drift from what the database grants.
 */

export interface ComparableRole {
  key: string;
  name: string;
  rank: number;
  isTenantWide: boolean;
  isCustom: boolean;
  permissions: readonly string[];
}

export interface RoleComparison {
  /** The built-in role this one is measured against. */
  base: { key: string; name: string };
  /** Permissions this role has that the base role does not. */
  added: string[];
  /** Permissions the base role has that this role does not. */
  missing: string[];
}

export function baselineFor<R extends ComparableRole>(role: R, roles: readonly R[]): R | null {
  let best: R | null = null;
  for (const r of roles) {
    if (r.isCustom || r.key === role.key || r.isTenantWide !== role.isTenantWide) continue;
    // A built-in role is compared with the one strictly below it; a custom
    // role with the built-in role sitting at its own level.
    const fits = role.isCustom ? r.rank <= role.rank : r.rank < role.rank;
    if (fits && (best === null || r.rank > best.rank)) best = r;
  }
  return best;
}

export function compareRoles<R extends ComparableRole>(role: R, roles: readonly R[]): RoleComparison | null {
  const base = baselineFor(role, roles);
  if (!base) return null;
  const mine = new Set(role.permissions);
  const theirs = new Set(base.permissions);
  return {
    base: { key: base.key, name: base.name },
    added: [...mine].filter((k) => !theirs.has(k)).sort(),
    missing: [...theirs].filter((k) => !mine.has(k)).sort(),
  };
}
