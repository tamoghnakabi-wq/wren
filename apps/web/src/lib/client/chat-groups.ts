import { useSyncExternalStore } from 'react';
import type { Approval, Session } from './types';

// How the sidebar lists chats: what's going on first (the ones that need you, then the ones working), then
// everything else by when it last moved, in the groups people think in.

export type ActiveState = 'needs' | 'working' | 'queued' | 'paused';

/**
 * The tasks going on, in the order shown: the ones waiting for you first (a question, a card or an approval),
 * then working, then waiting to start, then paused; newest activity first within each.
 */
export function orderActive(active: Session[], approvals: Pick<Approval, 'session_id'>[]): { s: Session; state: ActiveState }[] {
  const asked = new Set(approvals.map((a) => a.session_id));
  const state = (s: Session): ActiveState => (s.status === 'waiting' || asked.has(s.id) ? 'needs' : s.status === 'running' ? 'working' : s.status === 'queued' ? 'queued' : 'paused');
  const rank: Record<ActiveState, number> = { needs: 0, working: 1, queued: 2, paused: 3 };
  return active
    .filter((s) => !s.archived_at)
    .map((s) => ({ s, state: state(s) }))
    .sort((a, b) => rank[a.state] - rank[b.state] || Date.parse(b.s.last_event_at) - Date.parse(a.s.last_event_at));
}

export interface ChatRow {
  s: Session;
  /** Set while the task is going on. */
  state?: ActiveState;
}
export interface ChatGroup {
  key: 'needs' | 'active' | 'today' | 'yesterday' | 'week' | 'month' | 'older';
  label: string;
  rows: ChatRow[];
}

const LABELS: Record<ChatGroup['key'], string> = { needs: 'Needs you', active: 'In progress', today: 'Today', yesterday: 'Yesterday', week: 'Last 7 days', month: 'Last 30 days', older: 'Older' };

/** Midnight at the start of the day `days` before `now`, on this computer's calendar (a day isn't always 24 hours). */
const dayStart = (now: Date, days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - days).getTime();

/** The start of today, here: a list grouped by day is drawn again at midnight, and when a computer that slept past it wakes. */
export function useToday(): number {
  return useSyncExternalStore(
    (cb) => {
      let timer: ReturnType<typeof setTimeout>;
      const wait = () => {
        timer = setTimeout(() => {
          cb();
          wait();
        }, dayStart(new Date(), -1) - Date.now() + 1000);
      };
      wait();
      document.addEventListener('visibilitychange', cb);
      return () => {
        clearTimeout(timer);
        document.removeEventListener('visibilitychange', cb);
      };
    },
    () => dayStart(new Date(), 0),
    () => dayStart(new Date(), 0),
  );
}

/** `recent` may hold active tasks too, and `active` ones older than `recent` reaches: each is listed once. */
export function groupChats(active: Session[], recent: Session[], approvals: Pick<Approval, 'session_id'>[], now = new Date()): ChatGroup[] {
  const going = orderActive(active, approvals);
  const seen = new Set(going.map((x) => x.s.id));
  const groups = new Map<ChatGroup['key'], ChatRow[]>();
  const put = (key: ChatGroup['key'], row: ChatRow) => groups.set(key, [...(groups.get(key) ?? []), row]);
  for (const x of going) put(x.state === 'needs' ? 'needs' : 'active', x);
  const [today, yesterday, week, month] = [dayStart(now, 0), dayStart(now, 1), dayStart(now, 7), dayStart(now, 30)];
  for (const s of [...recent].sort((a, b) => Date.parse(b.last_event_at) - Date.parse(a.last_event_at))) {
    if (seen.has(s.id) || s.archived_at) continue;
    seen.add(s.id);
    const t = Date.parse(s.last_event_at);
    put(t >= today ? 'today' : t >= yesterday ? 'yesterday' : t >= week ? 'week' : t >= month ? 'month' : 'older', { s });
  }
  return (Object.keys(LABELS) as ChatGroup['key'][]).filter((k) => groups.has(k)).map((key) => ({ key, label: LABELS[key], rows: groups.get(key)! }));
}
