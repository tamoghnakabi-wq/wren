'use client';

import { AlertTriangle, ArrowDownUp, Bell, NotebookPen, Target, Brain, CalendarClock, Camera, Check, ChevronRight, CircleHelp, CircleX, Code2, Copy, Download, ExternalLink, Eye, EyeOff, FileText, FolderTree, Globe, Hand, Info, KeyRound, Keyboard, LayoutTemplate, ListChecks, Loader2, Monitor, MousePointerClick, Pencil, Pin, Plug, RotateCcw, Search, Share2, Terminal, Undo2, X } from 'lucide-react';
import Link from 'next/link';
import { GithubMark as Github } from '../brand';
import { createContext, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Agent, Approval, Device, EventRow, PlanItem, RunChanges } from '@/lib/client/types';
import { AgentAvatar } from '../agent-avatar';
import { Markdown } from '../markdown';
import { api } from '@/lib/client/api';
import { Button, cx, formatBytes, keepTabIn, OverPage, useToast } from '../ui';
import { Shimmer } from '../shimmer';
import { AskStep, ChatLink, MarkedMentions, Talk, useFace } from './agent-talk';
import { ApprovalCard } from './approval-card';
import { ArgsView } from './arg-rows';
import { ChangesCard } from './changes-card';
import { PageCard } from './page-frame';
import { CodeText } from '@/components/app/code-text';
import { ANSWER_EVENT, toBox } from './composer-events';
import { isSafeSegment, isUuid } from '@/lib/markdown-rules';
import { argsShown } from '@/lib/client/arg-rows';
import { formatFullTime, formatMessageTime } from '@/lib/client/message-time';
import { lastVisibleEvent, SETTLE_GRACE_MS, streamingMarkdown, thinkingMode } from '@/lib/client/timeline-state';
import { messageText } from '@/lib/files-note';
import { nameList } from '@/lib/mentions';
import { askOptions } from '@wren/core/goals';

const TOOL_ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  'computer.shell': Terminal,
  'computer.shell_status': Terminal,
  'computer.shell_stop': Terminal,
  'computer.read_file': FileText,
  'computer.write_file': Pencil,
  'computer.edit_file': Pencil,
  'computer.list_files': FolderTree,
  'computer.share_file': Share2,
  'computer.open': ExternalLink,
  'browser.navigate': Globe,
  'browser.snapshot': Monitor,
  'browser.click': MousePointerClick,
  'browser.type': Keyboard,
  'browser.press': Keyboard,
  'browser.scroll': ArrowDownUp,
  'browser.screenshot': Camera,
  'browser.back': Undo2,
  'web.fetch': Globe,
  'web.search': Search,
  'github.request': Github,
  'memory.remember': Brain,
  'memory.forget': Brain,
  'task.update_plan': ListChecks,
  'task.ask_user': CircleHelp,
  'task.update_goal': Target,
  'memory.add_lesson': NotebookPen,
  'task.request_secret': KeyRound,
  'task.schedule': CalendarClock,
  'task.show_page': LayoutTemplate,
  'task.notify': Bell,
  'screen.capture': Camera,
};

interface ToolData {
  callId: string;
  name: string;
  title: string;
  args: Record<string, unknown>;
  risk: string;
  approvalId?: string;
  /** Approved by an "Always allow" the user saved for this very action (no card was shown). */
  allowedByRule?: boolean;
  result?: { output: string; isError?: boolean; images?: { artifactId?: string; mime: string }[]; artifacts?: { id: string; name: string }[]; meta?: { page?: unknown } };
  startedAt?: number;
  endedAt?: number;
  turnId?: string;
  engine?: boolean;
  /** task.ask_agent: the task the other agent works on, and its name. */
  ask?: { sessionId: string; agent: string; followUp?: boolean; background?: boolean; collected?: boolean };
  /** task.agent_answers: the agents it still waits for. */
  waitsOn?: string[];
}

type Item =
  | { kind: 'user'; ev: EventRow }
  | { kind: 'assistant'; ev: EventRow; tools: EventRow[]; streaming?: EventRow }
  | { kind: 'tools'; tools: EventRow[] }
  | { kind: 'status'; ev: EventRow }
  | { kind: 'plan'; ev: EventRow }
  | { kind: 'stopped'; runId: string }
  | { kind: 'changes'; row: RunChanges };

const itemRuns = (it: Item): (string | null | undefined)[] =>
  it.kind === 'tools' ? it.tools.map((t) => t.run_id) : it.kind === 'assistant' ? [it.ev.run_id, ...it.tools.map((t) => t.run_id)] : it.kind === 'stopped' || it.kind === 'changes' ? [] : [it.ev.run_id];

/**
 * Runs that have ended, and whether their cleanup is still pending. A step of theirs still marked running
 * never reported how it went (a crash, or history an engine replayed): it shows "Didn't finish" rather than
 * spinning forever, and "Stopping…" while the run's commands aren't confirmed stopped (W-119).
 */
type LightboxImage = { url: string; name: string };
const EndedRuns = createContext<Map<string, 'ended' | 'stopping'>>(new Map());
const EngineLabel = createContext<string>('the CLI');
const OpenLightbox = createContext<((img: LightboxImage) => void) | null>(null);

/** Each run's own closing item, after the last thing it did. */
function afterRuns(items: Item[], closing: Map<string, Item>): Item[] {
  if (!closing.size) return items;
  const lastIndex = new Map<string, number>();
  items.forEach((it, i) => itemRuns(it).forEach((r) => r && closing.has(r) && lastIndex.set(r, i)));
  const out: Item[] = [];
  items.forEach((it, i) => {
    out.push(it);
    for (const [run, at] of lastIndex) if (at === i) out.push(closing.get(run)!);
  });
  return out;
}

/** What a run changed on the computer follows its last step; a line saying it was stopped goes between them. */
export const closeRuns = (items: Item[], stopped: string[], changes: RunChanges[]): Item[] =>
  afterRuns(afterRuns(items, new Map(changes.map((row) => [row.run_id, { kind: 'changes', row }]))), new Map(stopped.map((runId) => [runId, { kind: 'stopped', runId }])));

function group(events: EventRow[]): Item[] {
  const items: Item[] = [];
  const byTurn = new Map<string, Extract<Item, { kind: 'assistant' }>>();
  for (const ev of events) {
    if (ev.type === 'message') {
      if (ev.data.role === 'user') items.push({ kind: 'user', ev });
      else {
        // Consecutive tool-only turns read better as one block of steps.
        const last = items.findLast((it) => it.kind !== 'plan');
        const hasText = !!String(ev.data.text ?? '').trim();
        if (!hasText && last?.kind === 'assistant') {
          byTurn.set(ev.id, last);
          if (ev.status === 'streaming') last.streaming = ev;
          continue;
        }
        const it = { kind: 'assistant' as const, ev, tools: [] as EventRow[] };
        byTurn.set(ev.id, it);
        items.push(it);
      }
    } else if (ev.type === 'tool') {
      const d = ev.data as unknown as ToolData;
      const owner = d.turnId ? byTurn.get(d.turnId) : undefined;
      if (owner) owner.tools.push(ev);
      else {
        // Past a plan, which draws nothing here: steps after one still belong to the message before it.
        const last = items.findLast((it) => it.kind !== 'plan');
        if (last?.kind === 'tools') last.tools.push(ev);
        else if (last?.kind === 'assistant') last.tools.push(ev);
        else items.push({ kind: 'tools', tools: [ev] });
      }
    } else if (ev.type === 'status') items.push({ kind: 'status', ev });
    else if (ev.type === 'plan') items.push({ kind: 'plan', ev });
  }
  return items;
}

function findRegenerateTarget(items: Item[]): { assistantId: string; seq: number; text: string } | null {
  let lastAssistantIndex = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === 'user') return null; // a newer user message already follows
    if (it.kind === 'assistant' && String(it.ev.data.text ?? '').trim() && it.ev.status !== 'streaming' && it.ev.status !== 'failed') {
      lastAssistantIndex = i;
      break;
    }
  }
  const lastAssistant = items[lastAssistantIndex];
  if (!lastAssistant || lastAssistant.kind !== 'assistant') return null;
  for (let i = lastAssistantIndex - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind !== 'user') continue;
    // Another agent's question isn't the user's to ask again.
    if (it.ev.data.answersCallId || it.ev.data.from || it.ev.status === 'sending' || it.ev.data.pending) return null;
    const cleanText = messageText(it.ev.data);
    return { assistantId: lastAssistant.ev.id, seq: it.ev.seq, text: cleanText };
  }
  return null;
}

/** What the task waits for from other agents, over all its steps: "Scout’s answer", "Scout and Penny". */
export function waitedFor(steps: EventRow[]): string {
  const names = steps.flatMap((e) => {
    const d = e.data as unknown as ToolData;
    return d.waitsOn?.length ? d.waitsOn : [String(d.ask?.agent || d.args?.agent || 'another agent')];
  });
  const all = [...new Set(names)];
  return all.length === 1 ? `${all[0]}’s answer` : nameList(all);
}

export function Timeline({ agents, onOpenChat, events, agent, engineLabel, approvals, changes, devices, working, waitingFor, stoppedRuns, endedRuns, cleaningRuns, onEditMessage, onRegenerate, retryId, onRetry, retrying }: { events: EventRow[]; agent?: { name: string; icon: string; color: string }; engineLabel?: string; approvals: Approval[]; working: boolean; /** The (offline) computer a queued task waits for. */ waitingFor?: string; stoppedRuns?: string[]; endedRuns?: string[]; /** Ended runs whose commands aren't confirmed stopped yet. */ cleaningRuns?: string[]; /** What ended runs changed on a computer. */ changes?: RunChanges[]; devices?: Device[]; onEditMessage?: (seq: number, text: string) => Promise<void>; onRegenerate?: (seq: number, text: string) => Promise<void>; /** The error that has the Retry button. */ retryId?: string; onRetry?: () => void; retrying?: boolean; /** The user's agents: the faces of those this one talks to. */ agents?: Agent[]; /** Opens another chat beside this one. */ onOpenChat?: (id: string) => void }) {
  const talk = useMemo(() => ({ agents: agents ?? [], openChat: onOpenChat }), [agents, onOpenChat]);
  const stoppedKey = (stoppedRuns ?? []).join(',');
  const endedKey = (endedRuns ?? []).join(',');
  const cleaningKey = (cleaningRuns ?? []).join(',');
  const ended = useMemo(() => {
    const cleaning = new Set(cleaningKey ? cleaningKey.split(',') : []);
    return new Map((endedKey ? endedKey.split(',') : []).map((id) => [id, cleaning.has(id) ? ('stopping' as const) : ('ended' as const)]));
  }, [endedKey, cleaningKey]);
  const items = useMemo(() => closeRuns(group(events), stoppedKey ? stoppedKey.split(',') : [], changes ?? []), [events, stoppedKey, changes]);
  const lastVisible = useMemo(() => lastVisibleEvent(events), [events]);
  const mode = useMemo(() => thinkingMode(events, { working, ended }), [events, working, ended]);
  const [settledId, setSettledId] = useState<string | null>(null);
  const [previewImg, setPreviewImg] = useState<LightboxImage | null>(null);
  const closePreview = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (mode !== 'settling' || !lastVisible) return;
    const targetId = lastVisible.id;
    const t = setTimeout(() => setSettledId(targetId), SETTLE_GRACE_MS);
    return () => clearTimeout(t);
  }, [mode, lastVisible]);
  useEffect(() => {
    if (!previewImg) return;
    const back = document.activeElement as HTMLElement | null;
    closePreview.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPreviewImg(null);
      keepTabIn(e, closePreview.current?.closest<HTMLElement>('[role="dialog"]') ?? null);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      back?.focus({ preventScroll: true });
    };
  }, [previewImg]);
  const showThinking = mode === 'show' || (mode === 'settling' && !!lastVisible && settledId === lastVisible.id);
  // Waiting for another agent's answer (task.ask_agent): working, through that agent. Only a run still going
  // counts: a step an ended run left open isn't what this task is doing now.
  const asking = waitedFor(events.filter((e) => e.type === 'tool' && e.status === 'awaiting_agent' && !(e.run_id && ended.has(e.run_id)))) || undefined;
  const toolRunning = !!asking || events.some((e) => e.type === 'tool' && e.status === 'running' && !(e.run_id && ended.has(e.run_id)));

  // Find the latest reply and its preceding user message so Regenerate can re-run it cleanly.
  const regenerateTarget = onRegenerate && !working ? findRegenerateTarget(items) : null;

  return (
    <OpenLightbox.Provider value={setPreviewImg}>
    <EngineLabel.Provider value={engineLabel || 'the CLI'}>
    <EndedRuns.Provider value={ended}>
    <Talk.Provider value={talk}>
    <div className="space-y-5">
      {items.map((it, i) => {
        switch (it.kind) {
          case 'user':
            return (
              <UserBubble
                key={it.ev.id}
                ev={it.ev}
                working={working}
                hasFollowing={i < items.length - 1}
                onEdit={onEditMessage}
              />
            );
          case 'assistant':
            return (
              <AssistantTurn
                key={it.ev.id}
                ev={it.ev}
                tools={it.tools}
                agent={agent}
                approvals={approvals}
                midway={['assistant', 'tools', 'status'].includes(items.slice(i + 1).find((n) => n.kind !== 'plan')?.kind ?? '')}
                thinkingEv={it.streaming}
                onRegenerate={
                  onRegenerate && regenerateTarget && regenerateTarget.assistantId === it.ev.id
                    ? () => onRegenerate(regenerateTarget.seq, regenerateTarget.text)
                    : undefined
                }
              />
            );
          case 'tools':
            return (
              <div key={it.tools[0]?.id ?? `t${i}`} className="pl-11">
                <Steps tools={it.tools} approvals={approvals} />
              </div>
            );
          case 'status':
            return <StatusLine key={it.ev.id} ev={it.ev} onRetry={it.ev.id === retryId ? onRetry : undefined} retrying={retrying} />;
          case 'plan':
            return null;
          case 'changes':
            return (
              <div key={`changes-${it.row.run_id}`} className="-mt-3 sm:pl-11">
                <ChangesCard row={it.row} deviceName={devices?.find((d) => d.id === it.row.device_id)?.name} busy={working} />
              </div>
            );
          case 'stopped':
            return (
              <div key={`stopped-${it.runId}`} className="flex items-center gap-3 text-[12.5px] text-faint" role="note">
                <span className="h-px flex-1 bg-border" />
                <span className="flex items-center gap-1.5">
                  <CircleX className="h-3.5 w-3.5" aria-hidden /> {ended.get(it.runId) === 'stopping' ? 'Stopping…' : 'Stopped'}
                </span>
                <span className="h-px flex-1 bg-border" />
              </div>
            );
        }
      })}
      {showThinking && waitingFor && (
        <div className="fade-in flex items-center gap-3" role="status">
          {agent && <AgentAvatar icon={agent.icon} color={agent.color} size={32} mood="idle" still seed={agent.name} />}
          <span className="text-sm text-muted">Waiting for {waitingFor} to come online. The task starts as soon as it does.</span>
        </div>
      )}
      {showThinking && !waitingFor && (
        <div className="fade-in flex items-center gap-3" role="status">
          {agent && <AgentAvatar icon={agent.icon} color={agent.color} size={32} mood={toolRunning ? 'working' : 'thinking'} seed={agent.name} />}
          <QuietFor key={lastVisible?.id ?? 'start'} at={lastVisible?.updated_at ?? lastVisible?.created_at} thinking={!toolRunning} asking={asking} />
        </div>
      )}
    </div>
    {previewImg && (
      <OverPage>
        <div
          role="dialog"
          aria-modal="true"
          aria-label={previewImg.name}
          onClick={() => setPreviewImg(null)}
          className="over-page fade-in fixed inset-0 z-[62] flex flex-col items-center justify-center bg-black/80 p-4 backdrop-blur-xs"
        >
          <div className="relative flex max-h-[90vh] max-w-[92vw] flex-col items-center gap-3" onClick={(e) => e.stopPropagation()}>
            <div className="flex w-full items-center justify-between gap-4 text-white">
              <span className="truncate text-sm font-medium">{previewImg.name}</span>
              <div className="flex shrink-0 items-center gap-2">
                <a
                  href={`${previewImg.url}?download`}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-white/15 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-white/25"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden /> Download
                </a>
                <button
                  ref={closePreview}
                  type="button"
                  onClick={() => setPreviewImg(null)}
                  aria-label="Close preview"
                  className="rounded-lg bg-white/15 p-1.5 text-white transition-colors hover:bg-white/25"
                >
                  <X className="h-4 w-4" aria-hidden />
                </button>
              </div>
            </div>
            <img src={previewImg.url} alt={previewImg.name} className="max-h-[82vh] max-w-[92vw] rounded-xl border border-white/15 object-contain shadow-2xl" />
          </div>
        </div>
      </OverPage>
    )}
    </Talk.Provider>
    </EndedRuns.Provider>
    </EngineLabel.Provider>
    </OpenLightbox.Provider>
  );
}

const elapsed = (s: number) =>
  s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(s / 3600)}h ${String(Math.floor(s / 60) % 60).padStart(2, '0')}m`;

/**
 * "Thinking…" with how long it has been since the agent's last step. Some models think for minutes between
 * steps without showing any of it (Grok Build at its default effort), which otherwise looks frozen.
 */
function QuietFor({ at, thinking, asking }: { at?: string; thinking: boolean; /** What it waits for from other agents. */ asking?: string }) {
  // The step's server time, or when this page saw it if that's earlier: a clock here running behind the
  // server's would otherwise show nothing. After a reload the server time still counts the whole wait.
  const [since] = useState(() => Math.min(Date.now(), Date.parse(at ?? '') || Date.now()));
  const [now, setNow] = useState(since);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const secs = Math.max(0, Math.floor((now - since) / 1000));
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className="flex items-baseline gap-2">
        <Shimmer className="text-sm">{thinking ? 'Thinking…' : asking ? `Waiting for ${asking}…` : 'Working…'}</Shimmer>
        {secs >= 10 && (
          <span className="text-[12.5px] text-faint tabular-nums" aria-hidden>
            {elapsed(secs)}
          </span>
        )}
      </span>
      {thinking && secs >= 90 && <span className="fade-in text-[12.5px] text-faint">Some models think for minutes between steps. A lower Effort in the agent’s settings makes it quicker.</span>}
    </span>
  );
}

function UserBubble({
  ev,
  working,
  hasFollowing,
  onEdit,
}: {
  ev: EventRow;
  working: boolean;
  hasFollowing: boolean;
  onEdit?: (seq: number, text: string) => Promise<void>;
}) {
  const toast = useToast();
  const openLightbox = useContext(OpenLightbox);
  const text = messageText(ev.data);
  const given = ((ev.data.attachments as { artifactId: string; name: string; mime: string; size: number; pinned?: boolean }[] | undefined) ?? []).filter((a) => isUuid(a.artifactId));
  const atts = given.filter((a) => !a.pinned);
  const always = given.filter((a) => a.pinned);
  const answered = !!ev.data.answersCallId;
  const pending = ev.status === 'sending' || ev.data.pending === true;
  const edited = ev.data.edited === true;
  // Another agent's words (task.ask_agent), not the user's.
  const from = ev.data.from as { agentId?: string; name?: string; sessionId?: string } | undefined;
  const asker = useFace(from?.name ?? '', from?.agentId);
  const canEdit = !!onEdit && !answered && !pending && !from;

  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(text);
  const [saving, setSaving] = useState(false);
  const editorRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!editing) return;
    const el = editorRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [editing]);

  const startEdit = () => {
    if (working || !canEdit) return;
    setDraft(text);
    setEditing(true);
  };

  const submitEdit = async () => {
    if (!onEdit || saving) return;
    const trimmed = draft.trim();
    if (!trimmed && !atts.length) return;
    if (trimmed === text.trim()) {
      setEditing(false);
      return;
    }
    setSaving(true);
    try {
      await onEdit(ev.seq, trimmed);
      setEditing(false);
    } catch (e) {
      toast((e as Error).message || 'Could not edit message.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const timeLabel = formatMessageTime(ev.created_at);
  const fullTime = formatFullTime(ev.created_at);

  return (
    <div className="group/user flex scroll-mt-24 justify-end" data-seq={ev.seq}>
      <div className={cx('flex flex-col items-end', editing ? 'w-full max-w-[92%] sm:max-w-[82%]' : 'max-w-[85%] sm:max-w-[75%]')}>
        {answered && <p className="mb-1 text-right text-[11.5px] text-faint">Your answer</p>}
        {from && (
          <p className="mb-1.5 flex max-w-full items-center gap-1.5 text-[12.5px] text-muted">
            <AgentAvatar icon={asker?.icon} color={asker?.color} size={22} still seed={asker?.id ?? from.name} />
            {isSafeSegment(from.sessionId) ? (
              <ChatLink id={from.sessionId} className="truncate font-medium text-text hover:underline">
                {from.name || 'Another agent'}
              </ChatLink>
            ) : (
              <span className="truncate font-medium text-text">{from.name || 'Another agent'}</span>
            )}
            asks
          </p>
        )}
        {editing ? (
          <div className="w-full rounded-2xl border border-border-strong bg-surface p-3 shadow-card">
            <textarea
              ref={editorRef}
              value={draft}
              disabled={saving}
              rows={2}
              aria-label="Edit message"
              onChange={(e) => {
                setDraft(e.target.value);
                e.currentTarget.style.height = 'auto';
                e.currentTarget.style.height = `${Math.min(e.currentTarget.scrollHeight, 240)}px`;
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && !saving) {
                  e.preventDefault();
                  setEditing(false);
                } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void submitEdit();
                }
              }}
              className="w-full resize-none bg-transparent text-[15px] leading-relaxed text-text placeholder:text-faint focus:outline-none"
            />
            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2.5">
              <span className="text-[12px] text-faint">
                {hasFollowing ? 'Removes everything after this message and runs it again.' : 'Updates and re-runs this message.'}
              </span>
              <div className="ml-auto flex items-center gap-1.5">
                <Button size="sm" variant="ghost" disabled={saving} onClick={() => setEditing(false)}>
                  Cancel
                </Button>
                <Button
                  size="sm"
                  loading={saving}
                  disabled={(!draft.trim() && !atts.length) || draft.trim() === text.trim()}
                  onClick={() => void submitEdit()}
                >
                  Save &amp; send
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <>
            {text && <div className={cx('rounded-[20px] rounded-br-md bg-bubble px-4 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap text-text transition-opacity', pending && 'opacity-75')}><MarkedMentions text={text} mentions={ev.data.mentions} /></div>}
            {atts.length > 0 && (
              <div className="mt-1.5 flex flex-wrap justify-end gap-1.5">
                {atts.map((a) =>
                  a.mime.startsWith('image/') ? (
                    <button
                      key={a.artifactId}
                      type="button"
                      onClick={() => openLightbox?.({ url: `/api/files/${a.artifactId}`, name: a.name })}
                      className="group/img relative overflow-hidden rounded-xl border border-border transition-opacity hover:opacity-90"
                      aria-label={`Preview ${a.name}`}
                    >
                      <img src={`/api/files/${a.artifactId}`} alt={a.name} className="h-20 w-20 object-cover" />
                    </button>
                  ) : (
                    <a key={a.artifactId} href={`/api/files/${a.artifactId}?download`} className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1 text-[12.5px]">
                      <FileText className="h-3.5 w-3.5" /> {a.name} <span className="text-faint">{formatBytes(a.size)}</span>
                    </a>
                  ),
                )}
              </div>
            )}
            {always.length > 0 && (
              <p className="mt-1.5 flex max-w-full flex-wrap items-center justify-end gap-x-1.5 text-right text-[12px] text-faint">
                <Pin className="h-3 w-3 shrink-0" aria-hidden />
                <span>Also has</span>
                {always.map((a, i) => (
                  <a key={a.artifactId} href={`/api/files/${a.artifactId}?download`} className="max-w-[200px] truncate underline decoration-border-strong underline-offset-2 hover:text-text">
                    {a.name}
                    {i < always.length - 1 ? ',' : ''}
                  </a>
                ))}
              </p>
            )}
            <div className="mt-1 flex items-center justify-end gap-0.5 text-[11.5px] text-faint">
              {pending ? (
                <span className="px-1 text-[11.5px] text-faint">Sending…</span>
              ) : (
                <>
                  <div className="flex items-center gap-0.5 transition-opacity [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/user:opacity-100 [@media(hover:hover)]:group-focus-within/user:opacity-100">
                    {text && (
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await navigator.clipboard.writeText(text);
                            setCopied(true);
                            setTimeout(() => setCopied(false), 1600);
                          } catch {
                            /* clipboard unavailable */
                          }
                        }}
                        className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-faint transition-colors hover:bg-bg-subtle hover:text-text"
                        title={copied ? 'Copied' : 'Copy message'}
                        aria-label={copied ? 'Copied' : 'Copy message'}
                      >
                        {copied ? <Check className="h-3.5 w-3.5 text-success" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
                        <span className="sr-only sm:not-sr-only">{copied ? 'Copied' : 'Copy'}</span>
                      </button>
                    )}
                    {canEdit && (
                      <button
                        type="button"
                        disabled={working}
                        onClick={startEdit}
                        className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-faint transition-colors hover:bg-bg-subtle hover:text-text disabled:cursor-not-allowed disabled:opacity-40"
                        title={working ? 'Stop the task before editing' : 'Edit message'}
                        aria-label="Edit message"
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden />
                        <span className="sr-only sm:not-sr-only">Edit</span>
                      </button>
                    )}
                  </div>
                  {edited && <span className="pl-1 text-[11.5px] text-faint">Edited{timeLabel ? ' ·' : ''}</span>}
                  {timeLabel && (
                    <time dateTime={ev.created_at} title={fullTime} className="px-1 text-[11.5px] text-faint tabular-nums">
                      {timeLabel}
                    </time>
                  )}
                </>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function AssistantTurn({ ev, tools, agent, approvals, midway, thinkingEv, onRegenerate }: { ev: EventRow; tools: EventRow[]; /** More of the same answer follows. */ midway?: boolean; agent?: { name: string; icon: string; color: string }; approvals: Approval[]; thinkingEv?: EventRow; onRegenerate?: () => Promise<void> }) {
  const toast = useToast();
  const [regenerating, setRegenerating] = useState(false);
  const text = String(ev.data.text ?? '');
  const streaming = ev.status === 'streaming';
  const failed = ev.status === 'failed';
  const src = thinkingEv?.status === 'streaming' ? thinkingEv : ev;
  const thinking = typeof src.data.thinking === 'string' ? (src.data.thinking as string) : '';
  const showReasoning = (streaming || thinkingEv?.status === 'streaming') && !!thinking.trim();
  // A page the agent showed (task.show_page) is a card of its own, after the steps, instead of a step.
  const pages = tools.flatMap((t) => {
    const d = t.data as unknown as ToolData;
    const page = d.name === 'task.show_page' && t.status === 'done' ? d.result?.meta?.page : undefined;
    return isUuid(page) ? [{ ev: t, id: page, title: String(d.args.title ?? '') || 'Page' }] : [];
  });
  const visible = tools.filter((t) => (t.data as unknown as ToolData).name !== 'task.update_plan' && !pages.some((p) => p.ev.id === t.id));
  // Hide completely empty streaming placeholders so they don't render a blank second avatar above "Thinking…".
  if (!text && !visible.length && !pages.length && !failed && !showReasoning) return null;
  const inside = midway || visible.length > 0;
  const md = streaming ? streamingMarkdown(text) : { content: text, inlineCaret: false };
  return (
    <div className="flex scroll-mt-24 gap-3" data-seq={ev.seq}>
      <div className="-mt-1 w-8 shrink-0">{agent && <AgentAvatar icon={agent.icon} color={agent.color} size={32} mood={streaming || showReasoning ? 'thinking' : 'idle'} still={!streaming && !showReasoning} seed={agent.name} />}</div>
      <div className="min-w-0 flex-1 space-y-2.5">
        {showReasoning && (
          <div className="space-y-1">
            {!text && <Shimmer className="text-sm">Thinking…</Shimmer>}
            <p className="line-clamp-2 text-[13px] text-faint italic">{thinking.slice(-220)}</p>
          </div>
        )}
        {text && (
          <div className={cx('group/answer relative', failed && 'opacity-60')} data-answer={streaming || failed ? undefined : ''}>
            <Markdown>{md.content}</Markdown>
            {streaming && !md.inlineCaret && <span className="animate-wren-pulse mt-1 inline-block text-sm text-faint" aria-hidden>▍</span>}
            {!failed && (
              // Under an answer the row keeps its place. In the middle of one it would only be a gap: with a mouse it lies over the text's top corner instead.
              <div className={cx('flex items-center gap-1.5', inside ? '[@media(hover:none)]:mt-1.5 [@media(hover:hover)]:absolute [@media(hover:hover)]:-top-1 [@media(hover:hover)]:right-0 [@media(hover:hover)]:rounded-lg [@media(hover:hover)]:bg-bg [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:transition-opacity [@media(hover:hover)]:group-focus-within/answer:opacity-100 [@media(hover:hover)]:group-hover/answer:opacity-100' : 'mt-1.5 min-h-[26px]')}>
                {!streaming && (
                  <>
                    <CopyButton text={text} />
                    {onRegenerate && (
                      <button
                        type="button"
                        disabled={regenerating}
                        onClick={async () => {
                          setRegenerating(true);
                          try {
                            await onRegenerate();
                          } catch (e) {
                            toast((e as Error).message || 'Could not regenerate reply.', 'error');
                          } finally {
                            setRegenerating(false);
                          }
                        }}
                        className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[12px] text-faint transition-[opacity,color,background-color] hover:bg-bg-subtle hover:text-text focus-visible:opacity-100 disabled:opacity-50 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/answer:opacity-100 [@media(hover:hover)]:group-focus-within/answer:opacity-100"
                        title="Regenerate reply"
                        aria-label="Regenerate reply"
                      >
                        <RotateCcw className={cx('h-3.5 w-3.5', regenerating && 'animate-spin')} aria-hidden />
                        <span>{regenerating ? 'Regenerating…' : 'Regenerate'}</span>
                      </button>
                    )}
                    {ev.created_at && !inside && (
                      <time dateTime={ev.created_at} title={formatFullTime(ev.created_at)} className="px-1 text-[11.5px] text-faint tabular-nums transition-opacity [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/answer:opacity-100 [@media(hover:hover)]:group-focus-within/answer:opacity-100">
                        {formatMessageTime(ev.created_at)}
                      </time>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        )}
        {failed && !text && <p className="text-sm text-faint">The model call failed.</p>}
        {visible.length > 0 && <Steps tools={visible} approvals={approvals} />}
        {pages.map((p) => (
          <PageCard key={p.ev.id} id={p.id} title={p.title} />
        ))}
      </div>
    </div>
  );
}

/** Copies an answer; shown on hover with a mouse, always on touch screens. */
function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 1600);
        } catch {
          /* clipboard unavailable */
        }
      }}
      className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[12px] text-faint transition-[opacity,color,background-color] hover:bg-bg-subtle hover:text-text focus-visible:opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/answer:opacity-100 [@media(hover:hover)]:group-focus-within/answer:opacity-100"
      aria-label={copied ? 'Copied' : 'Copy answer'}
    >
      {copied ? <Check className="h-3.5 w-3.5 text-success" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

function Steps({ tools, approvals }: { tools: EventRow[]; approvals: Approval[] }) {
  const [open, setOpen] = useState(false);
  const visible = tools.filter((t) => (t.data as unknown as ToolData).name !== 'task.update_plan');
  const attention = visible.filter((t) => t.status === 'awaiting_approval' || t.status === 'awaiting_input' || t.status === 'awaiting_secret');
  const collapsible = visible.length > 4 && !attention.length;
  const shown = collapsible && !open ? visible.slice(-3) : visible;
  // A step that waits for an approval is that approval's card, between the boxes of the steps before and after it.
  const blocks: (EventRow[] | Approval)[] = [];
  for (const t of shown) {
    const approval = t.status === 'awaiting_approval' ? approvals.find((a) => a.event_id === t.id) : undefined;
    const last = blocks[blocks.length - 1];
    if (approval) blocks.push(approval);
    else if (Array.isArray(last)) last.push(t);
    else blocks.push([t]);
  }
  return (
    <div className="space-y-2">
      {collapsible && !open && (
        <button type="button" onClick={() => setOpen(true)} className="text-[12.5px] text-faint transition-colors hover:text-text">
          Show {visible.length - 3} earlier steps
        </button>
      )}
      {blocks.map((b) =>
        Array.isArray(b) ? (
          <div key={b[0].id} className="overflow-hidden rounded-xl border border-border bg-surface">
            {b.map((t) => (
              <Step key={t.id} ev={t} />
            ))}
          </div>
        ) : (
          <ApprovalCard key={b.id} approval={b} showAgent={false} />
        ),
      )}
    </div>
  );
}

function Step({ ev }: { ev: EventRow }) {
  const d = ev.data as unknown as ToolData;
  const openLightbox = useContext(OpenLightbox);
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const Icon = d.name?.startsWith('mcp_') ? Plug : TOOL_ICONS[d.name] ?? Code2;
  const ended = useContext(EndedRuns);
  const raw = ev.status ?? 'pending';
  const runEnded = ev.run_id ? ended.get(ev.run_id) : undefined;
  // While the run's commands aren't confirmed stopped, nothing of it says "Stopped" yet (W-119).
  // An ask an ended run still shows as waiting gets no answer any more (nothing polls for it): not finished.
  const unanswered = raw === 'running' || raw === 'pending' || raw === 'awaiting_agent';
  const status = runEnded === 'stopping' && (unanswered || raw === 'cancelled') ? 'stopping' : unanswered && runEnded ? 'unfinished' : raw;
  const dur = d.startedAt && d.endedAt ? Math.max(0, Math.round((d.endedAt - d.startedAt) / 100) / 10) : null;
  const images = d.result?.images?.filter((i) => isUuid(i.artifactId)) ?? [];
  const artifacts = (d.result?.artifacts ?? []).filter((a) => isUuid(a.id));
  const given = open ? argsShown(d.args, Infinity) : null;

  if (status === 'awaiting_input') return <QuestionCard session={ev.session_id} question={String(d.args.question ?? '')} options={askOptions(d.args)} />;

  if (status === 'awaiting_secret') return <SecretCard ev={ev} d={d} />;

  if (d.name === 'task.ask_agent' || d.name === 'task.agent_answers') return <AskStep name={d.name} d={d} status={status} statusMark={<StepStatus status={status} />} waitMark={<StepStatus status="awaiting_agent" />} live={!runEnded} />;

  return (
    <div className="border-b border-border last:border-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={detailsId}
        className="flex w-full items-center gap-2.5 px-3.5 py-2 text-left transition-colors hover:bg-surface-2 focus-visible:bg-surface-2"
      >
        <Icon className="h-4 w-4 shrink-0 text-faint" aria-hidden />
        <span className={cx('min-w-0 flex-1 truncate text-[13.5px]', status === 'running' ? 'text-text' : 'text-muted')}><CodeText text={d.title || d.name} /></span>
        {d.allowedByRule && (
          <span className="shrink-0 rounded-md border border-border px-1.5 text-[11px] text-faint" title="You chose Always allow for this. Take it back in Settings → Permissions.">
            Always allowed
          </span>
        )}
        {dur !== null && status === 'done' && <span className="text-[11.5px] text-faint tabular-nums">{dur}s</span>}
        <StepStatus status={status} />
        <ChevronRight className={cx('h-3.5 w-3.5 text-faint transition-transform duration-200', open && 'rotate-90')} aria-hidden />
      </button>
      {status === 'awaiting_approval' && <p className="px-3.5 pb-2.5 text-[12.5px] text-warning">Waiting for approval…</p>}
      {d.name === 'task.request_secret' && status === 'done' && <SavedSecret ev={ev} name={String(d.args.name ?? '')} />}
      {(images.length > 0 || artifacts.length > 0) && (
        <div className="flex flex-wrap gap-2 px-3.5 pb-2.5">
          {images.map((im, idx) => (
            <button
              key={im.artifactId}
              type="button"
              onClick={() => openLightbox?.({ url: `/api/files/${im.artifactId}`, name: images.length > 1 ? `Screenshot ${idx + 1}` : 'Screenshot' })}
              className="overflow-hidden rounded-lg border border-border transition-opacity hover:opacity-90"
              aria-label="Preview screenshot"
            >
              <img src={`/api/files/${im.artifactId}`} alt="Screenshot" className="h-28 object-cover" loading="lazy" />
            </button>
          ))}
          {artifacts.map((a) => (
            <a key={a.id} href={`/api/files/${a.id}?download`} className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg-subtle px-2.5 py-1.5 text-[12.5px] font-medium hover:bg-surface-2">
              <Share2 className="h-3.5 w-3.5" /> {a.name}
            </a>
          ))}
        </div>
      )}
      {open && (
        <div id={detailsId} className="fade-in space-y-2 border-t border-border bg-bg-subtle/60 px-3.5 py-2.5">
          {given && <ArgsView shown={given} small className="max-h-60" />}
          {d.result && <pre className={cx('max-h-72 overflow-auto rounded-lg border border-border bg-surface p-2.5 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap', d.result.isError ? 'text-danger' : 'text-text')}>{d.result.output}</pre>}
        </div>
      )}
    </div>
  );
}

/** An agent's question: its answers to tap (task.ask_user options), and the box below for anything else. */
function QuestionCard({ session, question, options }: { session: string; question: string; options: string[] }) {
  const [tapped, setTapped] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  return (
    <div className="border-b border-border bg-info-soft/60 px-3.5 py-3 last:border-0">
      <p className="flex items-center gap-2 text-[13px] font-semibold text-info">
        <CircleHelp className="h-4 w-4" /> Question for you
      </p>
      <p className="mt-1 text-[15px]">{question}</p>
      {options.length > 0 && (
        <div className="mt-2.5 flex flex-wrap gap-2" role="group" aria-label="Answers">
          {options.map((o) => (
            <Button
              key={o}
              size="sm"
              variant={tapped === o ? 'primary' : 'secondary'}
              disabled={tapped !== null}
              loading={tapped === o}
              onClick={() => {
                setTapped(o);
                toBox(ANSWER_EVENT, session, {
                  text: o,
                  onDone: (sent) => {
                    if (!sent && mounted.current) setTapped(null);
                  },
                });
              }}
            >
              {o}
            </Button>
          ))}
        </div>
      )}
      <p className="mt-2 text-[12.5px] text-muted">{options.length ? 'Tap an answer, or reply below in your own words.' : 'Reply below to continue.'}</p>
    </div>
  );
}

/**
 * A secret the agent asked for (task.request_secret): typed here, never into the conversation. The server keeps
 * it for the task's commands (lib/task-secrets.ts); the page only sends it, and never gets it back.
 */
function SecretCard({ ev, d }: { ev: EventRow; d: ToolData }) {
  const toast = useToast();
  const name = String(d.args.name ?? '');
  const answered = (d as ToolData & { secretAnswer?: string }).secretAnswer;
  const [localAnswer, setLocalAnswer] = useState<'saved' | 'declined' | null>(null);
  const resolved = answered ?? localAnswer;
  const engineName = useContext(EngineLabel);
  // A step an engine CLI made: its commands get the value as a file, and the CLI sees what they print.
  const engine = (d as ToolData & { engine?: unknown }).engine ? engineName : null;
  const [value, setValue] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState<'save' | 'decline' | null>(null);
  const inputId = useId();
  const send = async (decline: boolean) => {
    setBusy(decline ? 'decline' : 'save');
    try {
      await api(`/api/sessions/${ev.session_id}/secrets`, { body: decline ? { eventId: ev.id, decline: true } : { eventId: ev.id, value } });
      setValue('');
      setLocalAnswer(decline ? 'declined' : 'saved');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="border-b border-border bg-info-soft/60 px-3.5 py-3 last:border-0">
      <p className="flex items-center gap-2 text-[13px] font-semibold text-info">
        <KeyRound className="h-4 w-4" aria-hidden /> A secret for this task
      </p>
      <p className="mt-1 text-[15px] break-words">{String(d.args.why ?? '')}</p>
      {resolved ? (
        <p className="mt-1.5 text-[12.5px] text-muted">{resolved === 'saved' ? 'Saved. The agent carries on.' : 'Declined. The agent carries on without it.'}</p>
      ) : (
        <form
          className="mt-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (value.trim().length >= 4) void send(false);
          }}
        >
          <label htmlFor={inputId} className="text-[12.5px] text-muted">
            {engine ? (
              <>Its commands read it from a file Wren makes for this task. Wren keeps it encrypted for 24 hours and blanks it out of what this task shows; {engine} would see it only if a command printed it.</>
            ) : (
              <>
                Its commands get it as <code className="rounded bg-surface px-1 font-mono text-[12px] text-text">${name}</code>. Wren keeps it encrypted for 24 hours, doesn’t give it to the AI model, and blanks it out of what this task shows.
              </>
            )}
          </label>
          <div className="mt-2 flex items-center gap-1.5 rounded-xl border border-border bg-surface pr-1 focus-within:border-border-strong">
            <input
              id={inputId}
              type={show ? 'text' : 'password'}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              maxLength={8192}
              placeholder={name}
              className="min-w-0 flex-1 bg-transparent px-3 py-2 font-mono text-[14px] outline-none placeholder:text-faint"
            />
            <button type="button" onClick={() => setShow((v) => !v)} className="rounded-lg p-1.5 text-faint hover:bg-bg-subtle hover:text-text" aria-label={show ? 'Hide it' : 'Show it'} aria-pressed={show}>
              {show ? <EyeOff className="h-4 w-4" aria-hidden /> : <Eye className="h-4 w-4" aria-hidden />}
            </button>
          </div>
          <div className="mt-2.5 flex flex-wrap gap-2">
            <Button size="sm" type="submit" loading={busy === 'save'} disabled={!!busy || value.trim().length < 4}>
              Save for this task
            </Button>
            <Button size="sm" variant="ghost" type="button" loading={busy === 'decline'} disabled={!!busy} onClick={() => send(true)}>
              Decline
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

/** Under a secret the user saved: it lasts a day, and can be removed now. */
function SavedSecret({ ev, name }: { ev: EventRow; name: string }) {
  const toast = useToast();
  const [gone, setGone] = useState(false);
  const [busy, setBusy] = useState(false);
  const remove = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api(`/api/sessions/${ev.session_id}/secrets?name=${encodeURIComponent(name)}`, { method: 'DELETE' });
      setGone(true);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <p className="px-3.5 pb-2.5 pl-10 text-[12.5px] text-muted">
      {gone ? (
        `Removed: this task’s commands don’t get $${name} any more.`
      ) : (
        <>
          Saved for this task’s commands for 24 hours.{' '}
          <button type="button" disabled={busy} className="font-medium text-text underline decoration-border-strong underline-offset-2 hover:decoration-text disabled:opacity-50" onClick={remove}>
            {busy ? 'Removing…' : 'Remove it now'}
          </button>
        </>
      )}
    </p>
  );
}

function StepStatus({ status }: { status: string }) {
  const sr = (label: string) => <span className="sr-only">{label}</span>;
  if (status === 'running' || status === 'pending') return <span className="flex">{sr('Running')}<Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin text-success" aria-hidden /></span>;
  if (status === 'done') return <span className="flex">{sr('Done')}<Check className="h-3.5 w-3.5 text-success" aria-hidden /></span>;
  if (status === 'awaiting_approval') return <span className="flex">{sr('Waiting for approval')}<Hand className="h-3.5 w-3.5 text-warning" aria-hidden /></span>;
  if (status === 'awaiting_agent') return <span className="flex">{sr('Waiting for the other agent')}<Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin text-faint" aria-hidden /></span>;
  if (status === 'denied') return <span className="text-[11.5px] font-medium text-warning">Denied</span>;
  if (status === 'cancelled') return <span className="text-[11.5px] text-faint">Stopped</span>;
  if (status === 'unfinished') return <span className="text-[11.5px] text-faint">Didn’t finish</span>;
  if (status === 'stopping') return <span className="text-[11.5px] text-faint">Stopping…</span>;
  return <span className="flex">{sr('Failed')}<X className="h-3.5 w-3.5 text-danger" aria-hidden /></span>;
}

/** "at 3:40 pm" today, "tomorrow at 9:00 am", else "on Tue 18 Nov at 9:00 am", in this browser's time zone. */
export function whenLabel(ms: number, now = Date.now()): string {
  const day = (t: number) => new Date(t).toDateString();
  const time = new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (day(ms) === day(now)) return `at ${time}`;
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (day(ms) === day(tomorrow.getTime())) return `tomorrow at ${time}`;
  return `on ${new Date(ms).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} at ${time}`;
}

/** Something the app says in the chat. An error or a warning sits under the answers, an error with the way on. */
export function StatusLine({ ev, onRetry, retrying }: { ev: Pick<EventRow, 'data'>; onRetry?: () => void; retrying?: boolean }) {
  const level = String(ev.data.level ?? 'info');
  const Icon = level === 'error' ? AlertTriangle : level === 'warn' ? AlertTriangle : Info;
  const code = String(ev.data.code ?? '');
  // A usage limit's line says when the limit resets; what the task does then is on the banner above the composer.
  const resetAt = code === 'usage_limit' ? Number(ev.data.resetAt) || 0 : 0;
  const chatgpt = /^subscription_sharing_|^usage_limit_reached$/.test(code === 'usage_limit' ? String(ev.data.cause ?? '') : code);
  const boxed = level === 'error' || level === 'warn';
  return (
    <div className={cx('flex items-start gap-2.5 text-[13px]', boxed ? cx('rounded-xl pl-3.5 sm:ml-11', onRetry ? 'py-1.5 pr-1.5' : 'py-2.5 pr-3.5') : 'mx-auto max-w-xl justify-center px-3 py-2 text-center text-muted', level === 'error' ? 'bg-danger-soft text-danger' : level === 'warn' && 'bg-warning-soft text-warning')}>
      <Icon className={cx('h-4 w-4 shrink-0', onRetry ? 'mt-2' : 'mt-0.5')} aria-hidden />
      <span className={cx('min-w-0 break-words', boxed && 'flex-1', onRetry && 'py-1.5')}>
        {String(ev.data.text ?? '')}
        {resetAt > 0 && `${/[.!?)]$/.test(String(ev.data.text ?? '').trim()) ? '' : '.'} It resets ${whenLabel(resetAt)}.`}
        {code === 'handed_off' && isSafeSegment(ev.data.sessionId) && (
          <>
            {' '}
            <Link href={`/app/s/${ev.data.sessionId}`} className="font-medium underline">
              Open it
            </Link>
          </>
        )}
        {chatgpt && (
          <>
            {' '}
            <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer" className="font-medium underline">
              Manage usage
            </a>
          </>
        )}
      </span>
      {onRetry && (
        <Button size="sm" variant="secondary" onClick={onRetry} loading={retrying} className="shrink-0">
          {!retrying && <RotateCcw className="h-3.5 w-3.5" aria-hidden />} Retry
        </Button>
      )}
    </div>
  );
}

export function PlanCard({ items }: { items: PlanItem[] }) {
  const done = items.filter((i) => i.status === 'done').length;
  return (
    <div className="rounded-2xl border border-border bg-surface p-4 shadow-card">
      <div className="mb-2.5 flex items-center justify-between">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <ListChecks className="h-4 w-4 text-faint" /> Plan
        </h3>
        <span className="text-[12px] text-faint tabular-nums">
          {done}/{items.length}
        </span>
      </div>
      <ol className="space-y-1.5">
        {items.map((it, i) => (
          <li key={i} className="flex items-start gap-2.5 text-[13.5px]">
            <span className={cx('mt-0.5 flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-full border', it.status === 'done' ? 'border-success bg-success text-bg' : it.status === 'in_progress' ? 'border-success' : 'border-border-strong')}>
              {it.status === 'done' ? <Check className="h-3 w-3" strokeWidth={3} /> : it.status === 'in_progress' ? <span className="h-2 w-2 animate-wren-pulse rounded-full bg-success" /> : null}
            </span>
            <span className={cx(it.status === 'done' ? 'text-faint line-through' : it.status === 'in_progress' ? 'font-medium' : 'text-muted')}>{it.text}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

