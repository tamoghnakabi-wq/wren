'use client';

import { useSyncExternalStore } from 'react';

// Chats opened over the page: floating windows (moved, resized, put away as the agent's face at the edge) and one
// kept at the side of the page. Everything about where they are lives here, outside React, so moving one doesn't
// draw the page again, and the pure parts are tested (test/windows.test.ts). Kept for this tab only: two tabs
// don't fight over one arrangement.

/** The window for writing a new task, before it has a session of its own. */
export const NEW_CHAT = 'new';
export type WindowMode = 'float' | 'side' | 'away';
export interface ChatWindow {
  /** The session, or NEW_CHAT. */
  id: string;
  mode: WindowMode;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Stacking order: the highest is in front. */
  z: number;
}
export interface WindowsState {
  list: ChatWindow[];
  /** Width of the chat at the side. */
  side: number;
}
export interface Room {
  w: number;
  h: number;
  /** Kept free at the top (the desktop app's window buttons and drag strip). */
  top: number;
  /** Kept free at the right: the strip with the chats put away. */
  right?: number;
  /** Height of the page's own message box at the bottom, which a new window stays above. */
  foot?: number;
}

export const MIN_W = 340;
export const MIN_H = 320;
/** Floating at once; past it the one touched longest ago is put away. */
export const MAX_WINDOWS = 6;
/** Put away at once; past it the one touched longest ago is closed. */
export const MAX_AWAY = 6;
/** The strip of glass at the right edge where the chats put away wait: nothing else is there, so they cover nothing. */
export const RAIL = 58;
export const MIN_SIDE = 340;
export const DEFAULT_SIDE = 440;
/** What the page keeps beside a docked chat. */
const PAGE_MIN = 400;
/** From this width on there is room for a page and a chat at its side; narrower, that chat floats. */
export const SIDE_FROM = 1180;
/** Floating windows need a pointer and this much width; on a phone a chat opens as a page. */
export const WINDOWS_FROM = 1024;
const EDGE = 12;

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(n, Math.max(lo, hi)));

/** A window inside the room there is: never larger than it, never with its header out of reach. */
export function fit(w: ChatWindow, room: Room): ChatWindow {
  const wide = room.w - (room.right ?? 0);
  const width = clamp(w.w, MIN_W, wide - EDGE * 2);
  const height = clamp(w.h, MIN_H, room.h - room.top - EDGE * 2);
  return { ...w, w: width, h: height, x: clamp(w.x, EDGE, wide - width - EDGE), y: clamp(w.y, room.top + EDGE, room.h - height - EDGE) };
}

const top = (s: WindowsState) => s.list.reduce((m, w) => Math.max(m, w.z), 0);
const rail = (s: WindowsState) => (s.list.some((w) => w.mode === 'away') ? RAIL : 0);

/** Every window inside the room, and off the strip once there is one. */
function within(s: WindowsState, room: Room): WindowsState {
  const r = { ...room, right: rail(s) };
  let moved = false;
  const list = s.list.map((w) => {
    const to = w.mode === 'away' ? w : fit(w, r);
    if (to.x === w.x && to.y === w.y && to.w === w.w && to.h === w.h) return w;
    moved = true;
    return to;
  });
  return moved ? { ...s, list } : s;
}

/**
 * Where a new window goes: bottom right (left of a chat at the side and of those put away, above the page's message
 * box), each a step up and left of the ones there, so all their headers show.
 */
function place(s: WindowsState, room: Room): Pick<ChatWindow, 'x' | 'y' | 'w' | 'h'> {
  const w = 440;
  const foot = room.foot ? room.foot + 12 : 28;
  const h = clamp(room.h - room.top - foot - 40, MIN_H, 640);
  const side = room.w >= SIDE_FROM && s.list.some((x) => x.mode === 'side') ? s.side + 8 : 0;
  const at = (n: number) => ({ x: room.w - rail(s) - side - w - 28 - n * 36, y: Math.max(room.top + EDGE, room.h - h - foot - n * 32) });
  const floating = s.list.filter((x) => x.mode === 'float');
  // The first of those places with no window on it already (one closed in between leaves its place free).
  let n = 0;
  while (n < floating.length && floating.some((f) => Math.abs(f.x - at(n).x) < 24 && Math.abs(f.y - at(n).y) < 24)) n++;
  return { w, h, ...at(n) };
}

/** Room for one more: too many floating and the oldest is put away, too many away and the oldest is closed. */
function settle(s: WindowsState): WindowsState {
  const past = (list: ChatWindow[], mode: WindowMode, max: number) => {
    const those = list.filter((w) => w.mode === mode).sort((a, b) => b.z - a.z);
    return new Set(those.slice(max));
  };
  const over = past(s.list, 'float', MAX_WINDOWS);
  const list = over.size ? s.list.map((w) => (over.has(w) ? { ...w, mode: 'away' as const } : w)) : s.list;
  const gone = past(list, 'away', MAX_AWAY);
  return over.size || gone.size ? { ...s, list: list.filter((w) => !gone.has(w)) } : s;
}

export function open(s: WindowsState, id: string, mode: Exclude<WindowMode, 'away'>, room: Room): WindowsState {
  const z = top(s) + 1;
  // One chat at the side: opening another there puts that one in a window of its own.
  const others = s.list.filter((w) => w.id !== id).map((w) => (mode === 'side' && w.mode === 'side' ? { ...w, mode: 'float' as const } : w));
  const known = s.list.find((w) => w.id === id);
  const next = known ? { ...known, mode, z } : { id, mode, z, ...place({ ...s, list: others }, room) };
  return within(settle({ ...s, list: [...others, next] }), room);
}

export const close = (s: WindowsState, id: string): WindowsState => (s.list.some((w) => w.id === id) ? { ...s, list: s.list.filter((w) => w.id !== id) } : s);

export function change(s: WindowsState, id: string, patch: Partial<Omit<ChatWindow, 'id'>>, room?: Room): WindowsState {
  if (!s.list.some((w) => w.id === id)) return s;
  const next = settle({ ...s, list: s.list.map((w) => (w.id === id ? { ...w, ...patch } : w)) });
  return room ? within(next, room) : next;
}

export const front = (s: WindowsState, id: string): WindowsState => {
  const w = s.list.find((x) => x.id === id);
  return !w || w.z === top(s) ? s : change(s, id, { z: top(s) + 1 });
};

/** The new-task window becomes its task's window once it's sent (that task's own window, if one was open, goes). */
export const become = (s: WindowsState, from: string, to: string): WindowsState => ({ ...s, list: s.list.filter((w) => w.id !== to).map((w) => (w.id === from ? { ...w, id: to } : w)) });

const MODES: WindowMode[] = ['float', 'side', 'away'];
const EMPTY: WindowsState = { list: [], side: DEFAULT_SIDE };

/** What was kept for this tab, if it still makes sense. */
export function parse(raw: string | null): WindowsState {
  try {
    const v = JSON.parse(raw ?? '') as WindowsState;
    const ids = new Set<string>();
    let side = false;
    const list = (Array.isArray(v.list) ? v.list : []).filter((w) => {
      const ok = w && typeof w.id === 'string' && /^(new|[0-9a-f-]{36})$/i.test(w.id) && !ids.has(w.id) && MODES.includes(w.mode) && [w.x, w.y, w.w, w.h, w.z].every(Number.isFinite) && !(w.mode === 'side' && side);
      if (ok) ids.add(w.id);
      if (ok && w.mode === 'side') side = true;
      return ok;
    });
    return { list: list.slice(0, MAX_WINDOWS + MAX_AWAY + 1), side: Number.isFinite(v.side) ? clamp(v.side, MIN_SIDE, 900) : DEFAULT_SIDE };
  } catch {
    return EMPTY;
  }
}

// ---- The arrangement itself

const KEY = 'wren-windows';
let state: WindowsState | null = null;
const listeners = new Set<() => void>();

function read(): WindowsState {
  if (state) return state;
  try {
    state = parse(sessionStorage.getItem(KEY));
  } catch {
    state = EMPTY;
  }
  return state;
}
function set(next: WindowsState) {
  if (next === read()) return;
  state = next;
  try {
    sessionStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* the arrangement lasts until the page is loaded again */
  }
  for (const l of listeners) l();
}
export function room(): Room {
  const bar = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--wren-titlebar')) || 0;
  const box = document.querySelector('#main .chat-foot')?.getBoundingClientRect();
  return { w: window.innerWidth, h: window.innerHeight, top: bar, right: rail(read()), foot: box?.height ? window.innerHeight - box.top : 0 };
}

/** Whether chats can open over the page here (a phone opens them as pages). */
export const roomForWindows = () => window.innerWidth >= WINDOWS_FROM;

/** Where the keyboard was when a chat was opened over the page: it goes back there once that chat is closed. */
let cameFrom: Element | null = null;
/**
 * The chat that was opened, moved out or brought back last: its message box takes the typing cursor, however long its
 * chat takes to load. After a reload it's none of them, so the page keeps the cursor and the front window stays in front.
 */
let wanted: string | null = null;
export const wantsCursor = (id: string) => wanted === id;
const IN_WINDOW = '.chat-window, .chat-side';

export function openChatWindow(id: string, mode: 'float' | 'side' = 'float') {
  const at = document.activeElement;
  if (at && !at.closest(`${IN_WINDOW}, ${FACE}`)) cameFrom = at;
  wanted = id;
  set(open(read(), id, mode === 'side' && window.innerWidth < SIDE_FROM ? 'float' : mode, room()));
}
const FACE = '[data-face]';
/**
 * A chat closed or put away with the keyboard: put away, its face has the focus; closed, it goes back where that chat
 * was opened from (from a face, first to the next one).
 */
function leaving(away?: string) {
  const at = document.activeElement;
  const face = !!at?.closest(FACE);
  if (!at?.matches(':focus-visible') || !(face || at.closest(IN_WINDOW))) return;
  setTimeout(() => {
    if (document.activeElement !== document.body) return;
    const next = document.querySelector<HTMLElement>(away ? `[data-face="${away}"] button` : face ? `${FACE} button` : 'none');
    const to = next ?? (cameFrom?.isConnected ? (cameFrom as HTMLElement) : null);
    to?.focus({ preventScroll: true });
  });
}
export function closeChatWindow(id: string) {
  if (!read().list.some((w) => w.id === id)) return;
  leaving();
  set(close(read(), id));
}
export function changeChatWindow(id: string, patch: Partial<Omit<ChatWindow, 'id'>>) {
  if (patch.mode) wanted = patch.mode === 'away' ? null : id;
  if (patch.mode === 'away') leaving(id);
  set(change(read(), id, patch, room()));
}
/** After the page got smaller (or was loaded again in a smaller one): every window is within reach. */
export const keepWithin = () => set(within(read(), room()));
export const chatWindowToFront = (id: string) => set(front(read(), id));
export function newTaskWindowSent(sessionId: string) {
  wanted = sessionId;
  set(become(read(), NEW_CHAT, sessionId));
}
export function setSideWidth(w: number) {
  const bar = document.querySelector<HTMLElement>('.wren-sidebar')?.offsetWidth ?? 0;
  set({ ...read(), side: clamp(Math.round(w), MIN_SIDE, Math.min(900, window.innerWidth - bar - rail(read()) - PAGE_MIN - 16)) });
}
export const closeAllChatWindows = () => set({ ...read(), list: [] });

export function useChatWindows(): WindowsState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    read,
    () => EMPTY,
  );
}

/** Whether the page is at least `px` wide now (false while the server draws it). */
export function useRoomFor(px: number): boolean {
  return useSyncExternalStore(
    (cb) => {
      const mq = matchMedia(`(min-width: ${px}px)`);
      mq.addEventListener('change', cb);
      return () => mq.removeEventListener('change', cb);
    },
    () => matchMedia(`(min-width: ${px}px)`).matches,
    () => false,
  );
}
