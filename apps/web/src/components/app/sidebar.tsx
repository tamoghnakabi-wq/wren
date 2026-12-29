'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { Archive, ArrowDownToLine, CalendarClock, ChevronDown, ChevronsUpDown, FolderOpen, Gauge, Home, Inbox, Keyboard, LayoutGrid, LogIn, LogOut, Monitor, MoreHorizontal, PanelLeftClose, PanelLeftOpen, PanelRight, Pencil, PictureInPicture2, Plug, Plus, Search, Settings, Sparkles, Target, UserPlus } from 'lucide-react';
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { api } from '@/lib/client/api';
import { groupChats, useToday, type ChatRow } from '@/lib/client/chat-groups';
import { togglePane, usePaneCollapsed } from '@/lib/client/layout';
import { useInApp, useIsMac } from '@/lib/client/platform';
import { notifySettingsLocation } from '@/lib/client/settings-sections';
import { preloadOn } from '@/lib/client/task-queries';
import { isLiveDevice } from '@/lib/client/types';
import { useSettingsAt } from '@/lib/client/settings-window';
import { NEW_CHAT, openChatWindow, SIDE_FROM, useChatWindows, useRoomFor, WINDOWS_FROM } from '@/lib/client/windows';
import { GUEST_SIGNUP } from '@/lib/next-path';
import { AgentAvatar, sessionMood } from '../agent-avatar';
import { Logo, WrenMark } from '../brand';
import { cx, MenuPanel, PointMenu, Skeleton, useToast, type MenuItem } from '../ui';
import { openPalette } from './command-palette';
import { useApp } from './provider';
import { openShortcuts } from './shortcuts';
import { signOutHere } from './sign-out';
import { StateDot } from './status';
import { openWhatsNew, useHasWhatsNew } from './whats-new';

/** Every page of the app. `more`: behind "More" until it's opened; `foot`: at the bottom, by the account. */
export const NAV = [
  { href: '/app', label: 'Home', icon: Home, exact: true },
  { href: '/app/inbox', label: 'Inbox', icon: Inbox, badge: 'inbox' as const },
  // One agent's page lights up its face below, not this too.
  { href: '/app/agents', label: 'Agents', icon: LayoutGrid, exact: true },
  { href: '/app/files', label: 'Files', icon: FolderOpen },
  { href: '/app/goals', label: 'Goals', icon: Target, more: true },
  { href: '/app/schedules', label: 'Schedules', icon: CalendarClock, more: true },
  { href: '/app/connections', label: 'Connections', icon: Plug, more: true },
  { href: '/app/usage', label: 'Usage', icon: Gauge, more: true },
  { href: '/app/settings', label: 'Settings', icon: Settings, foot: true },
];

export function useInboxCount() {
  const { approvals, unread } = useApp();
  return approvals.length + unread;
}

/** Count badge text: very large numbers read as 99+. */
export const badge = (n: number) => (n > 99 ? '99+' : String(n));

/** Opens a chat over or beside the page; if it's the page now, the page makes way for it. */
export function useOpenWindow() {
  const pathname = usePathname();
  const router = useRouter();
  return useCallback(
    (id: string, mode: 'float' | 'side' = 'float') => {
      openChatWindow(id, mode);
      if (pathname === `/app/s/${id}`) router.push('/app');
    },
    [pathname, router],
  );
}

// ---- "More" stays as the user left it

const MORE_KEY = 'wren-nav-more';
const moreListeners = new Set<() => void>();
let moreHere: boolean | null = null;
const readMore = () => {
  if (moreHere === null)
    try {
      moreHere = localStorage.getItem(MORE_KEY) === 'open';
    } catch {
      moreHere = false;
    }
  return moreHere;
};
const useMore = () =>
  useSyncExternalStore(
    (cb) => {
      moreListeners.add(cb);
      return () => moreListeners.delete(cb);
    },
    readMore,
    () => false,
  );
function setMore(open: boolean) {
  moreHere = open;
  try {
    localStorage.setItem(MORE_KEY, open ? 'open' : 'closed');
  } catch {
    /* as it is until the page is loaded again */
  }
  for (const l of moreListeners) l();
}

/**
 * Your chats, one click away: the ones that need you, the ones going on, then the rest by day. Each opens at once
 * (its conversation is loaded when the pointer rests on it), and can open in a window over the page instead.
 */
function Chats({ onMenu, renaming, onRenamed }: { onMenu: (row: ChatRow, at: { x: number; y: number }) => void; renaming: string | null; onRenamed: () => void }) {
  const pathname = usePathname();
  const { active, recent, recentLoading, recentFailed, reloadRecent, approvals, notifications, agentById } = useApp();
  const openWindow = useOpenWindow();
  const canFloat = useRoomFor(WINDOWS_FROM);
  const { list: windows } = useChatWindows();
  const mac = useIsMac();
  const inApp = useInApp();
  const today = useToday();
  const groups = useMemo(() => groupChats(active, recent, approvals, new Date(today)), [active, recent, approvals, today]);
  const unread = useMemo(() => new Set(notifications.filter((n) => !n.read_at && n.session_id).map((n) => n.session_id)), [notifications]);
  const order = useMemo(() => new Map(groups.flatMap((g) => g.rows).map((r, i) => [r.s.id, i])), [groups]);

  if (recentLoading && !groups.length)
    return (
      <div className="mt-6 space-y-3 px-5 rail:hidden" role="status" aria-label="Loading your tasks">
        {[70, 85, 55, 78].map((w) => (
          <div key={w} className="flex items-center gap-2.5">
            <Skeleton className="h-5 w-5 rounded-full" />
            <span style={{ width: `${w}%` }}>
              <Skeleton className="h-3" />
            </span>
          </div>
        ))}
      </div>
    );
  return (
    <section aria-label="Tasks" className="mt-5 rail:hidden">
      {recentFailed && (
        <p className="px-5 text-[12.5px] text-muted">
          Couldn’t load your tasks.{' '}
          <button type="button" onClick={reloadRecent} className="font-medium text-text underline underline-offset-2">
            Try again
          </button>
        </p>
      )}
      {!recentFailed && !groups.length && <p className="px-5 text-[12.5px] text-muted">The tasks you give your agents are listed here.</p>}
      {groups.map((g) => (
        <div key={g.key} className="mb-4">
          <h2 className="px-5 pb-1 text-[12px] font-medium text-muted">{g.label}</h2>
          <ul className="space-y-px px-2.5">
            {g.rows.map((row) => {
              const { s, state } = row;
              const a = agentById(s.agent_id);
              const i = order.get(s.id) ?? 99;
              if (renaming === s.id) return <RenameRow key={s.id} id={s.id} title={s.title} onDone={onRenamed} />;
              const isNew = !state && unread.has(s.id);
              const inWindow = canFloat && windows.some((w) => w.id === s.id);
              return (
                <li key={s.id} className="group/chat relative">
                  <Link
                    href={`/app/s/${s.id}`}
                    prefetch={i < 9 ? true : null}
                    {...preloadOn(s.id)}
                    onClick={(e) => {
                      if (!e.altKey || !canFloat) return;
                      e.preventDefault();
                      openWindow(s.id);
                    }}
                    onContextMenu={(e) => {
                      if (!canFloat) return;
                      e.preventDefault();
                      onMenu(row, { x: e.clientX, y: e.clientY });
                    }}
                    aria-current={pathname === `/app/s/${s.id}` ? 'page' : undefined}
                    title={`${s.title}${a ? `\n${a.name}` : ''}${inApp && i < 9 ? ` (${mac ? '⌘' : 'Ctrl+'}${i + 1})` : ''}`}
                    className="glass-row h-[33px] gap-2.5 pr-3 pl-2 text-[13.5px]"
                  >
                    <AgentAvatar icon={a?.icon} color={a?.color} size={21} mood={state ? (state === 'needs' ? 'waiting' : state === 'working' ? 'working' : 'idle') : s.status === 'failed' ? sessionMood('failed') : 'idle'} still={state !== 'needs' && state !== 'working'} seed={a?.id} />
                    <span className={cx('min-w-0 flex-1 truncate pointer-fine:group-hover/chat:pr-11 pointer-fine:group-focus-within/chat:pr-11', isNew && 'font-medium text-text')}>{s.title}</span>
                    {inWindow && (
                      <span className="flex shrink-0 text-faint pointer-fine:group-hover/chat:hidden pointer-fine:group-focus-within/chat:hidden" title="Open in a window">
                        <span className="sr-only">Open in a window</span>
                        <PictureInPicture2 className="h-[13px] w-[13px]" aria-hidden />
                      </span>
                    )}
                    {state ? (
                      <span className="pointer-fine:group-hover/chat:hidden pointer-fine:group-focus-within/chat:hidden">
                        <StateDot state={state} />
                      </span>
                    ) : isNew ? (
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-text pointer-fine:group-hover/chat:hidden pointer-fine:group-focus-within/chat:hidden" title="New">
                        <span className="sr-only">New</span>
                      </span>
                    ) : null}
                  </Link>
                  {canFloat && (
                    <span className="absolute inset-y-0 right-1 flex items-center opacity-0 group-hover/chat:opacity-100 group-focus-within/chat:opacity-100 pointer-coarse:hidden">
                      <button type="button" onClick={() => openWindow(s.id, windows.find((w) => w.id === s.id)?.mode === 'side' ? 'side' : 'float')} className="rounded-md p-1 text-muted transition-colors hover:text-text" aria-label={inWindow ? `Bring the window with “${s.title}” forward` : `Open “${s.title}” in a floating window`} title={inWindow ? 'Bring its window forward' : `Open in a floating window (${mac ? '⌥' : 'Alt'}-click)`}>
                        <PictureInPicture2 className="h-[15px] w-[15px]" aria-hidden />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          const r = e.currentTarget.getBoundingClientRect();
                          onMenu(row, { x: r.left, y: r.bottom + 4 });
                        }}
                        className="rounded-md p-1 text-muted transition-colors hover:text-text"
                        aria-haspopup="menu"
                        aria-label={`More for “${s.title}”`}
                      >
                        <MoreHorizontal className="h-[15px] w-[15px]" aria-hidden />
                      </button>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
      {groups.length > 0 && (
        <Link href="/app/tasks" prefetch className="glass-row mx-2.5 mb-2 h-8 px-2.5 text-[13px]">
          All tasks
        </Link>
      )}
    </section>
  );
}

/** A chat's name, changed where it is. */
function RenameRow({ id, title, onDone }: { id: string; title: string; onDone: () => void }) {
  const [name, setName] = useState(title);
  const toast = useToast();
  const over = useRef(false);
  const finish = (save: boolean) => {
    if (over.current) return;
    over.current = true;
    const next = name.trim();
    if (save && next && next !== title) void api(`/api/sessions/${id}`, { method: 'PATCH', body: { title: next } }).catch((e: Error) => toast(e.message, 'error'));
    onDone();
  };
  return (
    <li>
      <input
        autoFocus
        value={name}
        maxLength={120}
        aria-label="Task title"
        onFocus={(e) => e.target.select()}
        onChange={(e) => setName(e.target.value)}
        onBlur={() => finish(true)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) finish(true);
          if (e.key === 'Escape') finish(false);
        }}
        className="h-[33px] w-full rounded-[9px] border border-border-strong bg-surface px-2.5 text-[13.5px] text-text focus:outline-none"
      />
    </li>
  );
}

/** Your agents' faces in a row: who's working, who needs you, one click to each. Down the rail when it's collapsed. */
function Faces({ rail }: { rail: boolean }) {
  const pathname = usePathname();
  const { agents, agentsLoading, active, approvals } = useApp();
  const asked = new Set(approvals.map((a) => a.session_id));
  const live = new Map<string, 'waiting' | 'running'>();
  for (const s of active) {
    if (s.archived_at || s.status === 'paused') continue;
    if (s.status === 'waiting' || asked.has(s.id)) live.set(s.agent_id, 'waiting');
    else if (!live.has(s.agent_id)) live.set(s.agent_id, 'running');
  }
  return (
    <div className="wren-faces mt-3 rail:mx-2.5 rail:mt-2.5 rail:border-t rail:border-[var(--glass-line)] rail:pt-2.5" role="group" aria-label="Agents">
      <div className="flex items-center gap-0.5 overflow-x-auto px-2.5 scrollbar-none rail:flex-col rail:gap-1 rail:overflow-visible rail:px-0">
        {agents.map((a) => (
          <Link
            key={a.id}
            href={`/app/agents/${a.id}`}
            data-glide
            prefetch
            aria-current={pathname === `/app/agents/${a.id}` ? 'page' : undefined}
            aria-label={a.name}
            data-tip={a.name}
            title={rail ? undefined : a.name}
            className="glass-row h-9 w-9 shrink-0 justify-center"
          >
            <AgentAvatar icon={a.icon} color={a.color} size={25} live={live.get(a.id) ?? null} seed={a.id} />
          </Link>
        ))}
        {!agentsLoading && (
          <Link href="/app/agents/new" data-glide aria-current={pathname === '/app/agents/new' ? 'page' : undefined} data-tip="New agent" title={rail ? undefined : 'New agent'} className={cx('glass-row h-9 shrink-0 justify-center gap-2 text-[13px]', agents.length ? 'w-9' : 'px-2.5 rail:w-9')} aria-label="New agent">
            <Plus className="h-4 w-4" aria-hidden />
            {!agents.length && <span className="rail:hidden">Make your first agent</span>}
          </Link>
        )}
      </div>
    </div>
  );
}

/** Collapses the desktop sidebar to an icon rail, or expands it again. */
function SidebarToggle() {
  const collapsed = usePaneCollapsed('sidebar');
  const mac = useIsMac();
  const label = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
  return (
    <button type="button" data-glide onClick={() => togglePane('sidebar')} aria-label={label} aria-expanded={!collapsed} title={collapsed ? undefined : `${label} (${mac ? '⌘' : 'Ctrl+'}\\)`} data-tip={`${label} (${mac ? '⌘' : 'Ctrl+'}\\)`} className="icon-btn">
      <PanelLeftClose className="h-[17px] w-[17px] rail:hidden" aria-hidden />
      <PanelLeftOpen className="hidden h-[17px] w-[17px] rail:block" aria-hidden />
    </button>
  );
}

/** Opens the search palette; shows its shortcut. */
function SearchButton() {
  const mac = useIsMac();
  return (
    <button type="button" data-glide onClick={openPalette} aria-keyshortcuts={mac ? 'Meta+K' : 'Control+K'} data-tip={`Search (${mac ? '⌘K' : 'Ctrl K'})`} className="glass-row h-[33px] w-full gap-3 px-2.5 text-[13.5px] rail:mx-auto rail:h-9 rail:w-9 rail:justify-center rail:px-0">
      <Search className="h-4 w-4 shrink-0" aria-hidden />
      <span className="flex-1 text-left rail:sr-only">Search</span>
      <kbd className="font-sans text-[11.5px] text-faint rail:hidden pointer-coarse:hidden">{mac ? '⌘K' : 'Ctrl K'}</kbd>
    </button>
  );
}

/** Who is signed in, and what belongs to the account rather than to the work: opens upward. */
function Account({ rail }: { rail: boolean }) {
  const { devices, email, guest, profile } = useApp();
  const hasWhatsNew = useHasWhatsNew();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const online = devices.filter(isLiveDevice);
  const computers = !devices.length ? 'No computer linked' : online.length ? `${online.map((d) => d.name).join(', ')} online` : `${devices.length} computer${devices.length > 1 ? 's' : ''} offline`;
  const name = profile?.display_name || email || 'Guest';
  const item = 'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13.5px] transition-colors hover:bg-[var(--glass-hover)] focus:outline-none focus-visible:bg-[var(--glass-hover)]';
  const close = () => setOpen(false);
  return (
    <div ref={box} className="relative min-w-0 flex-1 rail:flex-none">
      {open && (
        <MenuPanel label="Account" opener={box} beside={rail} onClose={close} className="w-[244px]">
          <p className="truncate px-2.5 pt-1.5 pb-2 text-[12.5px] text-muted" title={email || undefined}>
            {guest ? 'Using Wren without an account' : email}
          </p>
          {guest && (
            <Link role="menuitem" href={GUEST_SIGNUP} onClick={close} className={item}>
              <UserPlus className="h-4 w-4 shrink-0 text-muted" aria-hidden />
              Create an account
            </Link>
          )}
          <Link role="menuitem" href="/app/connections#devices" onClick={close} className={item}>
            <Monitor className="h-4 w-4 shrink-0 text-muted" aria-hidden />
            <span className="min-w-0 flex-1 truncate">{computers}</span>
            {devices.length > 0 && <span aria-hidden className={cx('h-2 w-2 shrink-0 rounded-full', online.length ? 'bg-success' : 'bg-border-strong')} />}
          </Link>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              close();
              openWhatsNew();
            }}
            className={item}
          >
            <Sparkles className="h-4 w-4 shrink-0 text-muted" aria-hidden />
            <span className="flex-1">What’s new</span>
            {hasWhatsNew && <span className="h-2 w-2 shrink-0 rounded-full bg-text" aria-label="New update notes" />}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              close();
              openShortcuts();
            }}
            className={item}
          >
            <Keyboard className="h-4 w-4 shrink-0 text-muted" aria-hidden />
            Keyboard shortcuts
          </button>
          {guest ? (
            // No way to sign out: nothing could open this profile again.
            <Link role="menuitem" href="/login" onClick={close} className={item}>
              <LogIn className="h-4 w-4 shrink-0 text-muted" aria-hidden />
              Sign in to an account
            </Link>
          ) : (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                close();
                void signOutHere();
              }}
              className={item}
            >
              <LogOut className="h-4 w-4 shrink-0 text-muted" aria-hidden />
              Sign out
            </button>
          )}
        </MenuPanel>
      )}
      <button type="button" data-glide onClick={() => setOpen((v) => !v)} aria-haspopup="menu" aria-expanded={open} aria-label={`Account: ${name}. ${computers}`} data-tip={name} title={rail ? undefined : email || undefined} className="glass-row h-11 w-full gap-2.5 px-2 text-left rail:h-9 rail:w-9 rail:justify-center rail:px-0">
        <span data-glide-mark className="glass-raised relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold">
          {(name ?? '?').slice(0, 1).toUpperCase()}
          {hasWhatsNew && <span aria-hidden className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-text" />}
        </span>
        <span className="min-w-0 flex-1 rail:hidden">
          <span className="block truncate text-[13px] leading-tight font-medium text-text">{name}</span>
          <span className="mt-0.5 flex items-center gap-1.5 text-[11.5px] leading-tight text-muted">
            {devices.length > 0 && <span aria-hidden className={cx('h-1.5 w-1.5 shrink-0 rounded-full', online.length ? 'bg-success' : 'bg-border-strong')} />}
            <span className="truncate">{online.length ? online.map((d) => d.name).join(', ') : computers}</span>
          </span>
        </span>
        <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-faint rail:hidden" aria-hidden />
      </button>
    </div>
  );
}

export function SidebarContent({ collapsible = false }: { collapsible?: boolean }) {
  const pathname = usePathname();
  const { desktop: deskStatus } = useApp();
  const inbox = useInboxCount();
  const toast = useToast();
  const openWindow = useOpenWindow();
  const canSide = useRoomFor(SIDE_FROM);
  const canFloat = useRoomFor(WINDOWS_FROM);
  const rail = usePaneCollapsed('sidebar') && collapsible;
  const settingsOpen = useSettingsAt() !== null;
  const isOn = (n: (typeof NAV)[number]) => (n.exact ? pathname === n.href : pathname.startsWith(n.href));
  // Only as the user left it: held open by the page you're on, "Less" did nothing there. That page keeps its own row.
  const more = useMore();
  const [menu, setMenu] = useState<{ row: ChatRow; at: { x: number; y: number } } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);

  const archive = async (id: string) => {
    const set = (archived: boolean) => api(`/api/sessions/${id}`, { method: 'PATCH', body: { archived } });
    try {
      await set(true);
      toast('Archived', 'success', { label: 'Undo', run: () => set(false).then(() => toast('Moved back to your tasks', 'success'), (e: Error) => toast(e.message, 'error')) });
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const menuItems = (s: ChatRow['s']): MenuItem[] => [
    { label: 'Open in a floating window', icon: PictureInPicture2, onSelect: () => openWindow(s.id) },
    ...(canSide ? [{ label: 'Open at the side', icon: PanelRight, onSelect: () => openWindow(s.id, 'side') }] : []),
    { label: 'Rename', icon: Pencil, onSelect: () => setRenaming(s.id) },
    { label: 'Archive', icon: Archive, onSelect: () => void archive(s.id) },
  ];

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between gap-2 pt-3 pr-2.5 pb-2 pl-4 rail:flex-col rail:gap-3 rail:px-0 rail:pt-4 rail:pb-2 lg:[:root:not([data-titlebar])_&]:pt-4">
        <Link href="/app" data-glide aria-label="Wren home" className="flex rounded-lg">
          <Logo className="rail:hidden" />
          <WrenMark className="hidden rail:block" />
        </Link>
        {collapsible && <SidebarToggle />}
      </div>
      <div className="px-2.5 pt-1 rail:px-0">
        <div data-glide className="glass-raised mb-1.5 flex h-[38px] items-center rounded-[11px] rail:mx-auto rail:h-9 rail:w-9">
          <Link href="/app?compose=1" prefetch aria-label="New task" data-tip="New task" className="flex h-full min-w-0 flex-1 items-center gap-3 rounded-[inherit] pl-2.5 text-[13.5px] font-medium rail:justify-center rail:pl-0">
            <Plus className="h-4 w-4 shrink-0" strokeWidth={2.4} aria-hidden /> <span className="rail:sr-only">New task</span>
          </Link>
          {canFloat && (
            <button type="button" onClick={() => openChatWindow(NEW_CHAT)} className="mr-1 rounded-lg p-1.5 text-muted transition-colors hover:text-text rail:hidden" aria-label="New task in a floating window" title="New task in a floating window">
              <PictureInPicture2 className="h-[15px] w-[15px]" aria-hidden />
            </button>
          )}
        </div>
        <SearchButton />
      </div>
      {/* The pages, the agents and the chats scroll together, so a short window never leaves one of them a sliver.
          The edges fade while there is more that way. */}
      <div className="scroll-fade min-h-0 flex-1 overflow-y-auto pt-px pb-2 scrollbar-thin rail:scrollbar-none">
        <nav className="space-y-px px-2.5 rail:space-y-0.5" aria-label="Main">
          {NAV.filter((n) => !n.foot).map((n) => (
            <Link
              key={n.href}
              href={n.href}
              data-glide
              // Prefetched whole (page and its code), not just the layout: every app page is dynamic, and
              // without this a click waited for the server twice (the page, then its code) before anything moved.
              prefetch
              aria-current={isOn(n) ? 'page' : undefined}
              data-tip={n.label}
              className={cx('glass-row relative h-[33px] gap-3 px-2.5 text-[13.5px] rail:mx-auto rail:h-9 rail:w-9 rail:justify-center rail:px-0 rail:[@media(max-height:760px)]:h-7', n.more && !more && !isOn(n) && 'hidden rail:flex')}
            >
              <n.icon className="h-4 w-4 shrink-0" aria-hidden />
              <span className="flex-1 rail:sr-only">{n.label}</span>
              {n.badge && inbox > 0 && (
                <span className="rounded-full bg-primary px-1.5 text-[11px] leading-[18px] font-semibold text-primary-fg tabular-nums rail:absolute rail:top-0 rail:right-0 rail:px-1 rail:text-[9.5px] rail:leading-[14px]" aria-label={`${inbox} new`}>
                  {badge(inbox)}
                </span>
              )}
            </Link>
          ))}
          <button type="button" onClick={() => setMore(!more)} aria-expanded={more} className="glass-row h-[33px] w-full gap-3 px-2.5 text-[13.5px] rail:hidden">
            <ChevronDown className={cx('h-4 w-4 shrink-0 transition-transform duration-200', more && 'rotate-180')} aria-hidden />
            <span className="flex-1 text-left">{more ? 'Less' : 'More'}</span>
          </button>
        </nav>
        <Faces rail={rail} />
        <Chats onMenu={(row, at) => setMenu({ row, at })} renaming={renaming} onRenamed={() => setRenaming(null)} />
      </div>
      <div className="p-2 rail:px-0">
        {deskStatus?.update?.ready && (
          <Link href="/app/settings#updates" data-glide onClick={notifySettingsLocation} data-tip={`Update ${deskStatus.update.version} ready`} className="glass-raised mb-1.5 flex w-full items-center gap-2.5 rounded-[11px] px-2.5 py-2 text-[13px] font-medium rail:mx-auto rail:h-9 rail:w-9 rail:justify-center rail:p-0">
            <ArrowDownToLine className="h-4 w-4 shrink-0" aria-hidden />
            <span className="flex-1 truncate text-left rail:sr-only">Update {deskStatus.update.version} ready</span>
          </Link>
        )}
        <div className="flex items-center gap-1 rail:flex-col">
          <Account rail={rail} />
          {NAV.filter((n) => n.foot).map((n) => (
            <Link key={n.href} href={n.href} data-glide prefetch aria-label={n.label} data-tip={n.label} title={rail ? undefined : n.label} aria-current={isOn(n) ? 'page' : undefined} aria-haspopup={canFloat ? 'dialog' : undefined} aria-expanded={canFloat ? settingsOpen : undefined} className="glass-row h-9 w-9 shrink-0 justify-center">
              <n.icon className="h-[17px] w-[17px]" aria-hidden />
            </Link>
          ))}
        </div>
      </div>
      {menu && <PointMenu at={menu.at} items={menuItems(menu.row.s)} onClose={() => setMenu(null)} label={`“${menu.row.s.title}”`} />}
    </div>
  );
}
