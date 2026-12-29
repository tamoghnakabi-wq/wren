'use client';

import { usePathname, useRouter } from 'next/navigation';
import { Maximize2, Minus, PanelRight, PictureInPicture2, Plus, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type HTMLAttributes, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type SyntheticEvent } from 'react';
import { onAuthReset, useLive } from '@/lib/client/live';
import { taskQueries } from '@/lib/client/task-queries';
import { moveUnsent, unsentFor } from '@/lib/client/unsent';
import type { Session } from '@/lib/client/types';
import { changeChatWindow, chatWindowToFront, closeAllChatWindows, closeChatWindow, keepWithin, MIN_H, MIN_SIDE, MIN_W, NEW_CHAT, newTaskWindowSent, openChatWindow, RAIL, room, setSideWidth, SIDE_FROM, useChatWindows, useRoomFor, wantsCursor, WINDOWS_FROM, type ChatWindow } from '@/lib/client/windows';
import { AgentAvatar } from '../agent-avatar';
import { cx } from '../ui';
import { Composer } from './composer';
import { useApp } from './provider';
import { SessionView, type ChatFrame } from './session-view';

// Chats over the page: floating windows you move and resize, one chat at the page's side, and the ones put away,
// which wait on the glass at the right edge as their agent's face (it works, waves for you, or rests, like anywhere
// else in Wren).
// Where each one is lives in lib/client/windows.ts. On a phone none of this shows: chats are pages there.

/** One of a window's own buttons. */
function Control({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} title={label} className="flex h-7 w-7 items-center justify-center rounded-lg text-muted transition-colors hover:bg-[color-mix(in_oklab,var(--text)_8%,transparent)] hover:text-text">
      {children}
    </button>
  );
}

/** Pressed in the header itself: what a menu opened from it hears comes here too, though it's drawn over the page. */
const own = (e: SyntheticEvent) => e.currentTarget.contains(e.target as Node);

/** A window's own part of its chat: its buttons and header. `page`: where it opens as a page, asked as it does. */
function useFrame(w: ChatWindow, header: HTMLAttributes<HTMLElement> | undefined, page: () => string): ChatFrame {
  const router = useRouter();
  const canSide = useRoomFor(SIDE_FROM);
  const expand = () => {
    const to = page();
    closeChatWindow(w.id);
    router.push(to);
  };
  const takesCursor = useCallback(() => wantsCursor(w.id), [w.id]);
  return {
    takesCursor,
    onGone: () => closeChatWindow(w.id),
    onOpen: (next) => {
      closeChatWindow(w.id);
      openChatWindow(next, w.mode === 'side' ? 'side' : 'float');
    },
    header: { onDoubleClick: (e) => own(e) && !(e.target as Element).closest('[data-still]') && expand(), ...header },
    controls: (
      <span data-still className="flex items-center">
        {w.mode === 'side' ? (
          <Control label="Float this chat" onClick={() => changeChatWindow(w.id, { mode: 'float' })}>
            <PictureInPicture2 className="h-[15px] w-[15px]" aria-hidden />
          </Control>
        ) : (
          canSide && (
            <Control label="Put this chat at the side" onClick={() => openChatWindow(w.id, 'side')}>
              <PanelRight className="h-[15px] w-[15px]" aria-hidden />
            </Control>
          )
        )}
        <Control label="Open as a page" onClick={expand}>
          <Maximize2 className="h-[14px] w-[14px]" aria-hidden />
        </Control>
        <Control label="Put away" onClick={() => changeChatWindow(w.id, { mode: 'away' })}>
          <Minus className="h-4 w-4" aria-hidden />
        </Control>
        <Control label="Close window" onClick={() => closeChatWindow(w.id)}>
          <X className="h-4 w-4" aria-hidden />
        </Control>
      </span>
    ),
  };
}

interface InWindow {
  w: ChatWindow;
  header?: HTMLAttributes<HTMLElement>;
}

/** What a window holds: a chat, or the box for a new task. */
const Contents = ({ w, header }: InWindow) => (w.id === NEW_CHAT ? <NewTask w={w} header={header} /> : <Chat key={w.id} w={w} header={header} />);

function Chat({ w, header }: InWindow) {
  const frame = useFrame(w, header, () => `/app/s/${w.id}`);
  return <SessionView id={w.id} frame={frame} />;
}

/** The new-task window's message box, apart from Home's: what's written in one isn't in the other. */
const NEW_BOX = 'new-window';

/** A new task without leaving the page: the window becomes the task's once it's sent. */
function NewTask({ w, header }: InWindow) {
  const { agents, agentsLoading } = useApp();
  const router = useRouter();
  const [picked, setPicked] = useState(() => unsentFor(NEW_BOX)?.agentId);
  const last = useMemo(() => [...agents].sort((a, b) => String(b.last_active_at ?? b.created_at).localeCompare(String(a.last_active_at ?? a.created_at)))[0], [agents]);
  const agent = picked ? agents.find((a) => a.id === picked) : last;
  // As a page it's Home, with what was written here and for whom.
  const frame = useFrame(w, header, () => {
    moveUnsent(NEW_BOX, 'new');
    return `/app?compose=1${agent ? `&agent=${agent.id}` : ''}`;
  });
  return (
    <div className="flex h-full flex-col">
      <header {...frame.header} className={cx('flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border pr-2 pl-4', frame.header?.className)}>
        <p className="text-[13.5px] font-semibold">New task</p>
        {frame.controls}
      </header>
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden px-6 text-center">
        {agent ? (
          <>
            <AgentAvatar icon={agent.icon} color={agent.color} size={84} seed={agent.id} />
            <p className="mt-4 font-display text-[26px] leading-none font-bold">What’s next?</p>
            <p className="mt-2 text-[13.5px] text-muted">{agent.name} starts here, and you stay on this page.</p>
          </>
        ) : (
          !agentsLoading && <p className="text-sm text-muted">{agents.length ? 'Choose another agent to send your task.' : 'Make your first agent, then give it a task here.'}</p>
        )}
      </div>
      <div className="px-3 pb-3">
        <Composer
          agent={agent}
          selectedAgentId={picked}
          onAgentChange={setPicked}
          box={NEW_BOX}
          compact
          autoFocus={frame.takesCursor}
          onSent={(r) => {
            if (!r.compareId) return newTaskWindowSent(r.sessionId);
            closeChatWindow(NEW_CHAT);
            router.push(`/app/compare/${r.compareId}`);
          }}
        />
      </div>
    </div>
  );
}

/**
 * Follows the pointer from a press until it's let go: `step` for each move, `end` once if it moved at all. What's
 * dragged is moved directly in between (its chat isn't drawn again for every step).
 */
function follow(e: ReactPointerEvent<HTMLElement>, step: (dx: number, dy: number, at: PointerEvent) => void, end?: (cancelled: boolean) => void) {
  const on = e.currentTarget;
  const [x0, y0] = [e.clientX, e.clientY];
  let moved = false;
  const move = (m: PointerEvent) => {
    // Let go where the page didn't hear it (another app came to the front, a menu opened): it doesn't stick to the pointer.
    if (m.type === 'pointermove' && !m.buttons) return stop(m);
    if (!moved && Math.hypot(m.clientX - x0, m.clientY - y0) < 3) return;
    moved = true;
    step(m.clientX - x0, m.clientY - y0, m);
  };
  const stop = (u: PointerEvent) => {
    for (const type of ['pointermove', 'pointerup', 'pointercancel', 'lostpointercapture'] as const) on.removeEventListener(type, type === 'pointermove' ? move : stop);
    // A quick flick can end further on than its last move said.
    if (u.type === 'pointerup') move(u);
    if (moved) end?.(u.type === 'pointercancel');
  };
  on.setPointerCapture(e.pointerId);
  on.addEventListener('pointermove', move);
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) on.addEventListener(type, stop);
}

type Edge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
const EDGES: Record<Edge, string> = {
  n: 'inset-x-3 -top-1 h-2 cursor-ns-resize',
  s: 'inset-x-3 -bottom-1 h-2 cursor-ns-resize',
  e: 'inset-y-3 -right-1 w-2 cursor-ew-resize',
  w: 'inset-y-3 -left-1 w-2 cursor-ew-resize',
  ne: '-top-1 -right-1 h-4 w-4 cursor-nesw-resize',
  nw: '-top-1 -left-1 h-4 w-4 cursor-nwse-resize',
  se: '-right-1 -bottom-1 h-4 w-4 cursor-nwse-resize',
  sw: '-bottom-1 -left-1 h-4 w-4 cursor-nesw-resize',
};

function Floating({ w, inFront, onSnap }: { w: ChatWindow; inFront: boolean; onSnap: (on: boolean) => void }) {
  const el = useRef<HTMLDivElement>(null);
  const { recent, active } = useApp();
  const title = w.id === NEW_CHAT ? 'New task' : ([...active, ...recent].find((s) => s.id === w.id)?.title ?? 'Task');

  const drag = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0 || !own(e) || (e.target as Element).closest('[data-still], a, button, input')) return;
    const r = room();
    const right = r.w - (r.right ?? 0);
    const canSide = r.w >= SIDE_FROM;
    const at = { x: w.x, y: w.y };
    let side = false;
    follow(
      e,
      (dx, dy, m) => {
        el.current?.setAttribute('data-moving', '');
        at.x = Math.max(12, Math.min(w.x + dx, right - w.w - 12));
        at.y = Math.max(r.top + 12, Math.min(w.y + dy, r.h - w.h - 12));
        if (el.current) el.current.style.transform = `translate(${at.x - w.x}px, ${at.y - w.y}px)`;
        const near = canSide && m.clientX > right - 36;
        if (near !== side) onSnap((side = near));
      },
      (cancelled) => {
        onSnap(false);
        el.current?.removeAttribute('data-moving');
        if (el.current) el.current.style.transform = '';
        if (cancelled) return;
        if (side) openChatWindow(w.id, 'side');
        else changeChatWindow(w.id, at);
      },
    );
  };

  const resize = (edge: Edge) => (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    const r = room();
    const right = r.w - (r.right ?? 0);
    const box = { x: w.x, y: w.y, w: w.w, h: w.h };
    follow(
      e,
      (dx, dy) => {
        el.current?.setAttribute('data-moving', '');
        if (edge.includes('e')) box.w = Math.max(MIN_W, Math.min(w.w + dx, right - w.x - 12));
        if (edge.includes('s')) box.h = Math.max(MIN_H, Math.min(w.h + dy, r.h - w.y - 12));
        if (edge.includes('w')) {
          box.w = Math.max(MIN_W, Math.min(w.w - dx, w.x + w.w - 12));
          box.x = w.x + w.w - box.w;
        }
        if (edge.includes('n')) {
          box.h = Math.max(MIN_H, Math.min(w.h - dy, w.y + w.h - r.top - 12));
          box.y = w.y + w.h - box.h;
        }
        if (el.current) Object.assign(el.current.style, { left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${box.h}px` });
      },
      () => {
        el.current?.removeAttribute('data-moving');
        changeChatWindow(w.id, box);
      },
    );
  };

  const keys = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.target !== e.currentTarget || !e.key.startsWith('Arrow')) return;
    e.preventDefault();
    const dx = e.key === 'ArrowRight' ? 24 : e.key === 'ArrowLeft' ? -24 : 0;
    const dy = e.key === 'ArrowDown' ? 24 : e.key === 'ArrowUp' ? -24 : 0;
    changeChatWindow(w.id, e.shiftKey ? { w: w.w + dx, h: w.h + dy } : { x: w.x + dx, y: w.y + dy });
  };

  return (
    <div
      ref={el}
      role="dialog"
      aria-label={title}
      data-front={inFront || undefined}
      className="chat-window"
      style={{ left: w.x, top: w.y, width: w.w, height: w.h, zIndex: w.z }}
      onPointerDownCapture={() => chatWindowToFront(w.id)}
      onFocusCapture={() => chatWindowToFront(w.id)}
    >
      <div className="chat-window-body">
        <Contents w={w} header={{ onPointerDown: drag, onKeyDown: keys, tabIndex: 0, 'aria-label': `${title}. Arrow keys move this window, Shift and arrow keys resize it.`, role: 'group', className: 'chat-grip rounded-t-[16px] focus-visible:outline-offset-[-3px]' }} />
      </div>
      {(Object.keys(EDGES) as Edge[]).map((edge) => (
        <span key={edge} aria-hidden onPointerDown={resize(edge)} className={cx('absolute z-40 touch-none', EDGES[edge])} />
      ))}
    </div>
  );
}

/** A chat put away: its agent's face on the glass at the edge, with what it's doing. A click brings it back. */
function Head({ w }: { w: ChatWindow }) {
  const { agentById, approvals, notifications } = useApp();
  const q = useMemo(() => taskQueries(w.id), [w.id]);
  const s = useLive<Session>({ ...q.session, enabled: w.id !== NEW_CHAT }).rows[0];
  const a = agentById(s?.agent_id);
  const needs = s?.status === 'waiting' || approvals.some((x) => x.session_id === w.id);
  const working = s?.status === 'running' || s?.status === 'queued';
  const news = !needs && !working && notifications.some((n) => n.session_id === w.id && !n.read_at);
  const title = w.id === NEW_CHAT ? 'New task' : (s?.title ?? 'Task');
  const state = needs ? ', needs you' : working ? ', working' : news ? ', new answer' : '';
  return (
    <div data-face={w.id} className="group/head relative flex items-center">
      <span className="glass-pop pointer-events-none absolute right-[calc(100%+10px)] max-w-[260px] truncate rounded-xl px-3 py-1.5 text-[13px] font-medium whitespace-nowrap opacity-0 transition-opacity duration-150 group-focus-within/head:opacity-100 group-hover/head:opacity-100" aria-hidden>
        {title}
      </span>
      <button type="button" onClick={() => openChatWindow(w.id)} aria-label={`Bring back “${title}”${state}`} className="pop-in flex h-11 w-11 items-center justify-center rounded-full bg-[color-mix(in_oklab,var(--text)_7%,transparent)] transition-[transform,background-color] duration-150 hover:scale-105 hover:bg-[color-mix(in_oklab,var(--text)_12%,transparent)] active:scale-95">
        {w.id === NEW_CHAT ? <Plus className="h-5 w-5" aria-hidden /> : <AgentAvatar icon={a?.icon} color={a?.color} size={32} live={needs ? 'waiting' : working ? 'running' : null} seed={a?.id} />}
        {(needs || working || news) && <span aria-hidden className={cx('absolute right-0 bottom-0 h-3 w-3 rounded-full border-2 border-bg', needs ? 'bg-lamp' : working ? 'bg-success' : 'bg-text')} />}
      </button>
      <button type="button" onClick={() => closeChatWindow(w.id)} aria-label={`Close “${title}”`} className="absolute -top-1 -left-1 flex h-5 w-5 items-center justify-center rounded-full bg-text text-bg opacity-0 transition-opacity pointer-events-none group-focus-within/head:pointer-events-auto group-focus-within/head:opacity-100 group-hover/head:pointer-events-auto group-hover/head:opacity-100">
        <X className="h-3 w-3" strokeWidth={2.6} aria-hidden />
      </button>
    </div>
  );
}

/** Every chat over the page (the shell draws the one at the side, which takes room of its own: SideChat). */
export function ChatWindows() {
  const { list } = useChatWindows();
  const pathname = usePathname();
  const wide = useRoomFor(WINDOWS_FROM);
  const canSide = useRoomFor(SIDE_FROM);
  const [snap, setSnap] = useState(false);

  // A chat isn't open twice: its window goes when it's the page.
  useEffect(() => {
    const id = pathname.startsWith('/app/s/') ? pathname.slice('/app/s/'.length).split('/')[0] : null;
    if (id) closeChatWindow(id);
  }, [pathname]);
  useEffect(() => onAuthReset(closeAllChatWindows), []);
  // A smaller window (or a page made larger by zooming) keeps every one of them within reach.
  useEffect(() => {
    let frame = 0;
    const on = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (window.innerWidth >= WINDOWS_FROM) keepWithin();
      });
    };
    on();
    window.addEventListener('resize', on);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', on);
    };
  }, []);

  if (!wide || !list.length) return null;
  // Without room at the side, that chat floats too.
  const floating = list.filter((w) => w.mode === 'float' || (w.mode === 'side' && !canSide));
  const right = list.some((w) => w.mode === 'away') ? RAIL : 0;
  const highest = floating.reduce((m, w) => Math.max(m, w.z), 0);
  return (
    <div className="pointer-events-none fixed inset-0 z-40">
      {snap && <div aria-hidden style={{ right: right + 8 }} className="fade-in absolute inset-y-2 w-[min(440px,40vw)] rounded-2xl border-2 border-dashed border-border-strong bg-[color-mix(in_oklab,var(--text)_6%,transparent)]" />}
      {/* Kept in one order, so bringing one forward doesn't take its chat out of the page and put it back. */}
      {[...floating]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((w) => (
          <Floating key={w.id} w={w} inFront={w.z === highest} onSnap={setSnap} />
        ))}
    </div>
  );
}

/** The chats put away, on a strip of the glass right of the page: over the page they'd cover someone's Send button. */
export function PutAway() {
  const { list } = useChatWindows();
  const wide = useRoomFor(WINDOWS_FROM);
  const away = list.filter((w) => w.mode === 'away');
  if (!wide || !away.length) return null;
  return (
    <div role="group" aria-label="Chats put away" className="fade-in relative z-[41] flex shrink-0 flex-col-reverse items-start gap-2.5 pb-4" style={{ width: RAIL }}>
      {away.map((w) => (
        <Head key={w.id} w={w} />
      ))}
    </div>
  );
}

/** The chat at the page's side: a sheet of its own on the glass, as wide as you make it. */
export function SideChat() {
  const { list, side } = useChatWindows();
  const canSide = useRoomFor(SIDE_FROM);
  const w = list.find((x) => x.mode === 'side');
  if (!w || !canSide) return null;
  // As wide as it is now: the page beside it may leave it less than was asked for.
  const shown = (grip: HTMLElement) => (grip.parentElement?.offsetWidth ?? side + 8) - 8;
  const drag = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    const from = shown(e.currentTarget);
    follow(e, (dx) => setSideWidth(from - dx));
  };
  return (
    <div className="side-in relative flex" style={{ width: side + 8, minWidth: MIN_SIDE + 8 }}>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Width of the chat at the side"
        aria-valuenow={side}
        aria-valuemin={MIN_SIDE}
        aria-valuemax={900}
        tabIndex={0}
        onPointerDown={drag}
        onDoubleClick={() => setSideWidth(440)}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
          e.preventDefault();
          setSideWidth(shown(e.currentTarget) + (e.key === 'ArrowLeft' ? 24 : -24));
        }}
        className="group/grip absolute inset-y-4 -left-2 z-10 flex w-2 cursor-col-resize touch-none items-center justify-center rounded-full"
      >
        <span aria-hidden className="h-10 w-1 rounded-full bg-faint opacity-0 transition-opacity group-hover/grip:opacity-70 group-active/grip:opacity-100" />
      </div>
      <aside aria-label="Chat at the side" className="wren-sheet chat-side flex min-w-0 flex-1 flex-col">
        <Contents w={w} />
      </aside>
    </div>
  );
}
