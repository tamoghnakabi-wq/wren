'use client';

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLive } from '@/lib/client/live';
import { desktop, type DesktopStatus } from '@/lib/client/desktop';
import { safeNext } from '@/lib/next-path';
import type { Agent, Approval, Device, Notification, Profile, Session } from '@/lib/client/types';

interface AppState {
  userId: string;
  email: string;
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
  desktop: DesktopStatus | null;
  flags: { platform: boolean; testModel: boolean; push: boolean };
  reloadProfile: () => void;
  agentById: (id: string | null | undefined) => Agent | undefined;
}

const Ctx = createContext<AppState | null>(null);

export function useApp(): AppState {
  const c = useContext(Ctx);
  if (!c) throw new Error('useApp outside provider');
  return c;
}

export function AppProvider({ userId, email, children }: { userId: string; email: string; children: ReactNode }) {
  const profile = useLive<Profile>({ table: 'profiles', eq: { id: userId } });
  const agents = useLive<Agent>({ table: 'agents', eq: { user_id: userId }, is: { archived_at: null }, order: { column: 'created_at', ascending: true }, realtimeFilter: { column: 'user_id', value: userId } });
  const devices = useLive<Device>({ table: 'devices', eq: { user_id: userId }, is: { revoked_at: null }, order: { column: 'created_at', ascending: true }, realtimeFilter: { column: 'user_id', value: userId } });
  const approvals = useLive<Approval>({ table: 'approvals', eq: { user_id: userId, status: 'pending' }, order: { column: 'created_at' }, limit: 50, realtimeFilter: { column: 'user_id', value: userId } });
  const notifications = useLive<Notification>({ table: 'notifications', eq: { user_id: userId }, order: { column: 'created_at' }, limit: 60, realtimeFilter: { column: 'user_id', value: userId } });
  const active = useLive<Session>({
    table: 'sessions',
    eq: { user_id: userId },
    inList: { column: 'status', values: ['queued', 'running', 'waiting', 'paused'] },
    order: { column: 'last_event_at' },
    limit: 30,
    realtimeFilter: { column: 'user_id', value: userId },
  });
  const [desk, setDesk] = useState<DesktopStatus | null>(null);
  const [flags, setFlags] = useState({ platform: false, testModel: false, push: false });
  useEffect(() => {
    fetch('/api/me')
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => j?.flags && setFlags(j.flags))
      .catch(() => {});
  }, []);

  // First visit: adopt the browser's time zone instead of the UTC default.
  const prof = profile.rows[0];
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
      const approvalId = n.kind === 'approval' && n.url ? /[?&]approval=([0-9a-f-]{36})/i.exec(n.url)?.[1] : undefined;
      const tag = approvalId ? `approval-${approvalId}` : n.id;
      if (d.notify) {
        void d.notify({ title: n.title, body: n.body, url: n.url ?? undefined, tag });
      } else if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        const native = new Notification(n.title, { body: n.body, tag });
        native.onclick = () => {
          if (n.url) window.location.assign(safeNext(n.url, '/app'));
        };
      }
    }
  }, [notifications.loading, notifications.rows, prof?.settings]);

  // Sync unread inbox count (approvals + unread notifications) to Dock/taskbar badge and PWA app badge.
  const inboxCount = approvals.rows.length + notifications.rows.filter((n) => !n.read_at).length;
  useEffect(() => {
    const d = desktop();
    if (d?.setBadge) {
      void d.setBadge(inboxCount);
      return;
    }
    const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
    if (inboxCount > 0) void nav.setAppBadge?.(inboxCount).catch(() => {});
    else void nav.clearAppBadge?.().catch(() => {});
  }, [inboxCount]);

  const value = useMemo<AppState>(
    () => ({
      userId,
      email,
      profile: profile.rows[0] ?? null,
      agents: agents.rows,
      agentsLoading: agents.loading,
      agentsFailed: !!agents.error && !agents.rows.length,
      reloadAgents: agents.reload,
      devices: devices.rows,
      approvals: approvals.rows,
      notifications: notifications.rows,
      unread: notifications.rows.filter((n) => !n.read_at).length,
      active: active.rows,
      desktop: desk,
      flags,
      reloadProfile: profile.reload,
      agentById: (id) => agents.rows.find((a) => a.id === id),
    }),
    [userId, email, profile.rows, profile.reload, agents.rows, agents.loading, agents.error, agents.reload, devices.rows, approvals.rows, notifications.rows, active.rows, desk, flags],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
