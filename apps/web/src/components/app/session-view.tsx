'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowDown, ArrowLeft, Archive, Check, Clock, Cloud, Columns2, Copy, Download, FileText, Forward, Laptop, LayoutTemplate, Maximize2, MoreHorizontal, PanelRight, PanelRightClose, PanelRightOpen, Pause, Pencil, PictureInPicture2, Play, Quote, RotateCcw, Square, Trash2, Upload, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type HTMLAttributes, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { AgentAvatar } from '@/components/agent-avatar';
import type { Mood } from '@/lib/characters';
import { Composer } from '@/components/app/composer';
import { DROP_FILES_EVENT, QUOTE_EVENT, toBox } from '@/components/app/composer-events';
import { TASK_ACTION_EVENT, type TaskAction } from '@/components/app/command-palette';
import { useApp } from '@/components/app/provider';
import { StateDot, StatusPill } from '@/components/app/status';
import { useIsMac } from '@/lib/client/platform';
import { togglePane, usePaneCollapsed } from '@/lib/client/layout';
import { PlanCard, StatusLine, Timeline, whenLabel } from '@/components/app/timeline';
import { SessionSkeleton, TimelineSkeleton } from '@/components/app/task-skeleton';
import { AgentCharacter } from '@/components/agent-character';
import { Button, ButtonLink, cx, Dialog, Dot, EmptyState, formatBytes, formatTokens, Input, LoadFailed, Menu, OverPage, timeAgo, useConfirm, useToast } from '@/components/ui';
import { api } from '@/lib/client/api';
import { useLive } from '@/lib/client/live';
import { useSetPageName } from '@/lib/client/page-name';
import { useStageLight } from '@/lib/client/stage-light';
import { namedAgents } from '@/lib/mentions';
import { openChatWindow, SIDE_FROM, useRoomFor, WINDOWS_FROM } from '@/lib/client/windows';
import { TASK_EVENTS_PAGE, taskQueries } from '@/lib/client/task-queries';
import { supabase } from '@/lib/client/supabase';
import { modelLabel, sourceInfo } from '@/lib/client/sources';
import { messagesBefore, transcriptMarkdown } from '@/lib/client/transcript';
import { addPending, landPending, type PendingMessage } from '@/lib/client/pending';
import { droppedFiles, FOLDER_DROPPED } from '@/lib/client/upload';
import { messageText } from '@/lib/files-note';
import { isLiveDevice, type Artifact, type EventRow, type PlanItem, type Run, type RunChanges, type RunLive, type Session, type SessionStatus } from '@/lib/client/types';

/** Events per page of task history. */
const PAGE = TASK_EVENTS_PAGE;

/** Scrolls an event of the task into view and marks it for a moment; false when it isn't shown. */
function revealEvent(container: HTMLElement | null, seq: number): boolean {
  const el = container?.querySelector<HTMLElement>(`[data-seq="${seq}"]`);
  if (!el) return false;
  el.scrollIntoView({ block: 'center' });
  el.classList.add('search-hit');
  setTimeout(() => el.classList.remove('search-hit'), 2400);
  return true;
}

/** Where a chat is shown when it isn't the page itself: a floating window, or the panel at the page's side. */
export interface ChatFrame {
  /** The window's own buttons, after the chat's. */
  controls: ReactNode;
  /** On the header: what moves the window. */
  header?: HTMLAttributes<HTMLElement>;
  /** The chat is gone (deleted). */
  onGone: () => void;
  /** Another chat takes this one's place (carried on with another agent). */
  onOpen: (id: string) => void;
  /** Whether its message box takes the typing cursor when it appears. */
  takesCursor: () => boolean;
}

/** One chat: as the page /app/s/<id>, or in a `frame` over or beside another page. */
export function SessionView({ id, at = null, frame }: { id: string; /** A message (by seq) to open at. */ at?: number | null; frame?: ChatFrame }) {
  const router = useRouter();
  const toast = useToast();
  const { agents, agentById, approvals, devices, notifications } = useApp();
  // The same queries a list preloads when the pointer rests on this task (lib/client/task-queries.ts).
  const q = useMemo(() => taskQueries(id), [id]);
  const session = useLive<Session>(q.session);
  // The newest events stay live; older history loads a page at a time on request (by seq).
  // keepAll: rows that scroll out of the newest page stay, so the timeline has no holes between
  // the live part and the older pages loaded below.
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const jumping = useRef(false);
  const jumpTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const [pendingMsgs, setPendingMsgs] = useState<PendingMessage[]>([]);
  const [older, setOlder] = useState<{ session: string; rows: EventRow[]; more: boolean }>({ session: id, rows: [], more: true });
  // Older pages come from separate requests. Apply live deletions there too,
  // including to any history or search results still on their way.
  const deleted = useRef(new Set<string>());
  useEffect(() => { deleted.current.clear(); }, [id]);
  const removeOlder = useCallback((eventId: string) => {
    deleted.current.add(eventId);
    setOlder((o) => o.session === id && o.rows.some((e) => e.id === eventId) ? { ...o, rows: o.rows.filter((e) => e.id !== eventId) } : o);
  }, [id]);
  const eventsLive = useLive<EventRow>(q.events, removeOlder);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderRows = useMemo(() => (older.session === id ? older.rows : []), [older, id]);
  const events = useMemo(() => {
    const byId = new Map<string, EventRow>();
    for (const e of olderRows) byId.set(e.id, e);
    for (const e of eventsLive.rows) byId.set(e.id, e);
    return { ...eventsLive, rows: [...byId.values()].sort((a, b) => a.seq - b.seq) };
  }, [eventsLive, olderRows]);
  // What ↑ in the empty composer brings back: the user's last message here, without the files note the server adds.
  const lastAsked = useMemo(() => {
    for (let i = events.rows.length - 1; i >= 0; i--) {
      const e = events.rows[i];
      const d = e.data as { role?: string; text?: string; attachments?: unknown[] };
      if (e.type !== 'message' || d.role !== 'user' || typeof d.text !== 'string') continue;
      const text = messageText(d);
      return text.trim() ? text : undefined;
    }
    return undefined;
  }, [events.rows]);
  const hasOlder = !eventsLive.loading && eventsLive.rows.length >= PAGE && (older.session !== id || older.more);
  // The current plan is fetched on its own, so it shows even when it is older than the loaded history.
  const latestPlan = useLive<EventRow>(q.plan);
  const loadOlder = async () => {
    const first = events.rows[0];
    if (!first || loadingOlder) return;
    setLoadingOlder(true);
    const { data, error } = await supabase().from('events').select('*').eq('session_id', id).lt('seq', first.seq).order('seq', { ascending: false }).limit(PAGE);
    setLoadingOlder(false);
    if (error) return toast(error.message, 'error');
    const rows = (data ?? []) as EventRow[];
    // Earlier history goes above: keep what the user was looking at in place.
    const el = scroller.current;
    const fromBottom = el ? el.scrollHeight - el.scrollTop : 0;
    const kept = rows.filter((e) => !deleted.current.has(e.id));
    flushSync(() => setOlder((o) => ({ session: id, rows: [...kept, ...(o.session === id ? o.rows : [])], more: rows.length === PAGE })));
    if (el) el.scrollTop = el.scrollHeight - fromBottom;
  };
  // Opened from search at one message: history back to it is loaded, then it's scrolled to.
  const jumpTo = at;
  const jumpKey = jumpTo ? `${id}:${jumpTo}` : '';
  const [jumpLoad, setJumpLoad] = useState<{ key: string; stage: 'loading' | 'loaded' | 'done' } | null>(null);
  const jumpStage = jumpLoad?.key === jumpKey ? jumpLoad.stage : 'look';
  // Jumped, and gone from the address: opening the same message from search again looks for it again.
  if (jumpLoad && !jumpKey) setJumpLoad(null);
  // The jump the page is on now; history still loading for another one is dropped.
  const jumpNow = useRef('');
  useEffect(() => {
    jumpNow.current = jumpKey;
    return () => {
      jumpNow.current = '';
    };
  }, [jumpKey]);
  useEffect(() => {
    if (!jumpTo || jumpStage === 'loading' || jumpStage === 'done' || session.loading || eventsLive.loading || !scroller.current) return;
    const first = events.rows[0];
    const shown = revealEvent(scroller.current, jumpTo);
    if (shown || jumpStage === 'loaded' || !first || first.seq <= jumpTo) {
      // Found, or not in this task's history (deleted, or not a message shown): the task as it is.
      if (shown) stick.current = false;
      window.history.replaceState(null, '', window.location.pathname); // null: Next follows along, and sees it's gone
      setJumpLoad({ key: jumpKey, stage: 'done' });
      return;
    }
    setJumpLoad({ key: jumpKey, stage: 'loading' });
    // Everything from just before that message up to the history already shown, a page at a time (the
    // database answers at most 1000 rows per request), so the timeline has no hole in between.
    void (async () => {
      const rows: EventRow[] = [];
      let below = first.seq;
      for (let page = 0; page < 6; page++) {
        const { data, error } = await supabase().from('events').select('*').eq('session_id', id).gte('seq', jumpTo - 20).lt('seq', below).order('seq', { ascending: false }).limit(1000);
        if (jumpNow.current !== jumpKey) return;
        if (error) {
          toast(error.message, 'error');
          break;
        }
        rows.push(...((data ?? []) as EventRow[]));
        if (!data || data.length < 1000) break;
        below = (data[data.length - 1] as EventRow).seq;
      }
      if (jumpNow.current !== jumpKey) return;
      rows.reverse();
      const kept = rows.filter((e) => !deleted.current.has(e.id));
      setOlder((o) => ({ session: id, rows: [...kept, ...(o.session === id ? o.rows : [])], more: true }));
      setJumpLoad((j) => (j?.key === jumpKey ? { key: jumpKey, stage: 'loaded' } : j));
    })();
  }, [jumpTo, jumpKey, jumpStage, id, session.loading, eventsLive.loading, events.rows, toast]);
  const runs = useLive<Run>(q.runs);
  const run = runs.rows[0];
  const canStop = !!run && ['queued', 'running', 'waiting', 'paused'].includes(run.status);
  // A browser image only belongs to the active run. A finished run's last frame can outlive its DELETE.
  const live = useLive<RunLive>({ table: 'run_live', eq: { run_id: run?.id }, pk: 'run_id', realtimeFilter: run && { column: 'run_id', value: run.id }, enabled: canStop });
  const files = useLive<Artifact>(q.files);
  const changesLive = useLive<RunChanges>(q.changes);
  // Shown once a run rests: while it works, its list is still the one from before.
  const changes = useMemo(() => {
    const going = new Set(runs.rows.filter((r) => r.status === 'queued' || r.status === 'running').map((r) => r.id));
    return changesLive.rows.filter((c) => !going.has(c.run_id));
  }, [changesLive.rows, runs.rows]);
  const [panel, setPanel] = useState<'activity' | 'screen' | 'files'>('activity');
  const [handing, setHanding] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [savingTitle, setSavingTitle] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [droppingFiles, setDroppingFiles] = useState(false);
  const dragDepth = useRef(0);
  // Pause, Resume or Stop pressed and not answered yet: its button spins meanwhile.
  const [acting, setActing] = useState<string | null>(null);
  const confirm = useConfirm();

  const s = session.rows[0];
  useSetPageName(`/app/s/${id}`, !frame && s?.id === id ? s.title : undefined);
  const agent = agentById(s?.agent_id);
  useStageLight(frame ? undefined : agent?.color);
  const canFloat = useRoomFor(WINDOWS_FROM);
  const canSide = useRoomFor(SIDE_FROM);
  const popOut = (mode: 'float' | 'side') => {
    openChatWindow(id, mode);
    // The chat is in its own window now, so the page behind it is free for something else.
    router.push('/app');
  };
  // Another agent's task, opened from this chat: at the side, or over the page when this chat is itself at the side.
  const beside = canSide && !frame ? 'side' : canFloat ? 'float' : null;
  const openBeside = useMemo(() => (beside ? (other: string) => openChatWindow(other, beside) : undefined), [beside]);
  // runs.step is only saved when a run stops, so count model turns while it works.
  const turns = new Map<string, number>();
  for (const e of events.rows) if (e.run_id && e.type === 'message' && e.data.role === 'assistant') turns.set(e.run_id, (turns.get(e.run_id) ?? 0) + 1);
  const steps = runs.rows.reduce((n, r) => n + Math.max(r.step, turns.get(r.id) ?? 0), 0);
  const sessionApprovals = approvals.filter((a) => a.session_id === id);
  // Waiting for another agent's answer counts as working: the task is busy, through that agent.
  const askingAgent = events.rows.some((e) => e.type === 'tool' && e.run_id === run?.id && e.status === 'awaiting_agent');
  const working = !!run && (['queued', 'running'].includes(run.status) || (run.status === 'waiting' && askingAgent));
  // A task another agent asked: link back to the task that asked.
  const parent = useLive<Session>({ table: 'sessions', eq: { id: s?.parent_session_id ?? undefined }, enabled: !!s?.parent_session_id });
  const asker = parent.rows[0];
  // A task carried on from another agent's task: link back to it.
  const handedFrom = useLive<Session>({ table: 'sessions', eq: { id: s?.handed_from ?? undefined }, enabled: !!s?.handed_from });
  const earlier = handedFrom.rows[0];
  // The same task went to another agent too: link to the two answers side by side.
  const compared = useLive<Session>({ table: 'sessions', eq: { compare_id: s?.compare_id ?? undefined }, enabled: !!s?.compare_id });
  const rival = compared.rows.find((o) => o.id !== id && o.compare_id === s?.compare_id);
  const plan = useMemo(() => {
    const p = [...latestPlan.rows].sort((a, b) => b.seq - a.seq)[0];
    return (p?.data.items as PlanItem[] | undefined) ?? null;
  }, [latestPlan.rows]);
  const liveShot = canStop ? live.rows[0] : undefined;
  const shareable = files.rows.filter((f) => f.kind !== 'screenshot');
  const usage = runs.rows.reduce((n, r) => n + (r.usage?.input_tokens ?? 0) + (r.usage?.output_tokens ?? 0), 0);
  const askingQuestion = !!run && run.status === 'waiting' && events.rows.some((e) => e.type === 'tool' && e.run_id === run.id && e.status === 'awaiting_input');
  const askingSecret = !!run && events.rows.some((e) => e.type === 'tool' && e.run_id === run.id && e.status === 'awaiting_secret');
  const canDelete = !canStop;
  const canRetry = !working && !!agent && (run?.status === 'failed' || run?.status === 'cancelled');
  // Paused by a plan's usage limit (not by the user): the newest limit line of the run says so, and the run
  // says whether it carries on by itself (wake_at) or waits for the user.
  const limitLine = run?.status === 'paused' && !run.pause_requested ? events.rows.findLast((e) => e.run_id === run.id && e.type === 'status' && e.data.code === 'usage_limit') : undefined;
  const limitWake = limitLine && run?.wake_at ? Date.parse(run.wake_at) : 0;
  const limitReset = Number(limitLine?.data.resetAt) || 0;
  const device = devices.find((d) => d.id === s?.device_id);
  // A desktop task whose computer is offline hasn't started: say so, rather than "Thinking…".
  const waitingForComputer = !!run && run.status === 'queued' && s?.runtime === 'desktop' && !(device && isLiveDevice(device));
  const toolRunning = working && (askingAgent || events.rows.some((e) => e.type === 'tool' && e.run_id === run?.id && e.status === 'running'));
  // Once the saved copy of a message being sent is here, it's that one from then on.
  const landedPending = landPending(pendingMsgs, id, events.rows);
  if (landedPending !== pendingMsgs) setPendingMsgs(landedPending);
  const activePending = useMemo(() => landedPending.filter((p) => p.session === id && !p.landedAs), [landedPending, id]);

  const timelineEvents = useMemo(() => {
    if (!activePending.length) return events.rows;
    const baseSeq = events.rows.reduce((m, e) => Math.max(m, e.seq), 0);
    const synthetic: EventRow[] = activePending.map((p, idx) => ({
      id: `pending:${p.localId}`,
      seq: baseSeq + idx + 1,
      session_id: id,
      run_id: null,
      type: 'message',
      status: 'sending',
      data: { role: 'user', text: p.text, attachments: p.attachments, pending: true, mentions: namedAgents(p.text, agents.filter((a) => a.id !== s?.agent_id)) },
      created_at: p.sentAt,
      updated_at: p.sentAt,
    }));
    return [...events.rows, ...synthetic];
  }, [events.rows, activePending, id, agents, s?.agent_id]);

  const effectiveWorking = working || (activePending.length > 0 && !limitLine && !waitingForComputer);
  const headerStatus: SessionStatus =
    activePending.length > 0 && !working && !limitLine
      ? 'queued'
      : run
        ? run.status === 'waiting' && askingAgent
          ? 'running'
          : run.status
        : (s?.status ?? 'idle');

  // A failed task's error has the Retry button itself; without one in sight it's in the header.
  const lastError = canRetry && run?.status === 'failed' ? events.rows.findLast((e) => e.type === 'status' && e.data.level === 'error' && e.run_id === run.id) : undefined;
  const bareError = run?.status === 'failed' && !!run.error && !lastError && !events.rows.some((e) => e.type === 'status' && e.data.text === run.error);
  const retryInChat = canRetry && (!!lastError || bareError);
  // The state a window's header shows by the title (its page has the whole pill).
  const dot = sessionApprovals.length || askingQuestion || headerStatus === 'waiting' ? 'needs' : headerStatus === 'running' ? 'working' : headerStatus === 'queued' || headerStatus === 'paused' || headerStatus === 'failed' ? headerStatus : null;

  const mood: Mood =
    sessionApprovals.length || askingQuestion || headerStatus === 'waiting'
      ? 'waiting'
      : waitingForComputer
        ? 'idle'
        : effectiveWorking
        ? toolRunning
          ? 'working'
          : 'thinking'
        : headerStatus === 'completed'
          ? 'success'
          : headerStatus === 'failed'
            ? 'error'
            : 'idle';

  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [events.rows, sessionApprovals.length, effectiveWorking, activePending.length]);

  useEffect(
    () => () => {
      if (jumpTimer.current) clearTimeout(jumpTimer.current);
    },
    [],
  );

  // Mark unread notifications for this task as read whenever the user is actively viewing it.
  const unreadHereKey = useMemo(
    () =>
      notifications
        .filter((n) => n.session_id === id && !n.read_at)
        .map((n) => n.id)
        .sort()
        .join(','),
    [notifications, id],
  );
  const lastMarkedRead = useRef('');
  useEffect(() => {
    if (!unreadHereKey) {
      lastMarkedRead.current = '';
      return;
    }
    const mark = () => {
      if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
      if (lastMarkedRead.current === unreadHereKey) return;
      lastMarkedRead.current = unreadHereKey;
      void api('/api/notifications/read', { body: { sessionId: id } }).catch(() => {
        if (lastMarkedRead.current === unreadHereKey) lastMarkedRead.current = '';
      });
    };
    mark();
    window.addEventListener('focus', mark);
    document.addEventListener('visibilitychange', mark);
    return () => {
      window.removeEventListener('focus', mark);
      document.removeEventListener('visibilitychange', mark);
    };
  }, [id, unreadHereKey]);

  // On a phone the keyboard covers the home-indicator area, but the page still keeps that inset as
  // padding under the composer (a gap above the keyboard): mark the keyboard as open so it's dropped.
  const framed = !!frame;
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv || framed) return;
    const root = document.documentElement;
    const update = () => root.toggleAttribute('data-keyboard', vv.scale < 1.05 && Math.max(window.innerHeight, root.clientHeight) - vv.height > 150);
    vv.addEventListener('resize', update);
    update();
    return () => {
      vv.removeEventListener('resize', update);
      root.removeAttribute('data-keyboard');
    };
  }, [framed]);

  const editMessage = async (seq: number, text: string) => {
    await api(`/api/sessions/${id}/edit`, { body: { seq, text } });
    setOlder((o) => (o.session === id ? { ...o, rows: o.rows.filter((e) => e.seq < seq) } : o));
    stick.current = true;
    setAwayFromBottom(false);
    eventsLive.reset();
    runs.reload();
    session.reload();
  };

  const regenerateMessage = async (seq: number, text: string) => {
    await api(`/api/sessions/${id}/edit`, { body: { seq, text, regenerate: true } });
    setOlder((o) => (o.session === id ? { ...o, rows: o.rows.filter((e) => e.seq < seq) } : o));
    stick.current = true;
    setAwayFromBottom(false);
    eventsLive.reset();
    runs.reload();
    session.reload();
  };

  const archive = async () => {
    if (!s) return;
    const set = async (archived: boolean) => api(`/api/sessions/${id}`, { method: 'PATCH', body: { archived } });
    try {
      await set(!s.archived_at);
      if (s.archived_at) toast('Moved back to your tasks', 'success');
      else
        toast('Archived', 'success', {
          label: 'Undo',
          run: () => set(false).then(() => toast('Moved back to your tasks', 'success'), (e: Error) => toast(e.message, 'error')),
        });
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const act = async (action: 'pause' | 'resume' | 'cancel' | 'hold') => {
    if (!run || acting) return;
    setActing(action);
    try {
      const { done } = await api<{ done?: boolean }>(`/api/runs/${run.id}/${action}`, { body: {} });
      if (action === 'cancel') toast(done ? 'Stopped.' : 'Stopping…', done ? 'success' : undefined);
      else if (action === 'pause') toast(done ? 'Paused.' : 'Pausing after the current step…', done ? 'success' : undefined);
      else if (action === 'hold') toast('It stays paused until you resume it.');
      else toast('Resuming…');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setActing(null);
    }
  };

  const startRename = () => {
    if (!s) return;
    setDraftTitle(s.title);
    setRenaming(true);
  };
  const saveRename = async () => {
    const next = draftTitle.trim();
    if (!s || !next || next === s.title) {
      setRenaming(false);
      return;
    }
    setSavingTitle(true);
    try {
      await api(`/api/sessions/${id}`, { method: 'PATCH', body: { title: next } });
      setRenaming(false);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setSavingTitle(false);
    }
  };
  const retryTask = async () => {
    if (!agent || retrying) return;
    setRetrying(true);
    try {
      await api('/api/tasks', { body: { agentId: agent.id, sessionId: id, text: 'Please try again.' } });
      stick.current = true;
      toast('Retrying task…');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setRetrying(false);
    }
  };
  // The whole conversation: messages from before the history loaded here are fetched for it.
  const transcript = async () => {
    const first = events.rows[0];
    const size = 1000; // the most the database answers at once
    const earlier =
      hasOlder && first
        ? await messagesBefore(
            first.seq,
            async (below) => {
              const { data, error } = await supabase().from('events').select('*').eq('session_id', id).eq('type', 'message').lt('seq', below).order('seq', { ascending: false }).limit(size);
              if (error) throw new Error('Could not load the whole conversation. Try again.');
              return (data ?? []) as EventRow[];
            },
            size,
          )
        : [];
    return transcriptMarkdown(s?.title ?? 'Task', agent?.name ?? 'Agent', [...earlier, ...events.rows]);
  };
  const copyTranscript = async () => {
    try {
      // Safari only allows copying during the click itself: it's handed the text to come.
      if (hasOlder && typeof ClipboardItem !== 'undefined') await navigator.clipboard.write([new ClipboardItem({ 'text/plain': transcript().then((t) => new Blob([t], { type: 'text/plain' })) })]);
      else await navigator.clipboard.writeText(await transcript());
      toast('Conversation copied.', 'success');
    } catch {
      toast('Couldn’t copy the conversation.', 'error');
    }
  };
  const downloadTranscript = async () => {
    let md: string;
    try {
      md = await transcript();
    } catch (e) {
      toast((e as Error).message, 'error');
      return;
    }
    const slug = (s?.title ?? 'task')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'task';
    const url = URL.createObjectURL(new Blob([md], { type: 'text/markdown;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${slug}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  // The palette's actions for this task (⌘K → "This task").
  const paletteAction = useRef<(a: TaskAction) => void>(() => {});
  useEffect(() => {
    paletteAction.current = (a) => {
      if (a === 'archive') void archive();
      else if (a === 'handoff') {
        if (working) toast('It’s still working. Pause or stop it first, then carry it on with another agent.');
        else setHanding(true);
      } else if (a === 'stop') {
        if (run && ['queued', 'running', 'waiting', 'paused'].includes(run.status)) void act('cancel');
        else toast('This task isn’t running.');
      } else if (a === 'pause') {
        if (run && ['queued', 'running'].includes(run.status)) void act('pause');
        else toast(run?.status === 'paused' ? 'It’s already paused.' : 'This task isn’t running.');
      } else if (a === 'resume') {
        if (run?.status === 'paused') void act('resume');
        else toast('This task isn’t paused.');
      }
    };
  });
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ id: string; action: TaskAction }>).detail;
      if (d?.id === id) paletteAction.current(d.action);
    };
    window.addEventListener(TASK_ACTION_EVENT, on);
    return () => window.removeEventListener(TASK_ACTION_EVENT, on);
  }, [id]);


  const missing = cx('relative flex items-center justify-center px-4', frame ? 'h-full' : 'min-h-dvh lg:min-h-full');
  const bare = frame && (
    <header {...frame.header} className={cx('absolute inset-x-0 top-0 flex h-12 items-center justify-end px-2', frame.header?.className)}>
      {frame.controls}
    </header>
  );
  if (session.loading) return <SessionSkeleton framed={framed} controls={bare} />;
  if (!s && session.error)
    return (
      <div className={missing}>
        {bare}
        <LoadFailed what="this task" retry={session.reload} />
      </div>
    );
  if (!s)
    return (
      <div className={missing}>
        {bare}
        <EmptyState
          art={<AgentCharacter character="pip" color="slate" size={72} mood="thinking" seed="missing" />}
          title="This task isn’t here"
          action={
            frame ? (
              <Button onClick={frame.onGone}>Close</Button>
            ) : (
            <>
              <ButtonLink href="/app">Go home</ButtonLink>
              <ButtonLink href="/app/inbox" variant="secondary">
                Open inbox
              </ButtonLink>
            </>
            )
          }
        >
          It may have been deleted, or the link is from another account.
        </EmptyState>
      </div>
    );


  const filesCard = shareable.length > 0 ? (
    <div className="rounded-2xl border border-border bg-surface p-4 shadow-card">
      <h3 className="mb-2 text-sm font-semibold">Files</h3>
      <ul className="space-y-1">
        {shareable.map((f) => (
          <li key={f.id}>
            {f.kind === 'page' ? (
              <Link href={`/app/page/${f.id}`} className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-[13.5px] hover:bg-bg-subtle">
                <LayoutTemplate className="h-4 w-4 shrink-0 text-faint" />
                <span className="min-w-0 flex-1 truncate">{f.name.replace(/\.html$/, '')}</span>
                <span className="text-[11.5px] text-faint">Page</span>
                <Maximize2 className="h-3.5 w-3.5 text-faint" />
              </Link>
            ) : (
              <a href={`/api/files/${f.id}?download`} className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-[13.5px] hover:bg-bg-subtle">
                <FileText className="h-4 w-4 shrink-0 text-faint" />
                <span className="min-w-0 flex-1 truncate">{f.name}</span>
                <span className="text-[11.5px] text-faint">{formatBytes(f.size)}</span>
                <Download className="h-3.5 w-3.5 text-faint" />
              </a>
            )}
          </li>
        ))}
      </ul>
    </div>
  ) : null;

  const sidePanel = (
    <div className="space-y-4">
      {liveShot?.image && (
        <div className="overflow-hidden rounded-2xl border border-border bg-surface shadow-card">
          <div className="flex items-center gap-2 border-b border-border px-3 py-2">
            <span className="flex gap-1">
              <span className="h-2.5 w-2.5 rounded-full bg-border-strong" />
              <span className="h-2.5 w-2.5 rounded-full bg-border-strong" />
              <span className="h-2.5 w-2.5 rounded-full bg-border-strong" />
            </span>
            <span className="min-w-0 flex-1 truncate rounded-md bg-bg-subtle px-2 py-0.5 text-[11.5px] text-muted">{liveShot.url}</span>
            {working && <span className="h-2 w-2 animate-wren-pulse rounded-full bg-success" title="Live" />}
          </div>
          <img src={`data:image/jpeg;base64,${liveShot.image}`} alt={`Agent's browser: ${liveShot.title ?? ''}`} className="block w-full" />
          <p className="px-3 py-1.5 text-[11.5px] text-faint">Agent’s browser<Dot />updated {timeAgo(liveShot.updated_at)}</p>
        </div>
      )}
      {plan && plan.length > 0 && <PlanCard items={plan} />}
      {filesCard}
      <div className="rounded-2xl border border-border p-4 text-[12.5px] text-muted">
        <div className="flex justify-between py-0.5">
          <span>Model</span>
          <span className="truncate pl-3 text-right text-text">{modelLabel(run?.model?.source, run?.model?.model)}</span>
        </div>
        <div className="flex justify-between py-0.5">
          <span>Runs on</span>
          <span className="text-text">{s.runtime === 'cloud' ? 'Cloud computer' : device?.name ?? 'Your computer'}</span>
        </div>
        <div className="flex justify-between py-0.5">
          <span>Steps</span>
          <span className="text-text tabular-nums">{steps}</span>
        </div>
        <div className="flex justify-between py-0.5">
          <span>Tokens</span>
          <span className="text-text tabular-nums">{formatTokens(usage)}</span>
        </div>
      </div>
    </div>
  );

  const canPause = !!run && ['queued', 'running'].includes(run.status);
  const titleForm = (
    <form
      data-still
      className="flex min-w-0 flex-1 items-center gap-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        void saveRename();
      }}
    >
      <Input
        autoFocus
        value={draftTitle}
        onChange={(e) => setDraftTitle(e.target.value)}
        onKeyDown={(e) => e.key === 'Escape' && setRenaming(false)}
        maxLength={120}
        aria-label="Task title"
        className="h-8 py-1 text-[14px]"
      />
      <Button size="sm" type="submit" loading={savingTitle} disabled={!draftTitle.trim()} aria-label="Save title">
        <Check className="h-3.5 w-3.5" aria-hidden />
      </Button>
      <Button size="sm" type="button" variant="ghost" disabled={savingTitle} onClick={() => setRenaming(false)} aria-label="Cancel rename">
        <X className="h-3.5 w-3.5" aria-hidden />
      </Button>
    </form>
  );
  const menu = (
    <Menu
      trigger={(p) => (
        <button type="button" {...p} className="icon-btn" aria-label="More actions">
          <MoreHorizontal className="h-[18px] w-[18px]" aria-hidden />
        </button>
      )}
      items={[
        // A window has no room for these in its header.
        ...(frame && canPause ? [{ label: 'Pause', icon: Pause, onSelect: () => void act('pause') }] : []),
        ...(frame && run?.status === 'paused' ? [{ label: 'Resume', icon: Play, onSelect: () => void act('resume') }] : []),
        ...(canStop ? [{ label: 'Stop', icon: Square, onSelect: () => void act('cancel') }] : []),
        ...(frame && canRetry ? [{ label: 'Retry', icon: RotateCcw, onSelect: () => void retryTask() }] : []),
        ...(!frame && canSide ? [{ label: 'Open at the side', icon: PanelRight, onSelect: () => popOut('side') }] : []),
        { label: 'Rename', icon: Pencil, onSelect: startRename },
        { label: 'Copy conversation', icon: Copy, onSelect: copyTranscript },
        { label: 'Download conversation', icon: Download, onSelect: downloadTranscript },
        ...(working ? [] : [{ label: 'Carry on with another agent…', icon: Forward, onSelect: () => setHanding(true) }]),
        { label: s.archived_at ? 'Unarchive' : 'Archive', icon: Archive, onSelect: archive },
        ...(canDelete
          ? [
              {
                label: 'Delete',
                icon: Trash2,
                danger: true,
                onSelect: async () => {
                  const ok = await confirm({ title: 'Delete this task?', body: 'Its whole history goes too. Files it shared stay in Files.', confirmLabel: 'Delete task', danger: true });
                  if (!ok) return;
                  try {
                    await api(`/api/sessions/${id}`, { method: 'DELETE' });
                    toast('Task deleted', 'success');
                    if (frame) frame.onGone();
                    else router.replace('/app');
                  } catch (e) {
                    toast((e as Error).message, 'error');
                  }
                },
              },
            ]
          : []),
      ]}
    />
  );

  return (
    // Exactly the room there is, never more: the page itself must not scroll (only the panes inside do).
    <div
      className={cx('relative flex flex-col overflow-hidden', frame ? 'h-full' : 'h-dvh lg:h-full')}
      onDragEnter={(e) => {
        if (!agent || !e.dataTransfer.types.includes('Files')) return;
        dragDepth.current++;
        setDroppingFiles(true);
      }}
      onDragOver={(e) => {
        if (!agent || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
      }}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDroppingFiles(false);
      }}
      onDrop={(e) => {
        dragDepth.current = 0;
        setDroppingFiles(false);
        // Dropped on the message box: it has taken them already.
        if (!agent || e.isDefaultPrevented() || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        const { files: dropped, folders } = droppedFiles(e.dataTransfer);
        if (folders) toast(FOLDER_DROPPED, 'error');
        if (dropped.length) toBox(DROP_FILES_EVENT, id, dropped);
      }}
    >
      {droppingFiles && (
        <div className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center bg-bg/70 backdrop-blur-xs">
          <div className="flex items-center gap-3 rounded-2xl border-2 border-dashed border-brand bg-surface px-6 py-4 text-sm font-medium shadow-pop">
            <Upload className="h-5 w-5 text-brand" aria-hidden />
            Drop files to attach to your message
          </div>
        </div>
      )}
      {frame ? (
        <header {...frame.header} className={cx('relative z-30 flex h-12 shrink-0 items-center gap-2 border-b border-border pr-2 pl-3', frame.header?.className)}>
          <AgentAvatar icon={agent?.icon} color={agent?.color} size={26} mood={mood} seed={agent?.id} />
          {renaming ? (
            titleForm
          ) : (
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <p className="truncate text-[13.5px] font-semibold" title={s.title}>
                {s.title}
              </p>
              {dot && <StateDot state={dot} />}
            </div>
          )}
          <span data-still className="flex shrink-0 items-center">
            {menu}
            {frame.controls}
          </span>
        </header>
      ) : (
        <header className="sheet-head relative z-30 flex items-center gap-2 border-b border-border px-3 pb-2.5 sm:px-4">
          <button onClick={() => (history.length > 1 ? router.back() : router.push('/app'))} className="icon-btn" aria-label="Back">
            <ArrowLeft className="h-[18px] w-[18px]" aria-hidden />
          </button>
          <Link href={agent ? `/app/agents/${agent.id}` : '/app'} className="shrink-0 rounded-full" aria-label={agent ? `${agent.name}: agent page` : 'Home'}>
            <AgentAvatar icon={agent?.icon} color={agent?.color} size={36} mood={mood} seed={agent?.id} />
          </Link>
          <div className="min-w-0 flex-1 pl-0.5">
            {renaming ? (
              titleForm
            ) : (
              <div className="group/title flex items-center gap-1">
                <p className="truncate text-[15px] font-semibold tracking-[-0.01em]">{s.title}</p>
                <button
                  type="button"
                  onClick={startRename}
                  aria-label="Rename task"
                  title="Rename task"
                  className="shrink-0 rounded p-1 text-faint opacity-0 transition-opacity group-hover/title:opacity-100 focus:opacity-100 hover:bg-bg-subtle hover:text-text"
                >
                  <Pencil className="h-3.5 w-3.5" aria-hidden />
                </button>
              </div>
            )}
            <p className="flex items-center gap-1.5 truncate text-[12px] text-faint">
              {agent?.name}
              {s.runtime === 'cloud' ? <Cloud className="ml-1 h-3 w-3 shrink-0" aria-hidden /> : <Laptop className="ml-1 h-3 w-3 shrink-0" aria-hidden />}
              <span className="truncate">{s.runtime === 'cloud' ? 'Cloud' : (device?.name ?? 'Computer')}</span>
            </p>
          </div>
          <StatusPill status={headerStatus} computerOffline={waitingForComputer} brief className="mr-1 shrink-0 max-sm:hidden" />
          {canRetry && !retryInChat && (
            <Button size="sm" variant="secondary" onClick={retryTask} loading={retrying} title="Retry task">
              <RotateCcw className="h-3.5 w-3.5" aria-hidden />
              <span className="hidden sm:max-lg:inline split:inline">Retry</span>
            </Button>
          )}
          {canPause && (
            <Button size="sm" variant="secondary" onClick={() => act('pause')} loading={acting === 'pause'} disabled={!!acting} title="Pause">
              <Pause className="h-3.5 w-3.5" aria-hidden />
              <span className="hidden sm:max-lg:inline split:inline">Pause</span>
            </Button>
          )}
          {run?.status === 'paused' && (
            <Button size="sm" variant="secondary" onClick={() => act('resume')} loading={acting === 'resume'} disabled={!!acting}>
              <Play className="h-3.5 w-3.5" aria-hidden />
              <span className="hidden sm:max-lg:inline split:inline">Resume</span>
            </Button>
          )}
          {/* While it works, Stop is in the message box (and in the menu, once you've started writing). */}
          {canStop && !working && (
            <Button size="sm" variant="secondary" onClick={() => act('cancel')} loading={acting === 'cancel'} disabled={!!acting} title="Stop">
              <Square className="h-3 w-3" aria-hidden />
              <span className="hidden sm:max-lg:inline split:inline">Stop</span>
            </Button>
          )}
          <span className="flex items-center">
            {canFloat && (
              <button type="button" onClick={() => popOut('float')} className="icon-btn" aria-label="Open in a floating window" title="Open in a floating window">
                <PictureInPicture2 className="h-[18px] w-[18px]" aria-hidden />
              </button>
            )}
            <DetailsToggle />
            {menu}
          </span>
        </header>
      )}

      {!frame && (
        <div className="flex border-b border-border split:hidden" role="tablist" aria-label="Task views">
          {(['activity', 'screen', 'files'] as const).map((p) => (
            <button
              key={p}
              type="button"
              role="tab"
              aria-selected={panel === p}
              onClick={() => setPanel(p)}
              className={cx('-mb-px flex flex-1 items-center justify-center gap-1.5 border-b-2 py-2.5 text-[13px] font-medium capitalize transition-colors', panel === p ? 'border-text text-text' : 'border-transparent text-faint hover:text-muted')}
            >
              {p === 'screen' ? 'Details' : p}
              {p === 'files' && shareable.length > 0 && <span className="rounded-full bg-bg-subtle px-1.5 text-[11px] text-muted tabular-nums">{shareable.length}</span>}
            </button>
          ))}
        </div>
      )}

      {handing && <HandoffDialog sessionId={id} currentAgent={s.agent_id} onClose={() => setHanding(false)} onDone={(next) => (frame ? frame.onOpen(next) : router.push(`/app/s/${next}`))} />}

      <div className="flex min-h-0 flex-1">
        <div className={cx('flex min-w-0 flex-1 flex-col', !frame && panel !== 'activity' && 'hidden split:flex')}>
          <div className="relative flex min-h-0 flex-1 flex-col">
            <div
              ref={scroller}
              // Reached with Tab, and by the keys that scroll a page (shell.tsx) when nothing has the focus.
              data-scrolls
              tabIndex={0}
              role="region"
              aria-label="Conversation"
              onWheel={() => {
                if (jumping.current) {
                  jumping.current = false;
                  if (jumpTimer.current) clearTimeout(jumpTimer.current);
                }
              }}
              onTouchStart={() => {
                if (jumping.current) {
                  jumping.current = false;
                  if (jumpTimer.current) clearTimeout(jumpTimer.current);
                }
              }}
              onScroll={(e) => {
                const el = e.currentTarget;
                const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
                if (jumping.current) {
                  if (gap < 24) {
                    jumping.current = false;
                    if (jumpTimer.current) clearTimeout(jumpTimer.current);
                  }
                  return;
                }
                stick.current = gap < 120;
                setAwayFromBottom(gap > 220);
              }}
              // relative: absolutely positioned bits inside (sr-only labels) stay in this pane instead of
              // stretching the page below the window; overscroll-contain: scrolling past the end of the
              // chat doesn't carry on to the page.
              className={cx('relative flex-1 overflow-y-auto overscroll-contain px-3 pt-6 scrollbar-thin', frame ? 'pb-8' : 'pb-12 sm:px-6')}
            >
            <div className="mx-auto max-w-3xl lg:details-off:max-w-4xl">
              {hasOlder && (
                <div className="mb-6 text-center">
                  <Button variant="secondary" size="sm" onClick={loadOlder} loading={loadingOlder}>
                    Load earlier activity
                  </Button>
                </div>
              )}
              {s.parent_session_id && (
                <p className="mb-5 flex items-center justify-center gap-2 text-center text-[12.5px] text-muted" role="note">
                  <AgentAvatar icon={agentById(asker?.agent_id)?.icon} color={agentById(asker?.agent_id)?.color} size={20} still seed={asker?.agent_id} />
                  <span>
                    {agentById(asker?.agent_id)?.name ?? 'Another agent'} asked this
                    {asker ? (
                      <>
                        {' '}while working on{' '}
                        <Link href={`/app/s/${asker.id}`} title={asker.title} className="font-medium text-text underline decoration-border-strong underline-offset-2 hover:decoration-text">
                          {asker.title.length > 60 ? `${asker.title.slice(0, 59).trimEnd()}…` : asker.title}
                        </Link>
                      </>
                    ) : null}
                    . The answer goes back to it.
                  </span>
                </p>
              )}
              {rival && (
                <p className="mb-5 flex items-center justify-center gap-2 text-center text-[12.5px] text-muted" role="note">
                  <Columns2 className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  <span>
                    {agentById(rival.agent_id)?.name ?? 'Another agent'} got this task too.{' '}
                    <Link href={`/app/compare/${s.compare_id}`} className="font-medium text-text underline decoration-border-strong underline-offset-2 hover:decoration-text">
                      Compare the answers
                    </Link>
                  </span>
                </p>
              )}
              {earlier && (
                <p className="mb-5 flex items-center justify-center gap-2 text-center text-[12.5px] text-muted" role="note">
                  <Forward className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  <span>
                    Carried on from{' '}
                    <Link href={`/app/s/${earlier.id}`} title={earlier.title} className="font-medium text-text underline decoration-border-strong underline-offset-2 hover:decoration-text">
                      {earlier.title.length > 60 ? `${earlier.title.slice(0, 59).trimEnd()}…` : earlier.title}
                    </Link>
                    {agentById(earlier.agent_id) ? `, which ${agentById(earlier.agent_id)!.name} started` : ''}.
                  </span>
                </p>
              )}
              {events.loading ? (
                <TimelineSkeleton />
              ) : events.error && !timelineEvents.length ? (
                <LoadFailed what="this chat" retry={events.reload} />
              ) : (
                <Timeline agents={agents} onOpenChat={openBeside} events={timelineEvents} agent={agent} engineLabel={sourceInfo(run?.model?.source ?? agent?.model?.source)?.label} approvals={sessionApprovals} working={effectiveWorking} waitingFor={waitingForComputer ? (device?.name ?? 'your computer') : undefined} stoppedRuns={runs.rows.filter((r) => r.status === 'cancelled').map((r) => r.id)} endedRuns={runs.rows.filter((r) => ['completed', 'failed', 'cancelled'].includes(r.status)).map((r) => r.id)} cleaningRuns={runs.rows.filter((r) => r.cleanup_pending).map((r) => r.id)} changes={changes} devices={devices} onEditMessage={agent && !s.parent_session_id ? editMessage : undefined} onRegenerate={agent && !s.parent_session_id ? regenerateMessage : undefined} retryId={lastError?.id} onRetry={() => void retryTask()} retrying={retrying} />
              )}
              {bareError && !events.loading && (
                <div className="mt-5">
                  <StatusLine ev={{ data: { level: 'error', text: run?.error } }} onRetry={canRetry ? () => void retryTask() : undefined} retrying={retrying} />
                </div>
              )}
            </div>
            {agent && <QuoteSelection box={id} container={scroller} />}
            </div>
            {awayFromBottom && (
              <button
                type="button"
                onClick={() => {
                  const el = scroller.current;
                  if (!el) return;
                  jumping.current = true;
                  if (jumpTimer.current) clearTimeout(jumpTimer.current);
                  jumpTimer.current = setTimeout(() => {
                    jumping.current = false;
                  }, 800);
                  stick.current = true;
                  setAwayFromBottom(false);
                  el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
                }}
                aria-label="Jump to latest"
                className="pop-in absolute bottom-3 left-1/2 z-10 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border-strong bg-surface/95 px-3 py-1.5 text-[12.5px] font-medium text-text shadow-pop backdrop-blur transition-colors hover:bg-surface-2"
              >
                {effectiveWorking && <span className="h-1.5 w-1.5 rounded-full bg-success animate-wren-pulse" aria-hidden />}
                <ArrowDown className="h-3.5 w-3.5" aria-hidden />
                <span>Jump to latest</span>
              </button>
            )}
          </div>
          {/* The conversation fades out under the message box instead of stopping at a line. */}
          <div className={cx('chat-foot relative z-10 px-3', frame ? 'pb-3' : 'pb-[max(0.75rem,env(safe-area-inset-bottom))] kb-open:pb-3 sm:px-6 lg:pb-5')}>
            <div className="mx-auto max-w-3xl lg:details-off:max-w-4xl">
              {limitLine && (
                <div role="status" className={cx('mb-2.5 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl px-3.5 py-2.5 text-[13px]', limitWake ? 'bg-bg-subtle text-muted' : 'bg-warning-soft text-warning')}>
                  <Clock className="h-4 w-4 shrink-0" aria-hidden />
                  <span className="min-w-0 flex-1">
                    {limitWake ? `Paused at a usage limit. It carries on ${whenLabel(limitWake)}.` : `Paused at a usage limit${limitReset ? `, which resets ${whenLabel(limitReset)}` : ''}. Resume it when you’re ready.`}
                  </span>
                  <span className="flex flex-wrap gap-2">
                    {limitWake ? (
                      <>
                        <Button size="sm" variant="secondary" onClick={() => act('resume')} loading={acting === 'resume'} disabled={!!acting}>
                          Resume now
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => act('hold')} loading={acting === 'hold'} disabled={!!acting}>
                          Don’t resume
                        </Button>
                      </>
                    ) : null}
                    <Button size="sm" variant="ghost" onClick={() => setHanding(true)}>
                      <Forward className="h-3.5 w-3.5" aria-hidden />
                      Carry on with another agent
                    </Button>
                  </span>
                </div>
              )}
              {agent ? (
                <Composer
                  key={id}
                  agent={agent}
                  sessionId={id}
                  recall={lastAsked}
                  taskModel={s.model}
                  compact
                  autoFocus={frame ? frame.takesCursor : 'desktop'}
                  working={working}
                  stopping={acting === 'cancel'}
                  onStop={() => void act('cancel')}
                  placeholder={askingSecret ? 'Fill in the secret card above to continue…' : askingQuestion ? 'Answer the question…' : waitingForComputer ? 'Add to the task before it starts…' : working ? 'Add guidance while it works…' : agents.length > 1 ? 'Follow up, or @ another agent…' : 'Follow up or give a new instruction…'}
                  onSending={(p) => {
                    const afterSeq = events.rows.reduce((m, e) => Math.max(m, e.seq), 0);
                    setPendingMsgs((cur) => addPending(cur, { session: id, ...p, afterSeq, sentAt: new Date().toISOString() }));
                    stick.current = true;
                    setAwayFromBottom(false);
                  }}
                  onSendFailed={(localId) => {
                    setPendingMsgs((cur) => cur.filter((x) => x.localId !== localId));
                  }}
                  onSent={() => {
                    stick.current = true;
                  }}
                />
              ) : (
                <p className="text-center text-sm text-muted">This agent was removed.</p>
              )}
            </div>
          </div>
        </div>
        {!frame && <aside id="task-details" aria-label="Task details" className={cx('relative w-full shrink-0 overflow-y-auto overscroll-contain border-l border-border p-4 scrollbar-thin split:block split:w-[360px] roomy:xl:w-[400px] details-off:split:hidden', panel === 'activity' ? 'hidden' : 'block')}>
          {panel === 'files' ? (
            filesCard ?? (
              <EmptyState icon={<FileText className="h-6 w-6" />} title="No files yet">
                Reports, exports and other files the agent shares will appear here.
              </EmptyState>
            )
          ) : (
            sidePanel
          )}
        </aside>}
      </div>
    </div>
  );
}

/** Picks the agent that carries the task on (lib/runs.ts handOff); the new task opens. */
function HandoffDialog({ sessionId, currentAgent, onClose, onDone }: { sessionId: string; currentAgent: string; onClose: () => void; onDone: (sessionId: string) => void }) {
  const { agents } = useApp();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const others = agents.filter((a) => a.id !== currentAgent);
  const pick = async (agentId: string) => {
    setBusy(agentId);
    try {
      const r = await api<{ sessionId: string }>(`/api/sessions/${sessionId}/handoff`, { body: { agentId } });
      onDone(r.sessionId);
      onClose();
    } catch (e) {
      toast((e as Error).message, 'error');
      setBusy(null);
    }
  };
  return (
    <Dialog open onClose={onClose} title="Carry on with another agent" busy={!!busy}>
      <p className="mb-4 text-sm text-muted">
        The agent you pick starts a new task with this one’s conversation and files. This task stays as it is{' '}
        <span className="whitespace-nowrap">(paused, if it was).</span>
      </p>
      {others.length ? (
        <ul className="space-y-1">
          {others.map((a) => (
            <li key={a.id}>
              <button
                type="button"
                disabled={!!busy}
                onClick={() => pick(a.id)}
                className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-bg-subtle disabled:opacity-60"
              >
                <AgentAvatar icon={a.icon} color={a.color} size={32} seed={a.id} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{a.name}</span>
                  <span className="block truncate text-[12.5px] text-faint">{modelLabel(a.model?.source, a.model?.model)}</span>
                </span>
                {busy === a.id && <span className="text-[12.5px] text-faint">Starting…</span>}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted">You have no other agent yet. Make one in Agents, then carry this task on with it.</p>
      )}
    </Dialog>
  );
}

/**
 * A Quote button under text selected in one of the agent's answers: it puts the text in the composer as a
 * quote (QUOTE_EVENT). Hidden while nothing in an answer is selected, and when the conversation scrolls.
 */
function QuoteSelection({ box, container }: { box: string; container: RefObject<HTMLDivElement | null> }) {
  const [at, setAt] = useState<{ x: number; y: number; text: string } | null>(null);
  useEffect(() => {
    const answerOf = (n: Node | null) => (n instanceof Element ? n : n?.parentElement)?.closest('[data-answer]');
    const update = () => {
      const sel = document.getSelection();
      const range = sel && !sel.isCollapsed && sel.rangeCount ? sel.getRangeAt(0) : null;
      const answer = range && answerOf(range.startContainer);
      const text = sel?.toString().trim() ?? '';
      if (!range || !answer || answer !== answerOf(range.endContainer) || !container.current?.contains(answer) || !text) return setAt(null);
      const r = range.getBoundingClientRect();
      setAt({ x: Math.min(window.innerWidth - 56, Math.max(56, r.left + r.width / 2)), y: Math.min(window.innerHeight - 48, r.bottom + 8), text: text.slice(0, 4000) });
    };
    const hide = () => setAt(null);
    const el = container.current;
    document.addEventListener('selectionchange', update);
    el?.addEventListener('scroll', hide, { passive: true });
    return () => {
      document.removeEventListener('selectionchange', update);
      el?.removeEventListener('scroll', hide);
    };
  }, [container]);
  if (!at) return null;
  return (
    <OverPage>
      <button
        type="button"
        // Pressing it mustn't drop the selection before the click.
        onPointerDown={(e) => e.preventDefault()}
        onClick={() => {
          toBox(QUOTE_EVENT, box, at.text);
          document.getSelection()?.removeAllRanges();
          setAt(null);
        }}
        style={{ left: at.x, top: at.y }}
        className="over-page pop-in fixed z-[56] flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-primary px-3 py-1.5 text-[13px] font-medium text-primary-fg shadow-pop"
      >
        <Quote className="h-3.5 w-3.5" aria-hidden />
        Quote
      </button>
    </OverPage>
  );
}

/** Shows or hides the details panel beside the conversation (wide screens; phones use the tabs). */
function DetailsToggle() {
  const hidden = usePaneCollapsed('details');
  const mac = useIsMac();
  const label = hidden ? 'Show details' : 'Hide details';
  return (
    <button
      type="button"
      onClick={() => togglePane('details')}
      aria-label={label}
      aria-expanded={!hidden}
      aria-controls="task-details"
      title={`${label} (${mac ? '⇧⌘' : 'Ctrl+Shift+'}\\)`}
      className="icon-btn hidden split:inline-flex"
    >
      <PanelRightClose className="h-[18px] w-[18px] details-off:hidden" aria-hidden />
      <PanelRightOpen className="hidden h-[18px] w-[18px] details-off:block" aria-hidden />
    </button>
  );
}
