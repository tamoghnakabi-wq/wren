'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { Bell, Home, Inbox, LayoutGrid, Menu, Plus, Search, Settings, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Logo } from '../brand';
import { cx, Dialog, keepTabIn, OverPage } from '../ui';
import { useApp } from './provider';
import { safeNext } from '@/lib/next-path';
import { groupChats } from '@/lib/client/chat-groups';
import { paneShortcut, togglePane, usePaneCollapsed } from '@/lib/client/layout';
import { useOneClock } from '@/lib/client/one-clock';
import { useInApp, useIsMac } from '@/lib/client/platform';
import { ChatWindows, PutAway, SideChat } from './chat-windows';
import { badge, NAV, SidebarContent, useInboxCount } from './sidebar';
import { SettingsWindow, useSettingsWindow } from './settings-window';
import { PushPrompt } from './push';
import { DesktopLinkBanner } from './desktop-link';
import { ChatGPTWelcome } from './chatgpt-ui';
import { WhatsNew } from './whats-new';
import { CommandPalette, openPalette, usePaletteRequests } from './command-palette';
import { SHORTCUTS_EVENT, shortcutList, useShortcuts } from './shortcuts';
import { usePageName } from '@/lib/client/page-name';
import { notifySettingsLocation } from '@/lib/client/settings-sections';
import { closeSettings, openSettings } from '@/lib/client/settings-window';

/**
 * On the desktop layout the sheet scrolls, not the window, so what the browser does for a window is done here: a new
 * page starts at its top (or at the part its link names), going back finds the last one where it was left (waiting a
 * moment for its lists to load).
 */
function useSheetScroll(pathname: string) {
  const kept = useRef(new Map<string, number>());
  const popped = useRef(false);
  const shown = useRef(pathname);
  useEffect(() => {
    // Only to another page: back over what was after the `?` leaves this one where it is.
    const on = () => {
      popped.current = window.location.pathname !== shown.current;
    };
    window.addEventListener('popstate', on);
    return () => window.removeEventListener('popstate', on);
  }, []);
  // A link to a part of this page pressed again: the address stays the same, so nothing else goes back to it.
  useEffect(() => {
    const on = (e: MouseEvent) => {
      const a = (e.target as Element).closest<HTMLAnchorElement>('a[href*="#"]');
      if (a?.hash && a.href === window.location.href && !e.metaKey && !e.ctrlKey && !e.shiftKey) document.getElementById(a.hash.slice(1))?.scrollIntoView();
    };
    document.addEventListener('click', on);
    return () => document.removeEventListener('click', on);
  }, []);
  useEffect(() => {
    const el = document.getElementById('main');
    if (!el) return;
    const places = kept.current;
    const want = popped.current ? (places.get(pathname) ?? 0) : 0;
    const part = popped.current ? '' : window.location.hash.slice(1);
    popped.current = false;
    shown.current = pathname;
    /** Puts the page where it belongs; false while what's above that may still be loading. */
    const put = () => {
      const target = part && document.getElementById(part);
      if (part) {
        const down = target ? target.getBoundingClientRect().top - el.getBoundingClientRect().top : 0;
        // In sight already (or a page that shows that part by itself): left as it is.
        if (down > el.clientHeight / 2 || down < 0) el.scrollTop += down - 24;
        return false;
      }
      el.scrollTop = want;
      return el.scrollTop >= want;
    };
    let settled = put();
    const watch = new ResizeObserver(() => {
      if (!settled) settled = put();
    });
    if (!settled && el.firstElementChild) watch.observe(el.firstElementChild);
    const give = () => {
      settled = true;
    };
    const timer = setTimeout(give, 2500);
    const keep = () => {
      // Not what the next page's own length makes of it: that's heard before this page has let go.
      if (settled && location.pathname === pathname) places.set(pathname, el.scrollTop);
    };
    el.addEventListener('scroll', keep, { passive: true });
    // Whoever starts moving around has the page from then on.
    const taken = ['wheel', 'pointerdown', 'keydown'] as const;
    for (const t of taken) window.addEventListener(t, give, { passive: true, capture: true });
    return () => {
      clearTimeout(timer);
      watch.disconnect();
      el.removeEventListener('scroll', keep);
      for (const t of taken) window.removeEventListener(t, give, true);
    };
  }, [pathname]);
}

const SCROLL_KEYS = new Set(['PageDown', 'PageUp', 'Home', 'End', ' ', 'ArrowDown', 'ArrowUp']);
/**
 * A key that scrolls goes to the page (or its conversation) when nothing has the focus, or only what was clicked in
 * the sidebar. Not before it's pressed: until then Tab starts where the browser has it start.
 */
function useScrollKeys() {
  useEffect(() => {
    // The link last pressed with the pointer (by the time a key is down, :focus-visible says it was the keyboard).
    let pressed: Element | null = null;
    let tabbed = false;
    const press = (e: PointerEvent) => {
      tabbed = false;
      pressed = (e.target as Element).closest('.wren-sidebar a');
    };
    const key = (e: KeyboardEvent) => {
      tabbed = e.key === 'Tab';
    };
    // Only someone going through the page with Tab needs to see that the conversation has the focus (globals.css).
    const focus = (e: FocusEvent) => {
      const t = e.target as Element;
      if (t.matches('[data-scrolls]')) t.toggleAttribute('data-tabbed', tabbed);
    };
    const on = (e: KeyboardEvent) => {
      if (!SCROLL_KEYS.has(e.key) || e.defaultPrevented || e.ctrlKey || e.altKey) return;
      const at = document.activeElement;
      if (at && at !== document.body && at !== pressed) return;
      const page = document.getElementById('main');
      (page?.querySelector<HTMLElement>('[data-scrolls]') ?? page)?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', press, true);
    document.addEventListener('keydown', key, true);
    document.addEventListener('focusin', focus);
    document.addEventListener('keydown', on);
    return () => {
      document.removeEventListener('pointerdown', press, true);
      document.removeEventListener('keydown', key, true);
      document.removeEventListener('focusin', focus);
      document.removeEventListener('keydown', on);
    };
  }, []);
}

export function Shell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [drawer, setDrawer] = useState(false);
  // Sliding away: still there until it's out of sight.
  const [drawerLeaves, setDrawerLeaves] = useState(false);
  const [drawerFor, setDrawerFor] = useState(pathname);
  // Navigating closes the menu (adjusted during render rather than in an effect).
  if (drawerFor !== pathname) {
    setDrawerFor(pathname);
    if (drawer) setDrawerLeaves(true);
    setDrawer(false);
  }
  const fullBleed = pathname.startsWith('/app/s/') || pathname.startsWith('/app/page/') || pathname.startsWith('/app/compare/');
  const closeDrawer = useCallback(() => {
    setDrawerLeaves(true);
    setDrawer(false);
  }, []);
  const drawerGone = useCallback(() => setDrawerLeaves(false), []);
  const [palette, setPalette] = useState(false);
  const closePalette = useCallback(() => setPalette(false), []);
  const [shortcuts, setShortcuts] = useState(false);
  const showShortcuts = useCallback(() => setShortcuts(true), []);
  useEffect(() => {
    window.addEventListener(SHORTCUTS_EVENT, showShortcuts);
    return () => window.removeEventListener(SHORTCUTS_EVENT, showShortcuts);
  }, [showShortcuts]);
  const { active, recent, approvals, agents } = useApp();
  const inbox = useInboxCount();
  useSheetScroll(pathname);
  useScrollKeys();
  useOneClock();
  const settings = useSettingsWindow();
  // ⌘1–⌘9: the chats as the sidebar lists them.
  const listed = useMemo(() => groupChats(active, recent, approvals).flatMap((g) => g.rows.map((x) => x.s.id)).slice(0, 9), [active, recent, approvals]);
  useShortcuts(listed, showShortcuts);
  usePaletteRequests(() => {
    if (drawer) closeDrawer();
    setPalette(true);
  });

  // SPA navigation triggered by the desktop main process (notification clicks, tray items, deep links, ⌘N).
  useEffect(() => {
    const onNav = (e: Event) => {
      const target = (e as CustomEvent<unknown>).detail;
      if (typeof target === 'string') {
        const safe = safeNext(target, '/app');
        const settings = safe.startsWith('/app/settings');
        if (settings && openSettings(safe)) return;
        closeSettings();
        router.push(safe);
        if (settings) notifySettingsLocation();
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
      const match = active.find((s) => s.id === sid) ?? recent.find((s) => s.id === sid);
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
  }, [pathname, named, inbox, active, recent, agents]);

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
    <div className="wren-frame relative isolate flex min-h-dvh lg:h-dvh lg:min-h-0 lg:overflow-hidden">
      <div aria-hidden className="wren-desk" />
      {/* Everything Settings floats over: out of reach, and at rest, while it's under the glass. */}
      <div className="wren-under contents" inert={settings}>
        <a href="#main" className="sr-only z-[70] rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-fg focus:not-sr-only focus:fixed focus:top-[calc(var(--wren-titlebar)+0.75rem)] focus:left-3">
          Skip to content
        </a>
        <aside className="wren-sidebar relative z-20 hidden w-[272px] shrink-0 flex-col pt-[var(--wren-titlebar)] lg:flex rail:w-[68px]">
          <SidebarContent collapsible />
          <RailTips />
        </aside>

        {(drawer || drawerLeaves) && <Drawer leaves={!drawer} onClose={closeDrawer} onGone={drawerGone} />}

        {/* As wide as PAGE_MIN at least (lib/client/windows.ts): a chat docked beside it gives way first. */}
        <div className="wren-sheet flex min-w-0 flex-1 flex-col pt-[var(--wren-titlebar)] lg:min-w-[400px] lg:pt-0">
          {!fullBleed && <MobileTopBar onMenu={() => setDrawer(true)} />}
          <main id="main" tabIndex={-1} className={cx('flex-1 focus:outline-none lg:min-h-0', fullBleed ? 'lg:overflow-hidden' : 'px-4 pt-4 pb-28 scrollbar-thin sm:px-6 lg:overflow-y-auto lg:px-10 lg:pt-12 lg:pb-14')}>
            <div className={cx('lg:@container/page', fullBleed ? 'lg:h-full' : 'mx-auto w-full max-w-5xl')}>
              {!fullBleed && <DesktopLinkBanner />}
              {children}
            </div>
          </main>
          {!fullBleed && <MobileTabBar />}
        </div>
        <SideChat />
        <PutAway />
        <ChatWindows />
        <PushPrompt />
      </div>
      <SettingsWindow />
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
  const inApp = useInApp();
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

/** The phone menu: a modal panel that slides in, closes on Escape or a tap outside, and returns focus. */
function Drawer({ leaves, onClose, onGone }: { leaves: boolean; onClose: () => void; onGone: () => void }) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!leaves) return;
    // Also where nothing moves (reduced motion, a tab in the background).
    const t = setTimeout(onGone, 220);
    return () => clearTimeout(t);
  }, [leaves, onGone]);
  useEffect(() => {
    if (leaves) return;
    const opener = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    panel.current?.querySelector<HTMLElement>('a, button')?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      keepTabIn(e, panel.current);
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
      opener?.focus();
    };
  }, [leaves, onClose]);
  return (
    <div className={cx('fixed inset-0 z-50 lg:hidden', leaves && 'pointer-events-none')} role="dialog" aria-modal="true" aria-label="Menu" inert={leaves}>
      <div className={cx(leaves ? 'fade-out' : 'fade-in', 'absolute inset-0 bg-black/40 backdrop-blur-[1px]')} onClick={onClose} />
      {/* A link closes it even when it leads to the page that's open already (or to a part of it). */}
      <aside ref={panel} onClick={(e) => (e.target as Element).closest('a') && onClose()} className={cx(leaves ? 'drawer-out' : 'drawer-in', 'glass-pop absolute inset-y-0 left-0 flex w-[84%] max-w-[312px] flex-col rounded-r-3xl border-y-0 border-l-0')} style={{ paddingTop: 'max(env(safe-area-inset-top), var(--wren-titlebar))' }}>
        <button className="icon-btn absolute top-2.5 right-2.5 z-10" style={{ marginTop: 'max(env(safe-area-inset-top), var(--wren-titlebar))' }} onClick={onClose} aria-label="Close menu">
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
        <OverPage>
          <span aria-hidden className="fade-in pointer-events-none fixed z-50 -translate-y-1/2 rounded-md bg-primary px-2 py-1 text-[12px] font-medium whitespace-nowrap text-primary-fg shadow-pop" style={{ top: tip.top, left: tip.left }}>
            {tip.text}
          </span>
        </OverPage>
      )}
    </span>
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
      <Link href="/app" aria-label="Wren home" className="flex">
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
