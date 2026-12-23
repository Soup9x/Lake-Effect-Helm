import { existsSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import manifest from '../../src/app/manifest';
import { confirmWithSso } from '../../src/lib/ui/sso-reauth';

describe('the web app manifest', () => {
  it('opens Field view full screen, with the whole site in scope', () => {
    expect(manifest()).toMatchObject({ start_url: '/m', scope: '/', display: 'standalone' });
  });

  it('names icons that exist at the size it claims', () => {
    for (const icon of manifest().icons ?? []) {
      const file = `public${icon.src}`;
      expect(existsSync(file), file).toBe(true);
      const png = readFileSync(file);
      expect(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, file).toBe(icon.sizes);
    }
  });

  it('uses the colour of the bar at the top of every page', () => {
    const css = readFileSync('src/app/globals.css', 'utf8');
    expect(manifest().theme_color).toBe(/--color-nav-top:\s*(#\w+)/.exec(css)?.[1]);
    expect(readFileSync('src/app/layout.tsx', 'utf8')).toContain(`themeColor: '${manifest().theme_color}'`);
  });
});

/** The confirmation window, in a browser tab and in the installed app. */
describe('confirmWithSso', () => {
  let done = false;

  function browser(installed: boolean, opened: { closed: boolean } | null) {
    vi.stubGlobal('window', {
      open: () => opened,
      matchMedia: () => ({ matches: installed }),
      addEventListener: () => {},
      removeEventListener: () => {},
      location: { origin: 'https://helm.test' },
    });
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('BroadcastChannel', undefined);
    vi.stubGlobal('fetch', async () => Response.json({ done }));
  }

  beforeEach(() => {
    done = false;
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('in a tab, no window means the browser blocked it', async () => {
    browser(false, null);
    expect(await confirmWithSso()).toEqual({ kind: 'blocked' });
  });

  it('in a tab, a closed window is a dismissal', async () => {
    browser(false, { closed: true });
    const outcome = confirmWithSso();
    await vi.advanceTimersByTimeAsync(6000);
    expect(await outcome).toEqual({ kind: 'cancelled' });
  });

  it.each([['no window', null], ['a window that says it is closed', { closed: true }]])(
    'installed, %s still waits for the sign-in to land',
    async (_label, opened) => {
      browser(true, opened);
      const settled = vi.fn();
      const outcome = confirmWithSso().then((o) => { settled(); return o; });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(settled).not.toHaveBeenCalled();
      done = true;
      await vi.advanceTimersByTimeAsync(2000);
      expect(await outcome).toMatchObject({ kind: 'ok' });
    },
  );

  it('installed, Cancel stops waiting', async () => {
    browser(true, null);
    const controller = new AbortController();
    const outcome = confirmWithSso(controller.signal);
    controller.abort();
    expect(await outcome).toEqual({ kind: 'cancelled' });
  });
});
