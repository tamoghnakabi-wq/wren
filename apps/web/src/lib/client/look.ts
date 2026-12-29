'use client';

import { useEffect, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { LOOK_KEY, lookFrom, type Look } from '../looks';
import { setLookOn } from '../prefs';

// Light or dark, and the theme: read, chosen (Settings and ⌘K) and shown everywhere at once. Both are kept in this
// browser; another tab of it follows.

export type Brightness = 'system' | 'light' | 'dark';

const THEME_KEY = 'wren-theme';
const EVENT = 'wren-theme';

const read = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const save = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable: it holds until the page is loaded again */
  }
};
const subscribe = (cb: () => void) => {
  window.addEventListener('storage', cb);
  window.addEventListener(EVENT, cb);
  return () => {
    window.removeEventListener('storage', cb);
    window.removeEventListener(EVENT, cb);
  };
};
const readBrightness = (): Brightness => {
  const t = read(THEME_KEY);
  return t === 'light' || t === 'dark' ? t : 'system';
};
const readLook = (): Look => lookFrom(read(LOOK_KEY));

export const useBrightness = () => useSyncExternalStore(subscribe, readBrightness, () => 'system' as const);
export const useLook = () => useSyncExternalStore(subscribe, readLook, () => 'graphite' as const);

/** One picture fades into the next, instead of every colour jumping. */
function fade(change: () => void) {
  if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return change();
  const t = document.startViewTransition(() => flushSync(change));
  // Another choice before it's over, or the window in the background: the colours are right either way.
  t.ready.catch(() => {});
}

export function chooseBrightness(t: Brightness) {
  save(THEME_KEY, t);
  fade(() => {
    document.documentElement.classList.toggle('dark', t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches));
    window.dispatchEvent(new Event(EVENT));
  });
  void window.wren?.setTheme?.(t);
}

export function chooseLook(look: Look) {
  save(LOOK_KEY, look);
  fade(() => {
    setLookOn(document.documentElement, look);
    window.dispatchEvent(new Event(EVENT));
  });
}

/** The phone's own bar over the app takes the page's colour, which the page's `theme-color` can't know by itself. */
export function useBarColour() {
  const look = useLook();
  const brightness = useBrightness();
  useEffect(() => {
    const metas = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];
    const own = metas.map((m) => m.content);
    const paint = () => {
      const c = getComputedStyle(document.body).backgroundColor;
      if (c && c !== 'transparent' && c !== 'rgba(0, 0, 0, 0)') for (const m of metas) m.content = c;
    };
    let frame = requestAnimationFrame(paint);
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(paint); // ThemeWatcher switches the colours first
    };
    mq.addEventListener('change', later);
    return () => {
      cancelAnimationFrame(frame);
      mq.removeEventListener('change', later);
      metas.forEach((m, i) => (m.content = own[i]!));
    };
  }, [look, brightness]);
}
