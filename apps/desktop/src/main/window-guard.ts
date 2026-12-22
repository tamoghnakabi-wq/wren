import type { WebContents } from 'electron';

// Wren's window shows Wren only: its own origin. Anything else opens in the user's browser, whether the
// page follows a link, opens a new window, or a Wren address redirects elsewhere on the way. A foreign
// page in Wren's window would have no address bar to give it away (it would never get window.wren,
// which is checked by origin, but it could look like Wren and ask for a password).

/** Whether `url` is on `origin` (anything that isn't a URL is not). */
export function onOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

export interface GuardOptions {
  origin: string;
  openExternal: (url: string) => void;
  /** Wren's own page couldn't load: show the offline page. */
  offline: (description: string, url: string) => void;
}

function isExternalHttp(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function guardWindow(wc: WebContents, o: GuardOptions) {
  const elsewhere = (e: { preventDefault(): void }, url: string) => {
    if (onOrigin(url, o.origin)) return;
    e.preventDefault();
    if (isExternalHttp(url)) o.openExternal(url);
  };
  wc.on('will-navigate', (e, url) => elsewhere(e, url));
  // A navigation that starts on Wren's origin and is redirected (a 30x) never fires will-navigate again.
  wc.on('will-redirect', (e, url) => elsewhere(e, url));
  wc.setWindowOpenHandler(({ url }) => {
    if (isExternalHttp(url)) o.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
    // -3: a navigation that was called off (e.g. by the guard above). Something inside the page that
    // failed (a frame) isn't the window's page failing.
    if (code === -3 || !isMainFrame) return;
    o.offline(description, url);
  });
}

const loads = new WeakMap<WebContents, number>();

/**
 * Load one of Wren's pages, again if it gets lost. `did-fail-load` (above) covers a page that couldn't be
 * reached. But Chromium's network process ends itself when the app doesn't answer it for 15 seconds at start
 * (macOS's Keychain question holds up the whole app until it's answered), and a page on its way through it
 * is lost without that event: only `loadURL` says so. The window stayed empty: black (0.1.65, after an update).
 */
export async function loadPage(wc: WebContents, url: string, offline: GuardOptions['offline'], waits = [0, 1000, 3000]) {
  const load = (loads.get(wc) ?? 0) + 1;
  loads.set(wc, load);
  for (let i = 0; ; i++) {
    let reported = false;
    const onFail = (_e: unknown, _code: number, _description: string, _url: string, isMainFrame: boolean) => void (reported ||= isMainFrame);
    wc.on('did-fail-load', onFail);
    let error: { code?: string; errno?: number; message?: string };
    try {
      return await wc.loadURL(url);
    } catch (e) {
      error = e as typeof error;
    } finally {
      if (!wc.isDestroyed()) wc.off('did-fail-load', onFail);
    }
    // Reported: the window shows the offline page already. -3: called off, for another page.
    const over = () => wc.isDestroyed() || loads.get(wc) !== load;
    if (reported || error.errno === -3 || over()) return;
    if (i >= waits.length) return offline(error.code ?? error.message ?? 'ERR_FAILED', url);
    await new Promise((r) => setTimeout(r, waits[i]));
    if (over()) return;
  }
}
