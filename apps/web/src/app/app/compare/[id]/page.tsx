'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { ArrowLeft, Check, ExternalLink, MessageCircleQuestion, Undo2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AgentAvatar, sessionMood } from '@/components/agent-avatar';
import { AgentCharacter } from '@/components/agent-character';
import { useApp } from '@/components/app/provider';
import { StatusPill } from '@/components/app/status';
import { SessionSkeleton, TimelineSkeleton } from '@/components/app/task-skeleton';
import { Timeline } from '@/components/app/timeline';
import { Badge, Button, ButtonLink, cx, EmptyState, formatTokens, LoadFailed, useConfirm, useToast } from '@/components/ui';
import { api } from '@/lib/client/api';
import { useLive } from '@/lib/client/live';
import { useSetPageName } from '@/lib/client/page-name';
import { modelLabel, sourceInfo } from '@/lib/client/sources';
import { taskQueries } from '@/lib/client/task-queries';
import { isLiveDevice, type EventRow, type Run, type RunLive, type Session } from '@/lib/client/types';
import { withoutFilesNote } from '@/lib/files-note';

// The same task given to two agents (lib/compare.ts), answers side by side: each scrolls on its own, follows its
// agent while it works, and has "Keep this one", which stops and archives the other. On a phone they are two tabs.

const GOING = ['queued', 'running', 'waiting', 'paused'];

export default function ComparePage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const toast = useToast();
  const confirm = useConfirm();
  const { agentById } = useApp();
  const tasks = useLive<Session>({ table: 'sessions', eq: { compare_id: id }, order: { column: 'created_at', ascending: true }, realtimeFilter: { column: 'compare_id', value: id } });
  const [shown, setShown] = useState(0);
  const [keeping, setKeeping] = useState<string | null>(null);
  const both = tasks.rows;
  useSetPageName(`/app/compare/${id}`, both[0]?.title);

  if (tasks.loading) return <SessionSkeleton />;
  if (!both.length)
    return (
      <div className="flex min-h-dvh items-center justify-center px-4">
        {tasks.error ? (
          <LoadFailed what="these answers" retry={tasks.reload} />
        ) : (
          <EmptyState art={<AgentCharacter character="pip" color="slate" size={72} mood="thinking" seed="missing" />} title="These answers aren’t here" action={<ButtonLink href="/app">Go home</ButtonLink>}>
            They may have been deleted, or the link is from another account.
          </EmptyState>
        )}
      </div>
    );

  const nameOf = (s?: Session) => agentById(s?.agent_id)?.name ?? 'Removed agent';
  // Kept: the only one that isn't put away.
  const left = both.filter((s) => !s.archived_at);
  const kept = both.length > 1 && left.length === 1 ? left[0].id : null;
  const keep = async (s: Session) => {
    const other = both.find((o) => o.id !== s.id);
    if (other && GOING.includes(other.status) && !(await confirm({ title: `Keep ${nameOf(s)}’s answer?`, body: `${nameOf(other)} isn’t finished yet. Keeping this one stops it.`, confirmLabel: 'Keep this one' }))) return;
    setKeeping(s.id);
    try {
      await api(`/api/compare/${id}`, { body: { keep: s.id } });
      toast(other ? `Kept ${nameOf(s)}’s answer. ${nameOf(other)}’s is archived.` : 'Kept', 'success', {
        label: 'Undo',
        run: () => void api(`/api/compare/${id}`, { body: { keep: null } }).catch((e: Error) => toast(e.message, 'error')),
      });
      router.push(`/app/s/${s.id}`);
    } catch (e) {
      toast((e as Error).message, 'error');
      setKeeping(null);
    }
  };
  const restore = async () => {
    try {
      await api(`/api/compare/${id}`, { body: { keep: null } });
      tasks.reload();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  return (
    <div className="relative flex h-dvh flex-col overflow-hidden">
      <header className="z-30 flex items-start gap-2 border-b border-border bg-bg/90 px-3 py-2.5 backdrop-blur-md sm:px-5" style={{ paddingTop: 'calc(max(env(safe-area-inset-top), 10px) + var(--wren-titlebar))' }}>
        <button onClick={() => (history.length > 1 ? router.back() : router.push('/app'))} className="rounded-lg p-1.5 text-muted hover:bg-bg-subtle" aria-label="Back">
          <ArrowLeft className="h-5 w-5" />
        </button>
        <Asked session={both[0]} names={both.map(nameOf)} />
      </header>

      {both.length > 1 && (
        <div className="flex border-b border-border lg:hidden" role="tablist" aria-label="Answers">
          {both.map((s, i) => (
            <button key={s.id} type="button" role="tab" aria-selected={shown === i} onClick={() => setShown(i)} className={cx('-mb-px flex min-w-0 flex-1 items-center justify-center gap-2 border-b-2 px-2 py-2 text-[13.5px] font-medium transition-colors', shown === i ? 'border-text text-text' : 'border-transparent text-faint hover:text-muted')}>
              <AgentAvatar icon={agentById(s.agent_id)?.icon} color={agentById(s.agent_id)?.color} size={22} still seed={s.agent_id} />
              <span className="truncate">{nameOf(s)}</span>
            </button>
          ))}
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {both.map((s, i) => (
          <Answer key={s.id} session={s} alone={both.length === 1} kept={kept === s.id} away={!!kept && kept !== s.id} keeping={keeping === s.id} busy={!!keeping} onKeep={() => void keep(s)} onRestore={() => void restore()} className={cx(i > 0 && 'lg:border-l lg:border-border', shown !== i && both.length > 1 && 'hidden lg:flex')} />
        ))}
      </div>
    </div>
  );
}

/** What both were asked, from the first message: cut to two lines until opened. */
function Asked({ session, names }: { session: Session; names: string[] }) {
  const first = useLive<EventRow>({ table: 'events', eq: { session_id: session.id, type: 'message' }, order: { column: 'seq', ascending: true }, limit: 1 });
  const [open, setOpen] = useState(false);
  const d = first.rows[0]?.data as { text?: string; attachments?: { name: string; pinned?: boolean }[] } | undefined;
  const text = (d?.attachments?.length ? withoutFilesNote(d.text ?? '') : d?.text)?.trim() || session.title;
  const files = (d?.attachments ?? []).filter((a) => !a.pinned);
  const long = text.length > 150 || text.includes('\n');
  return (
    <div className="min-w-0 flex-1 py-0.5">
      <p className="truncate text-[12px] text-faint">You asked {names.join(' and ')}</p>
      <h1 className={cx('text-[15px] leading-snug font-semibold break-words whitespace-pre-wrap', open ? 'max-h-[38dvh] overflow-y-auto scrollbar-thin' : 'line-clamp-2')}>{text}</h1>
      {(long || files.length > 0) && (
        <p className="mt-0.5 flex flex-wrap gap-x-3 text-[12.5px] text-muted">
          {files.length > 0 && <span className="min-w-0 truncate">With {files.map((f) => f.name).join(', ')}</span>}
          {long && (
            <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="font-medium text-text hover:underline">
              {open ? 'Show less' : 'Show all'}
            </button>
          )}
        </p>
      )}
    </div>
  );
}

const took = (runs: Run[]) => {
  const ms = runs.reduce((n, r) => n + (r.started_at && r.ended_at ? Date.parse(r.ended_at) - Date.parse(r.started_at) : 0), 0);
  if (!ms) return null;
  const s = Math.max(1, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`;
};

function Answer({ session: s, alone, kept, away, keeping, busy, onKeep, onRestore, className }: { session: Session; alone: boolean; kept: boolean; away: boolean; keeping: boolean; busy: boolean; onKeep: () => void; onRestore: () => void; className?: string }) {
  const { agentById, approvals, devices } = useApp();
  const agent = agentById(s.agent_id);
  const q = useMemo(() => taskQueries(s.id), [s.id]);
  const events = useLive<EventRow>(q.events);
  const runs = useLive<Run>(q.runs);
  const live = useLive<RunLive>(q.live);
  const run = runs.rows[0];
  const status = run?.status ?? s.status;
  const device = devices.find((d) => d.id === s.device_id);
  const offline = status === 'queued' && s.runtime === 'desktop' && !(device && isLiveDevice(device));
  const mine = approvals.filter((a) => a.session_id === s.id);
  const rows = useMemo(() => [...events.rows].sort((a, b) => a.seq - b.seq), [events.rows]);
  // A question or a secret is answered on the task's own page, where the message box is.
  const asking = !!run && run.status === 'waiting' && rows.some((e) => e.run_id === run.id && (e.status === 'awaiting_input' || e.status === 'awaiting_secret'));
  // The question both got is at the top of the page.
  const shown = useMemo(() => rows.filter((e, i) => !(i === 0 && e.type === 'message' && e.data.role === 'user') && e.status !== 'awaiting_input' && e.status !== 'awaiting_secret'), [rows]);
  const working = status === 'queued' || status === 'running';
  const tokens = runs.rows.reduce((n, r) => n + (r.usage?.input_tokens ?? 0) + (r.usage?.output_tokens ?? 0), 0);
  const facts = [modelLabel(run?.model?.source ?? agent?.model?.source, run?.model?.model ?? agent?.model?.model), took(runs.rows), tokens ? `${formatTokens(tokens)} tokens` : null].filter(Boolean);

  // It follows its agent while it works, until the reader scrolls up.
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    const el = scroller.current;
    if (el && working && stick.current) el.scrollTop = el.scrollHeight;
  }, [shown, working, live.rows]);

  return (
    <section aria-label={`${agent?.name ?? 'Removed agent'}’s answer`} className={cx('flex min-w-0 flex-1 flex-col', className)}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-3 py-2.5 sm:px-5">
        <AgentAvatar icon={agent?.icon} color={agent?.color} size={34} mood={offline ? 'idle' : sessionMood(status)} still={offline || !working} seed={s.agent_id} />
        <div className="min-w-0 flex-1 basis-32">
          <p className="flex items-center gap-2 text-sm font-semibold">
            <span className="truncate">{agent?.name ?? 'Removed agent'}</span>
            {kept && <Badge tone="success">Kept</Badge>}
            {away && <Badge>Archived</Badge>}
          </p>
          <p className="truncate text-[12px] text-faint">{facts.join(' · ')}</p>
        </div>
        <StatusPill status={status} computerOffline={offline} />
        <div className="ml-auto flex items-center gap-1">
          <Link href={`/app/s/${s.id}`} aria-label={`Open ${agent?.name ?? 'this agent'}’s task`} title="Open the task" className="rounded-lg p-2 text-faint transition-colors hover:bg-bg-subtle hover:text-text">
            <ExternalLink className="h-4 w-4" aria-hidden />
          </Link>
          {away ? (
            <Button size="sm" variant="secondary" onClick={onRestore}>
              <Undo2 className="h-3.5 w-3.5" aria-hidden /> Bring back
            </Button>
          ) : (
            !kept &&
            !alone && (
              <Button size="sm" variant={status === 'completed' ? 'primary' : 'secondary'} onClick={onKeep} loading={keeping} disabled={busy}>
                <Check className="h-3.5 w-3.5" aria-hidden /> Keep this one
              </Button>
            )
          )}
        </div>
      </div>
      <div
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
        }}
        className={cx('relative flex-1 overflow-y-auto overscroll-contain px-3 py-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] scrollbar-thin sm:px-5', away && 'opacity-60')}
      >
        <div className="mx-auto max-w-2xl">
          {events.loading ? (
            <TimelineSkeleton />
          ) : (
            <Timeline
              events={shown}
              agent={agent}
              engineLabel={sourceInfo(run?.model?.source ?? agent?.model?.source)?.label}
              approvals={mine}
              working={working}
              waitingFor={offline ? (device?.name ?? 'your computer') : undefined}
              stoppedRuns={runs.rows.filter((r) => r.status === 'cancelled').map((r) => r.id)}
              endedRuns={runs.rows.filter((r) => !GOING.includes(r.status)).map((r) => r.id)}
              cleaningRuns={runs.rows.filter((r) => r.cleanup_pending).map((r) => r.id)}
            />
          )}
          {asking && (
            <div className="mt-5 flex flex-wrap items-center gap-3 rounded-2xl bg-warning-soft px-4 py-3 text-sm text-warning">
              <MessageCircleQuestion className="h-4 w-4 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1">{agent?.name ?? 'It'} needs an answer from you to carry on.</span>
              <ButtonLink size="sm" variant="secondary" href={`/app/s/${s.id}`}>
                Answer
              </ButtonLink>
            </div>
          )}
          {run?.status === 'failed' && run.error && !rows.some((e) => e.type === 'status' && e.data.text === run.error) && <p className="mt-4 text-center text-sm text-danger">{run.error}</p>}
        </div>
      </div>
    </section>
  );
}
