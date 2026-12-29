import type { AgentAnswer, ApprovalRequest, ApprovalState, AskAgentRequest, AskAgentStart, ModelClient, ModelRequest, ModelStreamEvent, ModelTurn, ModelUsage, GoalUpdate, RunStore, ScheduleRequest, ScheduleResult, SessionEvent, TaskSecret } from '@wren/core';
import { ModelError, pageFileName } from '@wren/core';
import { deviceFetch, deviceJson } from './api';
import { uploadArtifact } from './upload';

// RunStore over the device API: the desktop runs the loop, the server keeps
// the durable log, approvals and notifications.

export class RemoteStore implements RunStore {
  /** Who actually paid for model calls (e.g. "chatgpt" when using the ChatGPT plan). */
  usageSource: string | undefined;
  /** Called when an approval is created (desktop may show a native prompt). */
  onApproval?: (id: string, req: ApprovalRequest) => void;

  /** With remote approvals off, only a decision made on this computer counts. */
  /** Read when an approval is created, so turning remote approvals off applies at once. */
  localOnlyApprovals: () => boolean = () => false;
  /** Reasons the user gave when denying, by approval id. */
  private readonly notes = new Map<string, string>();

  constructor(
    private readonly runId: string,
    readonly lease: string,
  ) {}

  private call<T>(action: string, body?: unknown) {
    return deviceJson<T>(`/api/device/runs/${this.runId}/${action}`, body ?? {}, { lease: this.lease });
  }

  async events(): Promise<SessionEvent[]> {
    return (await this.call<{ events: SessionEvent[] }>('events')).events;
  }
  async append<T>(type: SessionEvent['type'], data: T, status?: string): Promise<SessionEvent<T>> {
    return this.call<SessionEvent<T>>('append', { type, data: stripInline(data), status });
  }
  async update(id: string, patch: { data?: unknown; status?: string }): Promise<void> {
    await this.call('update', { id, data: patch.data === undefined ? undefined : stripInline(patch.data), status: patch.status });
  }
  async control() {
    return this.call<{ cancel: boolean; pause: boolean }>('control');
  }
  async createApproval(req: ApprovalRequest): Promise<string> {
    const { id, approved } = await this.call<{ id: string; approved?: boolean }>('approval', { ...req, localOnly: this.localOnlyApprovals() });
    if (!approved) this.onApproval?.(id, req);
    return id;
  }
  /** Deny an approval nobody waits for any more (the engine withdrew its request). */
  async withdrawApproval(id: string): Promise<void> {
    await this.call('decide', { id, approve: false });
  }
  async approvalState(id: string): Promise<ApprovalState> {
    const r = await this.call<{ state: ApprovalState; note?: string }>('approval-state', { id });
    if (r.state === 'denied' && typeof r.note === 'string') this.notes.set(id, r.note);
    return r.state;
  }
  /** What the user said when denying, as the answer to approvalState brought it. */
  async approvalNote(id: string): Promise<string | undefined> {
    return this.notes.get(id);
  }
  async recordUsage(u: ModelUsage, model: string): Promise<void> {
    await this.call('usage', { ...u, model, source: this.usageSource });
  }
  async notify(title: string, body: string, kind: string): Promise<void> {
    await this.call('notify', { title, body, kind });
  }
  /** A page the agent made (task.show_page), kept as one of the task's files (always small enough to go inline). */
  async savePage(page: { title: string; html: string }): Promise<{ id: string; name: string }> {
    const a = await uploadArtifact({ runId: this.runId, lease: this.lease, data: Buffer.from(page.html, 'utf8'), name: pageFileName(page.title), kind: 'page' });
    return { id: a.id, name: a.name };
  }
  /** The secrets the user saved for this run's task (task.request_secret), for its commands. */
  async secrets(): Promise<TaskSecret[]> {
    return (await this.call<{ secrets: TaskSecret[] }>('secrets')).secrets ?? [];
  }
  /** Whether the user answered the secret card on one of this run's steps (an engine's request_secret). */
  async secretAnswer(eventId: string): Promise<'saved' | 'declined' | null> {
    return (await this.call<{ answer: 'saved' | 'declined' | null }>('secret-answer', { eventId })).answer;
  }
  /** task.schedule, after the user approved it: the server sets it for this run's agent and task. */
  async schedule(req: ScheduleRequest): Promise<ScheduleResult> {
    return this.call<ScheduleResult>('schedule', req);
  }
  /** memory.add_lesson: a line in this run's own agent's playbook. */
  async addLesson(lesson: string): Promise<'added' | 'duplicate' | 'full'> {
    return (await this.call<{ result: 'added' | 'duplicate' | 'full' }>('lesson', { lesson })).result;
  }
  /** task.update_goal: the goal this run's task is for. */
  async updateGoal(u: GoalUpdate): Promise<{ ok: true } | { error: string }> {
    return this.call<{ ok: true } | { error: string }>('goal', u);
  }
  /** Ask another of the user's agents (the server checks this agent may). */
  async askAgent(req: AskAgentRequest): Promise<AskAgentStart> {
    return this.call<AskAgentStart>('ask-agent', req);
  }
  async agentAnswer(key: string): Promise<AgentAnswer> {
    return this.call<AgentAnswer>('agent-answer', { key });
  }
  /** Stop the agent answering an ask nobody waits for any more. */
  async cancelAsk(key: string): Promise<void> {
    await this.call('ask-cancel', { key });
  }
  memory = {
    add: async (fact: string) => (await this.call<{ id: string }>('memory', { op: 'add', value: fact })).id,
    remove: async (id: string) => (await this.call<{ ok: boolean }>('memory', { op: 'remove', value: id })).ok,
  };
}

function stripInline(data: unknown): unknown {
  if (!data || typeof data !== 'object') return data;
  return JSON.parse(JSON.stringify(data, (k, v) => (k === 'data' && typeof v === 'string' && v.length > 2000 ? undefined : v)));
}

/** Model client that asks the server to call the provider with the user's stored key. */
export class ProxyModelClient implements ModelClient {
  constructor(
    private readonly runId: string,
    private readonly lease: string,
    private readonly source: string,
    private readonly connectionId?: string,
  ) {}
  get label() {
    return `proxy:${this.source}`;
  }

  async stream(req: ModelRequest, onEvent: (e: ModelStreamEvent) => void): Promise<ModelTurn> {
    // The server loads the transcript again. Keep follow-ups that arrive in between for the next turn.
    const throughSeq = req.events.reduce((max, e) => Math.max(max, e.seq ?? 0), 0);
    const res = await deviceFetch(`/api/device/runs/${this.runId}/model`, {
      method: 'POST',
      lease: this.lease,
      signal: req.signal,
      body: JSON.stringify({ source: this.source, throughSeq, model: req.model, connectionId: this.connectionId, effort: req.effort, instructions: req.instructions, tools: req.tools, hosted: req.hosted }),
    });
    if (!res.ok || !res.body) {
      const t = await res.text().catch(() => '');
      let msg = t;
      try {
        msg = JSON.parse(t).error ?? t;
      } catch {
        /* text */
      }
      throw new ModelError(msg || `Model proxy failed (${res.status})`, res.status, undefined, res.status >= 500);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const ev = JSON.parse(line) as ModelStreamEvent | { type: 'final'; turn: ModelTurn } | { type: 'error'; message: string; status?: number; code?: string; retryable?: boolean };
        if (ev.type === 'final') return ev.turn;
        if (ev.type === 'error') throw new ModelError(ev.message, ev.status, ev.code, !!ev.retryable);
        onEvent(ev);
      }
    }
    throw new ModelError('The model stream ended unexpectedly.', undefined, 'stream_interrupted', true);
  }
}
