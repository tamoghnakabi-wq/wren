// Where to send someone after signing in, from a `next` parameter. Shared by the proxy, the auth
// callback, the sign-in form and the two-step sign-in page: only paths inside the app (or back to
// choosing a new password), always on this site, and with their query kept (a pairing link is
// /app/link?code=…).

const BASE = 'http://wren.invalid';

export function safeNext(next: string | null | undefined, fallback = '/app'): string {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return fallback;
  let u: URL;
  try {
    u = new URL(next, BASE);
  } catch {
    return fallback;
  }
  if (u.origin !== BASE) return fallback;
  const ok = u.pathname === '/app' || u.pathname.startsWith('/app/') || u.pathname === '/auth/update-password';
  return ok ? u.pathname + u.search : fallback;
}

/** An absolute URL on `origin` for a path from safeNext() (pathname and query kept apart). */
export function urlFor(origin: string, path: string): URL {
  return new URL(path, origin);
}

/** Where someone using Wren without an account adds one. */
export const GUEST_SIGNUP = '/app/settings?tab=security';

export const AUTH_ERROR_DIFFERENT_BROWSER = 'That link was opened in a different browser from the one you asked from. Open it there, or ask for a new one.';
export const AUTH_ERROR_EXPIRED = 'That link has expired. Sign in, or request a new one.';
export const AUTH_ERROR_GENERIC = 'Could not finish signing in. Sign in, or request a new link.';

const KNOWN_AUTH_ERRORS = new Set([AUTH_ERROR_DIFFERENT_BROWSER, AUTH_ERROR_EXPIRED, AUTH_ERROR_GENERIC]);

/** Only show fixed, known callback errors from `?error=` so crafted links cannot spoof warning text. */
export function safeAuthError(value: string | null | undefined): string | null {
  return value && KNOWN_AUTH_ERRORS.has(value) ? value : null;
}
