'use client';

import { usePathname, useRouter } from 'next/navigation';
import { X } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState, type ComponentType, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { onAuthReset } from '@/lib/client/live';
import { backToOpener, closeSettings, openSettings, showSettingsPart, takeSettingsPage, useSettingsAt } from '@/lib/client/settings-window';
import { roomForWindows, useChatWindows, useRoomFor, WINDOWS_FROM } from '@/lib/client/windows';
import { Button, Skeleton } from '../ui';

// Settings floats in the middle of the app, and the app behind it is under frosted glass until it's closed. Nothing in
// Wren has to know: every link to /app/settings opens it (useSettingsWindow, in the shell), and on a phone the same link
// leads to the page.

/** How the view is drawn in the window. */
export interface SettingsFrame {
  /** The part that's open, as an address says it. */
  at: string;
  onAt: (at: string) => void;
  close: ReactNode;
}

// Its code comes when a link to it is pointed at, not with every page. It isn't found once a new version is out:
// loading the page again gets that one, with Settings still open.
const load = (): Promise<{ default: ComponentType<{ frame: SettingsFrame }> }> =>
  import('./settings-view').then(
    (m) => ({ default: m.SettingsView }),
    () => ({ default: Missing }),
  );
const View = lazy(load);

function Missing({ frame }: { frame: SettingsFrame }) {
  return (
    <Waiting frame={frame}>
      <p className="text-sm text-muted">Settings couldn’t be loaded.</p>
      <Button size="sm" variant="secondary" className="mt-3" onClick={() => window.location.reload()}>
        Load Wren again
      </Button>
    </Waiting>
  );
}

function Waiting({ frame, children }: { frame: SettingsFrame; children?: ReactNode }) {
  return (
    <div className="flex h-full flex-col">
      <header className="flex shrink-0 items-center justify-between pt-3 pr-3 pl-5">
        <p className="font-display text-[21px] font-bold">Settings</p>
        {frame.close}
      </header>
      <div className="flex-1 px-5 py-4">
        {children ?? (
          <div className="space-y-3" role="status" aria-label="Loading Settings">
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-28 w-full rounded-2xl" />
          </div>
        )}
      </div>
    </div>
  );
}

/** How long it takes to leave (globals.css). */
const LEAVE_MS = 170;

export function SettingsWindow() {
  const wide = useRoomFor(WINDOWS_FROM);
  const at = useSettingsAt();
  const open = at !== null;
  // Still drawn while it fades.
  const [drawn, setDrawn] = useState<string | null>(null);
  if (open && drawn !== at) setDrawn(at);
  useEffect(() => {
    if (open) return;
    const t = setTimeout(() => setDrawn(null), LEAVE_MS);
    return () => clearTimeout(t);
  }, [open]);
  if (!wide || drawn === null) return null;
  return <Pane at={drawn} leaves={!open} />;
}

function Pane({ at, leaves }: { at: string; leaves: boolean }) {
  const pane = useRef<HTMLDivElement>(null);
  const pathname = usePathname();
  const { list } = useChatWindows();
  const front = list.reduce((m, w) => Math.max(m, w.z), 0);

  // The keyboard comes to it, and goes back to what it was opened from.
  useEffect(() => {
    if (leaves) return;
    pane.current?.focus({ preventScroll: true });
    return () => void setTimeout(backToOpener);
  }, [leaves]);

  // Escape closes it, unless it was for something in it (the search) or over it (a menu, a question).
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('dialog[open], .over-page')) closeSettings();
    };
    document.addEventListener('keydown', on);
    return () => document.removeEventListener('keydown', on);
  }, []);

  // It makes way for another page or chat opened from anywhere: the search, a shortcut, a notification. An address of
  // its own is swapped for the page under it, which isn't that.
  const was = useRef({ pathname, front });
  useEffect(() => {
    const last = was.current;
    was.current = { pathname, front };
    if ((last.pathname !== pathname && !last.pathname.startsWith('/app/settings')) || front > last.front) closeSettings();
  }, [pathname, front]);
  // Also for the page it is over already.
  const leave = (e: ReactMouseEvent) => {
    const a = (e.target as Element).closest<HTMLAnchorElement>('a[href^="/app"]');
    if (a && !a.target && !e.metaKey && !e.ctrlKey && !e.shiftKey && !a.pathname.startsWith('/app/settings')) closeSettings();
  };

  // A press that begins and ends on the glass closes it; one that began in the window (selecting text) doesn't.
  const pressed = useRef(false);
  return (
    <div
      data-leaves={leaves || undefined}
      className="settings-glass"
      onPointerDown={(e) => (pressed.current = e.target === e.currentTarget)}
      onClick={(e) => {
        if (pressed.current && e.target === e.currentTarget) closeSettings();
      }}
    >
      <div ref={pane} role="dialog" aria-modal="true" aria-label="Settings" tabIndex={-1} inert={leaves} onClick={leave} className="settings-window focus:outline-none">
        <Suspense fallback={<Waiting frame={{ at, onAt: showSettingsPart, close: <Close /> }} />}>
          <View frame={{ at, onAt: showSettingsPart, close: <Close /> }} />
        </Suspense>
      </div>
    </div>
  );
}

const Close = () => (
  <button type="button" onClick={closeSettings} aria-label="Close Settings" title="Close (Esc)" className="icon-btn">
    <X className="h-[18px] w-[18px]" aria-hidden />
  </button>
);

/** The page Settings was over when the window got too narrow for it: it's back over that one once there's room. */
let under: string | null = null;
export function pageUnder(): string {
  const to = under ?? '/app';
  under = null;
  return to;
}

/** Links to Settings open its window, wherever they are; a window made too narrow for it shows it as a page instead. */
export function useSettingsWindow() {
  const router = useRouter();
  const pathname = usePathname();
  const wide = useRoomFor(WINDOWS_FROM);
  const at = useSettingsAt();
  useEffect(() => onAuthReset(() => {
    under = null;
    closeSettings();
  }), []);
  useEffect(() => {
    if (pathname !== '/app/settings') under = null;
  }, [pathname]);
  useEffect(() => {
    const link = (e: Event) => (e.target instanceof Element ? e.target.closest<HTMLAnchorElement>('a[href^="/app/settings"]') : null);
    const click = (e: MouseEvent) => {
      const a = link(e);
      if (!a || a.target || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      // Next's own Link leaves a click alone that was dealt with.
      if (openSettings(a.href)) e.preventDefault();
    };
    const near = (e: Event) => {
      if (link(e) && roomForWindows()) void load();
    };
    document.addEventListener('click', click, true);
    document.addEventListener('pointerover', near, { passive: true });
    document.addEventListener('focusin', near);
    return () => {
      document.removeEventListener('click', click, true);
      document.removeEventListener('pointerover', near);
      document.removeEventListener('focusin', near);
    };
  }, []);
  useEffect(() => {
    if (at === null || wide) return;
    const to = takeSettingsPage();
    if (!to) return;
    under = window.location.pathname + window.location.search + window.location.hash;
    router.push(to);
  }, [at, wide, router]);
  // Never make the page inert unless the dialog can actually be drawn over it.
  return wide && at !== null;
}
