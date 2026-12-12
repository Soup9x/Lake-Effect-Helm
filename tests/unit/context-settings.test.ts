/**
 * The app reads the session context through the helm.* accessors, never
 * through the settings that carried it before 1570.
 *
 * Until 1570, set_session_context wrote the context into custom settings
 * (helm.tenant_id, helm.permissions and so on) and anything could read them
 * back with current_setting(). 1570 seals the context in a table instead and
 * stops writing those settings, so a query that still reads one gets NULL —
 * no error, just an empty answer. The Exports page did exactly that with
 * helm.permissions, and every user lost the "include passwords" option.
 *
 * The migration's own check covers functions, views and policies. This
 * covers the SQL that lives in TypeScript. helm.purging and
 * helm.cascading_internal are still settings on purpose (1570 says why).
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx|mts)$/.test(entry)) out.push(full);
  }
  return out;
}

const CONTEXT_SETTING =
  /(current_setting|set_config)\s*\(\s*'helm\.(tenant_id|actor_id|actor_type|actor_label|role_key|role_rank|org_scope|permissions|step_up_verified|request_id|ip|user_agent|api_token_id)'/;

describe('session context settings', () => {
  it('no app or worker code reads or writes the old context settings', () => {
    const offenders = ['src', 'scripts']
      .flatMap((dir) => sourceFiles(join(ROOT, dir)))
      .filter((file) => CONTEXT_SETTING.test(readFileSync(file, 'utf8')))
      .map((file) => relative(ROOT, file));
    expect(offenders).toEqual([]);
  });

  it('the pattern catches the read the Exports page used to make', () => {
    expect(CONTEXT_SETTING.test("SELECT string_to_array(current_setting('helm.permissions', true), ',')")).toBe(
      true,
    );
    expect(CONTEXT_SETTING.test("SELECT current_setting('helm.purging', true)")).toBe(false);
  });
});
