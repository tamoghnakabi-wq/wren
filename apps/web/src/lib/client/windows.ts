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
  /** The size it was given, while it's smaller for want of room (further down in a stack, or beside a chat at the side). */
  own?: { w: number; h: number };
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
  /** Where the page starts: a window placed for you goes no further left, off the sidebar. */
  left?: number;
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
/** A window's header, which no other window is placed over: it has the chat's name and buttons. */
const HEADER = 48;
/** How far a window on top of another is moved to its left, so an edge of each stays in sight whichever is in front. */
const STEP = 28;
/** The least of a window that stays in sight behind another one: enough to see and to click. */
const PEEK = 13;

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

type Box = Pick<ChatWindow, 'x' | 'y' | 'w' | 'h' | 'own'>;
const coversHeader = (box: Box, of: Box) => box.x < of.x + of.w && of.x < box.x + box.w && box.y < of.y + HEADER && of.y < box.y + box.h;
/** With `of` in front, less than `by` of `box` can be seen or clicked at any of its edges. */
const hidden = (box: Box, of: Box, by = PEEK) => box.x > of.x - by && box.x + box.w < of.x + of.w + by && box.y > of.y - by && box.y + box.h < of.y + of.h + by;
/** Beside each other, or on top of each other with an edge and the name of the lower one in sight. */
const clearOf = (box: Box, others: ChatWindow[]) => !others.some((o) => coversHeader(box, o) || hidden(box, o) || hidden(o, box));
/** The windows over the page: in a narrow one, the chat at the side too, which floats there. */
const floats = (s: WindowsState, room: Room) => s.list.filter((w) => w.mode === 'float' || (w.mode === 'side' && room.w < SIDE_FROM));
/** Where the chat at the side starts, if there is one. */
const dock = (s: WindowsState, room: Room) => (room.w >= SIDE_FROM && s.list.some((w) => w.mode === 'side') ? room.w - rail(s) - s.side - 8 : Infinity);
/** How far right a window goes: up to the chat at the side, or to those put away. */
const limit = (s: WindowsState, room: Room) => Math.min(dock(s, room), room.w - rail(s)) - EDGE;

/**
 * Where a window goes that isn't put somewhere by hand: bottom right (left of a chat at the side and of those put away,
 * above the page's message box), the next one beside it, and once the row is full on top of one, lower by its header and
 * a little to the left. So every chat's name and buttons stay in sight, and none is hidden when an older one comes to the
 * front. When those places are taken (by windows moved by hand, say), anywhere else on the page where that's so. `free` is
 * false when there is no such place.
 */
function spot(s: WindowsState, room: Room, size: Pick<ChatWindow, 'w' | 'h'> = { w: 440, h: 640 }): { at: Box; free: boolean } {
  const foot = room.foot ? room.foot + 12 : 28;
  const right = Math.min(limit(s, room), room.w - rail(s) - 28);
  const left = (room.left ?? 0) + EDGE;
  // A little narrower where that lets one more stand beside it, or leaves the room to step to the left.
  const wide = right - left - STEP * 2 + EDGE;
  const across = Math.max(1, Math.floor(wide / (size.w * 0.9 + EDGE)));
  const w = clamp(Math.min(size.w, Math.floor(wide / across) - EDGE), MIN_W, right - left);
  const h = clamp(size.h, MIN_H, room.h - room.top - foot - 40);
  const y = Math.max(room.top + EDGE, room.h - h - foot);
  // Every row its own step, and between those once they're used up: equally wide windows never lie wholly over each other.
  const spare = Math.max(0, right - left - across * (w + EDGE) + EDGE);
  const steps = [0, STEP / 2, STEP / 4, (STEP * 3) / 4].flatMap((from) => Array.from({ length: Math.max(0, Math.floor((spare - from) / STEP) + 1) }, (_, i) => from + i * STEP));
  const others = floats(s, room);
  const box = (x: number, down: number): Box => {
    const tall = Math.min(h, h - down);
    return { x, y: y + down, w, h: tall, ...((w < size.w || tall < size.h) && { own: { w: size.w, h: size.h } }) };
  };
  const put = (n: number, step: number) => box(right - w - (n % across) * (w + EDGE) - step, Math.floor(n / across) * HEADER);
  for (let n = 0; n < across * MAX_WINDOWS && h - Math.floor(n / across) * HEADER >= MIN_H; n++) {
    for (const step of [steps[Math.floor(n / across)] ?? 0, ...steps]) {
      const at = put(n, step);
      if (clearOf(at, others)) return { at, free: true };
    }
  }
  const downs = [];
  for (let up = 0; y - up >= room.top + EDGE; up += STEP) downs.push(-up);
  for (let down = STEP; h - down >= MIN_H; down += STEP) downs.push(down);
  for (const down of downs)
    for (let x = right - w; x >= left; x -= STEP / 2) {
      const at = box(x, down);
      if (clearOf(at, others)) return { at, free: true };
    }
  return { at: put(0, 0), free: false };
}

/** These windows taken away and put down again, the one in front last. */
function restack(s: WindowsState, room: Room, moving: ChatWindow[]): { s: WindowsState; free: boolean } {
  const put = new Map<string, ChatWindow>();
  let rest = { ...s, list: s.list.filter((w) => !moving.includes(w)) };
  let free = true;
  let z = top(s);
  for (const w of [...moving].sort((a, b) => a.z - b.z)) {
    const to = spot(rest, room, w.own ?? w);
    free &&= to.free;
    const next = { ...w, own: undefined, ...to.at, z: ++z };
    put.set(w.id, next);
    rest = { ...rest, list: [...rest.list, next] };
  }
  return { s: { ...s, list: s.list.map((w) => put.get(w.id) ?? w) }, free };
}

/**
 * Finds these windows a place where they cover nobody's name. Without one, those standing in the best place are put down
 * again with them, then all of them, and as a last resort (a low screen) the one touched longest ago is put away.
 */
function tidy(s: WindowsState, room: Room, moving: ChatWindow[]): WindowsState {
  let to = restack(s, room, moving);
  if (to.free || !moving.length) return to.s;
  const over = floats(s, room);
  const best = spot({ ...s, list: s.list.filter((w) => !over.includes(w)) }, room).at;
  to = restack(
    s,
    room,
    over.filter((w) => moving.includes(w) || coversHeader(best, w)),
  );
  for (let next = s; !to.free; ) {
    const all = floats(next, room).sort((a, b) => a.z - b.z);
    to = restack(next, room, all);
    if (all.length < 2) break;
    next = { ...next, list: next.list.map((w) => (w === all[0] ? { ...w, mode: 'away' as const } : w)) };
  }
  return settle(to.s);
}

/**
 * The room got smaller at the right (chats put away wait there now, the chat at the side is wider, or the whole window is
 * narrower): the windows in the way move left as they stand, with those they would come to cover, or be hidden by. The
 * others stay. Without the room for that, the ones in the way are put down again. One that was moved over the chat at the
 * side by hand stays.
 */
function giveWay(s: WindowsState, room: Room, before: number): WindowsState {
  const edge = limit(s, room);
  const over = floats(s, room).filter((w) => w.x + w.w <= before + EDGE);
  const inWay = over.filter((w) => w.x + w.w > edge);
  if (!inWay.length) return s;
  const by = Math.max(...inWay.map((w) => w.x + w.w - edge));
  // What's wrong between two windows; moving one may not add to it.
  const wrong = (a: ChatWindow, b: ChatWindow) => [coversHeader(a, b), coversHeader(b, a), hidden(a, b), hidden(b, a)];
  const spoils = (w: ChatWindow, o: ChatWindow) => {
    const now = wrong(w, o);
    return wrong({ ...w, x: w.x - by }, o).some((x, i) => x && !now[i]);
  };
  const going = new Set(inWay);
  for (let more = true; more; ) {
    more = false;
    for (const o of over) {
      if (going.has(o) || ![...going].some((w) => spoils(w, o))) continue;
      going.add(o);
      more = true;
    }
  }
  if ([...going].every((w) => w.x - by >= (room.left ?? 0) + EDGE)) return { ...s, list: s.list.map((w) => (going.has(w) ? { ...w, x: w.x - by } : w)) };
  return tidy(s, room, inWay);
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
  const known = s.list.find((w) => w.id === id);
  // One chat at the side: opening another there puts that one in a window of its own.
  const out = mode === 'side' ? s.list.find((w) => w.mode === 'side' && w.id !== id) : undefined;
  const others = s.list.filter((w) => w.id !== id).map((w) => (w === out ? { ...w, mode: 'float' as const } : w));
  const one: ChatWindow = { ...(known ?? { id, x: 0, y: 0, w: 440, h: 640 }), mode, z: top(s) + 1 };
  let next = settle({ ...s, list: [...others, one] });
  // One more may have been put away for it: the others make way for that first, and it still comes out in front.
  next = giveWay({ ...next, list: next.list.filter((w) => w !== one) }, room, limit(s, room));
  next = { ...next, list: [...next.list, { ...one, z: top(next) + 1 }] };
  if (mode === 'side' && room.w >= SIDE_FROM) {
    // Where it goes if it leaves the side again.
    if (!known) next = { ...next, list: next.list.map((w) => (w.id === id ? { ...w, ...spot(next, room).at } : w)) };
    next = tidy(
      next,
      room,
      floats(next, room).filter((w) => w.id === out?.id || w.x + w.w > limit(next, room)),
    );
  } else if (known?.mode !== 'float') {
    // Back where it was and as large as it was made, unless another one's name is there now, or the chat at the side.
    next = within(
      { ...next, list: next.list.map((w) => (w.id === id && w.own ? { ...w, ...w.own, x: w.x + w.w - w.own.w, y: w.y + w.h - w.own.h, own: undefined } : w)) },
      room,
    );
    const back = next.list.filter((w) => w.id === id);
    const there = known && back.every((w) => w.x + w.w <= dock(next, room) && clearOf(w, floats(next, room).filter((o) => o !== w)));
    if (!there) next = tidy(next, room, back);
  }
  return within(next, room);
}

export const close = (s: WindowsState, id: string): WindowsState => (s.list.some((w) => w.id === id) ? { ...s, list: s.list.filter((w) => w.id !== id) } : s);

export function change(s: WindowsState, id: string, patch: Partial<Omit<ChatWindow, 'id'>>, room?: Room): WindowsState {
  const was = s.list.find((w) => w.id === id);
  if (!was) return s;
  // From the side to a window of its own: where it was before, unless another one's name is there now.
  if (patch.mode === 'float' && was.mode !== 'float' && patch.x === undefined && room) return open(s, id, 'float', room);
  const next = settle({ ...s, list: s.list.map((w) => (w.id === id ? { ...w, ...((patch.w ?? patch.h) !== undefined && { own: undefined }), ...patch } : w)) });
  return room ? within(patch.mode ? giveWay(next, room, limit(s, room)) : next, room) : next;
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
      const ok = w && typeof w.id === 'string' && /^(new|[0-9a-f-]{36})$/i.test(w.id) && !ids.has(w.id) && MODES.includes(w.mode) && [w.x, w.y, w.w, w.h, w.z, w.own?.w ?? 0, w.own?.h ?? 0].every(Number.isFinite) && !(w.mode === 'side' && side);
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
  const left = document.querySelector<HTMLElement>('.wren-sidebar')?.offsetWidth ?? 0;
  return { w: window.innerWidth, h: window.innerHeight, top: bar, left, right: rail(read()), foot: box?.height ? window.innerHeight - box.top : 0 };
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
/**
 * After the page got another width: every window is within reach. A chat at the side becomes a window of its own when the
 * page gets too narrow for it, and takes its place again when there is room.
 */
export function smaller(s: WindowsState, room: Room, was = room.w): WindowsState {
  const side = s.list.find((w) => w.mode === 'side');
  let next = was > room.w ? giveWay(s, room, limit(s, { ...room, w: was })) : s;
  if (side && was < SIDE_FROM && room.w >= SIDE_FROM)
    next = tidy(
      next,
      room,
      floats(next, room).filter((w) => w.x + w.w > limit(next, room)),
    );
  if (side && was >= SIDE_FROM && room.w < SIDE_FROM) {
    next = within(next, room);
    const now = next.list.filter((w) => w.mode === 'side');
    if (now.some((w) => !clearOf(w, floats(next, room).filter((o) => o !== w)))) next = tidy(next, room, now);
  }
  return within(next, room);
}
let width = 0;
export function keepWithin() {
  const now = room();
  set(smaller(read(), now, width || now.w));
  width = now.w;
}
export const chatWindowToFront = (id: string) => set(front(read(), id));
export function newTaskWindowSent(sessionId: string) {
  wanted = sessionId;
  set(become(read(), NEW_CHAT, sessionId));
}
export function setSideWidth(w: number) {
  const bar = document.querySelector<HTMLElement>('.wren-sidebar')?.offsetWidth ?? 0;
  const s = read();
  const now = room();
  set(giveWay({ ...s, side: clamp(Math.round(w), MIN_SIDE, Math.min(900, window.innerWidth - bar - rail(s) - PAGE_MIN - 16)) }, now, limit(s, now)));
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
