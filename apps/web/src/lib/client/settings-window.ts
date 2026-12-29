'use client';

import { useSyncExternalStore } from 'react';
import { notifySettingsLocation } from './settings-sections';
import { roomForWindows } from './windows';

// Settings over the page you're on (components/app/settings-window.tsx): the part of it that's open, as its address says
// it (`?tab=models#usage-limits`, '' for the first), or null while it's closed. Kept for this tab, so a reload finds it.

const KEY = 'wren-settings';
const AT = /^(\?tab=[a-z]+)?(#[a-z-]+)?$/;
let at: string | null | undefined;
const listeners = new Set<() => void>();

/** What an address says after /app/settings; '' when that's nothing Settings has. */
export function settingsPart(href: string): string {
  const { search, hash } = new URL(href, 'http://wren');
  return AT.test(search + hash) ? search + hash : '';
}

function read(): string | null {
  if (at === undefined)
    try {
      const kept = sessionStorage.getItem(KEY);
      at = kept !== null && AT.test(kept) ? kept : null;
    } catch {
      at = null;
    }
  return at;
}

function set(next: string | null) {
  if (read() === next) return;
  at = next;
  try {
    if (next === null) sessionStorage.removeItem(KEY);
    else sessionStorage.setItem(KEY, next);
  } catch {
    /* as it is until the page is loaded again */
  }
  for (const l of listeners) l();
}

/** Where the keyboard was when it was opened (noted before the app under it is out of reach): it goes back there. */
let cameFrom: Element | null = null;
export function backToOpener() {
  // Still in the window that is fading, or nowhere: anything else was opened from it and keeps the keyboard.
  const now = document.activeElement;
  if (now && now !== document.body && !now.closest('.settings-window')) return;
  if (cameFrom instanceof HTMLElement && cameFrom.isConnected) cameFrom.focus({ preventScroll: true });
}

/** False on a phone, where Settings is a page. A plain link to it leaves the part that's open as it is. */
export function openSettings(href = '/app/settings'): boolean {
  if (!roomForWindows()) return false;
  if (read() === null) cameFrom = document.activeElement;
  set(settingsPart(href) || (read() ?? ''));
  notifySettingsLocation();
  return true;
}
export const showSettingsPart = (part: string) => set(part);
export const closeSettings = () => set(null);

/** Consume the floating window once on a narrow screen, including a tab restored at a different width. */
export function takeSettingsPage(): string | null {
  const part = read();
  if (part === null || roomForWindows()) return null;
  closeSettings();
  // An explicit Settings URL takes precedence over a window saved in this tab.
  return window.location.pathname === '/app/settings' ? null : `/app/settings${part}`;
}

export function useSettingsAt(): string | null {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    read,
    () => null,
  );
}
