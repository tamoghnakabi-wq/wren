'use client';

import Link from 'next/link';
import { AlertTriangle, Bell, CheckCircle2, CircleHelp, Clock, Hand, MessagesSquare, Sunrise } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { AgentCharacter } from '@/components/agent-character';
import { ApprovalCard } from '@/components/app/approval-card';
import { useApp } from '@/components/app/provider';
import { Button, cx, EmptyState, PageHeader, Tabs, timeAgo } from '@/components/ui';
import { api } from '@/lib/client/api';
import { besidesWaiting } from '@/lib/client/inbox';
import { safeNext } from '@/lib/next-path';
import type { Notification } from '@/lib/client/types';
import { CodeText } from '@/components/app/code-text';

const PAGE = 30;

/** Today / Yesterday / Earlier, in the order the updates arrive (newest first). */
function byDay(list: Notification[]): { label: string; items: Notification[] }[] {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const today = start.getTime();
  const prev = new Date(start);
  prev.setDate(prev.getDate() - 1);
  const yesterday = prev.getTime();
  const groups: { label: string; items: Notification[] }[] = [];
  for (const n of list) {
    const t = new Date(n.created_at).getTime();
    const label = t >= today ? 'Today' : t >= yesterday ? 'Yesterday' : 'Earlier';
    const g = groups[groups.length - 1];
    if (g?.label === label) g.items.push(n);
    else groups.push({ label, items: [n] });
  }
  return groups;
}

const ICON: Record<string, typeof Bell> = { run_completed: CheckCircle2, run_failed: AlertTriangle, schedule_failed: AlertTriangle, run_limited: Clock, approval: Hand, question: CircleHelp, agent: MessagesSquare, digest: Sunrise };

type InboxFilter = 'all' | 'approvals' | 'questions' | 'updates';

export default function InboxPage() {
  const { approvals, notifications: all, unread } = useApp();
  const notifications = useMemo(() => besidesWaiting(all, approvals), [all, approvals]);
  const [filter, setFilter] = useState<InboxFilter>('all');
  const [shown, setShown] = useState(PAGE);
  const [marking, setMarking] = useState(false);
  const filtered = useMemo(() => {
    if (filter === 'all') return notifications;
    if (filter === 'approvals') return notifications.filter((n) => n.kind === 'approval');
    if (filter === 'questions') return notifications.filter((n) => n.kind === 'question');
    return notifications.filter((n) => n.kind !== 'approval' && n.kind !== 'question');
  }, [notifications, filter]);
  const groups = useMemo(() => byDay(filtered.slice(0, shown)), [filtered, shown]);

  // Opening the inbox marks notifications as read after a moment.
  useEffect(() => {
    if (!unread) return;
    const t = setTimeout(() => api('/api/notifications/read', { body: { all: true } }).catch(() => {}), 2500);
    return () => clearTimeout(t);
  }, [unread]);

  const showApprovals = approvals.length > 0 && (filter === 'all' || filter === 'approvals');

  return (
    <div>
      <PageHeader
        title="Inbox"
        subtitle="Approvals and updates from your agents."
        actions={
          unread > 0 ? (
            <Button
              variant="secondary"
              size="sm"
              loading={marking}
              onClick={async () => {
                setMarking(true);
                await api('/api/notifications/read', { body: { all: true } }).catch(() => {});
                setMarking(false);
              }}
            >
              Mark all read
            </Button>
          ) : null
        }
      />
      {(notifications.length > 0 || approvals.length > 0) && (
        <div className="mb-6">
          <Tabs
            value={filter}
            onChange={(v) => {
              setFilter(v);
              setShown(PAGE);
            }}
            items={[
              { value: 'all', label: 'All' },
              { value: 'approvals', label: approvals.length ? `Approvals (${approvals.length})` : 'Approvals' },
              { value: 'questions', label: 'Questions' },
              { value: 'updates', label: 'Updates' },
            ]}
          />
        </div>
      )}
      {showApprovals && (
        <section className="mb-8">
          <h2 className="mb-3 font-display text-[22px] leading-none font-bold">Waiting for your approval</h2>
          <div className="space-y-3">
            {approvals.map((a) => (
              <ApprovalCard key={a.id} approval={a} />
            ))}
          </div>
        </section>
      )}
      <section className="space-y-6">
        {filtered.length ? (
          groups.map((g) => (
            <div key={g.label}>
              <h2 className="mb-3 font-display text-[22px] leading-none font-bold">{g.label}</h2>
              <ul className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-surface shadow-card">
            {g.items.map((n) => {
              const Icon = ICON[n.kind] ?? Bell;
              const isError = n.kind === 'run_failed' || n.kind === 'schedule_failed';
              return (
                <li key={n.id}>
                  <Link
                    href={safeNext(n.url, '/app')}
                    onClick={() => {
                      if (!n.read_at) void api('/api/notifications/read', { body: { ids: [n.id] } }).catch(() => {});
                    }}
                    className="flex items-start gap-3 px-4 py-3 transition-colors hover:bg-surface-2 focus-visible:bg-surface-2"
                  >
                    <Icon aria-hidden className={cx('mt-0.5 h-5 w-5 shrink-0', isError ? 'text-danger' : n.kind === 'approval' || n.kind === 'question' ? 'text-warning' : n.kind === 'run_completed' ? 'text-success' : 'text-faint')} />
                    <div className="min-w-0 flex-1">
                      <p className={cx('text-sm', !n.read_at && 'font-semibold')}>
                        {!n.read_at && <span className="sr-only">Unread: </span>}
                        {n.title}
                      </p>
                      {n.body && <p className="mt-0.5 line-clamp-2 text-[13px] break-words text-muted"><CodeText text={n.body} /></p>}
                    </div>
                    <span className="shrink-0 text-[12px] text-faint tabular-nums">{timeAgo(n.created_at)}</span>
                    {!n.read_at && <span aria-hidden className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-brand" />}
                  </Link>
                </li>
              );
            })}
              </ul>
            </div>
          ))
        ) : !showApprovals ? (
          <EmptyState art={<AgentCharacter character="pip" color="orange" size={64} mood="success" seed="inbox" />} title={filter === 'all' ? 'You’re all caught up' : 'Nothing in this view'}>
            {filter === 'all' ? 'When agents finish, have questions, or need approval, it shows up here and on your phone.' : 'Try another filter or switch back to All.'}
          </EmptyState>
        ) : null}
        {filtered.length > shown && (
          <div className="text-center">
            <Button variant="ghost" size="sm" onClick={() => setShown((n) => n + PAGE)}>
              Show older updates
            </Button>
          </div>
        )}
      </section>
    </div>
  );
}
