/**
 * What `pnpm helm:rotate-kek` reports, worked out from the database rather
 * than assumed.
 *
 * Before 1530 the script printed "0 left on an older KEK version" whenever no
 * tenant data key failed, while six other stores were still on the old
 * version, and the guide's next step deleted it. These helpers turn
 * helm.kek_versions_in_use() (counts per store and master key version) into
 * the answers the operator acts on: is anything left behind, and is anything
 * wrapped by a different provider altogether, which rotate-kek cannot move.
 */

/**
 * Every place a data key is wrapped directly under the master key (KEK), in
 * the words rotate-kek's report uses. tenant_data_key holds the keys that seal
 * client passwords and documents; the other six each seal one value under a
 * DEK of their own. A master key version can be retired only once none of the
 * seven still uses it (1530).
 */
export const KEK_STORES = {
  tenant_data_key: 'Client data keys (passwords and documents)',
  local_totp: 'Authenticator apps for local sign-in',
  oidc_provider: 'Entra / OpenID Connect sign-in',
  radius_config: 'RADIUS sign-in',
  smtp_setting: 'Email (SMTP password or Graph secret)',
  webhook_endpoint: 'Outbound notification webhooks',
  unifi_site_mapping: 'UniFi webhooks',
} as const;

export type KekStore = keyof typeof KEK_STORES;

/** One line of helm.kek_versions_in_use(). */
export interface KekVersionInUse {
  store: KekStore;
  wrapProvider: string;
  kekId: string;
  keys: number;
}

/** The store's name in the operator's words, falling back to the table name. */
export function storeLabel(store: KekStore | string): string {
  return (KEK_STORES as Record<string, string>)[store] ?? store;
}

/**
 * Keys still on a version this run did not land on.
 *
 * `current` is every KEK id a re-wrap returned during the run. When it is
 * empty nothing could be re-wrapped at all, so nothing in use is known to be
 * current: everything counts as left behind. That is the safe answer, since
 * the operator's next step on "nothing left" is deleting a key.
 */
export function keysLeftBehind(inUse: KekVersionInUse[], current: ReadonlySet<string>): KekVersionInUse[] {
  return inUse.filter((row) => row.keys > 0 && !current.has(row.kekId));
}

/**
 * Keys wrapped by a provider other than the one this server is configured for.
 *
 * rotate-kek moves keys between versions of one master key. It cannot move them
 * from one provider to another (from the key file into Vault, say): the Vault
 * provider cannot open a key-file key, and moving a key into Vault would need
 * transit/encrypt, which Helm's Vault policy deliberately leaves out.
 */
export function keysFromOtherProviders(inUse: KekVersionInUse[], provider: string): KekVersionInUse[] {
  return inUse.filter((row) => row.keys > 0 && row.wrapProvider !== provider);
}

/** Total keys across rows. */
export function countKeys(rows: KekVersionInUse[]): number {
  return rows.reduce((n, row) => n + row.keys, 0);
}

/** One line per store and version, for the report, in KEK_STORES order. */
export function describeInUse(rows: KekVersionInUse[], indent = '  '): string[] {
  if (rows.length === 0) return [`${indent}(no keys yet)`];
  const order = Object.keys(KEK_STORES);
  const rank = (store: string) => {
    const at = order.indexOf(store);
    return at === -1 ? order.length : at;
  };
  const sorted = [...rows].sort(
    (a, b) => rank(a.store) - rank(b.store) || a.kekId.localeCompare(b.kekId),
  );
  const width = Math.max(...sorted.map((row) => storeLabel(row.store).length));
  return sorted.map(
    (row) =>
      `${indent}${storeLabel(row.store).padEnd(width)}  ${row.kekId}  ` +
      `${row.keys} key${row.keys === 1 ? '' : 's'}`,
  );
}

/** What to tell the operator when keys belong to another provider. Nothing is written. */
export function providerSwitchMessage(foreign: KekVersionInUse[], provider: string): string {
  const others = [...new Set(foreign.map((row) => row.wrapProvider))].sort();
  const count = countKeys(foreign);
  return [
    `${count} key${count === 1 ? ' was' : 's were'} wrapped by ${others.join(', ')}, but this server is set up for ${provider}:`,
    ...describeInUse(foreign),
    '',
    'rotate-kek moves keys between versions of one master key. It cannot move them to a',
    'different provider (from the key file into Vault, say), and this server cannot open',
    'them either: every secret, sign-in method and email setting they protect is unreadable',
    'until HELM_KEK_PROVIDER is set back. Do that, keeping the old key, and see',
    'docs/deployment/on-premises.md §9, "Existing data".',
    '',
    'Nothing was changed.',
  ].join('\n');
}
