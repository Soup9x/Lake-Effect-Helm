/**
 * Asking the browser for access to a site, and doing what it was wanted for.
 *
 * THE POPUP MAY NOT LIVE TO HEAR THE ANSWER. The browser's question takes the
 * focus, and on Linux that closes the popup, so the callback of
 * chrome.permissions.request never runs there: the access was granted, the
 * address was not saved, and the person had to enter it a second time. So
 * what the access is for is written down before asking, and the service
 * worker finishes it when the browser reports the grant (background.ts). A
 * page that is still open finishes it too; doing it twice changes nothing.
 */
import { clearPairing, getServer, setServer, setSettings, type Settings } from './store';

export interface Wanted {
  origins: string[];
  /** The Helm address to use once its origin is granted. */
  server?: string;
  /** Settings to change once granted. */
  settings?: Partial<Settings>;
}

/** Call straight from a click, before anything awaits: the browser asks only then. */
export function requestAccess(wanted: Wanted, done: (granted: boolean) => void): void {
  void chrome.storage.session.set({ wanted });
  chrome.permissions.request({ origins: wanted.origins }, (granted) => {
    void (async () => {
      await chrome.storage.session.remove('wanted');
      if (granted) await apply(wanted);
      done(granted);
    })();
  });
}

/** In the service worker, on a grant: what was finished, or null if this grant was not asked for here. */
export async function finishWanted(added: chrome.permissions.Permissions): Promise<Wanted | null> {
  const { wanted } = (await chrome.storage.session.get('wanted')) as { wanted?: Wanted };
  if (!wanted?.origins.every((origin) => added.origins?.includes(origin))) return null;
  await chrome.storage.session.remove('wanted');
  await apply(wanted);
  return wanted;
}

async function apply({ server, settings }: Wanted): Promise<void> {
  if (server) {
    const previous = await getServer();
    if (previous && previous !== server) {
      await clearPairing();
      await chrome.permissions.remove({ origins: [`${previous}/*`] }).catch(() => false);
    }
    await setServer(server);
  }
  if (settings) await setSettings(settings);
}
