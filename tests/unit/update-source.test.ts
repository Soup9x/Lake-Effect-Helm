import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkRepoOnGitHub, isRepoName, parseRepo } from '../../src/lib/updates/source';
import { extensionDownloadUrl } from '../../src/lib/extension/download';

/**
 * Where updates come from (1430): what a person may type, and what GitHub must
 * say before Helm will switch.
 */

describe('parseRepo', () => {
  it('takes owner/name and the github.com forms a person pastes', () => {
    for (const input of [
      'Soup9x/Helm',
      ' Soup9x/Helm/ ',
      'Soup9x/Helm.git',
      'https://github.com/Soup9x/Helm',
      'https://github.com/Soup9x/Helm.git',
      'https://www.github.com/Soup9x/Helm/tree/main',
      'github.com/Soup9x/Helm',
      'git@github.com:Soup9x/Helm.git',
    ]) {
      expect(parseRepo(input), input).toBe('Soup9x/Helm');
    }
  });

  it('refuses anything that is not a repository on github.com', () => {
    for (const input of [
      '',
      'Soup9x',
      'Soup9x/Helm/extra',
      'https://gitlab.com/Soup9x/Helm',
      'https://github.com.evil.test/Soup9x/Helm',
      'https://user@github.com/Soup9x/Helm',
      'https://github.com:8443/Soup9x/Helm',
      'ssh://github.com/Soup9x/Helm',
      'file:///etc/passwd',
      '-uSoup9x/Helm',
      'Soup9x/--upload-pack=x',
      'Soup9x/..',
      'Soup9x/Helm;rm -rf /',
      'Soup9x/Helm name',
      'a'.repeat(40) + '/Helm',
    ]) {
      expect(parseRepo(input), input).toBeNull();
    }
  });

  it('agrees with the database check on what a name is', () => {
    expect(isRepoName('Soup9x/Lake-Effect-Helm')).toBe(true);
    expect(isRepoName('-x/y')).toBe(false);
    expect(isRepoName('x/y.git')).toBe(false);
    expect(isRepoName('x/.')).toBe(false);
  });
});

describe('extension links', () => {
  it('follow the repository', () => {
    expect(extensionDownloadUrl('Havron/Helm')).toBe('https://github.com/Havron/Helm/releases/latest/download/helm-extension.zip');
  });
});

describe('checkRepoOnGitHub', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** GitHub: each name answers with its repository id; old names redirect. */
  function github(repos: Record<string, { id: number; fullName: string }>, branches: string[] = ['main']) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const path = url.replace('https://api.github.com/repos/', '');
      const branch = /^(.+?\/.+?)\/branches\/(.+)$/.exec(path);
      if (branch) return branches.includes(branch[2]!) ? Response.json({ name: branch[2] }) : new Response('', { status: 404 });
      const repo = repos[path];
      return repo ? Response.json({ id: repo.id, full_name: repo.fullName }) : new Response('', { status: 404 });
    }));
  }
  const opts = { current: 'Soup9x/Lake-Effect-Helm', branch: 'main', token: null };

  it('follows a rename, saving the name GitHub gives', async () => {
    github({
      'Soup9x/Lake-Effect-Helm': { id: 7, fullName: 'Havron/Helm' },
      'Havron/Helm': { id: 7, fullName: 'Havron/Helm' },
    });
    await expect(checkRepoOnGitHub('Havron/Helm', opts)).resolves.toEqual({ ok: true, repo: 'Havron/Helm', renamedFrom: null });
    await expect(checkRepoOnGitHub('Soup9x/Lake-Effect-Helm', opts))
      .resolves.toEqual({ ok: true, repo: 'Havron/Helm', renamedFrom: 'Soup9x/Lake-Effect-Helm' });
  });

  it('refuses a fork or any other repository', async () => {
    github({
      'Soup9x/Lake-Effect-Helm': { id: 7, fullName: 'Soup9x/Lake-Effect-Helm' },
      'Mallory/Lake-Effect-Helm': { id: 99, fullName: 'Mallory/Lake-Effect-Helm' },
    });
    const result = await checkRepoOnGitHub('Mallory/Lake-Effect-Helm', opts);
    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/different GitHub repository/) });
  });

  it('refuses a missing repository or branch', async () => {
    github({ 'Soup9x/Lake-Effect-Helm': { id: 7, fullName: 'Soup9x/Lake-Effect-Helm' } });
    expect(await checkRepoOnGitHub('X/Y', opts)).toMatchObject({ ok: false, message: expect.stringMatching(/no public repository/) });

    github({
      'Soup9x/Lake-Effect-Helm': { id: 7, fullName: 'Havron/Helm' },
      'Havron/Helm': { id: 7, fullName: 'Havron/Helm' },
    }, []);
    expect(await checkRepoOnGitHub('Havron/Helm', opts)).toMatchObject({ ok: false, message: expect.stringMatching(/no main branch/) });
  });
});
