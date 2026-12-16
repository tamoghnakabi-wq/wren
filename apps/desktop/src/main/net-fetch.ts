import * as electron from 'electron';

function electronNetFetch(): typeof fetch | null {
  try {
    const net = (electron as unknown as { net?: { fetch?: typeof fetch } }).net;
    return typeof net?.fetch === 'function' ? net.fetch.bind(net) : null;
  } catch {
    return null;
  }
}

/**
 * Use Chromium's network stack (`electron.net.fetch`) inside the desktop app so
 * corporate proxies, PAC scripts, and OS root certificates work out of the box.
 * Falls back to Node's global `fetch` in unit tests where `electron` is mocked.
 */
export const netFetch: typeof fetch = (input, init) => {
  const fn = electronNetFetch();
  if (fn) return fn(input, init);
  return fetch(input, init);
};
