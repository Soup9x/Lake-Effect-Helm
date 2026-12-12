/**
 * Every Tiptap package on one version.
 *
 * StarterKit pulls in @tiptap/core and twenty extensions by caret range, so
 * pinning only the packages package.json names once left the editor on two
 * versions at once (core and the extensions on 3.32.0, react/pm/starter-kit on
 * 3.6.5). Read from the lockfile, which is what an install actually uses.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('../../', import.meta.url);

describe('Tiptap packages', () => {
  it('all resolve to the one version package.json names', () => {
    const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    const named = Object.entries(pkg.dependencies).filter(([name]) => name.startsWith('@tiptap/'));
    expect(named.length).toBeGreaterThan(0);
    const versions = new Set(named.map(([, version]) => version));
    expect(versions.size, `package.json names ${[...versions].join(', ')}`).toBe(1);
    const [version] = versions;
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);

    const lock = readFileSync(new URL('pnpm-lock.yaml', root), 'utf8');
    const resolved = new Map<string, Set<string>>();
    for (const match of lock.matchAll(/^ {2}'?(@tiptap\/[a-z0-9-]+)@(\d+\.\d+\.\d+[^'(:\s]*)/gm)) {
      const versionsOf = resolved.get(match[1]!) ?? new Set<string>();
      versionsOf.add(match[2]!);
      resolved.set(match[1]!, versionsOf);
    }
    expect(resolved.size).toBeGreaterThan(5);
    const off = [...resolved].filter(([, v]) => v.size !== 1 || !v.has(version!));
    expect(off.map(([name, v]) => `${name}@${[...v].join('/')}`)).toEqual([]);
  });
});
