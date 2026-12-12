'use client';

/**
 * The last boundary: an error in the root layout, or in a layout that a
 * segment's own error.tsx cannot cover, because error.tsx does not wrap the
 * layout of its own segment. src/app/(app)/layout.tsx reads the shell (the
 * person, their tenants, notifications) before any page renders, so a
 * database blip there used to show Next's bare default page.
 *
 * Next renders this INSTEAD of the root layout, so it brings its own <html>
 * and <body> and gets none of globals.css: the styles are inline, and follow
 * the system's light or dark setting. The CSP allows inline styles
 * (src/lib/ui/csp.ts).
 *
 * `retry` asks the server for the page again, which is what a passing
 * database or network problem needs.
 */
import { useEffect } from 'react';

export default function GlobalError({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  const digest = error instanceof Error ? (error as Error & { digest?: string }).digest : undefined;

  useEffect(() => {
    // As in (app)/error.tsx: the digest is the one string that finds the real
    // error in the server log.
    console.error('[helm] layout render failed', digest ?? '(no digest)', error);
  }, [error, digest]);

  return (
    <html lang="en">
      <body style={{ margin: 0 }}>
        <title>Helm could not load this page</title>
        <style>{`
          :root { color-scheme: light dark; }
          .helm-error { font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; min-height: 100vh;
            display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px;
            padding: 24px; text-align: center; background: #fafafa; color: #16181d; }
          .helm-error p { margin: 0; max-width: 28rem; font-size: 14px; line-height: 1.5; color: #4b5563; }
          .helm-error h1 { margin: 0; font-size: 16px; font-weight: 600; }
          .helm-error code { font-size: 12px; color: #6b7280; }
          .helm-error .actions { display: flex; gap: 8px; margin-top: 8px; }
          .helm-error button, .helm-error a { font: inherit; font-size: 14px; border-radius: 6px; padding: 8px 14px;
            cursor: pointer; text-decoration: none; }
          .helm-error button { border: 0; background: #f26b1d; color: #16181d; font-weight: 600; }
          .helm-error a { border: 1px solid #d1d5db; color: inherit; background: transparent; }
          @media (prefers-color-scheme: dark) {
            .helm-error { background: #16181d; color: #f3f4f6; }
            .helm-error p { color: #9ca3af; }
            .helm-error code { color: #9ca3af; }
            .helm-error a { border-color: #374151; }
          }
        `}</style>
        <main className="helm-error">
          <h1>Helm could not load this page.</h1>
          <p>
            This is usually brief, such as the server restarting or the database being busy. Try again in a moment.
            If it keeps happening, quote the reference below: it identifies the error in the server log.
          </p>
          {digest && <code>reference {digest}</code>}
          <div className="actions">
            <button type="button" onClick={() => retry()}>Try again</button>
            {/* A full page load on purpose: the app's own navigation is what failed. */}
            <a href="/dashboard">Go to the dashboard</a>
          </div>
        </main>
      </body>
    </html>
  );
}
