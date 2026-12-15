import type { NextConfig } from 'next';

/**
 * Every path except the logo and avatar images, and the static files in
 * public/ (the self-hosted pdf.js viewer, about 5 MB, and the logo mark),
 * which then get Next's own revalidating headers instead of being fetched
 * again in full each time. Exported so a unit test can
 * pin which paths it covers (tests/unit/next-config-cache.test.ts).
 */
export const NO_STORE_SOURCE =
  '/:path((?!api/organizations/[^/]+/logo$|api/users/[^/]+/avatar$|pdfjs/|helm-mark\\.svg$).*)';

const config: NextConfig = {
  // The whole product is authenticated, tenant-scoped data. Nothing here should
  // ever be prerendered at build time or cached at the edge.
  reactStrictMode: true,

  // postgres.js and node:crypto must stay on the server. Marking them external
  // keeps the bundler from attempting a browser shim, which would fail loudly
  // at build — better than succeeding and shipping a broken polyfill.
  serverExternalPackages: ['postgres'],

  // Emit .next/standalone so the container image carries a traced server and
  // its runtime dependencies instead of the whole node_modules tree. On a
  // product that holds decrypted client credentials, the build toolchain,
  // test runner and type definitions have no business being in the image that
  // runs in production.
  output: 'standalone',

  // No `X-Powered-By: Next.js`. It tells a scanner on the internet which
  // framework's advisories to try, and tells a technician nothing.
  poweredByHeader: false,

  async headers() {
    return [
      {
        // A credential vault must never be framed: clickjacking a reveal
        // button is a realistic attack on this product specifically. The one
        // exception is /embed/, the read-only Homarr status page (1240), which
        // has no buttons, reads no secrets, and sets its own
        // Content-Security-Policy frame-ancestors naming the Homarr addresses
        // its link allows.
        source: '/:path((?!embed/).*)',
        headers: [{ key: 'X-Frame-Options', value: 'DENY' }],
      },
      {
        // Revealed secrets must not reach a browser or proxy cache.
        //
        // EXCEPT THE TWO IMAGE ROUTES, which set their own Cache-Control. A
        // header set here REPLACES the one a route handler returns, so with
        // this rule on every path a client logo was no-store: re-downloaded in
        // full (up to 512 KB) on every page, for every row of the clients
        // list, and drawn top-down as it arrived. The logo route answers
        // private + ETag (immutable when the URL names the logo's version,
        // see src/lib/ui/logo.ts); the avatar route private + must-revalidate.
        // Both are RLS-scoped bytes behind a session, never a secret.
        source: NO_STORE_SOURCE,
        headers: [{ key: 'Cache-Control', value: 'no-store, max-age=0' }],
      },
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=(), payment=()',
          },
        ],
      },
    ];
  },
};

export default config;
