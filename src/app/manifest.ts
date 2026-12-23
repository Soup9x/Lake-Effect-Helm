import type { MetadataRoute } from 'next';

/**
 * What makes "Add to Home Screen" an app instead of a bookmark: it opens full
 * screen, without the browser's address bar.
 *
 * Fetched without a cookie, so it says nothing about the deployment.
 *
 * start_url is Field view, because the phone is what this is for. A signed-out
 * phone is offered sign-in there, and where Field view is switched off /m
 * sends the session on to the dashboard. scope is the whole site, said
 * outright: the default would be the folder start_url is in, and opening the
 * full site from Field view must not leave the app.
 *
 * The colours are --color-nav-top (globals.css), the bar at the top of every
 * page, so the phone's status bar runs into it.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: 'Helm',
    short_name: 'Helm',
    description: 'MSP documentation and credential platform',
    start_url: '/m',
    scope: '/',
    display: 'standalone',
    background_color: '#121212',
    theme_color: '#121212',
    // iPhones use app/apple-icon.png instead. The maskable one is orange to
    // its edges, because Android cuts it to whatever shape the phone uses.
    icons: [
      { src: '/helm-icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/helm-icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/helm-icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
