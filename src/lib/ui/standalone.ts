/**
 * Is this page running as an installed web app (opened from a Home Screen
 * icon), rather than in a browser tab? Browser only.
 */
export function isStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  // navigator.standalone is Safari's own, older than the media query.
  return (
    window.matchMedia?.('(display-mode: standalone)').matches === true ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}
