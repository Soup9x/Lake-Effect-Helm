import type { BadgeTone } from '@/components/ui/badge';

/**
 * How a session was signed in, as auth_session.auth_method stores it.
 *
 * Kept in step with the auth_method enum (0360 + 0405 added 'oidc'). Shared by
 * the account page's Access card and the session list so the two cannot
 * disagree, and read through sessionMethod() so a value added to the enum later
 * renders as a plain badge instead of taking the whole page down — which is
 * what 'oidc' did when it was missing from this table.
 */
export type SessionMethod = 'sso' | 'oidc' | 'password' | 'radius';

const METHODS: Record<SessionMethod, { label: string; tone: BadgeTone }> = {
  sso: { label: 'Microsoft Entra', tone: 'brand' },
  oidc: { label: 'Single sign-on', tone: 'brand' },
  radius: { label: 'RADIUS', tone: 'info' },
  password: { label: 'Local password', tone: 'neutral' },
};

export function sessionMethod(method: string): { label: string; tone: BadgeTone } {
  return METHODS[method as SessionMethod] ?? { label: method, tone: 'neutral' };
}
