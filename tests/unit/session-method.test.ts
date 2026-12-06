import { describe, expect, it } from 'vitest';
import { sessionMethod } from '@/lib/ui/session-method';

describe('sessionMethod', () => {
  // Every value of the auth_method enum must have a label. 'oidc' (0405) was
  // missing, and an OIDC sign-in took the whole account page down.
  it.each(['sso', 'oidc', 'password', 'radius'])('labels %s', (method) => {
    const shown = sessionMethod(method);
    expect(shown.label).toBeTruthy();
    expect(shown.label).not.toBe(method);
  });

  it('falls back for a value it does not know yet', () => {
    expect(sessionMethod('passkey')).toEqual({ label: 'passkey', tone: 'neutral' });
  });
});
