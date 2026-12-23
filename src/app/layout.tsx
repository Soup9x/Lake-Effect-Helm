import type { Metadata, Viewport } from 'next';
import './globals.css';
import type { ReactNode } from 'react';
import { THEME_SCRIPT } from '@/lib/ui/theme';
import { cspNonce } from '@/lib/ui/csp-nonce';
import { CspClient } from '@/components/csp-client';

export const metadata: Metadata = {
  title: 'Helm',
  description: 'MSP documentation and credential platform',
  // A credential vault has no business in a search index or a link preview.
  robots: { index: false, follow: false, nocache: true },
  /*
   * The iPhone half of app/manifest.ts. 'black' keeps the page BELOW the
   * status bar. The edge-to-edge alternative ('black-translucent' with
   * viewportFit 'cover') leaves dead strips and wrong safe-area insets in
   * Home Screen apps on iOS 26 and 27 (WebKit bugs 301994 and 313800).
   */
  appleWebApp: { capable: true, title: 'Helm', statusBarStyle: 'black' },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  // --color-nav-top: the browser's own bar runs into Helm's.
  themeColor: '#121212',
};

/**
 * Every page is authenticated, tenant-scoped data, so nothing here may be
 * statically rendered or cached. `force-dynamic` at the root makes that the
 * default rather than something each page has to remember.
 */
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

export default async function RootLayout({ children }: { children: ReactNode }) {
  const nonce = await cspNonce();
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/*
          Runs before first paint so a person who chose dark never sees a white
          flash. suppressHydrationWarning above is required and narrow: this
          script is the only thing that mutates the html element before React
          arrives, and React would otherwise object to the attribute it added.
        */}
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: a constant from lib/ui/theme.ts with no interpolated input */}
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body className="min-h-screen antialiased">
        <CspClient />
        {children}
      </body>
    </html>
  );
}
