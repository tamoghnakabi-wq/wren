import type { LiveOptions } from './client/live';

/** How many chats the sidebar lists; older ones are under All tasks. */
export const RECENT = 60;

/** What the whole app reads and keeps live (components/app/provider.tsx), wherever the user is in it. */
export function appQueries(userId: string) {
  const mine = { column: 'user_id', value: userId };
  return {
    profile: { table: 'profiles', eq: { id: userId } },
    agents: { table: 'agents', eq: { user_id: userId }, is: { archived_at: null }, order: { column: 'created_at', ascending: true }, realtimeFilter: mine },
    devices: { table: 'devices', eq: { user_id: userId }, is: { revoked_at: null }, order: { column: 'created_at', ascending: true }, realtimeFilter: mine },
    approvals: { table: 'approvals', eq: { user_id: userId, status: 'pending' }, order: { column: 'created_at' }, limit: 50, realtimeFilter: mine },
    notifications: { table: 'notifications', eq: { user_id: userId }, order: { column: 'created_at' }, limit: 60, realtimeFilter: mine },
    active: { table: 'sessions', eq: { user_id: userId }, inList: { column: 'status', values: ['queued', 'running', 'waiting', 'paused'] }, order: { column: 'last_event_at' }, limit: 30, realtimeFilter: mine },
    recent: { table: 'sessions', eq: { user_id: userId }, is: { archived_at: null }, order: { column: 'last_event_at' }, limit: RECENT, realtimeFilter: mine },
  } satisfies Record<string, LiveOptions>;
}

export type AppQuery = keyof ReturnType<typeof appQueries>;
/** The rows each starts with; null where the server couldn't read them (the browser then asks itself). */
export type StartData = Record<AppQuery, object[] | null>;
