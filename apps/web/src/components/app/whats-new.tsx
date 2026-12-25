'use client';

import { ChevronDown, ChevronRight, ExternalLink, Sparkles } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Markdown } from '../markdown';
import { Badge, Button, cx, Dialog, Spinner } from '../ui';
import { useApp } from './provider';
import { api } from '@/lib/client/api';
import { useDesktop } from '@/lib/client/desktop';
import { highestVersion, partitionReleases, type ReleaseEntry } from '@/lib/whats-new';

export const WHATS_NEW_EVENT = 'wren:whats-new';
const SEEN_KEY = 'wren:seen-version';
const RELEASES_URL = 'https://github.com/tamoghnakabi-wq/wren/releases';

/** Open the "What's new" dialog from anywhere in the app. */
export function openWhatsNew() {
  window.dispatchEvent(new Event(WHATS_NEW_EVENT));
}

// Shared client store so the dialog and sidebar button fetch `/api/releases` once and stay in sync on dismiss.
type StoreState = { loaded: boolean; loading: boolean; releases: ReleaseEntry[]; localSeen: string | null };
let state: StoreState = { loaded: false, loading: false, releases: [], localSeen: null };
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());
const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};
const snapshot = () => state;
const SERVER_SNAPSHOT: StoreState = { loaded: false, loading: false, releases: [], localSeen: null };

function readLocalSeen(): string | null {
  try {
    return localStorage.getItem(SEEN_KEY);
  } catch {
    return null;
  }
}

function recordLocalSeen(version: string) {
  try {
    localStorage.setItem(SEEN_KEY, version);
  } catch {
    /* private mode */
  }
  state = { ...state, localSeen: highestVersion(state.localSeen, version) };
  notify();
}

let inFlight: Promise<void> | null = null;
let loadedFor: string | null = null;
/** Loads the notes once, and once more if they were loaded before the app's own version was known and don't have it. */
function ensureReleasesLoaded(installed?: string | null) {
  const want = installed ?? null;
  if (inFlight || (state.loaded && (!want || loadedFor === want || state.releases.some((r) => r.version === want)))) return;
  loadedFor = want;
  const localSeen = readLocalSeen();
  state = { ...state, loading: true, localSeen };
  notify();
  inFlight = fetch(`/api/releases${want ? `?installed=${encodeURIComponent(want)}` : ''}`)
    .then((r) => (r.ok ? r.json() : null))
    .then((j: { recent?: ReleaseEntry[]; version?: string; name?: string; notes?: string; publishedAt?: string; htmlUrl?: string } | null) => {
      let releases: ReleaseEntry[] = Array.isArray(j?.recent) ? j.recent : [];
      if (!releases.length && j?.version && j?.notes) {
        releases = [{ version: j.version, name: j.name || `Wren ${j.version}`, notes: j.notes, publishedAt: j.publishedAt, htmlUrl: j.htmlUrl }];
      }
      state = { loaded: true, loading: false, releases, localSeen: readLocalSeen() };
    })
    .catch(() => {
      state = { loaded: true, loading: false, releases: [], localSeen: readLocalSeen() };
    })
    .finally(() => {
      inFlight = null;
      notify();
    });
}

/** `ready` is false while the desktop app hasn't said its version yet. */
function useReleaseStore(installed: string | undefined, ready: boolean) {
  const s = useSyncExternalStore(subscribe, snapshot, () => SERVER_SNAPSHOT);
  useEffect(() => {
    if (ready) ensureReleasesLoaded(installed);
  }, [installed, ready, s.loaded]);
  return s;
}

function formatDate(iso?: string): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

/** Whether there is an unseen update for the signed-in user (for subtle sidebar badge). */
export function useHasWhatsNew(): boolean {
  const { desktop: deskStatus, profile, agents, agentsLoading } = useApp();
  const deskBridge = useDesktop();
  const { loaded, releases, localSeen } = useReleaseStore(deskStatus?.version, !deskBridge || !!deskStatus);
  return useMemo(() => {
    if (!loaded || !profile || agentsLoading) return false;
    if (deskBridge && !deskStatus) return false;
    const seen = highestVersion(localSeen, profile.settings?.seenVersion);
    const onboarded = !!profile.onboarded_at || agents.length > 0;
    return partitionReleases({ releases, installedVersion: deskStatus?.version, seenVersion: seen, onboarded }).hasUnread;
  }, [loaded, releases, localSeen, deskBridge, deskStatus, profile, agents.length, agentsLoading]);
}

/**
 * Automatic "What's new" dialog after each update, plus manual trigger via `openWhatsNew()` or `?whats-new=1`.
 */
export function WhatsNew() {
  const { desktop: deskStatus, profile, agents, agentsLoading } = useApp();
  const deskBridge = useDesktop();
  const { loaded, loading, releases, localSeen } = useReleaseStore(deskStatus?.version, !deskBridge || !!deskStatus);
  const [manualOpen, setManualOpen] = useState(false);
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const [showEarlier, setShowEarlier] = useState(false);

  // Listen for manual open requests (Sidebar, Settings, ⌘K, desktop menu bar).
  useEffect(() => {
    const onOpen = () => {
      ensureReleasesLoaded();
      setManualOpen(true);
    };
    window.addEventListener(WHATS_NEW_EVENT, onOpen);
    return () => window.removeEventListener(WHATS_NEW_EVENT, onOpen);
  }, []);

  // Support deep link `/app?whats-new=1` (e.g. from desktop menu bar when window wasn't open yet).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    if (url.searchParams.get('whats-new') === '1') {
      url.searchParams.delete('whats-new');
      window.history.replaceState(null, '', url.pathname + url.search + url.hash);
      ensureReleasesLoaded();
      // Defer state update to a microtask so react-hooks/set-state-in-effect stays happy.
      queueMicrotask(() => setManualOpen(true));
    }
  }, []);

  const seen = highestVersion(localSeen, profile?.settings?.seenVersion, dismissedVersion);
  const waitingForDesktop = !!deskBridge && !deskStatus;
  const chatgptWelcomeOpen = !!deskStatus?.chatgpt.signedIn && !!deskStatus.chatgpt.planUsage && !!profile && !profile.settings?.chatgptWelcomed;
  const isOnboarded = !!profile?.onboarded_at || agents.length > 0;

  const part = useMemo(
    () =>
      partitionReleases({
        releases,
        installedVersion: deskStatus?.version,
        seenVersion: seen,
        onboarded: isOnboarded,
      }),
    [releases, deskStatus?.version, seen, isOnboarded],
  );

  // For brand-new accounts during onboarding, quietly baseline `seenVersion` so the first update after signup pops up.
  useEffect(() => {
    if (!loaded || waitingForDesktop || agentsLoading || !profile || isOnboarded || seen || !part.currentVersion) return;
    recordLocalSeen(part.currentVersion);
    api('/api/account/settings', { body: { settings: { seenVersion: part.currentVersion } } }).catch(() => {});
  }, [loaded, waitingForDesktop, agentsLoading, profile, isOnboarded, seen, part.currentVersion]);

  const autoOpen = loaded && !waitingForDesktop && !agentsLoading && !chatgptWelcomeOpen && !!profile && part.shouldAutoOpen;
  const open = manualOpen || autoOpen;

  const markSeen = useCallback(
    (version: string | null) => {
      if (!version) return;
      setDismissedVersion(version);
      recordLocalSeen(version);
      const saved = highestVersion(profile?.settings?.seenVersion);
      if (!saved || highestVersion(saved, version) !== saved) {
        api('/api/account/settings', { body: { settings: { seenVersion: version } } }).catch(() => {});
      }
    },
    [profile?.settings?.seenVersion],
  );

  const close = useCallback(() => {
    setManualOpen(false);
    setShowEarlier(false);
    markSeen(part.shownVersion);
  }, [markSeen, part.shownVersion]);

  if (!open) return null;

  const lead = part.fresh[0];
  const title = lead ? `What’s new in Wren ${lead.version}` : 'What’s new in Wren';

  return (
    <Dialog
      open
      onClose={close}
      title={title}
      footer={
        <div className="flex w-full items-center justify-between gap-3">
          <a
            href={lead?.htmlUrl ?? RELEASES_URL}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              if (deskBridge) {
                e.preventDefault();
                void deskBridge.openExternal(lead?.htmlUrl ?? RELEASES_URL);
              }
            }}
            className="inline-flex items-center gap-1 text-[13px] text-muted transition-colors hover:text-text"
          >
            All releases <ExternalLink className="h-3.5 w-3.5" aria-hidden />
          </a>
          <Button onClick={close}>Got it</Button>
        </div>
      }
    >
      {loading && !releases.length ? (
        <div className="flex items-center justify-center py-10">
          <Spinner label="Loading release notes" />
        </div>
      ) : !part.fresh.length && !part.pendingUpdate ? (
        <p className="text-sm text-muted">No release notes are available right now. Check back after the next update.</p>
      ) : (
        <div className="space-y-5">
          {autoOpen && lead && (
            <div className="flex items-center gap-2 rounded-xl border border-brand/25 bg-brand-soft/60 px-3 py-2 text-[13px] text-text">
              <Sparkles className="h-4 w-4 shrink-0 text-brand" aria-hidden />
              <span>
                {part.fresh.length > 1
                  ? `Wren updated — here’s what changed across the last ${part.fresh.length} releases.`
                  : `You’re now on Wren ${lead.version}. Here’s what’s new and fixed.`}
              </span>
            </div>
          )}

          {part.pendingUpdate && (
            <div className="rounded-xl border border-border bg-bg-subtle/70 p-3.5">
              <div className="mb-1.5 flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold">v{part.pendingUpdate.version}</span>
                <Badge tone="brand">Available to install</Badge>
                {formatDate(part.pendingUpdate.publishedAt) && <span className="text-[12px] text-faint">{formatDate(part.pendingUpdate.publishedAt)}</span>}
              </div>
              <div className="text-[13.5px] leading-relaxed text-muted">
                <Markdown>{part.pendingUpdate.notes}</Markdown>
              </div>
            </div>
          )}

          <div className="space-y-5">
            {part.fresh.map((r, i) => (
              <section key={r.version} className={cx(i > 0 && 'border-t border-border pt-4')}>
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold">v{r.version}</h3>
                  {i === 0 && (part.hasUnread || r.version === part.currentVersion) && (
                    <Badge tone={part.hasUnread ? 'brand' : 'neutral'}>{part.hasUnread ? 'New' : 'Current'}</Badge>
                  )}
                  {formatDate(r.publishedAt) && <span className="text-[12px] text-faint">{formatDate(r.publishedAt)}</span>}
                </div>
                <div className="text-[13.5px] leading-relaxed text-muted">
                  <Markdown>{r.notes}</Markdown>
                </div>
              </section>
            ))}
          </div>

          {part.earlier.length > 0 && (
            <div className="border-t border-border pt-3">
              <button
                type="button"
                onClick={() => setShowEarlier((v) => !v)}
                aria-expanded={showEarlier}
                className="flex w-full items-center gap-1.5 rounded-lg py-1 text-[13px] font-medium text-muted transition-colors hover:text-text"
              >
                {showEarlier ? <ChevronDown className="h-4 w-4 shrink-0" aria-hidden /> : <ChevronRight className="h-4 w-4 shrink-0" aria-hidden />}
                Earlier updates ({part.earlier.length})
              </button>
              {showEarlier && (
                <div className="mt-3 space-y-4">
                  {part.earlier.map((r) => (
                    <section key={r.version} className="rounded-xl border border-border/70 bg-bg-subtle/40 p-3.5">
                      <div className="mb-1.5 flex flex-wrap items-center gap-2">
                        <h4 className="text-[13.5px] font-semibold">v{r.version}</h4>
                        {formatDate(r.publishedAt) && <span className="text-[12px] text-faint">{formatDate(r.publishedAt)}</span>}
                      </div>
                      <div className="text-[13px] leading-relaxed text-muted">
                        <Markdown>{r.notes}</Markdown>
                      </div>
                    </section>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </Dialog>
  );
}
