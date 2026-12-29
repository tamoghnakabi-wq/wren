import { cleanLesson, goalProgress, goalUpdate, type GoalUpdate } from './goals';
import { assessCall, isReadOnlyCommand, needsApproval, type BrowserTarget, type ProgramTrust, type RiskContext } from './policy';
import { ALWAYS_ASK } from './rules';
import { askAgentTools, describeCall, type AskableAgent } from './tools';
import { agentAnswerText } from './ask-text';
import { askedInBackgroundText, collectedAsk, gatherAnswers, openAsks, withMentioned } from './asks';
import { clipMiddle, promptHistory } from './transcript';
import type {
  Autonomy,
  Effort,
  HostedTool,
  MessageData,
  ModelClient,
  ModelError,
  ModelTurn,
  ModelUsage,
  PlanItem,
  Risk,
  Runtime,
  SessionEvent,
  StatusData,
  ToolCallData,
  ToolResult,
  ToolSpec,
  UsageLimit,
} from './types';
import { isPlanLimit } from './types';
import { checkPage, utf8Bytes } from './pages';
import { withAttachedText, type LoadAttachment } from './attachments';
import { secretNameProblem, type TaskSecret } from './secrets';

// The agent loop. It is written as a resumable state machine over the session's
// event log so it can run in short "ticks" (Vercel Functions) or continuously
// (desktop): every decision is persisted before it is acted on, and a tick can
// stop at any boundary and be picked up later by another process.

export const MAX_TOOL_OUTPUT = 30_000;

export interface ApprovalRequest {
  eventId: string;
  tool: string;
  title: string;
  risk: Risk;
  reason?: string;
  args: Record<string, unknown>;
}

export type ApprovalState = 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';

/** task.ask_agent: `key` names this ask (the same key finds the same task again after a crash). */
export interface AskAgentRequest {
  key: string;
  agent: string;
  question: string;
  /** Carry on this task's latest conversation with that agent instead of starting one. */
  followUp?: boolean;
}

export type AskAgentStart = { sessionId: string; agent: string } | { error: string };

/**
 * task.schedule, after the user approved it: a task for this agent that starts once at `when` (ISO 8601 with
 * its offset). The same request again from the same task finds the one already set, so a call run again
 * after a crash doesn't set two.
 */
export interface ScheduleRequest {
  when: string;
  task: string;
  title?: string;
}

export type ScheduleResult = { id: string; at: string; name: string } | { error: string };

export type AgentAnswer =
  | { state: 'pending'; agent: string }
  | { state: 'answered'; agent: string; answer: string }
  | { state: 'failed'; agent: string; error: string };

/** The longest reason a user can give when denying (the approvals API takes 500 characters). */
export const DENY_NOTE_MAX = 500;

/** What an agent is told when the user denied its action, with the user's reason when they gave one. */
export function deniedText(note?: string | null): string {
  const why = (note ?? '').trim().slice(0, DENY_NOTE_MAX);
  if (!why) return 'The user denied this action. Do not retry it; continue another way or ask the user.';
  return `The user denied this action and said:\n\n${why}\n\nDo not retry it as it was; take what they said into account.`;
}

export interface RunStore {
  events(): Promise<SessionEvent[]>;
  append<T>(type: SessionEvent['type'], data: T, status?: string): Promise<SessionEvent<T>>;
  update(id: string, patch: { data?: unknown; status?: string }): Promise<void>;
  control(): Promise<{ cancel: boolean; pause: boolean }>;
  createApproval(req: ApprovalRequest): Promise<string>;
  approvalState(id: string): Promise<ApprovalState>;
  /** What the user said when denying (Deny with a reason), if anything. */
  approvalNote?(id: string): Promise<string | undefined>;
  recordUsage(usage: ModelUsage, model: string): Promise<void>;
  notify(title: string, body: string, kind: string): Promise<void>;
  /** Start (or, for a key already used, find) the task that asks another of the user's agents. */
  askAgent?(req: AskAgentRequest): Promise<AskAgentStart>;
  /** Whether that agent has answered yet. */
  agentAnswer?(key: string): Promise<AgentAnswer>;
  /** Save a page the agent made (task.show_page), checked for size already, as one of the task's files. */
  savePage?(page: { title: string; html: string }): Promise<{ id: string; name: string }>;
  /** Set a task that starts once, later (task.schedule; asked about first, every time). */
  schedule?(req: ScheduleRequest): Promise<ScheduleResult>;
  /** Write a lesson in the agent's playbook (memory.add_lesson): added, already there, or the playbook is full. */
  addLesson?(lesson: string): Promise<'added' | 'duplicate' | 'full'>;
  /** Update the goal this task is for (task.update_goal): why not, when the task isn't for a goal. */
  updateGoal?(u: GoalUpdate): Promise<{ ok: true } | { error: string }>;
  memory: {
    add(fact: string): Promise<string>;
    remove(id: string): Promise<boolean>;
  };
}

export interface ToolContext {
  runtime: Runtime;
  deadline: number;
  signal?: AbortSignal;
  callId: string;
  /** Persist progress for long-running tools (e.g. a background job handle). */
  checkpoint(background: ToolCallData['background']): Promise<void>;
  /** Whether the user pressed Stop (tools that wait should check it now and then). */
  isCancelled?: () => Promise<boolean>;
  /** For browser actions: the element that was assessed; the browser refuses if it changed. */
  expect?: ToolCallData['target'];
  /** Environment variables for a command (the task's secrets, by name); hosts add them to shell commands. */
  env?: Record<string, string>;
}

export interface ToolHost {
  readonly runtime: Runtime;
  /** Extra information the policy needs (element behind a browser ref, whether a file exists). */
  riskContext?(name: string, args: Record<string, unknown>): Promise<RiskContext>;
  execute(name: string, args: Record<string, unknown>, ctx: ToolContext, resume?: ToolCallData['background']): Promise<ToolResult | { yield: true }>;
}

export interface LoopOptions {
  model: ModelClient;
  modelName: string;
  source: string;
  effort?: Effort;
  instructions: string;
  tools: ToolSpec[];
  /**
   * The user's other agents this one may ask (their tools are in `tools`). Leave out for a run that may ask
   * none: then an agent named in a message that comes meanwhile doesn't become one it can ask either.
   */
  askable?: AskableAgent[];
  hosted: HostedTool[];
  runId: string;
  autonomy: Autonomy;
  store: RunStore;
  host: ToolHost;
  /** Absolute ms timestamp after which no new work should start. */
  deadline: number;
  /** Don't start a model call later than this (calls can take minutes). */
  modelDeadline?: number;
  step: number;
  maxSteps: number;
  /** Consecutive model-provider failures already retried in earlier ticks without any step completing. */
  modelRetries?: number;
  signal?: AbortSignal;
  /** Reads attached files so text files reach the model (the run's own account's files only). */
  loadAttachment?: LoadAttachment;
  /** The secrets the user saved for this task (task.request_secret): its shell commands get them as environment variables. */
  secrets?: TaskSecret[];
  log?: (msg: string, extra?: unknown) => void;
  sleep?: (ms: number) => Promise<void>;
}

/** Consecutive retried model failures (across ticks, with no step completed) before the run fails. */
export const MAX_MODEL_RETRIES = 6;

export type LoopOutcome =
  /** `seenSeq`: the newest event the final answer was based on; a user message after it still needs a reply. */
  | { kind: 'completed'; result: string; steps: number; seenSeq?: number }
  | { kind: 'waiting_approval'; approvalId: string; steps: number }
  | { kind: 'waiting_input'; question: string; steps: number }
  /** Waiting for another agent's answer (task.ask_agent); the run is queued again when it comes. */
  | { kind: 'waiting_agent'; steps: number }
  /** `retries`: set when yielding to retry a failing model provider (the new consecutive count). */
  | { kind: 'yield'; steps: number; wakeInMs?: number; retries?: number }
  /** `midTurn`: a CLI engine had started on the turn, so its own session holds the request (this computer only). */
  | { kind: 'cancelled'; steps: number; midTurn?: boolean }
  /** `limit`: paused by a plan's usage limit rather than by the user (Wren may resume it at the reset). */
  | { kind: 'paused'; steps: number; limit?: UsageLimit }
  | { kind: 'failed'; error: string; code?: string; steps: number };

const OPEN_STATUSES = new Set(['pending', 'awaiting_approval', 'awaiting_input', 'awaiting_secret', 'awaiting_agent', 'running']);

/** Model backoff should end as soon as a worker stops, even between requests. */
export function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** `o`, with the tools for asking agents the user named in a message that came after the run started. */
function withNamedAgents(o: LoopOptions, events: SessionEvent[]): LoopOptions {
  if (!o.askable) return o;
  const askable = withMentioned(o.askable, events);
  if (askable === o.askable) return o;
  const asking = askAgentTools(askable);
  const isAsking = (t: ToolSpec) => asking.some((x) => x.namespace === t.namespace && x.name === t.name);
  return { ...o, askable, tools: [...o.tools.filter((t) => !isAsking(t)), ...asking] };
}

export async function runLoop(base: LoopOptions): Promise<LoopOutcome> {
  let o = base;
  let steps = o.step;
  const sleep = o.sleep ?? ((ms: number) => waitForRetry(ms, o.signal));
  const log = o.log ?? (() => {});

  for (let guard = 0; guard < 500; guard++) {
    const ctl = await o.store.control();
    if (ctl.cancel) {
      await closeOpenCalls(o, 'cancelled');
      return { kind: 'cancelled', steps };
    }
    if (ctl.pause) return { kind: 'paused', steps };
    if (Date.now() >= o.deadline) return { kind: 'yield', steps };

    const events = await o.store.events();
    const seenSeq = events.reduce((m, e) => Math.max(m, e.seq ?? 0), 0);
    o = withNamedAgents(o, events);
    if (await saveMissingCalls(o, events)) continue;
    const open = events.filter((e) => e.type === 'tool' && e.runId === o.runId && OPEN_STATUSES.has(String(e.status)));

    // ---------------------------------------------------------- pending tool calls
    if (open.length) {
      // Asks still waiting for another agent's answer. The calls after one still run (several agents can be
      // asked at once); the run then waits for the answers.
      let waitingAgent = false;
      for (const [i, ev] of open.entries()) {
        const d = ev.data as ToolCallData;
        if (Date.now() >= o.deadline) return { kind: 'yield', steps };
        // Stop between actions too, not only between model turns.
        if (o.signal?.aborted) {
          await closeOpenCalls(o, 'cancelled');
          return { kind: 'cancelled', steps };
        }
        if (i > 0) {
          const c = await o.store.control();
          if (c.cancel) {
            await closeOpenCalls(o, 'cancelled');
            return { kind: 'cancelled', steps };
          }
          if (c.pause) return { kind: 'paused', steps };
        }

        // Found already running with no resumable handle: the worker died mid-action. Re-running
        // anything that isn't a pure read could repeat a side effect (whatever its approval risk,
        // e.g. a low-risk append in the cloud), so report it and let the agent check.
        if (ev.status === 'running' && !d.background && !REPEATABLE_BUILTINS.has(d.name) && !replaySafe(d, d.name === 'computer.shell' ? (await o.host.riskContext?.(d.name, d.args).catch(() => undefined))?.trustedProgram : undefined)) {
          await finish(o, ev, d, {
            output: 'Wren was interrupted while this action was running, so it may or may not have completed. Check the current state before trying it again.',
            isError: true,
          });
          continue;
        }

        if (ev.status === 'awaiting_agent' && d.name === 'task.agent_answers') {
          if ((await giveAnswers(o, ev, d, events)) === 'agent') waitingAgent = true;
          continue;
        }

        if (ev.status === 'awaiting_agent') {
          const a: AgentAnswer = o.store.agentAnswer ? await o.store.agentAnswer(ev.id) : { state: 'failed', agent: d.ask?.agent ?? '', error: 'Asking other agents isn’t available here.' };
          if (a.state === 'pending') {
            waitingAgent = true;
            continue;
          }
          await finish(o, ev, d, a.state === 'answered' ? { output: agentAnswerText(a.agent, a.answer) } : { output: a.error, isError: true });
          continue;
        }

        if (ev.status === 'awaiting_input') {
          const minSeq = d.askedAtSeq ?? ev.seq ?? 0;
          const answer = events.find(
            (e) =>
              e.type === 'message' &&
              (e.seq ?? 0) > minSeq &&
              (e.data as MessageData).role === 'user' &&
              !(e.data as MessageData & { answersCallId?: string }).answersCallId,
          );
          if (!answer) return { kind: 'waiting_input', question: String(d.args.question ?? ''), steps };
          const text = (answer.data as MessageData).text;
          await o.store.update(answer.id, { data: { ...(answer.data as MessageData), answersCallId: d.callId } });
          await finish(o, ev, d, { output: `The user answered: ${text}` });
          continue;
        }

        if (ev.status === 'awaiting_secret') {
          // The card's answer is written on this step by the server (`secretAnswer`); a message instead of it
          // means the user went on without it.
          const name = String(d.args.name ?? '');
          const answer = (d as ToolCallData & { secretAnswer?: string }).secretAnswer;
          const minSeq = d.askedAtSeq ?? ev.seq ?? 0;
          const replied = events.some(
            (e) =>
              e.type === 'message' &&
              (e.seq ?? 0) > minSeq &&
              (e.data as MessageData).role === 'user' &&
              !(e.data as MessageData & { answersCallId?: string }).answersCallId,
          );
          if (answer === 'saved') await finish(o, ev, d, { output: secretSavedText(name) });
          else if (answer === 'declined') await finish(o, ev, d, { output: `The user declined to give ${name}. Carry on without it, or ask them what they'd like instead.`, isError: true });
          else if (replied) await finish(o, ev, d, { output: `The user wrote a message instead of giving ${name}; read it.`, isError: true });
          else return { kind: 'waiting_input', question: `Needs a secret: ${name}`, steps };
          continue;
        }

        if (ev.status === 'awaiting_approval') {
          const state = d.approvalId ? await o.store.approvalState(d.approvalId) : 'denied';
          if (state === 'pending') return { kind: 'waiting_approval', approvalId: d.approvalId!, steps };
          if (state !== 'approved') {
            const note = state === 'denied' && d.approvalId ? await o.store.approvalNote?.(d.approvalId).catch(() => undefined) : undefined;
            await o.store.update(ev.id, {
              status: 'denied',
              data: { ...d, endedAt: Date.now(), result: { output: state === 'expired' ? 'The approval request expired without an answer; the action was not taken.' : deniedText(note), isError: true } },
            });
            continue;
          }
          // Approved: make sure it still acts on the very element (and page) the user saw.
          if (BROWSER_TARGETED.has(d.name)) {
            const now = (await o.host.riskContext?.(d.name, d.args).catch(() => undefined))?.browserTarget;
            if (!d.target?.elementId || !sameTarget(d.target, now)) {
              await finish(o, ev, d, { output: 'The page changed after this was approved, so the action was not taken. Take a new snapshot and try again.', isError: true });
              continue;
            }
          }
        }

        if (ev.status === 'pending') {
          const ctx = (await o.host.riskContext?.(d.name, d.args).catch(() => undefined)) ?? {};
          if (BROWSER_TARGETED.has(d.name) && ctx.browserTarget) {
            const t = ctx.browserTarget;
            d.target = { label: t.label, role: t.role, inputType: t.inputType, autocomplete: t.autocomplete, elementId: t.elementId, url: t.url, href: t.href, form: t.form };
          }
          const a = assessCall(d.name, d.args, o.host.runtime, ctx);
          if (a.blocked) {
            await o.store.update(ev.id, { status: 'error', data: { ...d, risk: a.risk, endedAt: Date.now(), result: { output: a.blocked, isError: true } } });
            continue;
          }
          if (needsApproval(a.risk, o.autonomy) && !isBuiltin(d.name) && BROWSER_TARGETED.has(d.name) && !d.target?.elementId) {
            // An approval has to name the exact element it allows; without one there is nothing to bind it to.
            await finish(o, ev, d, { output: "Couldn't identify that element on the current page, so the action can't be offered for approval. Take a new snapshot and use a current ref.", isError: true });
            continue;
          }
          if ((needsApproval(a.risk, o.autonomy) && !isBuiltin(d.name)) || ALWAYS_ASK.has(d.name)) {
            const approvalId = await o.store.createApproval({ eventId: ev.id, tool: d.name, title: d.title, risk: a.risk, reason: a.reason, args: d.args });
            // Approved already: the user chose "Always allow" for this very action (the server applies its rules
            // as it records the approval). Carry on immediately (in order) instead of skipping to later calls.
            const now = await o.store.approvalState(approvalId);
            const nextData: ToolCallData = { ...d, risk: a.risk, approvalId, ...(now === 'approved' ? { allowedByRule: true } : {}) };
            await o.store.update(ev.id, { status: 'awaiting_approval', data: nextData });
            if (now === 'approved') {
              Object.assign(d, nextData);
              if (BROWSER_TARGETED.has(d.name)) {
                const curTarget = (await o.host.riskContext?.(d.name, d.args).catch(() => undefined))?.browserTarget;
                if (!d.target?.elementId || !sameTarget(d.target, curTarget)) {
                  await finish(o, ev, d, { output: 'The page changed after this was approved, so the action was not taken. Take a new snapshot and try again.', isError: true });
                  continue;
                }
              }
            } else {
              return { kind: 'waiting_approval', approvalId, steps };
            }
          }
          if (a.risk !== d.risk) d.risk = a.risk;
        }

        const r = await execute(o, ev, d, log, seenSeq);
        if (r === 'cancelled') {
          await closeOpenCalls(o, 'cancelled');
          return { kind: 'cancelled', steps };
        }
        if (r === 'yield') return { kind: 'yield', steps };
        if (r === 'input') return { kind: 'waiting_input', question: String(d.args.question ?? ''), steps };
        if (r === 'secret') return { kind: 'waiting_input', question: `Needs a secret: ${String(d.args.name ?? '')}`, steps };
        if (r === 'agent') waitingAgent = true;
      }
      if (waitingAgent) return { kind: 'waiting_agent', steps };
      continue; // re-read state; all calls of the turn should now be closed
    }

    // ---------------------------------------------------------- model turn
    const history = promptHistory(events);
    const last = [...history].reverse().find((e) => e.type === 'message' && e.status !== 'failed');
    const lastIsFinalAnswer =
      last && (last.data as MessageData).role === 'assistant' && last.runId === o.runId && !events.some((e) => e.type === 'tool' && (e.data as ToolCallData).turnId === last.id);
    if (lastIsFinalAnswer && (last!.data as MessageData).raw?.items !== undefined && !(last!.data as { paused?: boolean }).paused) {
      return { kind: 'completed', result: (last!.data as MessageData).text, steps, seenSeq };
    }
    if (steps >= o.maxSteps) {
      await o.store.append<StatusData>('status', { text: `Stopped after ${o.maxSteps} steps. Send a message to let the agent continue.`, level: 'warn', code: 'max_steps' }, 'done');
      return { kind: 'completed', result: 'Stopped at the step limit.', steps, seenSeq };
    }
    if (Date.now() >= (o.modelDeadline ?? o.deadline)) return { kind: 'yield', steps };

    // Attached text files go to the model with their messages: read for this call, never saved.
    let given = history;
    if (o.loadAttachment) {
      try {
        given = await withAttachedText(history, o.loadAttachment, o.signal);
      } catch (e) {
        if (o.signal?.aborted) return { kind: 'cancelled', steps };
        throw e;
      }
    }
    const turn = await modelTurn(o, given, seenSeq, sleep, log);
    if ('interrupted' in turn) return { kind: turn.interrupted, steps };
    if ('error' in turn) {
      if (o.signal?.aborted || turn.code === 'aborted') return { kind: 'cancelled', steps };
      if (turn.retryLater) {
        // Retry later with growing gaps, but not forever: the count survives across ticks and
        // only resets once a step completes.
        const retries = (steps > o.step ? 0 : o.modelRetries ?? 0) + 1;
        if (retries >= MAX_MODEL_RETRIES) {
          return { kind: 'failed', error: `The model provider kept failing (${turn.error}). Try again later or choose another model.`, code: turn.code ?? 'model_unavailable', steps };
        }
        const wakeInMs = Math.min(turn.retryLater * 2 ** (retries - 1), 10 * 60_000);
        await o.store.append<StatusData>('status', { text: `The model provider had a problem (${turn.error.slice(0, 200)}). Trying again in ${Math.round(wakeInMs / 60_000)} min.`, level: 'warn', code: 'model_retry' }, 'done');
        return { kind: 'yield', steps, wakeInMs, retries };
      }
      if (isPlanLimit(turn.code)) return { kind: 'paused', steps, limit: { error: turn.error, code: turn.code, ...(turn.resetAt ? { resetAt: turn.resetAt } : {}), midTurn: steps > o.step } };
      return { kind: 'failed', error: turn.error, code: turn.code, steps };
    }
    steps++;
    if (turn.stop === 'refusal') {
      await o.store.append<StatusData>('status', { text: 'The model declined to continue this task.', level: 'warn', code: 'refusal' }, 'done');
      return { kind: 'completed', result: turn.text || 'The model declined to continue.', steps, seenSeq };
    }
    if (!turn.calls && turn.stop !== 'other') {
      return { kind: 'completed', result: turn.text, steps, seenSeq };
    }
  }
  return { kind: 'yield', steps };
}

/** Re-create tool events for calls a crash left unsaved after their model turn was stored. */
async function saveMissingCalls(o: LoopOptions, events: SessionEvent[]): Promise<boolean> {
  const turn = [...events].reverse().find((e) => e.type === 'message' && e.runId === o.runId && e.status === 'done' && (e.data as MessageData).role === 'assistant');
  const calls = (turn?.data as MessageData | undefined)?.calls;
  if (!turn || !calls?.length) return false;
  const saved = new Set(events.filter((e) => e.type === 'tool' && (e.data as ToolCallData).turnId === turn.id).map((e) => (e.data as ToolCallData).callId));
  const missing = calls.filter((c) => !saved.has(c.callId));
  for (const c of missing) await appendCall(o, turn.id, c);
  return missing.length > 0;
}

async function appendCall(o: LoopOptions, turnId: string, c: NonNullable<MessageData['calls']>[number]) {
  const qualifiedName = `${c.namespace}.${c.name}`;
  const known = o.tools.some((t) => t.namespace === c.namespace && t.name === c.name);
  const data: ToolCallData = { callId: c.callId, name: qualifiedName, args: c.args, title: describeCall(qualifiedName, c.args), risk: 'low', turnId };
  if (c.argsError || !known) {
    await o.store.append<ToolCallData>('tool', { ...data, endedAt: Date.now(), result: { output: c.argsError ?? `Unknown tool "${qualifiedName}".`, isError: true } }, 'error');
  } else {
    await o.store.append<ToolCallData>('tool', data, 'pending');
  }
}

const BROWSER_TARGETED = new Set(['browser.click', 'browser.type', 'browser.press']);

/** Same element, same page: identity, location and what the user was shown must all match. */
function sameTarget(a: ToolCallData['target'], b: BrowserTarget | undefined) {
  if (!a || !b) return false;
  return (['label', 'role', 'inputType', 'elementId', 'url', 'href', 'form'] as const).every((k) => (a[k] ?? '') === (b[k] ?? ''));
}

/** Calls that only read, so repeating one after a crash can't change anything. `trust` is the host's view of bare program names, checked now. */
function replaySafe(d: ToolCallData, trust?: ProgramTrust): boolean {
  switch (d.name) {
    case 'computer.read_file':
    case 'computer.list_files':
    case 'computer.shell_status':
    case 'web.fetch':
    case 'browser.snapshot':
    case 'browser.screenshot':
      return true;
    case 'github.request':
      return String(d.args.method ?? 'GET').toUpperCase() === 'GET';
    case 'computer.shell':
      // Only commands that are read-only with fully known arguments (no $-expansions) can repeat.
      return isReadOnlyCommand(String(d.args.command ?? ''), trust);
    default:
      return false;
  }
}

function isBuiltin(name: string) {
  return name.startsWith('task.') || name.startsWith('memory.');
}

/**
 * Built-ins that may simply run again after a crash: showing the plan, asking (it waits for the answer
 * before notifying), asking another agent (the same call finds the question it already asked), looking for its answer, forgetting a memory. A notification or a saved memory would be repeated, so those are
 * reported as interrupted like any other action (W-195).
 */
const REPEATABLE_BUILTINS = new Set(['task.update_plan', 'task.ask_user', 'task.request_secret', 'task.ask_agent', 'task.agent_answers', 'task.schedule', 'task.update_goal', 'memory.forget']);

/** What an agent is told once the user saved the secret it asked for. */
export function secretSavedText(name: string): string {
  return `The user saved ${name}. Your shell commands get it as the environment variable $${name} (you don't see the value, and Wren blanks it out of what commands print). Use it as "$${name}"; don't print it.`;
}

// ALWAYS_ASK (asked about every time, never covered by an "Always allow" rule) is in rules.ts.

async function finish(o: LoopOptions, ev: SessionEvent, d: ToolCallData, result: ToolResult) {
  const capped: ToolResult = { ...result, output: clipMiddle(result.output ?? '', MAX_TOOL_OUTPUT) };
  await o.store.update(ev.id, { status: result.isError ? 'error' : 'done', data: { ...d, endedAt: Date.now(), result: capped, background: undefined } });
}

/**
 * task.agent_answers: the answers to what this run asked in the background. Waits (as `awaiting_agent`, with the
 * questions it waits for on the step, which the server reads to wake the run) until all are in, unless told not to.
 */
async function giveAnswers(o: LoopOptions, ev: SessionEvent, d: ToolCallData, events: SessionEvent[]): Promise<'done' | 'agent'> {
  const look = o.store.agentAnswer?.bind(o.store) ?? (async () => ({ state: 'failed' as const, agent: '', error: 'Asking other agents isn’t available here.' }));
  const r = await gatherAnswers(openAsks(events, o.runId), look, MAX_TOOL_OUTPUT);
  if (r.pending.length && d.args.wait !== false) {
    await o.store.update(ev.id, { status: 'awaiting_agent', data: { ...d, waitsFor: r.pending.map((p) => p.key), waitsOn: r.pending.map((p) => p.agent) } });
    return 'agent';
  }
  await finish(o, ev, { ...d, waitsFor: undefined, waitsOn: undefined }, { output: r.text, isError: r.isError });
  // After the answers are kept on this step: a crash in between gives them again rather than losing them.
  for (const a of r.given) await o.store.update(a.id, { data: collectedAsk(a.step) });
  return 'done';
}

async function closeOpenCalls(o: LoopOptions, status: 'cancelled') {
  const events = await o.store.events();
  for (const ev of events) {
    if (ev.type === 'tool' && ev.runId === o.runId && OPEN_STATUSES.has(String(ev.status))) {
      const d = ev.data as ToolCallData;
      await o.store.update(ev.id, { status, data: { ...d, endedAt: Date.now(), result: { output: 'Cancelled by the user.', isError: true } } });
    }
  }
}

async function execute(o: LoopOptions, ev: SessionEvent, d: ToolCallData, log: (m: string, e?: unknown) => void, seenSeq: number): Promise<'done' | 'yield' | 'input' | 'secret' | 'agent' | 'cancelled'> {
  const name = d.name;
  const startedAt = d.startedAt ?? Date.now();
  if (ev.status !== 'running') await o.store.update(ev.id, { status: 'running', data: { ...d, startedAt } });
  d.startedAt = startedAt;
  // A Stop can come while the approval is read, the page is checked or this call is marked running: from
  // here on nothing waits before the action starts, so look once more (W-194). The store is read first and
  // the signal after it: a Stop or lost lease that aborts the signal while this read is pending (and the read
  // still answers no) must count too. A Stop after this point can still let it start; one the host is told
  // about (signal, isCancelled) ends what it can.
  const ctl = await o.store.control();
  if (ctl.cancel || o.signal?.aborted) return 'cancelled';

  // Built-in task and memory tools run here, independent of the host.
  try {
    switch (name) {
      case 'task.update_plan': {
        const items = Array.isArray(d.args.items) ? (d.args.items as PlanItem[]).slice(0, 30) : [];
        await o.store.append('plan', { items }, 'done');
        await finish(o, ev, d, { output: 'Plan shown to the user.' });
        return 'done';
      }
      case 'task.ask_user': {
        const q = String(d.args.question ?? '').slice(0, 2000);
        await o.store.update(ev.id, { status: 'awaiting_input', data: { ...d, askedAtSeq: seenSeq } });
        await o.store.notify('Your agent has a question', q, 'question');
        return 'input';
      }
      case 'task.ask_agent': {
        const agent = String(d.args.agent ?? '').trim();
        const question = String(d.args.question ?? '').trim();
        if (!agent || !question) {
          await finish(o, ev, d, { output: 'Say which agent to ask and what to ask it.', isError: true });
          return 'done';
        }
        if (!o.store.askAgent) {
          await finish(o, ev, d, { output: 'Asking other agents isn’t available here.', isError: true });
          return 'done';
        }
        // Keyed by this step, so running it again after a crash finds the same task instead of asking twice.
        const followUp = d.args.follow_up === true;
        const background = d.args.background === true;
        const r = await o.store.askAgent({ key: ev.id, agent, question: question.slice(0, 8000), ...(followUp ? { followUp } : {}) });
        if ('error' in r) {
          await finish(o, ev, d, { output: r.error, isError: true });
          return 'done';
        }
        const asked: ToolCallData = { ...d, ask: { sessionId: r.sessionId, agent: r.agent, key: ev.id, ...(followUp ? { followUp } : {}), ...(background ? { background } : {}) } };
        if (background) {
          await finish(o, ev, asked, { output: askedInBackgroundText(r.agent) });
          return 'done';
        }
        await o.store.update(ev.id, { status: 'awaiting_agent', data: asked });
        return 'agent';
      }
      case 'task.agent_answers':
        return await giveAnswers(o, ev, d, await o.store.events());
      case 'task.request_secret': {
        const name = String(d.args.name ?? '').trim();
        const why = String(d.args.why ?? '').trim().slice(0, 300);
        const problem = secretNameProblem(name);
        if (problem || !why) {
          await finish(o, ev, d, { output: problem ?? 'Say what it is and what you need it for (why); the user sees it on the card.', isError: true });
          return 'done';
        }
        // Already saved for this task: nothing to ask.
        if (o.secrets?.some((s) => s.name === name)) {
          await finish(o, ev, d, { output: secretSavedText(name) });
          return 'done';
        }
        await o.store.update(ev.id, { status: 'awaiting_secret', data: { ...d, args: { name, why }, askedAtSeq: seenSeq } });
        await o.store.notify('Your agent needs a secret', `${name}: ${why}`, 'question');
        return 'secret';
      }
      case 'task.schedule': {
        const when = String(d.args.when ?? '').trim();
        const task = String(d.args.task ?? '').trim();
        if (!when || !task) {
          await finish(o, ev, d, { output: 'Say when it starts (when) and what the task is (task).', isError: true });
          return 'done';
        }
        if (!o.store.schedule) {
          await finish(o, ev, d, { output: 'Tasks for later can’t be set here. Tell the user to set one up in Schedules.', isError: true });
          return 'done';
        }
        const title = String(d.args.title ?? '').trim();
        const r = await o.store.schedule({ when: when.slice(0, 64), task: task.slice(0, 8000), ...(title ? { title: title.slice(0, 80) } : {}) });
        if ('error' in r) await finish(o, ev, d, { output: r.error, isError: true });
        else await finish(o, ev, d, { output: `Set: “${r.name}” starts on its own at ${r.at}, as a new task for you with that message. The user can see and change it in Schedules.`, meta: { schedule: r.id } });
        return 'done';
      }
      case 'task.notify': {
        await o.store.notify(String(d.args.title ?? 'Update').slice(0, 120), String(d.args.body ?? '').slice(0, 1000), 'agent');
        await finish(o, ev, d, { output: 'Notification sent.' });
        return 'done';
      }
      case 'task.show_page': {
        const page = checkPage(d.args);
        if ('error' in page) {
          await finish(o, ev, d, { output: page.error, isError: true });
          return 'done';
        }
        if (!o.store.savePage) {
          await finish(o, ev, d, { output: 'Pages can’t be shown here. Describe the result in your reply instead.', isError: true });
          return 'done';
        }
        const a = await o.store.savePage(page);
        // The page is kept as a file: the step keeps only its size, not the whole document again.
        const kept = { ...d, args: { title: page.title, html: `[${Math.ceil(utf8Bytes(page.html) / 1024)} KB of HTML, shown as page ${a.id}]` } };
        await finish(o, ev, kept, { output: `Shown to the user as the page "${page.title}".`, artifacts: [{ id: a.id, name: a.name }], meta: { page: a.id } });
        return 'done';
      }
      case 'memory.remember': {
        const fact = String(d.args.fact ?? '').trim().slice(0, 600);
        if (!fact) {
          await finish(o, ev, d, { output: 'Nothing to remember.', isError: true });
          return 'done';
        }
        const id = await o.store.memory.add(fact);
        await finish(o, ev, d, { output: `Saved memory ${id}.` });
        return 'done';
      }
      case 'memory.forget': {
        const ok = await o.store.memory.remove(String(d.args.id ?? ''));
        await finish(o, ev, d, { output: ok ? 'Memory deleted.' : 'No memory with that id.', isError: !ok });
        return 'done';
      }
      case 'memory.add_lesson': {
        const lesson = cleanLesson(d.args.lesson);
        if (!lesson || !o.store.addLesson) {
          await finish(o, ev, d, { output: lesson ? 'The playbook isn’t available here.' : 'No lesson given.', isError: true });
          return 'done';
        }
        const r = await o.store.addLesson(lesson);
        await finish(o, ev, d, {
          output: r === 'added' ? 'Added to your playbook.' : r === 'duplicate' ? 'That’s already in your playbook.' : 'Your playbook is full (8,000 characters). Ask the user to tidy it on your page in Wren before adding more.',
          isError: r === 'full',
        });
        return 'done';
      }
      case 'task.update_goal': {
        if (!Array.isArray(d.args.steps)) {
          await finish(o, ev, d, { output: 'Give the full list of steps (an array) when updating the goal, so existing steps aren’t lost.', isError: true });
          return 'done';
        }
        const u = goalUpdate(d.args);
        if (!o.store.updateGoal) {
          await finish(o, ev, d, { output: 'This task isn’t for one of the user’s goals.', isError: true });
          return 'done';
        }
        const r = await o.store.updateGoal(u);
        if ('error' in r) {
          await finish(o, ev, d, { output: r.error, isError: true });
          return 'done';
        }
        await finish(o, ev, d, { output: `Goal updated: ${goalProgress(u.steps)}${u.status === 'done' ? ', marked done' : ''}.` });
        return 'done';
      }
    }

    const ctx: ToolContext = {
      runtime: o.host.runtime,
      deadline: o.deadline,
      signal: o.signal,
      callId: d.callId,
      expect: d.target,
      env: o.secrets?.length ? Object.fromEntries(o.secrets.map((s) => [s.name, s.value])) : undefined,
      isCancelled: async () => (await o.store.control()).cancel,
      checkpoint: async (background) => {
        d.background = background;
        await o.store.update(ev.id, { status: 'running', data: { ...d } });
      },
    };
    const result = await o.host.execute(name, d.args, ctx, d.background);
    if ('yield' in result) return 'yield';
    await finish(o, ev, d, result);
    return 'done';
  } catch (e) {
    log('tool failed', { name, error: (e as Error).message });
    await finish(o, ev, d, { output: `Tool error: ${(e as Error).message}`, isError: true });
    return 'done';
  }
}

interface TurnSummary {
  text: string;
  calls: number;
  stop: string;
}

async function modelTurn(
  o: LoopOptions,
  events: SessionEvent[],
  consumedSeq: number,
  sleep: (ms: number) => Promise<void>,
  log: (m: string, e?: unknown) => void,
): Promise<TurnSummary | { interrupted: 'cancelled' | 'paused' } | { error: string; code?: string; retryLater?: number; resetAt?: number }> {
  const msg = await o.store.append<MessageData>('message', { role: 'assistant', text: '', model: o.modelName, source: o.source }, 'streaming');
  let text = '';
  let lastFlush = 0;
  let flushing: Promise<void> | null = null;
  let thinking = '';
  const flush = (force = false) => {
    const now = Date.now();
    if (!force && (now - lastFlush < 350 || flushing)) return;
    lastFlush = now;
    const snapshot = { role: 'assistant' as const, text, model: o.modelName, source: o.source, ...(thinking ? { thinking: thinking.slice(-600) } : {}) };
    flushing = o.store.update(msg.id, { data: snapshot }).catch(() => {}).finally(() => {
      flushing = null;
    });
  };

  const delays = [2000, 6000, 15000];
  for (let attempt = 0; ; attempt++) {
    if (attempt || o.signal?.aborted) {
      const ctl = o.signal?.aborted ? { cancel: true, pause: false } : await o.store.control();
      if (ctl.cancel || ctl.pause || o.signal?.aborted) {
        await o.store.update(msg.id, { status: 'failed', data: { role: 'assistant', text, model: o.modelName, source: o.source } });
        return { interrupted: ctl.cancel || o.signal?.aborted ? 'cancelled' : 'paused' };
      }
    }
    let turn: ModelTurn;
    try {
      text = '';
      thinking = '';
      turn = await o.model.stream(
        {
          model: o.modelName,
          instructions: o.instructions,
          events: events.filter((e) => e.id !== msg.id),
          tools: o.tools,
          hosted: o.hosted,
          effort: o.effort,
          signal: o.signal,
        },
        (e) => {
          if (e.type === 'text') {
            text += e.delta;
            flush();
          } else if (e.type === 'reasoning') {
            thinking += e.delta;
            flush();
          }
        },
      );
    } catch (e) {
      const err = e as ModelError;
      const aborted = !!o.signal?.aborted || err.code === 'aborted' || (e as { name?: string })?.name === 'AbortError';
      log('model error', { message: err.message, status: err.status, code: aborted ? 'aborted' : err.code });
      if (flushing) await flushing;
      if (!aborted && err.retryable && attempt < delays.length && Date.now() + delays[attempt] < o.deadline) {
        await sleep(delays[attempt]);
        continue;
      }
      await o.store.update(msg.id, { status: 'failed', data: { role: 'assistant', text, model: o.modelName, source: o.source } });
      if (aborted) return { error: 'Request aborted.', code: 'aborted' };
      if (err.retryable) return { error: err.message, code: err.code, retryLater: 60_000 };
      return { error: friendlyModelError(err), code: err.code, ...(err.resetAt ? { resetAt: err.resetAt } : {}) };
    }
    // A failed store write is a worker failure. Keep a saved turn intact so a
    // replacement worker can recover its missing calls without asking again.
    if (flushing) await flushing;
    await o.store.recordUsage(turn.usage, o.modelName).catch(() => {});
    const finalData: MessageData & { paused?: boolean; webSearches?: number } = {
      role: 'assistant',
      text: turn.text,
      consumedSeq,
      raw: turn.raw,
      model: o.modelName,
      source: o.source,
      ...(turn.stopReason === 'other' ? { paused: true } : {}),
      ...(turn.webSearches ? { webSearches: turn.webSearches } : {}),
      ...(turn.toolCalls.length ? { calls: turn.toolCalls.map((c) => ({ callId: c.callId, namespace: c.namespace, name: c.name, args: c.args, ...(c.argsError ? { argsError: c.argsError } : {}) })) } : {}),
    };
    await o.store.update(msg.id, { status: 'done', data: finalData });
    for (const c of turn.toolCalls) await appendCall(o, msg.id, c);
    return { text: turn.text, calls: turn.toolCalls.length, stop: turn.stopReason };
  }
}

export function friendlyModelError(err: { message: string; status?: number; code?: string }): string {
  const c = err.code ?? '';
  if (c === 'subscription_sharing_usage_limit_exceeded' || c === 'usage_limit_reached') return 'Your ChatGPT plan’s usage limit for this app was reached.';
  if (c === 'subscription_sharing_user_not_eligible') return 'ChatGPT plan usage is not available for this account or workspace.';
  if (c === 'insufficient_quota') return 'The API key has run out of credits or quota.';
  if (err.status === 401 || c === 'authentication_error' || c === 'invalid_api_key') return 'The model provider rejected the credentials. Reconnect the account in Connections.';
  if (err.status === 403 || c === 'permission_error') return `The model provider refused the request: ${err.message}`;
  if (err.status === 404 || c === 'not_found_error' || c === 'model_not_found') return `The selected model isn't available to this account: ${err.message}`;
  return err.message;
}
