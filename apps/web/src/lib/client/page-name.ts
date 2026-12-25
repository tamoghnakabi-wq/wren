import { useEffect, useSyncExternalStore } from 'react';

// The browser tab (and the desktop window) is titled by the shell, which only knows the tasks still going. A page
// that has loaded what it shows, a finished task or an agent's page, says its name here.
let current = { path: '', name: '' };
const listeners = new Set<() => void>();

export function setPageName(path: string, name: string): void {
  if (current.path === path && current.name === name) return;
  current = { path, name };
  listeners.forEach((l) => l());
}

/** The name for the page at `path`, '' while it hasn't said one: never the previous page's. */
export function pageName(path: string): string {
  return current.path === path ? current.name : '';
}

export function useSetPageName(path: string, name: string | undefined): void {
  useEffect(() => {
    if (name) setPageName(path, name);
  }, [path, name]);
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export function usePageName(path: string): string {
  return useSyncExternalStore(subscribe, () => pageName(path), () => '');
}
