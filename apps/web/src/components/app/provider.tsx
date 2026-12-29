'use client';

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { approvalNotice } from '@wren/core/approval-notice';
import { api } from '@/lib/client/api';
import { appQueries, type AppQuery, type StartData } from '@/lib/app-queries';
import { approvalOf, besidesWaiting } from '@/lib/client/inbox';
import { expectRows, useLive } from '@/lib/client/live';
import { supabase } from '@/lib/client/supabase';
import { desktop, type DesktopStatus } from '@/lib/client/desktop';
import { safeNext } from '@/lib/next-path';
import type { Agent, Approval, Device, Notification, Profile, Session } from '@/lib/client/types';
import { useToast } from '../ui';
import { watchAccount } from './sign-out';

interface AppState {
  userId: string;
  /** The account's address; '' without an account. */
  email: string;
  /** Uses Wren without an account: no cloud computers, and only this browser or app opens the profile. */
  guest: boolean;
  profile: Profile | null;
  agents: Agent[];
  agentsLoading: boolean;
  /** The agents couldn’t be loaded (offline, say) and none are known: not the same as having none. */
  agentsFailed: boolean;
  reloadAgents: () => void;
  devices: Device[];
  approvals: Approval[];
  notifications: Notification[];
  unread: number;
  active: Session[];
  /** The chats that moved last, whatever their state (the sidebar's list; Home's recent tasks). */
  recent: Session[];
  recentLoading: boolean;
  recentFailed: boolean;
  reloadRecent: () => void;
  desktop: DesktopStatus | null;
  flags: { platform: boolean; testModel: boolean; push: boolean };
  reloadProfile: () => void;
  agentById: (id: string | null | undefined) => Agent | undefined;
}

const Ctx = createContext<AppState | null>(null);

function setInboxBadge(count: number) {
  const d = desktop();
  if (d?.setBadge) {
    void d.setBadge(count).catch(() => {});
    return;
  }
  const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
  if (count > 0) void nav.setAppBadge?.(count).catch(() => {});
  else void nav.clearAppBadge?.().catch(() => {});
}

/** What an approval asks for, as its notification says it: null when it can't be answered from there. */
async function askedFor(id: string): Promise<{ id: string; body: string; whole: boolean } | null> {
  const { data } = await supabase().from('approvals').select('tool,title,risk,status,detail').eq('id', id).maybeSingle();
  const a = data as Pick<Approval, 'tool' | 'title' | 'risk' | 'status' | 'detail'> | null;
  if (!a || a.status !== 'pending' || a.detail?.localOnly) return null;
  return { id, ...approvalNotice({ tool: a.tool, title: a.title, risk: a.risk, reason: a.detail?.reason, args: a.detail?.args }) };
}

export function useApp(): AppState {
  const c = useContext(Ctx);
  if (!c) throw new Error('useApp outside provider');
  return c;
}

/** `start`: the lists' first rows, on their way with the page (lib/start-data.ts). */
/** Safari and every browser on an iPhone or iPad: they forget a sign-in kept by script after a week (app/auth/keep). */
const SAFARI = /^(?!.*(?:Chrome|Chromium|Android)).*AppleWebKit/;

export function AppProvider({ userId, email: known, guest: started, start, children }: { userId: string; email: string; guest?: boolean; start?: Promise<StartData>; children: ReactNode }) {
  const [q] = useState(() => {
    const queries = appQueries(userId);
    // Made a real promise first: the one React hands over from the server has a `then` that returns nothing.
    const ahead = start && Promise.resolve(start);
    if (ahead) for (const name of Object.keys(queries) as AppQuery[]) expectRows(queries[name], ahead.then((s) => s[name]));
    return queries;
  });
  const profile = useLive<Profile>(q.profile);
  const agents = useLive<Agent>(q.agents);
  const devices = useLive<Device>(q.devices);
  const approvals = useLive<Approval>(q.approvals);
  const notifications = useLive<Notification>(q.notifications);
  const active = useLive<Session>(q.active);
  const recent = useLive<Session>(q.recent);
  const [desk, setDesk] = useState<DesktopStatus | null>(null);
  const [flags, setFlags] = useState({ platform: false, testModel: false, push: false });
  useEffect(() => {
    fetch('/api/me')
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => j?.flags && setFlags(j.flags))
      .catch(() => {});
  }, []);

  const prof = profile.rows[0];
  // Someone without an account who adds one: the profile's address appears once its link was opened, wherever that was.
  // The page follows at once; the sign-in here is renewed so it says so too.
  const added = started ? prof?.email : undefined;
  const email = known || added || '';
  const guest = !!started && !added;
  const toast = useToast();
  useEffect(() => {
    if (!added) return;
    toast('Your account is ready', 'success');
    void supabase().auth.refreshSession().catch(() => {});
  }, [added, toast]);
  const reloadProfile = profile.reload;
  useEffect(() => {
    if (!guest) return;
    // Back from the mail app: look again, in case the live update didn't get through.
    const look = () => document.visibilityState === 'visible' && reloadProfile();
    document.addEventListener('visibilitychange', look);
    return () => document.removeEventListener('visibilitychange', look);
  }, [guest, reloadProfile]);
  useEffect(() => {
    if (!guest || !SAFARI.test(navigator.userAgent)) return;
    const { data } = supabase().auth.onAuthStateChange((event) => {
      if (event === 'INITIAL_SESSION' || event === 'TOKEN_REFRESHED') setTimeout(() => void fetch('/auth/keep', { method: 'POST' }).catch(() => {}));
    });
    return () => data.subscription.unsubscribe();
  }, [guest]);

  // First visit: adopt the browser's time zone instead of the UTC default.
  useEffect(() => {
    if (!prof || prof.timezone !== 'UTC' || prof.settings?.tzChecked) return;
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    fetch('/api/account/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(tz && tz !== 'UTC' ? { timezone: tz, settings: { tzChecked: true } } : { settings: { tzChecked: true } }) }).catch(() => {});
  }, [prof]);

  // Mark account onboarded once the user has an agent or task (fixes profiles.onboarded_at staying null).
  const onboardMarked = useRef(false);
  useEffect(() => {
    if (onboardMarked.current || !prof || prof.onboarded_at) return;
    if (!agents.rows.length && !active.rows.length) return;
    onboardMarked.current = true;
    fetch('/api/account/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ onboarded: true }) }).catch(() => {});
  }, [prof, agents.rows.length, active.rows.length]);

  useEffect(() => {
    const d = desktop();
    if (!d) return;
    d.status().then(setDesk).catch(() => {});
    return d.onStatus(setDesk);
  }, []);

  // Native notifications inside the desktop app for every newly arrived unread notification
  // when the window is hidden or unfocused, respecting notification preferences and deduplicating approvals.
  const seenNotifIds = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (notifications.loading) return;
    if (seenNotifIds.current === null) {
      seenNotifIds.current = new Set(notifications.rows.map((n) => n.id));
      return;
    }
    const d = desktop();
    const settings = prof?.settings;
    const now = Date.now();
    for (const n of notifications.rows) {
      if (seenNotifIds.current.has(n.id)) continue;
      seenNotifIds.current.add(n.id);
      if (!d || n.read_at) continue;
      if (now - new Date(n.created_at).getTime() > 60_000) continue;
      if (n.kind === 'run_completed' && settings?.notifyOnComplete === false) continue;
      if (n.kind === 'approval' && settings?.notifyOnApproval === false) continue;
      if (document.visibilityState === 'visible' && document.hasFocus()) continue;
      const approvalId = approvalOf(n);
      const tag = approvalId ? `approval-${approvalId}` : n.id;
      if (d.notify) {
        const note = { title: n.title, body: n.body, url: n.url ?? undefined, tag };
        if (!approvalId || !d.onApprovalAnswer) void d.notify(note);
        else void askedFor(approvalId).then((approval) => d.notify!({ ...note, ...(approval?.id ? { body: approval.body, approval: { id: approval.id, whole: approval.whole } } : {}) }));
      } else if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        const native = new Notification(n.title, { body: n.body, tag });
        native.onclick = () => {
          if (n.url) window.location.assign(safeNext(n.url, '/app'));
        };
      }
    }
  }, [notifications.loading, notifications.rows, prof?.settings]);

  // Approve or Deny pressed on the desktop app's notification, for a task that runs elsewhere (its own tasks' it answers itself).
  useEffect(() => {
    const d = desktop();
    return d?.onApprovalAnswer?.(({ id, approve, url }) => {
      api<{ status: string }>(`/api/approvals/${id}`, { body: { approve, via: 'push' } })
        .then((r) => (r.status === (approve ? 'approved' : 'denied') ? undefined : Promise.reject(new Error('It was already answered, or it ran out.'))))
        .catch((e: Error) => void d.notify?.({ title: approve ? 'Couldn’t approve it' : 'Couldn’t deny it', body: e.message, url }));
    });
  }, []);

  // Sync unread inbox count (approvals + unread notifications) to Dock/taskbar badge and PWA app badge.
  const unread = useMemo(() => besidesWaiting(notifications.rows, approvals.rows).filter((n) => !n.read_at).length, [notifications.rows, approvals.rows]);
  const inboxCount = approvals.rows.length + unread;
  useEffect(() => setInboxBadge(inboxCount), [inboxCount]);
  useEffect(() => watchAccount(userId, () => setInboxBadge(0)), [userId]);

  const value = useMemo<AppState>(
    () => ({
      userId,
      email,
      guest,
      profile: profile.rows[0] ?? null,
      agents: agents.rows,
      agentsLoading: agents.loading,
      agentsFailed: !!agents.error && !agents.rows.length,
      reloadAgents: agents.reload,
      devices: devices.rows,
      approvals: approvals.rows,
      notifications: notifications.rows,
      unread,
      active: active.rows,
      recent: recent.rows,
      recentLoading: recent.loading,
      recentFailed: !!recent.error && !recent.rows.length,
      reloadRecent: recent.reload,
      desktop: desk,
      flags,
      reloadProfile: profile.reload,
      agentById: (id) => agents.rows.find((a) => a.id === id),
    }),
    [userId, email, guest, profile.rows, profile.reload, agents.rows, agents.loading, agents.error, agents.reload, devices.rows, approvals.rows, notifications.rows, unread, active.rows, recent.rows, recent.loading, recent.error, recent.reload, desk, flags],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
