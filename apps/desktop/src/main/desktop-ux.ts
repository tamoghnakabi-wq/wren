import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface WindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized?: boolean;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type ThemeChoice = 'system' | 'light' | 'dark';

const DEFAULT_BOUNDS: WindowBounds = { width: 1280, height: 840 };
const MIN_W = 380;
const MIN_H = 560;

/**
 * Clamp saved window bounds so the title bar and at least 120×120 px remain visible
 * on a connected display (e.g. after unplugging an external monitor).
 */
export function clampWindowBounds(saved: Partial<WindowBounds> | null | undefined, displays: Rect[]): WindowBounds {
  const width = typeof saved?.width === 'number' && Number.isFinite(saved.width) ? Math.max(MIN_W, Math.round(saved.width)) : DEFAULT_BOUNDS.width;
  const height = typeof saved?.height === 'number' && Number.isFinite(saved.height) ? Math.max(MIN_H, Math.round(saved.height)) : DEFAULT_BOUNDS.height;
  const maximized = saved?.maximized === true;
  if (typeof saved?.x !== 'number' || typeof saved?.y !== 'number' || !Number.isFinite(saved.x) || !Number.isFinite(saved.y) || !displays.length) {
    return { width, height, ...(maximized ? { maximized } : {}) };
  }
  const x = Math.round(saved.x);
  const y = Math.round(saved.y);
  const visible = displays.some((d) => {
    const overlapX = Math.min(x + width, d.x + d.width) - Math.max(x, d.x);
    const overlapY = Math.min(y + height, d.y + d.height) - Math.max(y, d.y);
    return overlapX >= 120 && overlapY >= 120 && y >= d.y - 20;
  });
  if (visible) return { x, y, width, height, ...(maximized ? { maximized } : {}) };
  const primary = displays[0]!;
  return {
    width: Math.min(width, primary.width),
    height: Math.min(height, primary.height),
    ...(maximized ? { maximized } : {}),
  };
}

export function loadWindowState(dir: string): { bounds?: Partial<WindowBounds>; theme?: ThemeChoice } {
  try {
    const file = join(dir, 'window-state.json');
    if (!existsSync(file)) return {};
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { bounds?: Partial<WindowBounds>; theme?: unknown };
    const theme = parsed.theme === 'light' || parsed.theme === 'dark' || parsed.theme === 'system' ? parsed.theme : undefined;
    return { bounds: parsed.bounds && typeof parsed.bounds === 'object' ? parsed.bounds : undefined, theme };
  } catch {
    return {};
  }
}

export function saveWindowState(dir: string, patch: { bounds?: WindowBounds; theme?: ThemeChoice }) {
  try {
    const cur = loadWindowState(dir);
    const next = { ...cur, ...patch };
    writeFileSync(join(dir, 'window-state.json'), JSON.stringify(next, null, 2), { mode: 0o600 });
  } catch {
    /* best effort */
  }
}

/**
 * The window's own colour. On macOS it has none: the window is glass (`vibrancy`), and the page lets it show behind
 * the sidebar (0.1.69+; pages with a background of their own, an older web version included, look as they did).
 * Elsewhere it matches Wren's CSS `--bg`, so opening the window never flashes the opposite theme.
 */
export function windowBackground(theme: ThemeChoice | undefined, osDark: boolean, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return '#00000000';
  const dark = theme === 'dark' || (theme !== 'light' && osDark);
  return dark ? '#000000' : '#f4f4f3';
}

/**
 * Whether a path is one of the app's own pages once the browser has read it: `%2e%2e` climbs out of /app just as
 * `..` does, and /apple isn't under /app.
 */
function inApp(path: string): boolean {
  if (!path.startsWith('/')) return false;
  try {
    const u = new URL(path, 'https://wren.invalid');
    return u.origin === 'https://wren.invalid' && (u.pathname === '/app' || u.pathname.startsWith('/app/'));
  } catch {
    return false;
  }
}

/**
 * Parse a `wren://...` deep link into a safe in-app path under `/app`, or null if invalid.
 * Examples:
 * - `wren://app/s/<id>` -> `/app/s/<id>`
 * - `wren://s/<id>` -> `/app/s/<id>`
 * - `wren://settings` -> `/app/settings`
 * - `wren://new` -> `/app?compose=1`
 * - `wren://whats-new` -> `/app?whats-new=1`
 */
export function parseDeepLink(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^wren:\/\//i.test(trimmed)) return null;
  // Reject traversal, credentials, backslashes, or control characters before URL normalization.
  if (trimmed.includes('..') || /[\p{C}\\]/u.test(trimmed)) return null;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (u.protocol !== 'wren:' || u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase();
  if (!host || !/^[a-z0-9-]+$/.test(host)) return null;
  const rest = u.pathname.replace(/^\/+/, '');
  if (host === 'new' && !rest) return `/app?compose=1${u.search ? `&${u.search.slice(1)}` : ''}`;
  if (host === 'whats-new' && !rest) return '/app?whats-new=1';
  const joined = host === 'app' ? `/app${rest ? `/${rest}` : ''}` : `/app/${host}${rest ? `/${rest}` : ''}`;
  if (joined.includes('..') || /[\p{C}\\@]/u.test(joined)) return null;
  const path = `${joined}${u.search}${u.hash}`;
  return inApp(path) ? path : null;
}

/** Validate a renderer-requested internal app path (for native notification click navigation). */
export function safeAppPath(raw: unknown): string {
  if (typeof raw !== 'string') return '/app';
  const s = raw.trim();
  if (s.includes('..') || /[\p{C}\\]/u.test(s) || !inApp(s)) return '/app';
  return s;
}
