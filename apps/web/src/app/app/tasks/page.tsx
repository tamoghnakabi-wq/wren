'use client';

import { Archive, ListChecks, Search, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useApp } from '@/components/app/provider';
import { SessionList } from '@/components/app/session-list';
import { Button, cx, EmptyState, LoadFailed, PageHeader, Select, SkeletonList, Tabs } from '@/components/ui';
import { useLive } from '@/lib/client/live';
import type { Session } from '@/lib/client/types';

const PAGE = 30;
/** How many of the newest tasks a filter looks through (the list itself loads a page at a time). */
const SEARCHED = 500;
type StatusFilter = 'all' | 'active' | 'completed' | 'failed';
const ACTIVE_STATUSES = new Set(['queued', 'running', 'waiting', 'paused']);

// Every task, newest first, and the archived ones. Home shows only the latest few and an agent's page
// only its own, so an older task, a removed agent's, or anything archived had no way back to it.
export default function TasksPage() {
  const { userId, agents, agentById } = useApp();
  const [view, setView] = useState<'tasks' | 'archived'>('tasks');
  const [query, setQuery] = useState('');
  const [agentFilter, setAgentFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [shown, setShown] = useState(PAGE);
  const archived = view === 'archived';
  const q = query.trim().toLowerCase();
  const hasFilters = !!q || agentFilter !== 'all' || statusFilter !== 'all';
  const source = {
    table: 'sessions',
    eq: { user_id: userId },
    ...(archived ? { notNull: ['archived_at'] } : { is: { archived_at: null } }),
    order: { column: 'last_event_at' },
    realtimeFilter: { column: 'user_id', value: userId },
  };
  // One more than shown, to know whether there are more.
  const listed = useLive<Session>({ ...source, limit: shown + 1 });
  // A filter looks further back than the page shown; until those rows are here, through the ones that are.
  const searched = useLive<Session>({ ...source, limit: SEARCHED, enabled: hasFilters });
  const searching = hasFilters && searched.loading;
  const sessions = hasFilters && !searched.loading && !searched.error ? searched : listed;
  // While the other view loads, the rows still here are the previous view's: show only what belongs.
  const baseRows = useMemo(() => sessions.rows.filter((s) => !!s.archived_at === archived), [sessions.rows, archived]);
  const rows = useMemo(() => {
    if (!hasFilters) return baseRows;
    return baseRows.filter((s) => {
      if (agentFilter !== 'all' && s.agent_id !== agentFilter) return false;
      if (statusFilter === 'active' && !ACTIVE_STATUSES.has(s.status)) return false;
      if (statusFilter === 'completed' && s.status !== 'completed') return false;
      if (statusFilter === 'failed' && s.status !== 'failed' && s.status !== 'cancelled') return false;
      if (q) {
        const a = agentById(s.agent_id);
        const hay = `${s.title} ${a?.name ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [baseRows, hasFilters, agentFilter, statusFilter, q, agentById]);

  const clearFilters = () => {
    setQuery('');
    setAgentFilter('all');
    setStatusFilter('all');
  };

  return (
    <div>
      <PageHeader title="Tasks" subtitle="Everything your agents have worked on, newest first." />
      <Tabs
        value={view}
        onChange={(v) => (setView(v), setShown(PAGE))}
        items={[
          { value: 'tasks', label: 'Tasks' },
          { value: 'archived', label: 'Archived' },
        ]}
      />
      {(baseRows.length > 0 || hasFilters || sessions.loading) && (
        <div className="mt-4 flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center">
          <div className="relative flex-1 sm:max-w-xs">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-faint" aria-hidden />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && query && setQuery('')}
              aria-label="Filter tasks"
              placeholder="Filter tasks…"
              className="w-full rounded-xl border border-border bg-surface py-1.5 pr-7 pl-8 text-[13px] text-text placeholder:text-faint transition-colors focus:border-border-strong focus:outline-none [&::-webkit-search-cancel-button]:hidden"
            />
            {query && (
              <button type="button" onClick={() => setQuery('')} aria-label="Clear search" className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-faint hover:text-text">
                <X className="h-3.5 w-3.5" aria-hidden />
              </button>
            )}
          </div>
          {agents.length > 1 && (
            <div className="w-full sm:w-44">
              <Select aria-label="Filter by agent" value={agentFilter} onChange={(e) => setAgentFilter(e.target.value)} className="h-8! rounded-xl text-[13px]">
                <option value="all">All agents</option>
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </Select>
            </div>
          )}
          <div className="flex flex-wrap gap-1" role="group" aria-label="Filter by status">
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'active', label: 'Active' },
                { id: 'completed', label: 'Done' },
                { id: 'failed', label: 'Failed' },
              ] as const
            ).map((st) => (
              <button
                key={st.id}
                type="button"
                aria-pressed={statusFilter === st.id}
                onClick={() => setStatusFilter(st.id)}
                className={cx(
                  'rounded-full border px-2.5 py-1 text-[12.5px] font-medium transition-colors',
                  statusFilter === st.id ? 'border-primary bg-primary text-primary-fg' : 'border-border bg-surface text-muted hover:border-border-strong hover:text-text',
                )}
              >
                {st.label}
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="mt-5 space-y-3">
        {sessions.loading || (searching && !rows.length) ? (
          <SkeletonList rows={6} />
        ) : sessions.error && !sessions.rows.length ? (
          <LoadFailed what="your tasks" retry={sessions.reload} />
        ) : !rows.length ? (
          hasFilters ? (
            <EmptyState
              icon={<Search className="h-6 w-6" />}
              title="No matching tasks"
              action={
                <Button size="sm" variant="secondary" onClick={clearFilters}>
                  Clear filters
                </Button>
              }
            >
              {baseRows.length >= SEARCHED ? `None of your newest ${SEARCHED} tasks in this view match your current filter.` : 'No tasks in this view match your current filter.'}
            </EmptyState>
          ) : archived ? (
            <EmptyState icon={<Archive className="h-6 w-6" />} title="Nothing archived">
              Tasks you archive (from a task’s ⋯ menu) are kept here. Open one to move it back.
            </EmptyState>
          ) : (
            <EmptyState icon={<ListChecks className="h-6 w-6" />} title="No tasks yet">
              Tasks you start show up here.
            </EmptyState>
          )
        ) : (
          <>
            <SessionList sessions={rows.slice(0, shown)} />
            {rows.length > shown && (
              <div className="text-center">
                <Button variant="ghost" size="sm" onClick={() => setShown((n) => n + PAGE)}>
                  Show more tasks
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
