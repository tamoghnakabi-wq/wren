'use client';

import Link from 'next/link';
import { Check, CircleX, Clock, RefreshCw, Settings } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { AgentAvatar } from '@/components/agent-avatar';
import { AgentCharacter } from '@/components/agent-character';
import { AppLogo } from '@/components/app/app-logo';
import { LimitRow } from '@/components/app/local-usage';
import { useApp } from '@/components/app/provider';
import { Badge, Button, ButtonLink, Card, EmptyState, LoadFailed, PageHeader, Select, SkeletonList, useToast } from '@/components/ui';
import { api } from '@/lib/client/api';
import { useLive } from '@/lib/client/live';
import type { Session } from '@/lib/client/types';
import { hourText, morningHour, type DigestData } from '@/lib/digest-text';
import { appLabel } from '@/lib/local-usage';

// The morning summary (lib/digest.ts): the latest one, or another day's. What it lists is as it was when it was made;
// whether something still waits is read now.

interface Digest {
  id: string;
  day: string;
  since: string;
  data: DigestData;
  created_at: string;
}

const clock = (iso: string | number) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
/** A date column's day, as that day here (not UTC midnight in this time zone). */
const dayText = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
/** "8:00 am", or with its day when it isn't the summary's own. */
const stamp = (iso: string, day: string) => {
  const d = new Date(iso);
  const same = d.toLocaleDateString('en-CA') === day;
  return same ? clock(iso) : `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${clock(iso)}`;
};

export default function SummaryPage() {
  const { userId, profile, notifications } = useApp();
  const toast = useToast();
  const list = useLive<Digest>({ table: 'digests', eq: { user_id: userId }, order: { column: 'day' }, limit: 30, realtimeFilter: { column: 'user_id', value: userId } });
  const all = useMemo(() => list.rows.filter((d) => !d.data.quiet), [list.rows]);
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState<'make' | 'on' | null>(null);
  const shown = all.find((d) => d.id === picked) ?? all[0];
  const on = profile?.settings?.morningSummary === true;

  // Read here, so its notification is too.
  const unread = notifications.find((n) => n.kind === 'digest' && !n.read_at)?.id;
  useEffect(() => {
    if (unread) void api('/api/notifications/read', { body: { ids: [unread] } }).catch(() => {});
  }, [unread]);

  const make = async () => {
    setBusy('make');
    try {
      const r = await api<{ id: string; quiet: boolean }>('/api/digests', { body: {} });
      setPicked(null);
      list.reload();
      if (r.quiet) toast('Nothing to report: no task finished, nothing waits for you and nothing runs today.');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };
  const turnOn = async () => {
    setBusy('on');
    try {
      await api('/api/account/settings', { body: { settings: { morningSummary: true } } });
      toast(`On. It comes at ${hourText(morningHour(profile?.settings?.morningHour))} each day.`, undefined);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div>
      <PageHeader
        title="Morning summary"
        subtitle={shown ? `${dayText(shown.day)}, made at ${clock(shown.created_at)}. Since ${stamp(shown.since, shown.day)}.` : 'What finished, what waits for you and what runs today, once a day.'}
        actions={
          shown ? (
            <div className="flex items-center gap-2">
              {all.length > 1 && (
                <div className="w-40 shrink-0">
                  <Select aria-label="Day" value={shown.id} onChange={(e) => setPicked(e.target.value)}>
                    {all.map((d) => (
                      <option key={d.id} value={d.id}>
                        {new Date(`${d.day}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}
                      </option>
                    ))}
                  </Select>
                </div>
              )}
              <Button variant="secondary" size="sm" onClick={make} loading={busy === 'make'}>
                <RefreshCw className="h-4 w-4" aria-hidden /> Update
              </Button>
              <ButtonLink href="/app/settings?tab=notifications#morning" variant="ghost" size="sm" aria-label="Morning summary settings" title="Settings">
                <Settings className="h-4 w-4" aria-hidden />
              </ButtonLink>
            </div>
          ) : null
        }
      />
      {list.loading ? (
        <SkeletonList rows={4} />
      ) : list.error && !list.rows.length ? (
        <LoadFailed what="your summaries" retry={list.reload} />
      ) : shown ? (
        <Summary key={shown.id} d={shown} />
      ) : (
        <EmptyState
          art={<AgentCharacter character="pip" color="orange" size={64} mood="idle" seed="summary" />}
          title={on ? 'No summary yet' : 'Start the day knowing where things stand'}
          action={
            <div className="flex flex-wrap justify-center gap-2">
              {!on && (
                <Button onClick={turnOn} loading={busy === 'on'}>
                  Turn it on
                </Button>
              )}
              <Button variant="secondary" onClick={make} loading={busy === 'make'}>
                Make one now
              </Button>
            </div>
          }
        >
          {on ? `The next one comes at ${hourText(morningHour(profile?.settings?.morningHour))}, when there is something to tell.` : 'One message each morning: the tasks that finished overnight, what waits for your answer, what runs today and, if you like, how much of your plans is used.'}
        </EmptyState>
      )}
      {shown && !on && !list.loading && (
        <p className="mt-8 text-[13px] text-muted">
          This was made because you asked.{' '}
          <button type="button" onClick={turnOn} disabled={busy === 'on'} className="font-medium text-text underline underline-offset-2">
            Send me one every morning
          </button>
        </p>
      )}
    </div>
  );
}

function Summary({ d }: { d: Digest }) {
  const { userId, agentById } = useApp();
  const { finished, finishedTotal, waiting, waitingTotal, today, limits } = d.data;
  const ids = useMemo(() => waiting.map((w) => w.sessionId), [waiting]);
  const now = useLive<Session>({ table: 'sessions', eq: { user_id: userId }, inList: { column: 'id', values: ids }, realtimeFilter: { column: 'user_id', value: userId }, enabled: ids.length > 0 });
  const failed = d.data.failedTotal ?? finished.filter((f) => f.failed).length;
  const done = finishedTotal - failed;
  const made = new Date(d.created_at).getTime();
  const avatar = (agentId: string, mood: 'success' | 'error' | 'waiting' | 'idle') => {
    const a = agentById(agentId);
    return a ? <AgentAvatar icon={a.icon} color={a.color} size={34} mood={mood} seed={a.id} /> : <span className="h-[34px] w-[34px] shrink-0 rounded-full bg-surface-2" aria-hidden />;
  };
  const says = [done && `${done} ${done === 1 ? 'task' : 'tasks'} finished`, failed && `${failed} couldn’t finish`, waitingTotal && `${waitingTotal} ${waitingTotal === 1 ? 'waits' : 'wait'} for you`].filter(Boolean) as string[];
  return (
    <div className="space-y-9">
      <p className="max-w-3xl font-display text-[28px] leading-[1.05] font-bold text-balance sm:text-[36px]">{says.length ? `${says.length > 1 ? `${says.slice(0, -1).join(', ')} and ${says[says.length - 1]}` : says[0]}.` : 'Nothing finished and nothing waits for you.'}</p>

      {waiting.length > 0 && (
        <Part title="Waiting for you" more={waitingTotal - waiting.length}>
          {waiting.map((w) => {
            const s = now.rows.find((x) => x.id === w.sessionId);
            const over = s ? s.status !== 'waiting' && s.status !== 'paused' : false;
            return (
              <Item key={w.sessionId} href={`/app/s/${w.sessionId}`} art={avatar(w.agentId, over ? 'idle' : 'waiting')} title={w.title} sub={`${agentById(w.agentId)?.name ?? 'An agent'} ${w.why === 'approval' ? 'needs your approval' : w.why === 'limit' ? 'stopped at a usage limit' : 'has a question'}`}>
                {over ? (
                  <span className="flex shrink-0 items-center gap-1.5 text-[13px] text-muted">
                    <Check className="h-4 w-4" aria-hidden /> Answered
                  </span>
                ) : (
                  <Badge tone="warning">{w.why === 'approval' ? 'Approve' : w.why === 'limit' ? 'Resume' : 'Answer'}</Badge>
                )}
              </Item>
            );
          })}
        </Part>
      )}

      {finished.length > 0 && (
        <Part title="Finished" more={finishedTotal - finished.length}>
          {finished.map((f) => (
            <Item key={f.sessionId} href={`/app/s/${f.sessionId}`} art={avatar(f.agentId, f.failed ? 'error' : 'success')} title={f.title} sub={f.text || (agentById(f.agentId)?.name ?? '')}>
              <span className="flex shrink-0 items-center gap-1.5 self-start pt-0.5 text-[12.5px] text-faint tabular-nums">
                {f.failed && (
                  <span className="flex items-center gap-1 font-medium text-danger">
                    <CircleX className="h-3.5 w-3.5" aria-hidden /> Couldn’t finish ·
                  </span>
                )}
                {stamp(f.at, d.day)}
              </span>
            </Item>
          ))}
        </Part>
      )}

      {today.length > 0 && (
        <Part title="Today">
          {today.map((t, i) => (
            <Item key={i} href={t.kind === 'goal' ? '/app/goals' : '/app/schedules'} art={<Clock className="mx-2 h-[18px] w-[18px] shrink-0 text-faint" aria-hidden />} title={t.name} sub={`${t.kind === 'goal' ? 'Goal check-in with' : 'Scheduled for'} ${agentById(t.agentId)?.name ?? 'an agent'}`}>
              <span className="shrink-0 text-sm font-medium tabular-nums">{clock(t.at)}</span>
            </Item>
          ))}
          {d.data.todayTotal && d.data.todayTotal > today.length ? (
            <p className="px-3 py-2 text-sm text-muted">And {d.data.todayTotal - today.length} more today.</p>
          ) : null}
        </Part>
      )}

      {limits.length > 0 && (
        <section>
          <h2 className="mb-3 font-display text-[22px] leading-none font-bold">Your plans</h2>
          <div className="space-y-3">
            {limits.map((l) => (
              <Card key={l.app} className="p-5">
                <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <h3 className="flex items-center gap-2 text-base font-semibold">
                    <AppLogo app={l.app} className="h-[18px] w-[18px]" />
                    {appLabel(l.app)}
                  </h3>
                  <p className="text-[13px] text-muted">{[l.plan && `${l.plan} plan`, `as of ${stamp(new Date(l.at).toISOString(), d.day)}`].filter(Boolean).join(' · ')}</p>
                </div>
                <ul className="grid gap-x-8 gap-y-5 sm:grid-cols-2">
                  {l.windows.map((w) => (
                    <LimitRow key={w.id} w={w} now={made} />
                  ))}
                </ul>
              </Card>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function Part({ title, more = 0, children }: { title: string; more?: number; children: ReactNode }) {
  return (
    <section>
      <h2 className="mb-3 font-display text-[22px] leading-none font-bold">{title}</h2>
      <ul className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-surface shadow-card">{children}</ul>
      {more > 0 && (
        <p className="mt-2 text-[13px] text-muted">
          And {more} more in <Link href="/app/tasks" className="font-medium text-text underline underline-offset-2">All tasks</Link>.
        </p>
      )}
    </section>
  );
}

function Item({ href, art, title, sub, children }: { href: string; art: ReactNode; title: string; sub: string; children: ReactNode }) {
  return (
    <li>
      <Link href={href} className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-surface-2 focus-visible:bg-surface-2">
        {art}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15px] font-medium">{title}</span>
          {sub && <span className="mt-0.5 line-clamp-2 text-[13px] break-words text-muted">{sub}</span>}
        </span>
        {children}
      </Link>
    </li>
  );
}
