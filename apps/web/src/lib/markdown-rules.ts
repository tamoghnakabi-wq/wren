// What agent-written markdown may point at. Agent output is untrusted (a page an agent read can put
// words in its mouth), so links are limited to ordinary web, mail and in-app addresses, and an image
// loads only if it is one of the account's own files.

const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SAFE_SEGMENT = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const FILE = /^\/api\/files\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const FILE_HREF = /^\/api\/files\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}(\?download)?$/i;
const BASE = 'http://wren.invalid';

/** Whether `id` is a plain UUID safe to interpolate into `/api/files/<id>` or `/api/pages/<id>`. */
export function isUuid(id: unknown): id is string {
  return typeof id === 'string' && UUID_RE.test(id);
}

/** Whether `id` is a single path segment (no slashes, dots, query or hash) safe for `/app/s/<id>`. */
export function isSafeSegment(id: unknown): id is string {
  return typeof id === 'string' && SAFE_SEGMENT.test(id);
}

/** A link's address as given, or nothing for anything but http(s), mailto and safe in-app addresses. */
export function safeHref(href: string | undefined | null): string | undefined {
  if (!href) return undefined;
  if (/^(https?:\/\/|mailto:)/i.test(href)) return href;
  // Relative links: reject protocol-relative (//evil.com), backslashes, /api/* (except stored file downloads),
  // /auth/*, device-pairing (/app/link), and prompt-prefill links (/app?prompt=...).
  if (!href.startsWith('/') || href.startsWith('//') || href.includes('\\')) return undefined;
  let u: URL;
  try {
    u = new URL(href, BASE);
  } catch {
    return undefined;
  }
  if (u.origin !== BASE) return undefined;
  const pathAndQuery = u.pathname + u.search;
  if (FILE_HREF.test(pathAndQuery)) return pathAndQuery + u.hash;
  if (
    (u.pathname === '/app' || u.pathname.startsWith('/app/')) &&
    u.pathname !== '/app/link' &&
    !u.pathname.startsWith('/app/link/') &&
    ![...u.searchParams.keys()].some((k) => k.toLowerCase() === 'prompt')
  ) {
    return pathAndQuery + u.hash;
  }
  return undefined;
}

/**
 * Whether an image address is exactly a stored file (`/api/files/<id>`). A browser loads an image as
 * soon as it is drawn, so "starts with /api/files/" wasn't enough: `/api/files/../models?source=…`
 * (or any other address on this site) would be requested with the user's sign-in just by showing the
 * agent's answer.
 */
export function isFileImage(src: unknown): src is string {
  return typeof src === 'string' && FILE.test(src);
}
