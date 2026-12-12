/**
 * The answers rotate-kek gives before an operator deletes a master key version
 * (1530). These are the lines people act on, so the edge cases are the point:
 * an empty "current" set must never read as "nothing left".
 */
import { describe, expect, it } from 'vitest';
import {
  KEK_STORES,
  countKeys,
  describeInUse,
  keysFromOtherProviders,
  keysLeftBehind,
  providerSwitchMessage,
  type KekVersionInUse,
} from '../../src/lib/secrets/kek-rotation';
import {
  localTotpKeyContext,
  oidcKeyContext,
  radiusKeyContext,
  smtpKeyContext,
  unifiWebhookKeyContext,
  webhookEndpointKeyContext,
} from '../../src/lib/crypto/kek';

const row = (store: KekVersionInUse['store'], kekId: string, keys = 1, wrapProvider = 'local-keyfile') =>
  ({ store, kekId, keys, wrapProvider }) satisfies KekVersionInUse;

describe('rotate-kek report', () => {
  it('names all seven places a key is wrapped under the master key', () => {
    expect(Object.keys(KEK_STORES).sort()).toEqual([
      'local_totp', 'oidc_provider', 'radius_config', 'smtp_setting',
      'tenant_data_key', 'unifi_site_mapping', 'webhook_endpoint',
    ]);
  });

  it('counts only keys on a version the run did not land on', () => {
    const inUse = [
      row('tenant_data_key', 'helm-master/v2', 3),
      row('smtp_setting', 'helm-master/v1'),
      row('local_totp', 'helm-master/v2', 4),
    ];
    const left = keysLeftBehind(inUse, new Set(['helm-master/v2']));
    expect(left).toEqual([row('smtp_setting', 'helm-master/v1')]);
    expect(countKeys(left)).toBe(1);
  });

  it('treats everything as left behind when nothing could be re-wrapped', () => {
    // An empty "current" set means the run learned nothing about which version
    // is current. "0 left" would be a lie the operator deletes a key on.
    const inUse = [row('tenant_data_key', 'helm-master/v2', 2)];
    expect(keysLeftBehind(inUse, new Set())).toEqual(inUse);
  });

  it('spots keys wrapped by a different provider', () => {
    const inUse = [
      row('tenant_data_key', 'transit/helm-tenant-kek/v1', 2, 'vault-transit'),
      row('smtp_setting', 'helm-master/v1', 1, 'local-keyfile'),
    ];
    const foreign = keysFromOtherProviders(inUse, 'vault-transit');
    expect(foreign).toEqual([row('smtp_setting', 'helm-master/v1')]);

    const message = providerSwitchMessage(foreign, 'vault-transit');
    expect(message).toMatch(/^1 key was wrapped by local-keyfile, but this server is set up for vault-transit:/);
    expect(message).toMatch(/Email \(SMTP password or Graph secret\)\s+helm-master\/v1\s+1 key/);
    expect(message).toMatch(/Nothing was changed\.$/);
  });

  it('lists stores in a fixed order with readable names', () => {
    const lines = describeInUse([
      row('webhook_endpoint', 'helm-master/v1', 2),
      row('tenant_data_key', 'helm-master/v2', 3),
      row('tenant_data_key', 'helm-master/v1'),
    ]);
    expect(lines.map((l) => l.trim().replace(/\s+/g, ' '))).toEqual([
      'Client data keys (passwords and documents) helm-master/v1 1 key',
      'Client data keys (passwords and documents) helm-master/v2 3 keys',
      'Outbound notification webhooks helm-master/v1 2 keys',
    ]);
    expect(describeInUse([])).toEqual(['  (no keys yet)']);
  });

  it('keeps every store context exactly as it was', () => {
    // Moved into kek.ts so rotation and the stores share one definition. A
    // changed byte here would make every existing key in that store unopenable.
    const t = 'tenant-1';
    expect(localTotpKeyContext('user-1')).toEqual({ 'helm:purpose': 'local-totp-seed', 'helm:user': 'user-1' });
    expect(oidcKeyContext(t)).toEqual({ 'helm:purpose': 'oidc-client-secret', 'helm:tenant': t });
    expect(radiusKeyContext(t)).toEqual({ 'helm:purpose': 'radius-shared-secret', 'helm:tenant': t });
    expect(smtpKeyContext(t)).toEqual({ 'helm:purpose': 'smtp-relay-password', 'helm:tenant': t });
    expect(webhookEndpointKeyContext(t)).toEqual({ 'helm:purpose': 'webhook-endpoint-url', 'helm:tenant': t });
    expect(unifiWebhookKeyContext(t)).toEqual({ 'helm:purpose': 'unifi-webhook-signing', 'helm:tenant': t });
  });
});
