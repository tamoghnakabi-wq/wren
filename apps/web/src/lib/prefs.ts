// What <html> carries from this browser's saved preferences: light or dark (class `dark`; System follows
// the OS), the theme (`data-look`, lib/looks.ts; none for Graphite) and collapsed panes (`data-sidebar`, `data-details`, see lib/client/layout.ts). In the desktop
// app on macOS also `data-titlebar="hidden"` and `data-glass="native"` from the bridge: the window has no title
// bar, and is glass itself (globals.css).
//
// PREFS_SCRIPT runs inline in <head>, before the first paint. ThemeWatcher applies the same again
// (applyStoredPrefs) once React has the page: when part of a page renders differently in the browser
// than on the server, React builds the page again and resets <html>'s attributes, which turned the
// app light (Settings after a full load, outside UTC). Keep the two in step (test/settings-hydration.test.ts).

import { LOOK_KEY, lookFrom, TINTED } from './looks';

export const PREFS_SCRIPT = `try{var w=window.wren||{},h=document.documentElement.dataset;if(w.titleBar==='hidden')h.titlebar='hidden';if(w.glass==='native')h.glass='native'}catch(e){}try{var r=document.documentElement,t=localStorage.getItem('wren-theme')||'system';var d=t==='dark'||(t==='system'&&matchMedia('(prefers-color-scheme: dark)').matches);r.classList.toggle('dark',d);var l=localStorage.getItem('${LOOK_KEY}');if(${JSON.stringify(TINTED)}.indexOf(l)>=0)r.dataset.look=l;if(localStorage.getItem('wren-sidebar')==='collapsed')r.dataset.sidebar='collapsed';if(localStorage.getItem('wren-details')==='hidden')r.dataset.details='hidden'}catch(e){}`;

export interface PrefsRoot {
  classList: { toggle(token: string, force?: boolean): boolean };
  dataset: Record<string, string | undefined>;
}

export function applyStoredPrefs(root: PrefsRoot, storage: Pick<Storage, 'getItem'>, prefersDark: boolean, desktop?: { titleBar?: string; glass?: string }) {
  if (desktop?.titleBar === 'hidden') root.dataset.titlebar = 'hidden';
  if (desktop?.glass === 'native') root.dataset.glass = 'native';
  const t = storage.getItem('wren-theme') || 'system';
  root.classList.toggle('dark', t === 'dark' || (t === 'system' && prefersDark));
  setLookOn(root, storage.getItem(LOOK_KEY));
  if (storage.getItem('wren-sidebar') === 'collapsed') root.dataset.sidebar = 'collapsed';
  if (storage.getItem('wren-details') === 'hidden') root.dataset.details = 'hidden';
}

/** Puts a saved theme on <html>, or takes the last one off for Graphite. */
export function setLookOn(root: Pick<PrefsRoot, 'dataset'>, saved: string | null) {
  const look = lookFrom(saved);
  if (look === 'graphite') delete root.dataset.look;
  else root.dataset.look = look;
}
