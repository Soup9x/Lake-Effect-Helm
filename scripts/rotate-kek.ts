/**
 * Master key rotation: `pnpm helm:rotate-kek`.
 *
 * Moves every wrapped DEK onto the current KEK version: each tenant's data keys
 * and, since 1530, the six other places a key is wrapped directly under the
 * master key (authenticator apps, the OpenID Connect and RADIUS secrets, the
 * email password, outbound and UniFi webhooks). The DEKs themselves do not
 * change, so no field ciphertext is touched and secrets stay readable
 * throughout — this is one UPDATE per key, not a re-encryption.
 *
 * Do not confuse it with DATA key rotation (`TenantKeyService.beginRotation`),
 * which mints a new DEK and does require re-encrypting every secret. Rotate the
 * master key when the master key is suspect; rotate the data key when a
 * tenant's data is.
 *
 * The order that matters, for local-keyfile:
 *
 *   1. Add the new version to the key ring and point "current" at it.
 *      KEEP the old version. Restart Helm.
 *   2. Run this. It re-wraps every DEK onto the new version.
 *   3. Confirm a clean run — "0 left on an older KEK version".
 *   4. Only then remove the old version from the key ring.
 *
 * Removing the old version before step 3 completes is unrecoverable: nothing
 * else in the system can open those DEKs. This script therefore reports what it
 * could NOT re-wrap as loudly as what it could, and exits non-zero. "0 left" is
 * counted afterwards, from the database, across all seven stores
 * (helm.kek_versions_in_use()), and only a run over every tenant can say it.
 *
 * It cannot move keys from one provider to another (the key file into Vault):
 * it checks for that first, and stops without writing anything.
 *
 * Usage:
 *   pnpm helm:rotate-kek --dry-run
 *   pnpm helm:rotate-kek --reason "annual master key rotation"
 *   pnpm helm:rotate-kek --tenant <uuid> --reason "..."
 */
import { closeAllPools } from '../src/lib/db/client';
import {
  countKeys,
  describeInUse,
  keysFromOtherProviders,
  keysLeftBehind,
  providerSwitchMessage,
  storeLabel,
} from '../src/lib/secrets/kek-rotation';
import { describeKeyCustody, getKeyService } from '../src/lib/services';

interface Options {
  dryRun: boolean;
  reason: string;
  tenants: string[];
  actorId: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    dryRun: false,
    reason: 'master key rotation',
    tenants: [],
    // The audit row needs an actor. A rotation run by an operator at a shell is
    // attributed to the configured maintenance identity rather than being left
    // null, so "who re-wrapped these keys" has an answer.
    actorId: process.env.HELM_MAINTENANCE_ACTOR_ID ?? '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--reason') options.reason = argv[++i] ?? options.reason;
    else if (arg === '--tenant') {
      const value = argv[++i];
      if (value) options.tenants.push(value);
    } else if (arg === '--actor') options.actorId = argv[++i] ?? '';
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'usage: pnpm helm:rotate-kek [--dry-run] [--reason <text>] [--tenant <uuid>]... [--actor <uuid>]',
      );
      process.exit(0);
    } else if (arg) {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (!options.dryRun && !options.actorId) {
    throw new Error(
      'set HELM_MAINTENANCE_ACTOR_ID or pass --actor <uuid>: every key operation is attributed',
    );
  }
  return options;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  // Resolving custody first turns a misconfigured key ring into an immediate,
  // legible failure rather than one discovered after the first tenant.
  const custody = describeKeyCustody();
  console.log(`key custody : ${custody.custody}`);
  console.log(`provider    : ${custody.provider}`);
  if (custody.detail.current) console.log(`current KEK : ${String(custody.detail.current)}`);
  if (custody.detail.versions) {
    console.log(`key ring    : ${(custody.detail.versions as string[]).join(', ')}`);
  }
  console.log('');

  const keys = getKeyService();

  // What is on which version right now, everywhere a key is kept.
  const before = await keys.kekVersionsInUse();
  console.log('Keys by master key version:');
  for (const line of describeInUse(before)) console.log(line);
  console.log('');

  // A provider switch (key file into Vault, say) is not something this can
  // fix, and trying would only fail key by key. Stop before writing anything.
  const foreign = keysFromOtherProviders(before, custody.provider);
  if (foreign.length) {
    console.error(providerSwitchMessage(foreign, custody.provider));
    process.exitCode = 1;
    return;
  }

  const tenants = await keys.tenantsWithKeys();
  const selected = options.tenants.length
    ? tenants.filter((t) => options.tenants.includes(t.tenantId))
    : tenants;

  if (options.tenants.length && selected.length !== options.tenants.length) {
    const found = new Set(selected.map((t) => t.tenantId));
    throw new Error(`no such tenant: ${options.tenants.filter((t) => !found.has(t)).join(', ')}`);
  }

  if (options.dryRun) {
    console.log(`${selected.length} tenant(s), ${selected.reduce((n, t) => n + t.keyCount, 0)} live data key(s):`);
    for (const tenant of selected) {
      console.log(`  ${tenant.name.padEnd(32)} ${tenant.keyCount} key(s)`);
    }
    console.log(`\n${countKeys(before)} key(s) in all, listed above by version.`);
    console.log('\n--dry-run: nothing was written.');
    return;
  }

  const fullRun = options.tenants.length === 0;
  const landedOn = new Set<string>();
  const failures: string[] = [];
  let rewrapped = 0;
  let unchanged = 0;

  for (const tenant of selected) {
    let result;
    try {
      result = await keys.rewrapUnderCurrentKek(tenant.tenantId, options.actorId, options.reason);
    } catch (error) {
      // One tenant that cannot be opened (the actor is not a member of it, say)
      // must not hide the rest of the report.
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${tenant.name}: ${message}`);
      console.log(`${tenant.name.padEnd(32)} FAILED: ${message}`);
      continue;
    }

    for (const id of result.kekIds) landedOn.add(id);
    for (const failure of result.failed) {
      failures.push(`${tenant.name} data key generation ${failure.generation} (${failure.kekId}): ${failure.reason}`);
    }
    for (const failure of result.stores.failed) {
      failures.push(`${tenant.name} ${storeLabel(failure.store)} (${failure.kekId}): ${failure.reason}`);
    }

    const moved = result.rewrapped + result.stores.rewrapped;
    const current = result.unchanged + result.stores.unchanged;
    const failed = result.failed.length + result.stores.failed.length;
    rewrapped += moved;
    unchanged += current;
    console.log(
      `${tenant.name.padEnd(32)} re-wrapped ${moved}, already current ${current}` +
        (result.stores.changed ? `, changed during the run ${result.stores.changed}` : '') +
        (failed ? `, FAILED ${failed}` : ''),
    );
  }

  // Authenticator seeds belong to people, not tenants, so they are moved once,
  // on a run over everything.
  if (fullRun) {
    const label = 'Authenticator apps (everyone)';
    try {
      const people = await keys.rewrapPersonKeysUnderCurrentKek();
      for (const id of people.kekIds) landedOn.add(id);
      for (const failure of people.failed) {
        failures.push(`${storeLabel(failure.store)} for person ${failure.rowId} (${failure.kekId}): ${failure.reason}`);
      }
      rewrapped += people.rewrapped;
      unchanged += people.unchanged;
      console.log(
        `${label.padEnd(32)} re-wrapped ${people.rewrapped}, already current ${people.unchanged}` +
          (people.changed ? `, changed during the run ${people.changed}` : '') +
          (people.failed.length ? `, FAILED ${people.failed.length}` : ''),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${label}: ${message}`);
      console.log(`${label.padEnd(32)} FAILED: ${message}`);
    }
  }

  console.log(`\n${rewrapped} key(s) re-wrapped, ${unchanged} already on the current KEK version.`);
  if (landedOn.size) console.log(`Current version: ${[...landedOn].sort().join(', ')}`);

  if (failures.length) {
    console.error('\nFAILED — do NOT remove the previous KEK version:');
    for (const failure of failures) console.error(`  ${failure}`);
    process.exitCode = 1;
  }

  if (!fullRun) {
    console.log(
      '\nThis run covered only the tenant(s) you named, not other tenants or authenticator apps. ' +
        'Run it again without --tenant before retiring the previous version.',
    );
    return;
  }

  // Counted, not assumed: what the database holds now, in all seven stores.
  const left = keysLeftBehind(await keys.kekVersionsInUse(), landedOn);
  if (landedOn.size > 1) {
    console.error(
      '\nThe current version changed while this ran. Run it again before retiring anything.',
    );
    process.exitCode = 1;
    return;
  }
  if (left.length) {
    console.error(`\n${countKeys(left)} key(s) still on an older KEK version — do NOT remove it yet:`);
    for (const line of describeInUse(left)) console.error(line);
    console.error('Run this again. If they stay, the failures above say why.');
    process.exitCode = 1;
    return;
  }
  if (failures.length) return;

  console.log('0 left on an older KEK version, in all seven places Helm keeps a key. The previous version can now be retired.');
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => closeAllPools());
