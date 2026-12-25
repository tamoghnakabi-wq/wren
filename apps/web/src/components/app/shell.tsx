'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { ArrowDownToLine, Bell, CalendarClock, FolderOpen, Gauge, Home, Inbox, LayoutGrid, LogOut, Menu, Monitor, PanelLeftClose, PanelLeftOpen, Plug, Plus, Search, Settings, Sparkles, Target, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Logo, WrenMark } from '../brand';
import { AgentAvatar } from '../agent-avatar';
import { cx, Dialog } from '../ui';
import { useApp } from './provider';
import { safeNext } from '@/lib/next-path';
import { supabase } from '@/lib/client/supabase';
import { isLiveDevice } from '@/lib/client/types';
import { paneShortcut, togglePane, usePaneCollapsed } from '@/lib/client/layout';
import { forgetPushHere, PushPrompt } from './push';
import { DesktopLinkBanner } from './desktop-link';
import { ChatGPTWelcome } from './chatgpt-ui';
import { openWhatsNew, useHasWhatsNew, WhatsNew } from './whats-new';
import { CommandPalette, openPalette, usePaletteRequests } from './command-palette';
import { SHORTCUTS_EVENT, shortcutList, useShortcuts } from './shortcuts';
import { usePageName } from '@/lib/client/page-name';
import { preloadTask } from '@/lib/client/task-queries';
import { desktop } from '@/lib/client/desktop';
import { notifySettingsLocation } from '@/lib/client/settings-sections';
import type { Approval, Session } from '@/lib/client/types';

const NAV = [
  { href: '/app', label: 'Home', icon: Home, exact: true },
  { href: '/app/inbox', label: 'Inbox', icon: Inbox, badge: 'inbox' as const },
  { href: '/app/agents', label: 'Agents', icon: LayoutGrid },
  { href: '/app/files', label: 'Files', icon: FolderOpen },
  { href: '/app/goals', label: 'Goals', icon: Target },
  { href: '/app/schedules', label: 'Schedules', icon: CalendarClock },
  { href: '/app/connections', label: 'Connections', icon: Plug },
  { href: '/app/usage', label: 'Usage', icon: Gauge },
  { href: '/app/settings', label: 'Settings', icon: Settings },
];

function useInboxCount() {
  const { approvals, unread } = useApp();
  return approvals.length + unread;
}

/** Count badge text: very large numbers read as 99+. */
const badge = (n: number) => (n > 99 ? '99+' : String(n));

/** Active tasks the sidebar lists at most (⌘1–⌘9 open the first nine in the desktop app). */
const ACTIVE_SHOWN = 6;

type ActiveState = 'needs' | 'working' | 'queued' | 'paused';

/**
 * The sidebar's active tasks, in the order shown: the ones waiting for you first (a question, a card or an
 * approval), then working, then waiting to start, then paused; newest activity first within each.
 */
function orderActive(active: Session[], approvals: Approval[]): { s: Session; state: ActiveState }[] {
  const asked = new Set(approvals.map((a) => a.session_id));
  const state = (s: Session): ActiveState => (s.status === 'waiting' || asked.has(s.id) ? 'needs' : s.status === 'running' ? 'working' : s.status === 'queued' ? 'queued' : 'paused');
  const rank: Record<ActiveState, number> = { needs: 0, working: 1, queued: 2, paused: 3 };
  return active
    .filter((s) => !s.archived_at)
    .map((s) => ({ s, state: state(s) }))
    .sort((a, b) => rank[a.state] - rank[b.state] || Date.parse(b.s.last_event_at) - Date.parse(a.s.last_event_at));
}

export function Shell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [drawer, setDrawer] = useState(false);
  const [drawerFor, setDrawerFor] = useState(pathname);
  // Navigating closes the menu (adjusted during render rather than in an effect).
  if (drawerFor !== pathname) {
    setDrawerFor(pathname);
    setDrawer(false);
  }
  const fullBleed = pathname.startsWith('/app/s/') || pathname.startsWith('/app/page/') || pathname.startsWith('/app/compare/');
  const closeDrawer = useCallback(() => setDrawer(false), []);
  const [palette, setPalette] = useState(false);
  const closePalette = useCallback(() => setPalette(false), []);
  const [shortcuts, setShortcuts] = useState(false);
  const showShortcuts = useCallback(() => setShortcuts(true), []);
  useEffect(() => {
    window.addEventListener(SHORTCUTS_EVENT, showShortcuts);
    return () => window.removeEventListener(SHORTCUTS_EVENT, showShortcuts);
  }, [showShortcuts]);
  const { active, approvals, agents } = useApp();
  const inbox = useInboxCount();
  const activeIds = useMemo(() => orderActive(active, approvals).map((x) => x.s.id), [active, approvals]);
  useShortcuts(activeIds, showShortcuts);
  usePaletteRequests(() => {
    setDrawer(false);
    setPalette(true);
  });

  // SPA navigation triggered by the desktop main process (notification clicks, tray items, deep links, ⌘N).
  useEffect(() => {
    const onNav = (e: Event) => {
      const target = (e as CustomEvent<unknown>).detail;
      if (typeof target === 'string') {
        const safe = safeNext(target, '/app');
        router.push(safe);
        if (safe.startsWith('/app/settings')) notifySettingsLocation();
      }
    };
    window.addEventListener('wren:navigate', onNav);
    return () => window.removeEventListener('wren:navigate', onNav);
  }, [router]);

  // Dynamic browser tab / window title with unread prefix and current page or task name.
  const named = usePageName(pathname);
  useEffect(() => {
    const prefix = inbox > 0 ? `(${inbox > 99 ? '99+' : inbox}) ` : '';
    let label = '';
    if (pathname.startsWith('/app/s/')) {
      const sid = pathname.slice('/app/s/'.length).split('/')[0];
      const match = active.find((s) => s.id === sid);
      label = named || match?.title || 'Task';
    } else if (pathname.startsWith('/app/page/')) {
      label = named || 'Page';
    } else if (pathname.startsWith('/app/compare/')) {
      label = named || 'Two answers';
    } else if (pathname.startsWith('/app/agents/')) {
      const aid = pathname.slice('/app/agents/'.length).split('/')[0];
      label = aid === 'new' ? 'New agent' : agents.find((a) => a.id === aid)?.name || 'Agent';
    } else if (pathname.startsWith('/app/tasks')) {
      label = 'Tasks';
    } else if (pathname.startsWith('/app/summary')) {
      label = 'Morning summary';
    } else {
      const nav = NAV.find((n) => (n.exact ? pathname === n.href : pathname.startsWith(n.href)));
      label = nav && nav.href !== '/app' ? nav.label : '';
    }
    const title = label ? `${prefix}${label} · Wren` : `${prefix}Wren`;
    const apply = () => {
      if (document.title !== title) document.title = title;
    };
    apply();
    // Next puts the layout's own title ("App · Wren") in a moment after a page opens: ours goes back over it.
    const watch = new MutationObserver(apply);
    watch.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => watch.disconnect();
  }, [pathname, named, inbox, active, agents]);

  // A file dropped beside a message box would open in this tab, in place of Wren: nothing happens instead.
  useEffect(() => {
    const miss = (e: DragEvent) => {
      if (e.defaultPrevented || !e.dataTransfer?.types.includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'none';
    };
    window.addEventListener('dragover', miss);
    window.addEventListener('drop', miss);
    return () => {
      window.removeEventListener('dragover', miss);
      window.removeEventListener('drop', miss);
    };
  }, []);

  // ⌘\ / Ctrl+\ collapses the sidebar; ⇧ also: the task details.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const pane = paneShortcut(e);
      if (!pane) return;
      e.preventDefault();
      togglePane(pane);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="flex min-h-dvh">
      <a href="#main" className="sr-only z-[70] rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-fg focus:not-sr-only focus:fixed focus:top-[calc(var(--wren-titlebar)+0.75rem)] focus:left-3">
        Skip to content
      </a>
      <aside className="wren-sidebar sticky top-0 z-20 hidden h-dvh w-[264px] shrink-0 flex-col border-r border-border bg-bg-subtle/60 pt-[var(--wren-titlebar)] transition-[width] duration-200 ease-out motion-reduce:transition-none lg:flex rail:w-[68px]">
        <SidebarContent collapsible />
        <RailTips />
      </aside>

      {drawer && <Drawer onClose={closeDrawer} />}

      <div className="flex min-w-0 flex-1 flex-col pt-[var(--wren-titlebar)] lg:pt-0">
        {!fullBleed && <MobileTopBar onMenu={() => setDrawer(true)} />}
        <main id="main" tabIndex={-1} className={cx('flex-1 focus:outline-none', fullBleed ? '' : 'px-4 pt-4 pb-28 sm:px-6 lg:px-10 lg:pt-10 lg:pb-12')}>
          <div className={cx(fullBleed ? '' : 'mx-auto w-full max-w-5xl')}>
            {!fullBleed && <DesktopLinkBanner />}
            {children}
          </div>
        </main>
        {!fullBleed && <MobileTabBar />}
      </div>
      <PushPrompt />
      <ChatGPTWelcome />
      <WhatsNew />
      <CommandPalette open={palette} onClose={closePalette} />
      {shortcuts && <ShortcutsDialog onClose={() => setShortcuts(false)} />}
    </div>
  );
}

/** Every keyboard shortcut (`?`, or the palette's "Keyboard shortcuts"). */
function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  const mac = useIsMac();
  const inApp = useSyncExternalStore(noSubscribe, () => !!desktop(), () => false);
  const list = shortcutList(mac, inApp);
  const groups = [...new Set(list.map((x) => x.group))];
  return (
    <Dialog open onClose={onClose} title="Keyboard shortcuts">
      <div className="space-y-5">
        {groups.map((g) => (
          <section key={g}>
            <h3 className="mb-1.5 text-[12px] font-medium text-faint">{g}</h3>
            <dl className="divide-y divide-border">
              {list
                .filter((x) => x.group === g)
                .map((x) => (
                  <div key={x.keys} className="flex items-center justify-between gap-4 py-2 text-sm">
                    <dt className="text-muted">{x.what}</dt>
                    <dd>
                      <kbd className="rounded-md border border-border bg-bg-subtle px-1.5 py-0.5 font-sans text-[12px] whitespace-nowrap text-text">{x.keys}</kbd>
                    </dd>
                  </div>
                ))}
            </dl>
          </section>
        ))}
      </div>
    </Dialog>
  );
}

/** Dot for an active task's state: amber is only ever "needs you". */
function StateDot({ state }: { state: ActiveState }) {
  const label = { needs: 'Needs you', working: 'Working', queued: 'Waiting to start', paused: 'Paused' }[state];
  return (
    <span className="relative flex h-2 w-2 shrink-0" title={label}>
      <span className="sr-only">{label}</span>
      {state === 'working' && <span aria-hidden className="absolute inset-0 animate-wren-pulse rounded-full bg-success" />}
      <span aria-hidden className={cx('relative h-2 w-2 rounded-full', state === 'needs' ? 'bg-lamp' : state === 'working' ? 'bg-success' : state === 'queued' ? 'border border-border-strong' : 'bg-border-strong')} />
    </span>
  );
}

/**
 * The tasks going on now, one click away (as T3 Code's thread list is): the ones that need you first. Each is
 * prefetched, and its conversation loaded when the pointer rests on it, so it opens at once.
 */
function ActiveTasks({ pathname }: { pathname: string }) {
  const { active, approvals, agentById } = useApp();
  const mac = useIsMac();
  const inApp = useSyncExternalStore(noSubscribe, () => !!desktop(), () => false);
  const list = useMemo(() => orderActive(active, approvals), [active, approvals]);
  if (!list.length) return null;
  const shown = list.slice(0, ACTIVE_SHOWN);
  return (
    <section aria-label="Active tasks" className="mt-6 rail:hidden">
      <div className="flex items-center justify-between px-6 text-[13px] font-semibold text-muted">
        <span>
          Active <span className="font-normal text-faint tabular-nums">{list.length}</span>
        </span>
        <Link href="/app/tasks" prefetch className="rounded px-1 text-[12px] font-normal text-faint transition-colors hover:bg-surface hover:text-text">
          All
        </Link>
      </div>
      <ul className="mt-1.5 space-y-0.5 px-3">
        {shown.map(({ s, state }, i) => {
          const on = pathname === `/app/s/${s.id}`;
          const a = agentById(s.agent_id);
          return (
            <li key={s.id}>
              <Link
                href={`/app/s/${s.id}`}
                prefetch
                onPointerEnter={() => preloadTask(s.id)}
                onFocus={() => preloadTask(s.id)}
                aria-current={on ? 'page' : undefined}
                title={`${s.title}${a ? ` · ${a.name}` : ''}${inApp && i < 9 ? ` (${mac ? '⌘' : 'Ctrl+'}${i + 1})` : ''}`}
                className={cx('flex items-center gap-2.5 rounded-lg px-3 py-1.5 text-[13px] transition-colors', on ? 'bg-surface font-medium text-text shadow-sm' : 'text-muted hover:bg-surface/70 hover:text-text')}
              >
                <StateDot state={state} />
                <span className="min-w-0 flex-1 truncate">{s.title}</span>
                {a && <AgentAvatar icon={a.icon} color={a.color} size={18} still seed={a.id} />}
              </Link>
            </li>
          );
        })}
      </ul>
      {list.length > shown.length && (
        <Link href="/app/tasks" prefetch className="mx-3 mt-0.5 block rounded-lg px-3 py-1 text-[12.5px] text-faint transition-colors hover:bg-surface/70 hover:text-text">
          {list.length - shown.length} more
        </Link>
      )}
    </section>
  );
}

/** The phone menu: a modal panel that slides in, closes on Escape or a tap outside, and returns focus. */
function Drawer({ onClose }: { onClose: () => void }) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    panel.current?.querySelector<HTMLElement>('a, button')?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key !== 'Tab' || !panel.current) return;
      // Keep Tab inside the menu while it is open.
      const f = Array.from(panel.current.querySelectorAll<HTMLElement>('a[href], button:not([disabled])'));
      if (!f.length) return;
      if (e.shiftKey && document.activeElement === f[0]) {
        e.preventDefault();
        f[f.length - 1].focus();
      } else if (!e.shiftKey && document.activeElement === f[f.length - 1]) {
        e.preventDefault();
        f[0].focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
      opener?.focus();
    };
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 lg:hidden" role="dialog" aria-modal="true" aria-label="Menu">
      <div className="fade-in absolute inset-0 bg-black/40 backdrop-blur-[1px]" onClick={onClose} />
      <aside ref={panel} className="drawer-in absolute inset-y-0 left-0 flex w-[84%] max-w-[300px] flex-col bg-bg shadow-pop" style={{ paddingTop: 'max(env(safe-area-inset-top), var(--wren-titlebar))' }}>
        <button className="absolute top-4 right-3 z-10 rounded-lg p-1.5 text-muted transition-colors hover:bg-bg-subtle hover:text-text" style={{ marginTop: 'max(env(safe-area-inset-top), var(--wren-titlebar))' }} onClick={onClose} aria-label="Close menu">
          <X className="h-5 w-5" />
        </button>
        <SidebarContent />
      </aside>
    </div>
  );
}

/**
 * The label beside a rail icon on hover or keyboard focus: whatever has `data-tip`, only while the sidebar is a
 * rail. One label placed over the page, because the rail's middle scrolls and would cut off one drawn inside it.
 */
function RailTips() {
  const collapsed = usePaneCollapsed('sidebar');
  const anchor = useRef<HTMLSpanElement>(null);
  const [tip, setTip] = useState<{ text: string; top: number; left: number } | null>(null);
  useEffect(() => {
    const bar = anchor.current?.closest('aside');
    if (!bar || !collapsed) return;
    const show = (e: Event) => {
      const el = (e.target as Element).closest<HTMLElement>('[data-tip]');
      if (!el || (e.type === 'focusin' && !el.matches(':focus-visible'))) return setTip(null);
      const r = el.getBoundingClientRect();
      setTip({ text: el.dataset.tip!, top: r.top + r.height / 2, left: bar.getBoundingClientRect().right + 8 });
    };
    const hide = () => setTip(null);
    const showOn = ['pointerover', 'focusin'] as const;
    const hideOn = ['pointerleave', 'focusout', 'pointerdown'] as const;
    for (const t of showOn) bar.addEventListener(t, show);
    for (const t of hideOn) bar.addEventListener(t, hide);
    bar.addEventListener('scroll', hide, true); // the middle's own scrolling doesn't bubble
    return () => {
      for (const t of showOn) bar.removeEventListener(t, show);
      for (const t of hideOn) bar.removeEventListener(t, hide);
      bar.removeEventListener('scroll', hide, true);
      setTip(null);
    };
  }, [collapsed]);
  return (
    <span ref={anchor} aria-hidden>
      {tip && (
        <span className="fade-in pointer-events-none fixed z-50 -translate-y-1/2 rounded-md bg-primary px-2 py-1 text-[12px] font-medium whitespace-nowrap text-primary-fg shadow-pop" style={{ top: tip.top, left: tip.left }}>
          {tip.text}
        </span>
      )}
    </span>
  );
}

function noSubscribe() {
  return () => {};
}
/** For shortcut hints: ⌘ on a Mac, Ctrl elsewhere (decided after hydration). */
export function useIsMac() {
  return useSyncExternalStore(noSubscribe, () => /Mac|iPhone|iPad/.test(navigator.platform), () => true);
}

/** Collapses the desktop sidebar to an icon rail, or expands it again. */
function SidebarToggle() {
  const collapsed = usePaneCollapsed('sidebar');
  const mac = useIsMac();
  const label = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
  return (
    <button
      type="button"
      onClick={() => togglePane('sidebar')}
      aria-label={label}
      aria-expanded={!collapsed}
      title={collapsed ? undefined : `${label} (${mac ? '⌘' : 'Ctrl+'}\\)`}
      data-tip={`${label} (${mac ? '⌘' : 'Ctrl+'}\\)`}
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-faint transition-colors hover:bg-surface hover:text-text"
    >
      <PanelLeftClose className="h-4 w-4 rail:hidden" aria-hidden />
      <PanelLeftOpen className="hidden h-4 w-4 rail:block" aria-hidden />
    </button>
  );
}

/** Opens the search palette; shows its shortcut. */
function SearchButton() {
  const mac = useIsMac();
  return (
    <button
      type="button"
      onClick={openPalette}
      aria-keyshortcuts={mac ? 'Meta+K' : 'Control+K'}
      data-tip={`Search (${mac ? '⌘K' : 'Ctrl K'})`}
      className="mt-2 flex h-9 w-full items-center gap-3 rounded-lg border border-border bg-surface/60 px-3 text-sm text-muted transition-colors hover:bg-surface hover:text-text rail:mx-auto rail:h-10 rail:w-10 rail:justify-center rail:px-0"
    >
      <Search className="h-4 w-4 shrink-0" aria-hidden />
      <span className="flex-1 text-left rail:sr-only">Search</span>
      <kbd className="font-sans text-[11px] text-faint rail:hidden">{mac ? '⌘K' : 'Ctrl K'}</kbd>
    </button>
  );
}

function SidebarContent({ collapsible = false }: { collapsible?: boolean }) {
  const pathname = usePathname();
  const router = useRouter();
  const { agents, agentsLoading, active, approvals, devices, desktop: deskStatus, email, profile } = useApp();
  const inbox = useInboxCount();
  const hasWhatsNew = useHasWhatsNew();
  const rail = usePaneCollapsed('sidebar') && collapsible;
  const asked = new Set(approvals.map((a) => a.session_id));
  const liveAgents = new Map<string, 'waiting' | 'running'>();
  for (const s of active) {
    if (s.archived_at || s.status === 'paused') continue;
    if (s.status === 'waiting' || asked.has(s.id)) liveAgents.set(s.agent_id, 'waiting');
    else if (!liveAgents.has(s.agent_id)) liveAgents.set(s.agent_id, 'running');
  }
  const online = devices.filter(isLiveDevice);
  const deviceLabel = online.length ? online.map((d) => d.name).join(', ') : `${devices.length} computer${devices.length > 1 ? 's' : ''} offline`;

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between gap-2 px-5 pt-5 pb-4 rail:flex-col rail:px-0 rail:pb-3">
        <Link href="/app" aria-label="Wren home" className="rounded-lg">
          <Logo className="rail:hidden" />
          <WrenMark className="hidden rail:block" />
        </Link>
        {collapsible && <SidebarToggle />}
      </div>
      <div className="px-3 rail:px-0">
        <Link href="/app?compose=1" prefetch aria-label="New task" data-tip="New task" className="flex h-10 items-center justify-center gap-2 rounded-xl bg-primary text-sm font-medium text-primary-fg shadow-sm transition hover:opacity-90 rail:mx-auto rail:w-10">
          <Plus className="h-4 w-4 shrink-0" aria-hidden /> <span className="rail:sr-only">New task</span>
        </Link>
        <SearchButton />
      </div>
      {/* The menu, the active tasks and the agents scroll together: when each had its own room, a short window (or a
          few active tasks) left the agents a sliver of theirs. The edges fade while there is more that way. */}
      <div className="scroll-fade mt-1 min-h-0 flex-1 overflow-y-auto py-2 scrollbar-thin rail:scrollbar-none">
        <nav className="space-y-0.5 px-3 rail:px-2.5" aria-label="Main">
          {NAV.map((n) => {
            const on = n.exact ? pathname === n.href : pathname.startsWith(n.href);
            return (
              <Link
                key={n.href}
                href={n.href}
                // Prefetched whole (page and its code), not just the layout: every app page is dynamic, and
                // without this a click waited for the server twice (the page, then its code) before anything moved.
                prefetch
                aria-current={on ? 'page' : undefined}
                data-tip={n.label}
                className={cx('relative flex h-9 items-center gap-3 rounded-lg px-3 text-sm transition-colors rail:h-8 rail:justify-center rail:px-0 rail:[@media(max-height:760px)]:h-7', on ? 'bg-surface font-medium text-text shadow-sm' : 'text-muted hover:bg-surface/70 hover:text-text')}
              >
                <n.icon className="h-4 w-4 shrink-0" aria-hidden />
                <span className="flex-1 rail:sr-only">{n.label}</span>
                {n.badge && inbox > 0 && (
                  <span className="rounded-full bg-brand-solid px-1.5 text-[11px] font-semibold text-brand-fg tabular-nums rail:absolute rail:top-0.5 rail:right-1 rail:px-1 rail:text-[9.5px] rail:leading-[14px]" aria-label={`${inbox} new`}>
                    {badge(inbox)}
                  </span>
                )}
              </Link>
            );
          })}
        </nav>
        <ActiveTasks pathname={pathname} />
        <div className="mt-6 flex items-center justify-between px-6 text-[13px] font-semibold text-muted rail:mx-2.5 rail:mt-2.5 rail:border-t rail:border-border rail:px-0 rail:pt-2.5">
          <span className="rail:sr-only">Agents</span>
          <Link href="/app/agents/new" className="rounded p-0.5 transition-colors hover:bg-surface hover:text-text rail:hidden" aria-label="New agent">
            <Plus className="h-3.5 w-3.5" aria-hidden />
          </Link>
        </div>
        <div className="mt-1.5 space-y-0.5 px-3 rail:mt-0 rail:px-2.5">
          {agents.map((a) => (
            <Link
              key={a.id}
              href={`/app/agents/${a.id}`}
              prefetch
              aria-current={pathname === `/app/agents/${a.id}` ? 'page' : undefined}
              data-tip={a.name}
              title={collapsible && !rail ? a.name : undefined}
              className={cx('flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm transition-colors rail:justify-center rail:px-0', pathname === `/app/agents/${a.id}` ? 'bg-surface font-medium shadow-sm' : 'text-muted hover:bg-surface/70 hover:text-text')}
            >
              <AgentAvatar icon={a.icon} color={a.color} size={24} live={liveAgents.get(a.id) ?? null} seed={a.id} />
              <span className="truncate rail:sr-only">{a.name}</span>
            </Link>
          ))}
          {!agents.length && !agentsLoading && <p className="px-3 py-1 text-[13px] text-faint rail:sr-only">No agents yet.</p>}
          {/* On the rail the agents themselves come first, and adding one after them. */}
          <Link href="/app/agents/new" data-tip="New agent" className="hidden h-8 items-center justify-center rounded-lg text-faint transition-colors hover:bg-surface/70 hover:text-text rail:flex" aria-label="New agent">
            <Plus className="h-3.5 w-3.5" aria-hidden />
          </Link>
        </div>
      </div>
      <div className="border-t border-border p-3 rail:px-2.5">
        {deskStatus?.update?.ready && (
          <Link
            href="/app/settings#updates"
            onClick={notifySettingsLocation}
            data-tip={`Update ${deskStatus.update.version} ready`}
            className="mb-1.5 flex w-full items-center gap-2 rounded-lg bg-brand-soft/80 px-2.5 py-1.5 text-[13px] font-medium text-brand transition-colors hover:bg-brand-soft rail:justify-center rail:px-0"
          >
            <ArrowDownToLine className="h-4 w-4 shrink-0" aria-hidden />
            <span className="flex-1 truncate text-left rail:sr-only">Update {deskStatus.update.version} ready</span>
          </Link>
        )}
        <button
          type="button"
          onClick={openWhatsNew}
          data-tip="What’s new"
          className="relative mb-1.5 flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px] text-muted transition-colors hover:bg-surface/70 hover:text-text rail:justify-center rail:px-0"
        >
          <Sparkles className="h-4 w-4 shrink-0" aria-hidden />
          <span className="flex-1 truncate text-left rail:sr-only">What’s new</span>
          {hasWhatsNew && (
            <span className="h-2 w-2 shrink-0 rounded-full bg-brand-solid rail:absolute rail:top-1 rail:right-3" aria-label="New update notes" />
          )}
        </button>
        {devices.length > 0 && (
          <Link href="/app/connections#devices" data-tip={deviceLabel} title={collapsible && !rail ? deviceLabel : undefined} className="mb-2 flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px] text-muted transition-colors hover:bg-surface/70 rail:relative rail:justify-center rail:px-0">
            <Monitor className="h-4 w-4 shrink-0" aria-hidden />
            <span className="flex-1 truncate rail:sr-only">{deviceLabel}</span>
            <span className={cx('h-2 w-2 shrink-0 rounded-full rail:absolute rail:top-1 rail:right-3', online.length ? 'bg-success' : 'bg-border-strong')} aria-hidden />
          </Link>
        )}
        <div className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 rail:flex-col rail:px-0">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-surface text-xs font-semibold shadow-sm" data-tip={email} title={collapsible && !rail ? email : undefined}>
            {(profile?.display_name ?? email ?? '?').slice(0, 1).toUpperCase()}
          </span>
          <span className="min-w-0 flex-1 truncate text-[13px] text-muted rail:sr-only">{email}</span>
          <button
            onClick={async () => {
              await forgetPushHere();
              await supabase().auth.signOut();
              router.replace('/login');
              router.refresh();
            }}
            data-tip="Sign out"
            className="rounded-md p-1 text-faint transition-colors hover:bg-surface hover:text-text"
            aria-label="Sign out"
            title={rail ? undefined : 'Sign out'}
          >
            <LogOut className="h-4 w-4" aria-hidden />
          </button>
        </div>
      </div>
    </div>
  );
}

function MobileTopBar({ onMenu }: { onMenu: () => void }) {
  const inbox = useInboxCount();
  return (
    <header className="sticky top-[var(--wren-titlebar)] z-30 flex h-14 items-center justify-between border-b border-border bg-bg/85 px-3 backdrop-blur-md lg:hidden" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
      <div className="flex w-20">
        <button onClick={onMenu} className="rounded-lg p-2 text-muted transition-colors hover:text-text" aria-label="Open menu">
          <Menu className="h-5 w-5" />
        </button>
      </div>
      <Link href="/app" aria-label="Wren home">
        <Logo />
      </Link>
      <div className="flex w-20 justify-end">
        <button type="button" onClick={openPalette} className="rounded-lg p-2 text-muted transition-colors hover:text-text" aria-label="Search">
          <Search className="h-5 w-5" aria-hidden />
        </button>
        <Link href="/app/inbox" className="relative rounded-lg p-2 text-muted transition-colors hover:text-text" aria-label={inbox ? `Inbox, ${inbox} new` : 'Inbox'}>
          <Bell className="h-5 w-5" aria-hidden />
          {inbox > 0 && (
            <span aria-hidden className="absolute top-1 right-1 min-w-4 rounded-full bg-brand-solid px-1 text-center text-[10px] leading-4 font-bold text-brand-fg tabular-nums">
              {badge(inbox)}
            </span>
          )}
        </Link>
      </div>
    </header>
  );
}

function MobileTabBar() {
  const pathname = usePathname();
  const inbox = useInboxCount();
  const tabs = [
    { href: '/app', icon: Home, label: 'Home', exact: true },
    { href: '/app/agents', icon: LayoutGrid, label: 'Agents' },
    { href: '/app?compose=1', icon: Plus, label: 'New', primary: true },
    { href: '/app/inbox', icon: Inbox, label: 'Inbox', badge: inbox },
    { href: '/app/settings', icon: Settings, label: 'Settings' },
  ];
  return (
    <nav className="pb-safe fixed inset-x-0 bottom-0 z-30 border-t border-border bg-bg/90 backdrop-blur-md lg:hidden">
      <div className="mx-auto flex h-16 max-w-md items-center justify-around px-2">
        {tabs.map((t) => {
          const on = t.exact ? pathname === t.href : pathname.startsWith(t.href.split('?')[0]) && !t.primary;
          if (t.primary)
            return (
              <Link key={t.label} href={t.href} className="flex h-11 w-11 items-center justify-center rounded-2xl bg-primary text-primary-fg shadow-pop transition-transform active:scale-95" aria-label="New task">
                <t.icon className="h-5 w-5" aria-hidden />
              </Link>
            );
          return (
            <Link
              key={t.label}
              href={t.href}
              prefetch
              aria-current={on ? 'page' : undefined}
              aria-label={t.badge ? `${t.label}, ${t.badge} new` : undefined}
              className={cx('relative flex w-14 flex-col items-center gap-0.5 py-1 text-[10.5px] font-medium transition-colors', on ? 'text-text' : 'text-faint hover:text-muted')}
            >
              <t.icon className="h-5 w-5" aria-hidden />
              {t.label}
              {on && <span aria-hidden className="absolute -bottom-1.5 h-1 w-1 rounded-full bg-text" />}
              {!!t.badge && (
                <span aria-hidden className="absolute -top-1 right-2 min-w-4 rounded-full bg-brand-solid px-1 text-center text-[10px] leading-4 font-bold text-brand-fg tabular-nums">
                  {badge(t.badge)}
                </span>
              )}
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
