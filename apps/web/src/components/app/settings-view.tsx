'use client';

import Link from 'next/link';
import {
  Bell,
  BellRing,
  Check,
  ChevronRight,
  Cpu,
  ExternalLink,
  FolderPlus,
  Keyboard,
  Laptop,
  Lock,
  Moon,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  SunMoon,
  Trash2,
  Unlink,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { currentPushEndpoint, enablePush, forgetPushHere, pushState, type PushState } from '@/components/app/push';
import { signOutHere } from '@/components/app/sign-out';
import { useApp } from '@/components/app/provider';
import { openShortcuts } from '@/components/app/shortcuts';
import { openWhatsNew } from '@/components/app/whats-new';
import { PermissionsSettings } from '@/components/app/permissions-settings';
import { GuestAccount } from '@/components/app/guest-account';
import { linkedElsewhere } from '@/components/app/desktop-link';
import { SecuritySettings } from '@/components/app/security-settings';
import type { SettingsFrame } from '@/components/app/settings-window';
import { Badge, Button, buttonClass, Card, cx, Input, Label, Select, Skeleton, Switch, useConfirm, useToast } from '@/components/ui';
import { api } from '@/lib/client/api';
import { useDesktop, type DesktopPolicy, type DesktopStatus, type WrenDesktop } from '@/lib/client/desktop';
import { resolveSettingsTarget, searchSettings, SETTINGS_LOC_EVENT, SETTINGS_TABS, visibleTabs, type SettingsSearchItem, type SettingsTab } from '@/lib/client/settings-sections';
import { chooseBrightness, useBrightness } from '@/lib/client/look';
import { LookPicker } from './look-picker';
import { hourText, morningHour } from '@/lib/digest-text';
import { compareVersions } from '@wren/core/semver';

const TAB_ICONS: Record<SettingsTab, LucideIcon> = {
  general: SlidersHorizontal,
  models: Cpu,
  notifications: Bell,
  computer: Laptop,
  permissions: ShieldCheck,
  security: Lock,
};

const readLocationKey = () => `${window.location.hash}|${window.location.search}`;
const subscribeLocation = (cb: () => void) => {
  window.addEventListener('hashchange', cb);
  window.addEventListener('popstate', cb);
  window.addEventListener(SETTINGS_LOC_EVENT, cb);
  return () => {
    window.removeEventListener('hashchange', cb);
    window.removeEventListener('popstate', cb);
    window.removeEventListener(SETTINGS_LOC_EVENT, cb);
  };
};

/** What follows /app/settings for a part of it. */
const addressOf = (tab: SettingsTab, sectionId?: string | null) => `${tab === 'general' ? '' : `?tab=${tab}`}${sectionId ? `#${sectionId}` : ''}`;

function setSettingsUrl(at: string) {
  const next = `/app/settings${at}`;
  if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== next) {
    window.history.replaceState(null, '', next);
  }
  window.dispatchEvent(new Event(SETTINGS_LOC_EVENT));
}

/** Within the view: the page under a floating Settings can have a part of the same name. */
function flashSection(view: HTMLElement | null, sectionId: string) {
  const el = view?.querySelector<HTMLElement>(`[id="${sectionId}"]`);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  el.classList.remove('search-hit');
  void el.offsetWidth;
  el.classList.add('search-hit');
}

function useDesktopPolicy(d: WrenDesktop | null | undefined) {
  const toast = useToast();
  const [policy, setPolicy] = useState<DesktopPolicy | null>(null);
  useEffect(() => {
    if (!d) return;
    let cancelled = false;
    d.getPolicy()
      .then((p) => {
        if (!cancelled) setPolicy(p);
      })
      .catch((e: unknown) => {
        if (!cancelled) toast(e instanceof Error ? e.message : 'Could not read desktop settings.', 'error');
      });
    return () => {
      cancelled = true;
    };
  }, [d, toast]);
  const update = useCallback(
    async (patch: Partial<DesktopPolicy>) => {
      if (!d) return null;
      try {
        const next = await d.setPolicy(patch);
        setPolicy(next);
        return next;
      } catch (e) {
        toast((e as Error).message || 'Could not save desktop setting.', 'error');
        throw e;
      }
    },
    [d, toast],
  );
  return { policy, setPolicy, update };
}

/** Settings, as a page on a phone or in its window over the page (`frame`, settings-window.tsx). */
export function SettingsView({ frame }: { frame?: SettingsFrame }) {
  const d = useDesktop();
  const { profile, email, guest, desktop: status } = useApp();
  const view = useRef<HTMLDivElement>(null);
  const locKey = useSyncExternalStore(subscribeLocation, readLocationKey, () => '|');
  const [hash, search] = frame ? [/#.*$/.exec(frame.at)?.[0] ?? '', frame.at.replace(/#.*$/, '')] : locKey.split('|');
  const target = resolveSettingsTarget(hash ?? '', search ?? '', !!d);
  const activeTab = target.tab;
  const tabs = visibleTabs(!!d);
  const currentMeta = tabs.find((t) => t.id === activeTab) ?? tabs[0];

  const [query, setQuery] = useState('');
  const [activeMatch, setActiveMatch] = useState(0);
  const desktopPolicy = useDesktopPolicy(d);
  const updateReady = !!status?.update?.ready;
  // Only whether it has arrived: each switch flipped brings a new policy, which must not scroll the page again.
  const policyLoaded = !!desktopPolicy.policy;

  const trimmedQuery = query.trim();
  const results = useMemo(() => searchSettings(trimmedQuery, !!d), [trimmedQuery, d]);
  const matchCountByTab = useMemo(() => {
    const counts = new Map<SettingsTab, number>();
    for (const r of results) counts.set(r.tab, (counts.get(r.tab) ?? 0) + 1);
    return counts;
  }, [results]);

  // Reserve the scrollbar gutter while the page is open so switching between tall and short tabs never shifts horizontally.
  const floats = !!frame;
  useEffect(() => {
    if (floats) return;
    const prev = document.documentElement.style.scrollbarGutter;
    document.documentElement.style.scrollbarGutter = 'stable';
    return () => {
      document.documentElement.style.scrollbarGutter = prev;
    };
  }, [floats]);

  // A link led here (again): the part it names is shown even if it was the open one.
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    const on = () => {
      setQuery('');
      setAsked((n) => n + 1);
    };
    window.addEventListener(SETTINGS_LOC_EVENT, on);
    return () => window.removeEventListener(SETTINGS_LOC_EVENT, on);
  }, []);

  // Where the sections are a row, the open one is in sight, also once the window is made narrow enough for that.
  const row = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = row.current;
    if (!el) return;
    const seen = new ResizeObserver(() => {
      const on = el.querySelector<HTMLElement>('[aria-current]');
      if (on) el.scrollTo({ left: on.offsetLeft - el.offsetLeft - (el.clientWidth - on.offsetWidth) / 2 });
    });
    seen.observe(el);
    return () => seen.disconnect();
  }, [activeTab]);

  // Scroll to and pulse-highlight targeted deep-link sections (#updates, #model-access, #local-model, etc.).
  useEffect(() => {
    if (!target.sectionId || trimmedQuery) return;
    const id = target.sectionId;
    const drawn = requestAnimationFrame(() => flashSection(view.current, id));
    return () => cancelAnimationFrame(drawn);
  }, [target.sectionId, activeTab, trimmedQuery, policyLoaded, asked]);

  const go = (tab: SettingsTab, sectionId?: string) => {
    setQuery('');
    setActiveMatch(0);
    const at = addressOf(tab, sectionId);
    if (frame) frame.onAt(at);
    else setSettingsUrl(at);
  };
  const selectTab = (tab: SettingsTab) => {
    go(tab);
    if (frame) view.current?.querySelector('[data-settings-pane]')?.scrollTo(0, 0);
    else window.scrollTo(0, 0);
  };
  const openSearchResult = (item: SettingsSearchItem) => {
    go(item.tab, item.sectionId);
    requestAnimationFrame(() => flashSection(view.current, item.sectionId));
  };

  const tabLabelById = useMemo(() => new Map(SETTINGS_TABS.map((t) => [t.id, t.label])), []);
  const displayName = profile?.display_name?.trim() || email?.split('@')[0] || (guest ? 'Guest' : 'Account');

  // ---- The pieces both frames are made of

  const searchBox = (
    <SearchBox
      value={query}
      onChange={(v) => {
        setQuery(v);
        setActiveMatch(0);
      }}
      onKeyDown={(e) => {
        if (!results.length) return;
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setActiveMatch((i) => (i + 1) % results.length);
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          setActiveMatch((i) => (i - 1 + results.length) % results.length);
        } else if (e.key === 'Enter') {
          e.preventDefault();
          const picked = results[Math.min(activeMatch, results.length - 1)];
          if (picked) openSearchResult(picked);
        }
      }}
    />
  );

  /** The sections in a row, where there's no room for them at the side. */
  const strip = (
    <nav ref={row} aria-label="Settings sections" className="scrollbar-thin -mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1">
      {tabs.map((t) => {
        const Icon = TAB_ICONS[t.id];
        const on = !trimmedQuery && activeTab === t.id;
        const hits = trimmedQuery ? matchCountByTab.get(t.id) ?? 0 : 0;
        return (
          <button
            key={t.id}
            type="button"
            aria-current={on ? 'page' : undefined}
            onClick={() => selectTab(t.id)}
            className={cx(
              'flex shrink-0 items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[13px] transition-colors',
              on ? 'border-border-strong bg-surface font-medium text-text shadow-sm' : 'border-transparent bg-bg-subtle/70 text-muted hover:text-text',
            )}
          >
            <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>{t.label}</span>
            {t.id === 'computer' && updateReady && <span className="h-1.5 w-1.5 rounded-full bg-text" aria-label="Update ready" />}
            {hits > 0 && <span className="rounded-full bg-bg-subtle px-1.5 text-[11px] font-medium text-text">{hits}</span>}
          </button>
        );
      })}
    </nav>
  );

  const found = (
    <div>
      {results.length > 0 ? (
        <Card className="divide-y divide-border overflow-hidden">
          {results.map((item, idx) => {
            const Icon = TAB_ICONS[item.tab];
            const selected = idx === Math.min(activeMatch, results.length - 1);
            return (
              <button
                key={item.id}
                type="button"
                onMouseEnter={() => setActiveMatch(idx)}
                onClick={() => openSearchResult(item)}
                className={cx(
                  'flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-bg-subtle/70',
                  selected && 'bg-bg-subtle/60',
                )}
              >
                <Icon className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-text">{item.title}</span>
                    <Badge tone="neutral">{tabLabelById.get(item.tab)}</Badge>
                  </div>
                  <p className="mt-0.5 text-[12.5px] text-muted">{item.description}</p>
                </div>
                <ChevronRight className="h-4 w-4 shrink-0 text-faint" aria-hidden />
              </button>
            );
          })}
        </Card>
      ) : (
        <Card className="px-5 py-8 text-center">
          <p className="text-sm text-muted">Try searching for theme, updates, folders, Ollama, notifications, or password.</p>
          <Button
            size="sm"
            variant="secondary"
            className="mt-3"
            onClick={() => {
              setQuery('');
              [...(view.current?.querySelectorAll<HTMLElement>('input[type="search"]') ?? [])].find((x) => x.offsetParent)?.focus();
            }}
          >
            Clear search
          </Button>
        </Card>
      )}
    </div>
  );

  const sections = (
    <div className="space-y-7">
      {activeTab === 'general' && (
        <>
          <Profile />
          <Appearance />
          <AboutWren />
        </>
      )}

      {activeTab === 'models' && (
        <>
          <ModelAccess />
          <UsageLimits />
          {d && (
            desktopPolicy.policy ? (
              <LocalModelServer d={d} policy={desktopPolicy.policy} update={desktopPolicy.update} />
            ) : (
              <Section id="local-model" title="Local model server" subtitle="Stored on this computer. LM Studio (127.0.0.1:1234/v1) and Ollama (127.0.0.1:11434/v1) are detected automatically at the default URL.">
                <div className="space-y-2 px-4 py-4">
                  <Skeleton className="h-4 w-24" />
                  <Skeleton className="h-9 w-full" />
                </div>
              </Section>
            )
          )}
        </>
      )}

      {activeTab === 'notifications' && (
        <>
          <Notifications />
          <MorningSummary />
        </>
      )}

      {activeTab === 'computer' && d && (
        <ThisComputer d={d} policy={desktopPolicy.policy} setPolicy={desktopPolicy.setPolicy} update={desktopPolicy.update} />
      )}

      {activeTab === 'permissions' && <PermissionsSettings section={Section} />}

      {activeTab === 'security' && (
        <>
          <div id="security" className="scroll-mt-24 lg:scroll-mt-3">
            {guest ? <GuestAccount section={Section} /> : <SecuritySettings section={Section} row={Row} />}
          </div>
          <Account />
        </>
      )}
    </div>
  );

  const subtitle = trimmedQuery ? foundText(results.length, trimmedQuery) : guest && activeTab === 'security' ? 'Create an account, or export or delete what you’ve made.' : currentMeta.subtitle;

  /** The sections in a column at the side; the mark on the open one glides to the one picked. */
  const column = (
    <nav aria-label="Settings sections" className="relative mx-2.5 mt-3 space-y-px">
      <span aria-hidden className={cx('settings-mark', trimmedQuery && 'opacity-0')} style={{ transform: `translateY(${tabs.findIndex((t) => t.id === activeTab) * 37}px)` }} />
      {tabs.map((t) => {
        const Icon = TAB_ICONS[t.id];
        const on = !trimmedQuery && activeTab === t.id;
        const hits = matchCountByTab.get(t.id) ?? 0;
        return (
          <button key={t.id} type="button" aria-current={on || undefined} onClick={() => selectTab(t.id)} className={cx('glass-row relative h-9 w-full gap-3 px-2.5 text-left text-[13.5px]', on && 'font-medium text-text hover:bg-transparent', trimmedQuery && !hits && 'opacity-50')}>
            <Icon className="h-4 w-4 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 truncate">{t.label}</span>
            {t.id === 'computer' && updateReady && !trimmedQuery && <span className="h-2 w-2 shrink-0 rounded-full bg-text" title="Update ready" aria-label="Update ready" />}
            {trimmedQuery && hits > 0 && <span className="text-[12px] font-medium text-muted tabular-nums">{hits}</span>}
          </button>
        );
      })}
    </nav>
  );
  const account = (email || guest) && (
    <button type="button" onClick={() => selectTab('security')} className="glass-row mx-2.5 h-11 shrink-0 gap-2.5 px-2 text-left">
      <span className="glass-raised flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold">{displayName.slice(0, 1).toUpperCase()}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] leading-tight font-medium text-text">{displayName}</span>
        <span className="mt-0.5 block truncate text-[11.5px] leading-tight text-muted">{email || 'No account'}</span>
      </span>
    </button>
  );

  if (frame) {
    return (
      <div ref={view} className="@container/page flex h-full">
        <aside className="hidden w-[236px] shrink-0 flex-col overflow-y-auto pb-2.5 scrollbar-none wide:flex">
          <p className="shrink-0 px-5 pt-[18px] pb-3.5 font-display text-[21px] leading-none font-bold">
            Settings
          </p>
          <div className="px-2.5">{searchBox}</div>
          {column}
          <div className="min-h-4 flex-1" />
          {account}
        </aside>
        <div className="settings-sheet group/pane flex min-w-0 flex-1 flex-col wide:m-2 wide:ml-0">
          <header className="flex shrink-0 items-center gap-3 border-b border-transparent pt-4 pr-3 pb-3 pl-5 transition-colors group-data-scrolled/pane:border-border wide:pl-8">
            <div className="min-w-0 flex-1">
              <h1 className="truncate font-display text-[23px] leading-7 font-bold">{trimmedQuery ? 'Search results' : currentMeta.label}</h1>
              <p className="truncate text-[13px] text-muted">{subtitle}</p>
            </div>
            <span className="-mt-1 self-start">{frame.close}</span>
          </header>
          <div className="space-y-2.5 px-5 pb-2 wide:hidden">
            {searchBox}
            {strip}
          </div>
          <div data-settings-pane tabIndex={-1} onScroll={(e) => e.currentTarget.parentElement?.toggleAttribute('data-scrolled', e.currentTarget.scrollTop > 4)} className="min-h-0 flex-1 overflow-y-auto px-5 pt-3 pb-10 scrollbar-thin focus:outline-none wide:px-8">
            <div key={trimmedQuery ? 'found' : activeTab} className="settings-part">
              {trimmedQuery ? found : sections}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div ref={view} className="mx-auto w-full max-w-[932px] wide:flex wide:items-start wide:gap-6">
      <div className="mb-6 space-y-3 wide:hidden">
        <h1 className="font-display text-2xl font-bold tracking-tight">Settings</h1>
        {searchBox}
        {strip}
      </div>
      <aside className="sticky top-6 hidden w-[236px] shrink-0 flex-col wide:flex">
        <div className="px-2.5">{searchBox}</div>
        {column}
        <div className="h-5" />
        {account}
      </aside>
      <div className="min-w-0 flex-1">
        <div className="mb-6">
          <h1 className="font-display text-xl font-bold tracking-tight sm:text-2xl">{trimmedQuery ? 'Search results' : currentMeta.label}</h1>
          <p className="mt-0.5 text-sm text-muted">{subtitle}</p>
        </div>
        {trimmedQuery ? found : sections}
      </div>
    </div>
  );
}

const foundText = (n: number, query: string) => (n ? `${n} setting${n === 1 ? '' : 's'} matching “${query}”.` : `No settings match “${query}”.`);

function SearchBox({
  value,
  onChange,
  onKeyDown,
}: {
  value: string;
  onChange: (v: string) => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void;
}) {
  return (
    <div className="relative">
      <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-faint" aria-hidden />
      <input
        type="search"
        value={value}
        aria-label="Search settings"
        placeholder="Search settings"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && value) {
            e.preventDefault();
            onChange('');
            return;
          }
          onKeyDown?.(e);
        }}
        className="w-full rounded-xl border border-border bg-surface py-1.5 pr-7 pl-8 text-[13px] text-text placeholder:text-faint transition-colors focus:border-border-strong focus:outline-none [&::-webkit-search-cancel-button]:hidden"
      />
      {value && (
        <button
          type="button"
          onClick={() => onChange('')}
          aria-label="Clear search"
          className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-faint hover:text-text"
        >
          <X className="h-3.5 w-3.5" aria-hidden />
        </button>
      )}
    </div>
  );
}

function Section({ id, title, subtitle, children }: { id?: string; title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <section id={id} className="scroll-mt-24 lg:scroll-mt-3">
      <h2 className="text-[14px] font-semibold text-text">{title}</h2>
      {subtitle && <p className="mt-0.5 text-[13px] text-muted">{subtitle}</p>}
      <Card className="mt-2.5 divide-y divide-border">{children}</Card>
    </section>
  );
}

function Row({ title, body, children }: { title: string; body?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-3 px-4 py-3.5 sm:flex-nowrap">
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">{title}</p>
        {body && <div className="mt-0.5 text-[12.5px] text-muted">{body}</div>}
      </div>
      {children}
    </div>
  );
}

const NO_ZONES: string[] = [];
let knownZones: string[] | undefined;
/** Read once (the same array every time, as useSyncExternalStore needs). */
const zonesHere = () => (knownZones ??= typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : NO_ZONES);
const zoneHere = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

function Profile() {
  const { profile, email } = useApp();
  const toast = useToast();
  const [name, setName] = useState(profile?.display_name ?? '');
  const [tz, setTz] = useState(profile?.timezone ?? 'UTC');
  // When the saved profile changes (it loads, or another tab saves), show it. Each on its own: choosing a time zone
  // must not take back a name still being typed.
  const savedName = profile?.display_name ?? '';
  const savedTz = profile?.timezone ?? 'UTC';
  const [shownFor, setShownFor] = useState({ name: savedName, tz: savedTz });
  if (shownFor.name !== savedName || shownFor.tz !== savedTz) {
    setShownFor({ name: savedName, tz: savedTz });
    if (shownFor.name !== savedName) setName(savedName);
    if (shownFor.tz !== savedTz) setTz(savedTz);
  }
  // This browser's time zone and the zones it knows, read only once the page is live. The server's
  // differ (UTC on Vercel, Node's own list), and a page that renders differently there makes React
  // build it again from scratch, which also cleared the theme from <html> (Settings turned light).
  const known = useSyncExternalStore(noSubscribe, zonesHere, () => NO_ZONES);
  const local = useSyncExternalStore(noSubscribe, zoneHere, () => null);
  const zones = [...new Set([tz, 'UTC', ...known])];
  const save = async (body: object) => {
    try {
      await api('/api/account/settings', { body });
      toast('Saved', 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  return (
    <Section id="profile" title="Profile">
      <div className="space-y-4 px-4 py-4">
        <div>
          <Label htmlFor="s-name">Name</Label>
          <div className="flex gap-2">
            <Input id="s-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
            <Button variant="secondary" disabled={!name.trim() || name === profile?.display_name} onClick={() => save({ displayName: name })}>
              Save
            </Button>
          </div>
          <p className="mt-1 text-[12.5px] text-faint">{email || 'You’re using Wren without an account.'}</p>
        </div>
        <div>
          <Label htmlFor="s-tz" hint="Schedules and the agents' sense of “now” use this.">
            Time zone
          </Label>
          <div className="flex gap-2">
            <Select id="s-tz" value={tz} onChange={(e) => (setTz(e.target.value), save({ timezone: e.target.value }))}>
              {zones.map((z) => (
                <option key={z} value={z}>
                  {z}
                </option>
              ))}
            </Select>
            {local && local !== tz && (
              <Button variant="secondary" onClick={() => (setTz(local), save({ timezone: local }))}>
                Use {local}
              </Button>
            )}
          </div>
        </div>
      </div>
    </Section>
  );
}

function AboutWren() {
  return (
    <Section id="about" title="About Wren">
      <Row title="What’s new" body="See recent features, improvements and bug fixes in Wren.">
        <Button size="sm" variant="secondary" onClick={openWhatsNew}>
          <Sparkles className="h-3.5 w-3.5" aria-hidden /> View notes
        </Button>
      </Row>
      <Row title="Keyboard shortcuts" body="See shortcuts for switching tasks, navigation, and quick search.">
        <Button size="sm" variant="secondary" onClick={openShortcuts}>
          <Keyboard className="h-3.5 w-3.5" aria-hidden /> View shortcuts
        </Button>
      </Row>
    </Section>
  );
}

function ModelAccess() {
  const { profile, devices, desktop: status } = useApp();
  const toast = useToast();
  const saved = profile?.settings?.openaiAccess ?? 'chatgpt';
  // The choice shows at once; the saved one takes over when it comes back (or if saving failed).
  const [picked, setPicked] = useState<string | null>(null);
  if (picked !== null && picked === saved) setPicked(null);
  const access = picked ?? saved;
  const fallback = profile?.settings?.openaiAllowFallback !== false;
  const signedInSomewhere = devices.some((d) => d.capabilities?.chatgpt?.signedIn);
  const d = useDesktop();
  const [busy, setBusy] = useState(false);
  const save = async (settings: { openaiAccess?: string; openaiAllowFallback?: boolean }) => {
    if (settings.openaiAccess) setPicked(settings.openaiAccess);
    try {
      await api('/api/account/settings', { body: { settings } });
    } catch (e) {
      setPicked(null);
      toast((e as Error).message, 'error');
      throw e;
    }
  };
  return (
    <Section id="model-access" title="Model access" subtitle="Choose how OpenAI models are paid for. You can switch any time.">
      <div className="space-y-2 px-4 py-4">
        {(
          [
            { id: 'chatgpt', title: 'Use my ChatGPT plan', badge: 'Recommended for Plus & Pro', body: 'Eligible requests use the usage included in your ChatGPT plan via official Sign in with ChatGPT. Works for agents running on your computer.' },
            { id: 'api', title: 'Use my OpenAI API key', badge: null, body: 'Pay-as-you-go API billing on your OpenAI Platform account. Works everywhere, including cloud agents.' },
          ] as const
        ).map((o) => (
          <button key={o.id} onClick={() => save({ openaiAccess: o.id }).catch(() => {})} className={cx('relative w-full rounded-2xl border p-4 text-left transition', access === o.id ? 'border-text bg-surface shadow-card' : 'border-border hover:border-border-strong')}>
            <span className="flex flex-wrap items-center gap-2 text-sm font-semibold">
              {o.title} {o.badge && <Badge tone="brand">{o.badge}</Badge>}
            </span>
            <span className="mt-1 block pr-6 text-[13px] text-muted">{o.body}</span>
            {access === o.id && <Check className="absolute top-4 right-4 h-4 w-4" />}
          </button>
        ))}
      </div>
      <Row title="Use the other option when the preferred one isn’t available" body={access === 'chatgpt' ? 'For example, when this computer isn’t signed in to ChatGPT, use your API key instead (if you added one).' : 'If no API key is connected, use your ChatGPT plan on computers where you signed in.'}>
        <Switch label="Fallback" checked={fallback} onChange={(v) => save({ openaiAllowFallback: v })} />
      </Row>
      <Row
        title="ChatGPT on this computer"
        body={
          d ? (
            status?.chatgpt.signedIn ? (
              <>
                Signed in{status.chatgpt.email ? ` as ${status.chatgpt.email}` : ''}. {status.chatgpt.planUsage ? 'Using your ChatGPT plan.' : 'Plan usage was not granted.'}
              </>
            ) : (
              'Not signed in.'
            )
          ) : signedInSomewhere ? (
            `Signed in on ${devices.filter((x) => x.capabilities?.chatgpt?.signedIn).map((x) => x.name).join(', ')}.`
          ) : (
            'Sign in from the Wren desktop app on each computer you want to use it on.'
          )
        }
      >
        {d &&
          (status?.chatgpt.signedIn ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={async () => {
                try {
                  await d.chatgptSignOut();
                } catch (e) {
                  toast((e as Error).message || 'Could not sign out', 'error');
                }
              }}
            >
              Sign out
            </Button>
          ) : (
            <Button
              size="sm"
              loading={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  const r = await d.chatgptSignIn();
                  if (!r.ok) toast(r.error ?? 'Sign-in failed', 'error');
                } catch (e) {
                  toast((e as Error).message || 'Sign-in failed', 'error');
                } finally {
                  setBusy(false);
                }
              }}
            >
              Continue with ChatGPT
            </Button>
          ))}
      </Row>
      <Row title="ChatGPT plan usage" body="Review usage and set limits for Wren in your ChatGPT settings.">
        <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer" className={buttonClass('secondary', 'sm')}>
          Manage usage <ExternalLink className="h-3.5 w-3.5" />
        </a>
      </Row>
    </Section>
  );
}

function UsageLimits() {
  const { profile } = useApp();
  const toast = useToast();
  const on = profile?.settings?.resumeAfterLimits !== false;
  return (
    <Section id="usage-limits" title="Usage limits" subtitle="When a task stops because your ChatGPT, Claude, Codex, Grok or OpenCode plan reached its usage limit.">
      <Row title="Carry on when the limit resets" body="The task waits, then carries on by itself a minute after the reset. Limits that reset more than a day later, like weekly ones, wait for you to resume.">
        <Switch
          label="Carry on when the limit resets"
          checked={on}
          onChange={async (v) => {
            try {
              await api('/api/account/settings', { body: { settings: { resumeAfterLimits: v } } });
            } catch (e) {
              toast((e as Error).message, 'error');
              throw e;
            }
          }}
        />
      </Row>
    </Section>
  );
}

/** One message a day (lib/digest.ts, made by the server at the hour chosen). */
function MorningSummary() {
  const { profile, devices } = useApp();
  const toast = useToast();
  const on = profile?.settings?.morningSummary === true;
  const hour = morningHour(profile?.settings?.morningHour);
  const save = async (settings: { morningSummary?: boolean; morningHour?: number; morningLimits?: boolean }) => {
    try {
      await api('/api/account/settings', { body: { settings } });
    } catch (e) {
      toast((e as Error).message, 'error');
      throw e;
    }
  };
  // An older desktop app doesn't send them (0.1.67 and later do).
  const canSend = devices.some((d) => d.app_version && compareVersions(d.app_version, '0.1.67') >= 0);
  return (
    <Section id="morning" title="Morning summary" subtitle="One message a day, so you know where things stand before you start.">
      <Row
        title="Send me a morning summary"
        body={
          <>
            What finished since the last one, what waits for you and what runs today. A day with nothing to say sends nothing. <Link href="/app/summary" className="font-medium text-text underline underline-offset-2">{on ? 'Open the latest' : 'See what it looks like'}</Link>
          </>
        }
      >
        <Switch label="Send me a morning summary" checked={on} onChange={(v) => save({ morningSummary: v })} />
      </Row>
      {on && (
        <Row title="When" body={`In your time zone${profile?.timezone ? ` (${profile.timezone.replace(/_/g, ' ')})` : ''}.`}>
          <div className="w-32 shrink-0">
            <Select value={String(hour)} onChange={(e) => void save({ morningHour: Number(e.target.value) }).catch(() => {})} aria-label="When the morning summary comes">
              {Array.from({ length: 24 }, (_, h) => (
                <option key={h} value={h}>
                  {hourText(h)}
                </option>
              ))}
            </Select>
          </div>
        </Row>
      )}
      {on && (
        <Row
          title="Include plan limits"
          body={`How much of your Claude, Codex and Grok plans is used. While this is on, your computer sends Wren the percentages and reset times every few hours, and nothing else about those apps. Turning it off deletes them.${canSend ? '' : ' It needs the desktop app, version 0.1.67 or later.'}`}
        >
          <Switch label="Include plan limits in the morning summary" checked={profile?.settings?.morningLimits === true} onChange={(v) => save({ morningLimits: v })} />
        </Row>
      )}
    </Section>
  );
}

function LocalModelServer({
  d,
  policy,
  update,
}: {
  d: WrenDesktop;
  policy: DesktopPolicy;
  update: (p: Partial<DesktopPolicy>) => Promise<DesktopPolicy | null>;
}) {
  const { desktop: status } = useApp();
  const toast = useToast();
  const [localUrl, setLocalUrl] = useState(policy.localModelUrl);
  const [shownUrl, setShownUrl] = useState(policy.localModelUrl);
  if (shownUrl !== policy.localModelUrl) {
    setShownUrl(policy.localModelUrl);
    setLocalUrl(policy.localModelUrl);
  }
  const [refreshingCaps, setRefreshingCaps] = useState(false);

  return (
    <Section id="local-model" title="Local model server" subtitle="Stored on this computer. LM Studio (127.0.0.1:1234/v1) and Ollama (127.0.0.1:11434/v1) are detected automatically at the default URL.">
      <div className="px-4 py-4">
        <Label htmlFor="s-local">Server URL</Label>
        <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
          <Input
            id="s-local"
            value={localUrl}
            onChange={(e) => setLocalUrl(e.target.value)}
            onBlur={() => {
              if (localUrl !== policy.localModelUrl) {
                void update({ localModelUrl: localUrl }).catch(() => setLocalUrl(policy.localModelUrl));
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && localUrl !== policy.localModelUrl) {
                e.currentTarget.blur();
              }
            }}
          />
          <Badge tone={status?.local.reachable ? 'success' : 'neutral'}>
            {status?.local.reachable ? `${status.local.name ? `${status.local.name} · ` : ''}${status.local.models.length} models` : 'Not reachable'}
          </Badge>
          {d.refreshCapabilities && (
            <Button
              size="sm"
              variant="secondary"
              loading={refreshingCaps}
              aria-label="Refresh local models and installed CLIs"
              title="Re-scan local models and installed CLIs"
              onClick={async () => {
                setRefreshingCaps(true);
                try {
                  await d.refreshCapabilities!();
                  toast('Re-scanned local models and CLIs.');
                } catch (e) {
                  toast((e as Error).message || 'Could not refresh.', 'error');
                } finally {
                  setRefreshingCaps(false);
                }
              }}
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden /> Re-scan
            </Button>
          )}
        </div>
      </div>
    </Section>
  );
}

interface PushSub {
  id: string;
  endpoint: string;
  label: string;
  platform?: 'darwin' | 'win32' | 'linux' | null;
  created_at: string;
  last_used_at: string | null;
}

function Notifications() {
  const { profile, desktop: status } = useApp();
  const toast = useToast();
  const d = useDesktop();
  // The browser's permission (read after hydration), unless this page just changed it.
  const current = useSyncExternalStore(noSubscribe, pushState, () => 'unsupported' as PushState);
  const [changed, setState] = useState<PushState | null>(null);
  const [localEndpoint, setLocalEndpoint] = useState<string | null>(null);
  const [subs, setSubs] = useState<PushSub[]>([]);
  const [busy, setBusy] = useState<'on' | 'off' | 'test' | 'desk-test' | string | null>(null);
  const state = changed ?? current;
  const notifyComplete = profile?.settings?.notifyOnComplete !== false;
  const notifyApproval = profile?.settings?.notifyOnApproval !== false;

  const refreshSubs = useCallback(async () => {
    try {
      const [ep, r] = await Promise.all([d ? Promise.resolve(null) : currentPushEndpoint(), api<{ subscriptions: PushSub[] }>('/api/push/subscribe')]);
      setLocalEndpoint(ep);
      setSubs(r.subscriptions ?? []);
    } catch {
      /* ignore when signed out or offline */
    }
  }, [d]);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([d ? Promise.resolve(null) : currentPushEndpoint(), api<{ subscriptions: PushSub[] }>('/api/push/subscribe')])
      .then(([ep, r]) => {
        if (cancelled) return;
        setLocalEndpoint(ep);
        setSubs(r.subscriptions ?? []);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [d]);

  const savePref = async (patch: { notifyOnComplete?: boolean; notifyOnApproval?: boolean }) => {
    try {
      await api('/api/account/settings', { body: { settings: patch } });
    } catch (e) {
      toast((e as Error).message, 'error');
      throw e;
    }
  };

  const machine = status?.platform === 'win32' ? 'PC' : status?.platform === 'darwin' ? 'Mac' : 'computer';
  const browserSubscribed = state === 'granted' && !!localEndpoint;

  return (
    <Section id="notifications" title="Delivery & triggers" subtitle="Get told when agents finish, ask a question, or need approval.">
      {d ? (
        <Row title={`Desktop notifications on this ${machine}`} body="Native alerts from the Wren app when the window is in the background.">
          <Button
            size="sm"
            variant="secondary"
            loading={busy === 'desk-test'}
            onClick={async () => {
              setBusy('desk-test');
              try {
                if (d.testNotification) {
                  const r = await d.testNotification();
                  toast(r.ok ? 'Test notification sent.' : 'Notifications are not supported on this computer.', r.ok ? 'success' : 'error');
                } else if (typeof Notification !== 'undefined') {
                  new Notification('Notifications are on', { body: 'Wren will tell you when agents finish or need you.' });
                  toast('Test notification sent.', 'success');
                }
              } catch (e) {
                toast((e as Error).message || 'Could not send test notification.', 'error');
              } finally {
                setBusy(null);
              }
            }}
          >
            Send test
          </Button>
        </Row>
      ) : (
        <Row
          title="Push notifications in this browser"
          body={
            browserSubscribed
              ? 'On for this browser.'
              : state === 'denied'
                ? 'Blocked in your browser settings.'
                : state === 'needs-install'
                  ? 'On iPhone and iPad: tap Share → Add to Home Screen, open Wren from the Home Screen, then turn this on.'
                  : state === 'unsupported'
                    ? 'This browser does not support push notifications.'
                    : 'Off'
          }
        >
          {(state === 'default' || (state === 'granted' && !localEndpoint)) && (
            <Button
              size="sm"
              loading={busy === 'on'}
              onClick={async () => {
                setBusy('on');
                try {
                  const next = await enablePush();
                  setState(next);
                  await refreshSubs();
                  if (next === 'granted') toast('Notifications turned on.', 'success');
                  else if (next === 'denied') toast('Notifications were blocked in your browser.', 'error');
                } catch (e) {
                  toast((e as Error).message || 'Could not enable notifications.', 'error');
                } finally {
                  setBusy(null);
                }
              }}
            >
              <BellRing className="h-4 w-4" /> Turn on
            </Button>
          )}
          {browserSubscribed && (
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="secondary"
                loading={busy === 'test'}
                onClick={async () => {
                  setBusy('test');
                  try {
                    const r = await api<{ sent: number }>('/api/push/test', { body: {} });
                    toast(r.sent ? 'Test notification sent.' : 'No subscribed browsers yet.');
                  } catch (e) {
                    toast((e as Error).message, 'error');
                  } finally {
                    setBusy(null);
                  }
                }}
              >
                Send test
              </Button>
              <Button
                size="sm"
                variant="ghost"
                loading={busy === 'off'}
                onClick={async () => {
                  setBusy('off');
                  try {
                    await forgetPushHere({ optOut: true });
                    setLocalEndpoint(null);
                    await refreshSubs();
                    toast('Notifications turned off for this browser.');
                  } catch (e) {
                    toast((e as Error).message || 'Could not turn off notifications.', 'error');
                  } finally {
                    setBusy(null);
                  }
                }}
              >
                Turn off
              </Button>
            </div>
          )}
        </Row>
      )}
      <Row title="When a long or scheduled task finishes" body="Alert when a scheduled run or longer task (over 45 seconds) finishes. Quick chat replies stay quiet.">
        <Switch label="Notify when a long or scheduled task finishes" checked={notifyComplete} onChange={(v) => savePref({ notifyOnComplete: v })} />
      </Row>
      <Row title="When approval is needed" body="Alert when an agent asks permission before taking an action.">
        <Switch label="Notify when approval is needed" checked={notifyApproval} onChange={(v) => savePref({ notifyOnApproval: v })} />
      </Row>
      {subs.length > 0 && (
        <div className="px-4 py-3.5">
          <p className="text-sm font-medium">Subscribed browsers &amp; phones</p>
          <p className="mt-0.5 text-[12.5px] text-muted">
            {d && subs.some((s) => s.platform && s.platform === status?.platform)
              ? `Browser alerts on this ${machine} are paused automatically while the Wren desktop app is running (phone alerts still work). Remove any browser you no longer want notifications from.`
              : 'Web Push alerts go to these browsers. Remove any you no longer want notifications from.'}
          </p>
          <ul className="mt-2.5 space-y-1.5">
            {subs.map((s) => {
              const isHere = !d && !!localEndpoint && s.endpoint === localEndpoint;
              const pausedByDesktop = !!d && !!s.platform && s.platform === status?.platform;
              return (
                <li key={s.id} className="flex items-center justify-between gap-2 rounded-lg bg-bg-subtle px-3 py-2 text-[13px]">
                  <div className="min-w-0">
                    <span className="font-medium text-text">{s.label}</span>
                    {isHere && <Badge tone="brand" className="ml-2">This browser</Badge>}
                    {pausedByDesktop && <Badge tone="neutral" className="ml-2">Paused while Wren desktop is open</Badge>}
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    loading={busy === s.id}
                    aria-label={`Remove ${s.label}`}
                    onClick={async () => {
                      setBusy(s.id);
                      try {
                        if (isHere) await forgetPushHere({ optOut: true });
                        else await api('/api/push/subscribe', { method: 'DELETE', body: { id: s.id } });
                        setSubs((cur) => cur.filter((x) => x.id !== s.id));
                        if (isHere) setLocalEndpoint(null);
                        toast(`Removed ${s.label}.`);
                      } catch (e) {
                        toast((e as Error).message || 'Could not remove browser.', 'error');
                      } finally {
                        setBusy(null);
                      }
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden /> Remove
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </Section>
  );
}

function ThisComputer({
  d,
  policy,
  setPolicy,
  update,
}: {
  d: WrenDesktop;
  policy: DesktopPolicy | null;
  setPolicy: (p: DesktopPolicy) => void;
  update: (p: Partial<DesktopPolicy>) => Promise<DesktopPolicy | null>;
}) {
  const { desktop: status, userId, email, guest, devices } = useApp();
  const toast = useToast();
  const [dropping, setDropping] = useState(false);

  if (!policy) {
    return (
      <>
        <p className="rounded-xl border border-border bg-bg-subtle/60 px-3.5 py-2.5 text-[12.5px] text-muted">
          These permissions are stored on this computer and can only be changed here — not from the web or your phone.
        </p>
        <Section id="computer" title="Device & updates">
          <div className="space-y-3 px-4 py-4">
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-3.5 w-64" />
          </div>
          <div className="space-y-3 px-4 py-4">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-3.5 w-52" />
          </div>
        </Section>
      </>
    );
  }
  return (
    <>
      <p className="rounded-xl border border-border bg-bg-subtle/60 px-3.5 py-2.5 text-[12.5px] text-muted">
        These permissions are stored on this computer and can only be changed here — not from the web or your phone.
      </p>

      <Section id="computer" title="Device & updates">
        <Row title={status?.deviceName ?? 'This computer'} body={status?.linked ? `${guest && !linkedElsewhere(status, { userId, email, devices }) ? 'Your agents can work here' : `Linked to ${status.account?.email ?? 'your account'}`} · Wren ${status.version}` : 'Not linked'}>
          <div className="flex items-center gap-2">
            {status?.linked && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void d.unlink().catch((e: unknown) => toast(e instanceof Error ? e.message : 'Could not unlink computer.', 'error'))}
              >
                <Unlink className="h-3.5 w-3.5" aria-hidden /> Unlink
              </Button>
            )}
            <Laptop className="h-5 w-5 text-faint" />
          </div>
        </Row>
        <div id="updates" className="scroll-mt-24">
          <UpdateRow d={d} status={status} />
        </div>
      </Section>

      <Section id="folders" title="Folders & capabilities" subtitle="Choose which folders and tools agents may access on this computer.">
        <div
          className={cx('px-4 py-3.5 transition-colors', dropping && 'bg-brand-soft/40')}
          onDragOver={(e) => {
            if (!d.addDroppedFolder) return;
            e.preventDefault();
            setDropping(true);
          }}
          onDragLeave={() => setDropping(false)}
          onDrop={async (e) => {
            if (!d.addDroppedFolder) return;
            e.preventDefault();
            setDropping(false);
            const files = Array.from(e.dataTransfer.files ?? []);
            if (!files.length) return;
            for (const f of files) {
              try {
                const next = await d.addDroppedFolder(f);
                setPolicy(next);
              } catch (err) {
                toast((err as Error).message || 'Drop a folder, not a file.', 'error');
              }
            }
          }}
        >
          <p className="text-sm font-medium">Folders agents may use</p>
          <p className="mt-0.5 text-[12.5px] text-muted">
            {status?.platform === 'win32'
              ? 'Agents’ file tools work only inside these folders. Windows has no sandbox for terminal commands: anything that can change files asks you first, but read-only commands can still see other files.'
              : 'Agents’ file tools work only inside these folders. Terminal commands run in a macOS sandbox: they can’t change anything outside these folders or read the rest of your home folder (developer tool settings and caches excepted).'}
          </p>
          <ul className="mt-2.5 space-y-1">
            {policy.folders.map((f) => (
              <li key={f} className="flex items-center gap-2 rounded-lg bg-bg-subtle px-3 py-1.5 font-mono text-[12.5px]">
                <span className="min-w-0 flex-1 truncate">{f}</span>
                <button onClick={() => void update({ folders: policy.folders.filter((x) => x !== f) }).catch(() => {})} className="text-faint hover:text-danger" aria-label={`Remove ${f}`}>
                  <X className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ul>
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              onClick={async () => {
                try {
                  setPolicy(await d.addFolder());
                } catch (e) {
                  toast((e as Error).message || 'Could not add folder.', 'error');
                }
              }}
            >
              <FolderPlus className="h-4 w-4" /> Add folder
            </Button>
            {d.addDroppedFolder && <span className="text-[12px] text-faint">or drag a folder here</span>}
          </div>
        </div>
        <Row title="Terminal commands" body="Run commands in allowed folders. Risky commands still ask first.">
          <Switch label="Terminal" checked={policy.shell} onChange={(v) => update({ shell: v }).then(() => {})} />
        </Row>
        <Row title="Browser" body="Let agents drive a separate Chrome window (your normal profile is never used).">
          <Switch label="Browser" checked={policy.browser} onChange={(v) => update({ browser: v }).then(() => {})} />
        </Row>
        <Row title="Screen capture" body="Allow agents to request screenshots of your screen (always asks).">
          <Switch label="Screen" checked={policy.screen} onChange={(v) => update({ screen: v }).then(() => {})} />
        </Row>
        <Row title="Approve from other devices" body="Let approvals from your phone or the web unlock actions on this computer. Off means only this computer can approve.">
          <Switch label="Remote approvals" checked={policy.remoteApprovals} onChange={(v) => update({ remoteApprovals: v }).then(() => {})} />
        </Row>
      </Section>

      {(typeof policy.keepAwake === 'boolean' || typeof policy.launchAtLogin === 'boolean') && (
        <Section id="system" title="System behavior">
          {typeof policy.keepAwake === 'boolean' && (
            <Row title="Stay awake while agents work" body="Stops this computer going to sleep while a task runs on it, and for a minute after. The screen can still turn off, and closing a laptop's lid can still put it to sleep.">
              <Switch label="Stay awake" checked={policy.keepAwake} onChange={(v) => update({ keepAwake: v }).then(() => {})} />
            </Row>
          )}
          {typeof policy.launchAtLogin === 'boolean' && (
            <Row title="Start when you log in" body="Open Wren automatically when you sign in to this computer so your local agents stay online.">
              <Switch label="Start when you log in" checked={policy.launchAtLogin} onChange={(v) => update({ launchAtLogin: v }).then(() => {})} />
            </Row>
          )}
        </Section>
      )}
    </>
  );
}

const sentence = (t: string) => (/[.!?]$/.test(t) ? t : `${t}.`);

/** The desktop app's self-updater. Older desktop builds report less (no progress, no retry time), and this copes with both. */
function UpdateRow({ d, status }: { d: WrenDesktop; status: DesktopStatus | null | undefined }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [installing, setInstalling] = useState(false);
  const [checking, setChecking] = useState(false);
  const u = status?.update;
  const manual = (
    <button type="button" className="underline underline-offset-2 hover:text-text" onClick={() => d.openExternal(`${location.origin}/download`)}>
      download it yourself
    </button>
  );
  const seeWhatsNew = (
    <button type="button" className="underline underline-offset-2 hover:text-text" onClick={openWhatsNew}>
      What’s new
    </button>
  );
  const pct = u?.downloading && u.total ? Math.min(100, Math.floor(((u.received ?? 0) / u.total) * 100)) : null;
  let body: React.ReactNode;
  if (u?.ready)
    body = (
      <>
        Version {u.version} is ready to install.{u.error ? ` ${sentence(u.error)}` : ''} {seeWhatsNew}.
      </>
    );
  else if (u?.downloading)
    body =
      pct === null ? (
        // Builds before 0.1.9 don't report progress, so there's no telling whether they're stuck.
        <>Downloading {u.version}… If this doesn’t finish, {manual}.</>
      ) : (
        <>
          Downloading {u.version}… {pct}% of {Math.round(u.total! / 1e6)} MB
          <span role="progressbar" aria-label={`Downloading Wren ${u.version}`} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} className="mt-1.5 block h-1 max-w-64 overflow-hidden rounded-full bg-border">
            <span className="block h-full rounded-full bg-brand-solid transition-[width] duration-700" style={{ width: `${pct}%` }} />
          </span>
        </>
      );
  else if (u?.available && u.error)
    body = (
      <>
        Couldn’t download {u.version}: {sentence(u.error)}
        {u.retryAt ? ` Wren will try again at ${new Date(u.retryAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}.` : ''} You can also {manual}.
      </>
    );
  else if (u?.error) body = sentence(u.error);
  else
    body = (
      <>
        You’re on {status?.version}. {seeWhatsNew}.
      </>
    );
  return (
    <Row title="Updates" body={body}>
      {u?.ready ? (
        <Button
          size="sm"
          loading={installing}
          onClick={async () => {
            const running = status?.runningRuns ?? 0;
            if (running > 0) {
              const ok = await confirm({
                title: `Restart to update to ${u.version}?`,
                body: `${running === 1 ? 'The task' : `The ${running} tasks`} running on this computer will be stopped.`,
                confirmLabel: 'Restart & update',
              });
              if (!ok) return;
            }
            setInstalling(true);
            try {
              const res = await d.installUpdate();
              if (res === 'failed') toast(sentence(u.error ?? 'Could not install update.'), 'error');
              else if (res === 'busy') toast('An update is already being installed.');
            } catch (e) {
              toast(e instanceof Error ? e.message : 'Could not install update.', 'error');
            } finally {
              setInstalling(false);
            }
          }}
        >
          Restart & update
        </Button>
      ) : u?.downloading ? null : (
        <Button
          size="sm"
          variant="secondary"
          loading={checking}
          onClick={async () => {
            setChecking(true);
            try {
              const r = await d.checkUpdate();
              if (r?.ready) toast(`Version ${r.version} is ready to install.`, 'success');
              else if (r?.downloading) toast(`Downloading ${r.version}…`);
              else if (r?.error) toast(r.available ? `Couldn’t download ${r.version}: ${sentence(r.error)}` : sentence(r.error), 'error');
              else toast('Wren is up to date.');
            } catch (e) {
              toast((e as Error).message || 'Could not check for updates.', 'error');
            } finally {
              setChecking(false);
            }
          }}
        >
          <RefreshCw className="h-4 w-4" /> {u?.error ? 'Try again' : 'Check'}
        </Button>
      )}
    </Row>
  );
}

function noSubscribe() {
  return () => {};
}

function Appearance() {
  const brightness = useBrightness();
  return (
    <Section id="appearance" title="Appearance">
      <div className="grid grid-cols-3 gap-2 px-4 py-4" role="radiogroup" aria-label="Light or dark">
        {(
          [
            { id: 'system', label: 'System', Icon: SunMoon },
            { id: 'light', label: 'Light', Icon: Sun },
            { id: 'dark', label: 'Dark', Icon: Moon },
          ] as const
        ).map((o) => (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={brightness === o.id}
            onClick={() => chooseBrightness(o.id)}
            className={cx(
              'relative flex flex-col items-center gap-1.5 rounded-xl border py-3 text-sm transition-[border-color,box-shadow,color,background-color] duration-150',
              brightness === o.id ? 'border-brand bg-brand-soft/40 font-medium text-text' : 'border-border text-muted hover:border-border-strong hover:text-text',
            )}
          >
            <o.Icon className="h-5 w-5" aria-hidden /> {o.label}
            {brightness === o.id && <Check className="absolute top-2 right-2 h-3.5 w-3.5 text-brand" aria-hidden />}
          </button>
        ))}
      </div>
      <div className="px-4 pt-3.5 pb-4">
        <p className="mb-3 text-sm font-medium">Theme</p>
        <LookPicker />
      </div>
    </Section>
  );
}

function Account() {
  const { guest } = useApp();
  const toast = useToast();
  const confirm = useConfirm();
  const d = useDesktop();
  const [deleting, setDeleting] = useState(false);
  return (
    <Section id="account" title={guest ? 'Your data' : 'Account'} subtitle={guest ? `Only ${d ? 'the Wren app on this computer' : 'this browser'} can open what you make without an account. After 90 days without use, it’s deleted.` : undefined}>
      {!guest && (
        <Row title="Sign out" body={d ? 'Signs out of Wren on this computer.' : 'Signs out of this browser.'}>
          <Button size="sm" variant="secondary" onClick={() => void signOutHere()}>
            Sign out
          </Button>
        </Row>
      )}
      <Row title="Export your data" body="Everything your pages show: agents, memories, playbooks, goals, schedules, tasks with every message and step, and the list of your files (download those from Files). No keys or passwords.">
        <a href="/api/account/export" download className={buttonClass('secondary', 'sm')}>
          Download
        </a>
      </Row>
      <Row title={guest ? 'Delete everything' : 'Delete account'} body="Permanently deletes your agents, tasks, files, connections and linked devices.">
        <Button
          size="sm"
          variant="danger"
          loading={deleting}
          onClick={async () => {
            const ok = await confirm({
              title: guest ? 'Delete everything?' : 'Delete your account?',
              body: 'This permanently deletes your agents, tasks, files, connections and linked computers. It can’t be undone.',
              confirmLabel: guest ? 'Delete everything' : 'Delete account',
              danger: true,
              typeToConfirm: 'DELETE',
            });
            if (!ok) return;
            setDeleting(true);
            try {
              await api('/api/account/settings', { method: 'DELETE', body: { confirm: 'DELETE' } });
              // The account's subscriptions went with it; end this browser's and close what it shows.
              await signOutHere('/', { local: true });
            } catch (e) {
              toast((e as Error).message, 'error');
              setDeleting(false);
            }
          }}
        >
          Delete
        </Button>
      </Row>
    </Section>
  );
}
