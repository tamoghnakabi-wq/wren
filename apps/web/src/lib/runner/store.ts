import { approvalRule, PLAYBOOK_MAX_CHARS, pageFileName, type GoalUpdate, type TaskSecret, type AgentAnswer, type ApprovalRequest, type ApprovalState, type AskAgentRequest, type AskAgentStart, type ModelUsage, type RunStore, type ScheduleRequest, type ScheduleResult, type SessionEvent } from '@wren/core';
import { HttpError } from '../auth';
import { saveArtifact } from '../blob';
import { db, type Json } from '../db';
import { notifyUser, sendPush } from '../notify';
import { agentAnswer, askAgent } from '../runs';
import { createReminder } from '../schedules';
import { scrubForSession } from '../task-secrets';

// RunStore backed by Postgres. Every write bumps the session's last_event_at
// so lists sort by activity; Realtime pushes the rows to open browsers.

export interface RunRefs {
  runId: string;
  sessionId: string;
  agentId: string;
  userId: string;
  agentName: string;
  source: string;
  /** When set, every write first checks this worker still holds the run's lease. */
  leaseId?: string;
}

export class LeaseLostError extends HttpError {
  constructor() {
    super(409, 'This worker no longer holds this run.', 'lease_lost');
  }
}

type Row = { id: string; seq: string | number; run_id: string | null; type: string; status: string | null; data: unknown; created_at: Date };

export const toEvent = (r: Row): SessionEvent => ({
  id: r.id,
  seq: Number(r.seq),
  runId: r.run_id,
  type: r.type as SessionEvent['type'],
  status: r.status,
  data: r.data,
  createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
});

/** Strip inline image bytes before persisting; images live in Blob storage. */
export function stripInline(data: unknown): unknown {
  if (!data || typeof data !== 'object') return data;
  const d = data as Record<string, unknown>;
  const result = d.result as { images?: { data?: string }[] } | undefined;
  if (result?.images?.some((i) => i.data)) {
    return { ...d, result: { ...result, images: result.images.map(({ data: _drop, ...rest }) => rest) } };
  }
  if (Array.isArray(d.images) && (d.images as { data?: string }[]).some((i) => i.data)) {
    return { ...d, images: (d.images as { data?: string }[]).map(({ data: _drop, ...rest }) => rest) };
  }
  return data;
}

export class DbRunStore implements RunStore {
  constructor(private readonly r: RunRefs) {}

  /** The task's secrets, read once for this store: everything it saves has them blanked out (task.request_secret). */
  private readonly secretCache: { secrets?: Promise<TaskSecret[]> } = {};
  private scrub<T>(data: T): Promise<T> {
    return scrubForSession(data, this.r.sessionId, this.r.userId, this.secretCache);
  }

  /**
   * SQL condition: this worker still holds the run's lease. It is part of each write statement
   * itself and share-locks the run row, so a takeover (which updates that row) waits for the write
   * to finish, and a write that queued behind a takeover re-checks against the new owner.
   */
  private holds(sql: ReturnType<typeof db>) {
    return this.r.leaseId ? sql`exists (select 1 from public.runs where id = ${this.r.runId}::uuid and lease_id = ${this.r.leaseId}::uuid for share)` : sql`true`;
  }

  /** After a write matched nothing: was it because the lease is gone? */
  private async assertLease() {
    if (!this.r.leaseId) return;
    const [row] = await db()`select 1 from public.runs where id = ${this.r.runId} and lease_id = ${this.r.leaseId}`;
    if (!row) throw new LeaseLostError();
  }

  async events(): Promise<SessionEvent[]> {
    const rows = await db()<Row[]>`
      select id, seq, run_id, type, status, data, created_at from public.events
      where session_id = ${this.r.sessionId} order by seq`;
    return rows.map(toEvent);
  }

  async append<T>(type: SessionEvent['type'], data: T, status?: string): Promise<SessionEvent<T>> {
    const sql = db();
    const [row] = await sql<Row[]>`
      insert into public.events (user_id, session_id, run_id, type, status, data)
      select ${this.r.userId}::uuid, ${this.r.sessionId}::uuid, ${this.r.runId}::uuid, ${type}, ${status ?? null}, ${sql.json((await this.scrub(stripInline(data))) as Json)}
      where ${this.holds(sql)}
      returning id, seq, run_id, type, status, data, created_at`;
    if (!row) throw new LeaseLostError();
    await sql`update public.sessions set last_event_at = now() where id = ${this.r.sessionId}`;
    return toEvent(row) as SessionEvent<T>;
  }

  /** Only this run's own events can be changed. */
  async update(id: string, patch: { data?: unknown; status?: string }): Promise<void> {
    const sql = db();
    if (patch.data === undefined && patch.status === undefined) return;
    const done =
      patch.data !== undefined
        ? await sql`update public.events set data = ${sql.json((await this.scrub(stripInline(patch.data))) as Json)}, status = coalesce(${patch.status ?? null}, status)
            where id = ${id} and run_id = ${this.r.runId} and ${this.holds(sql)} returning id`
        : await sql`update public.events set status = ${patch.status!} where id = ${id} and run_id = ${this.r.runId} and ${this.holds(sql)} returning id`;
    if (!done.length) await this.assertLease();
  }

  /** A page the agent made (task.show_page): one of the task's files, of its own kind, shown sandboxed. */
  async savePage(page: { title: string; html: string }): Promise<{ id: string; name: string }> {
    const a = await saveArtifact({ userId: this.r.userId, agentId: this.r.agentId, sessionId: this.r.sessionId, runId: this.r.runId, name: pageFileName(page.title), mime: 'text/html', data: Buffer.from(page.html, 'utf8'), kind: 'page', source: 'cloud', leaseId: this.r.leaseId });
    return { id: a.id, name: a.name };
  }

  /** task.schedule, approved by the user: a one-off schedule for this agent, from this task. */
  async schedule(req: ScheduleRequest): Promise<ScheduleResult> {
    await this.assertLease();
    return createReminder({ userId: this.r.userId, agentId: this.r.agentId, sessionId: this.r.sessionId, ...req });
  }

  async control() {
    const [r] = await db()`select cancel_requested, pause_requested from public.runs where id = ${this.r.runId}`;
    return { cancel: !!r?.cancel_requested, pause: !!r?.pause_requested };
  }

  async createApproval(req: ApprovalRequest, opts: { localOnly?: boolean } = {}): Promise<string> {
    const sql = db();
    // "Always allow": the user saved a rule for exactly this action with this agent, so it is recorded as
    // approved straight away (no card, no notification) and the worker carries on. Never where the computer takes
    // its approvals itself (remote approvals off), never for a critical action or one always asked (approvalRule).
    const rule = opts.localOnly ? null : approvalRule(req.tool, req.args, req.risk);
    if (rule) {
      const [auto] = await sql`
        with r as (
          update public.approval_rules set last_used_at = now(), uses = uses + 1
          where user_id = ${this.r.userId}::uuid and agent_id = ${this.r.agentId}::uuid and rule_key = ${rule.key}
          returning id)
        insert into public.approvals (user_id, agent_id, session_id, run_id, event_id, tool, title, detail, risk, status, decided_at, decided_via)
        select ${this.r.userId}::uuid, ${this.r.agentId}::uuid, ${this.r.sessionId}::uuid, ${this.r.runId}::uuid, ${req.eventId}::uuid, ${req.tool}, ${req.title.slice(0, 300)},
               ${sql.json({ args: req.args as Json, reason: req.reason ?? null, rule: rule.label })}, ${req.risk}, 'approved', now(), 'rule'
        where exists (select 1 from r)
          and exists (select 1 from public.events where id = ${req.eventId}::uuid and run_id = ${this.r.runId}::uuid) and ${this.holds(sql)}
        returning id`;
      if (auto) return auto.id;
    }
    const title = `${this.r.agentName} needs your approval`;
    const body = `${req.title}${req.reason ? ` — ${req.reason}` : ''}`;
    const page = `/app/s/${this.r.sessionId}`;
    // Only for one of this run's own events, and only while holding the lease. The approval and its
    // in-app notification go in together, in one statement, so a worker that lost the lease adds
    // neither (W-200); the push follows only for a saved one.
    const [row] = await sql`
      with a as (
        insert into public.approvals (user_id, agent_id, session_id, run_id, event_id, tool, title, detail, risk)
        select ${this.r.userId}::uuid, ${this.r.agentId}::uuid, ${this.r.sessionId}::uuid, ${this.r.runId}::uuid, ${req.eventId}::uuid, ${req.tool}, ${req.title.slice(0, 300)},
               ${sql.json({ args: req.args as Json, reason: req.reason ?? null, ...(opts.localOnly ? { localOnly: true } : {}) })}, ${req.risk}
        where exists (select 1 from public.events where id = ${req.eventId}::uuid and run_id = ${this.r.runId}::uuid) and ${this.holds(sql)}
        returning id),
      n as (
        insert into public.notifications (user_id, kind, title, body, url, session_id)
        select ${this.r.userId}::uuid, 'approval', ${title.slice(0, 200)}, ${body.slice(0, 2000)}, ${page + '?approval='} || a.id::text, ${this.r.sessionId}::uuid from a)
      select id from a`;
    if (!row) {
      await this.assertLease();
      throw new Error('Approval event does not belong to this run.');
    }
    await sendPush({ userId: this.r.userId, kind: 'approval', title, body, url: `${page}?approval=${row.id}`, sessionId: this.r.sessionId, tag: `approval-${row.id}` }).catch((e) =>
      console.warn('push failed', e?.message),
    );
    return row.id;
  }

  /** State of one of this run's approvals (anything else reads as denied). */
  async approvalState(id: string): Promise<ApprovalState> {
    const sql = db();
    await sql`update public.approvals set status = 'expired' where id = ${id} and run_id = ${this.r.runId} and status = 'pending' and expires_at < now()`;
    const [r] = await sql`select status from public.approvals where id = ${id} and run_id = ${this.r.runId} and user_id = ${this.r.userId}`;
    return (r?.status ?? 'denied') as ApprovalState;
  }

  /** What the user said when they denied one of this run's approvals. */
  async approvalNote(id: string): Promise<string | undefined> {
    const [r] = await db()`select note from public.approvals where id = ${id} and run_id = ${this.r.runId} and user_id = ${this.r.userId} and status = 'denied'`;
    return typeof r?.note === 'string' && r.note.trim() ? r.note : undefined;
  }

  async recordUsage(u: ModelUsage, model: string): Promise<void> {
    const sql = db();
    // Usage is what the provider charged, so it is always recorded, even by a worker that just
    // lost its lease. The record and the per-run total commit together, so they never disagree.
    await sql.begin(async (tx) => {
      await tx`
        insert into public.usage_records (user_id, agent_id, run_id, source, model, input_tokens, output_tokens, cached_tokens)
        values (${this.r.userId}, ${this.r.agentId}, ${this.r.runId}, ${this.r.source}, ${model}, ${u.inputTokens}, ${u.outputTokens}, ${u.cachedTokens})`;
      await tx`
        update public.runs set usage = jsonb_build_object(
          'input_tokens', coalesce((usage->>'input_tokens')::bigint, 0) + ${u.inputTokens},
          'output_tokens', coalesce((usage->>'output_tokens')::bigint, 0) + ${u.outputTokens},
          'cached_tokens', coalesce((usage->>'cached_tokens')::bigint, 0) + ${u.cachedTokens},
          'requests', coalesce((usage->>'requests')::bigint, 0) + 1)
        where id = ${this.r.runId}`;
    });
  }

  /** Only from the worker holding the lease, checked in the statement that saves it (W-200). */
  async notify(title: string, body: string, kind: string): Promise<void> {
    const sql = db();
    const saved = await notifyUser({ userId: this.r.userId, kind, title: `${this.r.agentName}: ${title}`, body, url: `/app/s/${this.r.sessionId}`, sessionId: this.r.sessionId }, this.holds(sql));
    if (!saved) throw new LeaseLostError();
  }

  /** Ask another of the user's agents; the asking run's lease is checked as the task is created. */
  async askAgent(req: AskAgentRequest): Promise<AskAgentStart> {
    const r = await askAgent({ userId: this.r.userId, runId: this.r.runId, lease: this.r.leaseId, ...req }).catch((e: HttpError) => {
      throw e?.code === 'lease_lost' ? new LeaseLostError() : e;
    });
    if ('error' in r) await this.assertLease();
    return r;
  }

  async agentAnswer(key: string): Promise<AgentAnswer> {
    return agentAnswer(this.r.userId, this.r.runId, key);
  }

  memory = {
    add: async (fact: string) => {
      const sql = db();
      const [row] = await sql`insert into public.agent_memories (user_id, agent_id, content)
        select ${this.r.userId}::uuid, ${this.r.agentId}::uuid, ${fact} where ${this.holds(sql)} returning id`;
      if (!row) throw new LeaseLostError();
      return String(row.id).slice(0, 8);
    },
    remove: async (id: string) => {
      if (!/^[a-f0-9-]{6,36}$/i.test(id)) return false;
      const sql = db();
      const rows = await sql`delete from public.agent_memories where agent_id = ${this.r.agentId} and id::text like ${id.replace(/[^a-f0-9-]/gi, '') + '%'} and ${this.holds(sql)} returning id`;
      if (!rows.length) await this.assertLease();
      return rows.length > 0;
    },
  };

  /**
   * memory.add_lesson: a line at the end of the agent's playbook, unless it's there already (ignoring case) or the
   * playbook would go over its 8,000 characters. Only while holding the lease.
   */
  async addLesson(lesson: string): Promise<'added' | 'duplicate' | 'full'> {
    const sql = db();
    const line = `- ${lesson}`;
    const [row] = await sql`
      update public.agents set playbook = case when playbook = '' then ${line} else playbook || E'\n' || ${line} end
      where id = ${this.r.agentId}::uuid and user_id = ${this.r.userId}::uuid
        and position(lower(${lesson}) in lower(playbook)) = 0
        and char_length(playbook) + char_length(${line}) + 1 <= ${PLAYBOOK_MAX_CHARS}
        and ${this.holds(sql)}
      returning id`;
    if (row) return 'added';
    await this.assertLease();
    const [a] = await sql`select position(lower(${lesson}) in lower(playbook)) > 0 as dup from public.agents where id = ${this.r.agentId}::uuid`;
    return a?.dup ? 'duplicate' : 'full';
  }

  /** task.update_goal: the goal this task is for gets the agent's steps, note and (done) status. */
  async updateGoal(u: GoalUpdate): Promise<{ ok: true } | { error: string }> {
    const sql = db();
    const rows = await sql`
      update public.goals set steps = ${sql.json(u.steps as unknown as Json)},
        note = coalesce(${u.note ?? null}, note),
        status = case when ${u.status ?? null}::text = 'done' then 'done' when ${u.status ?? null}::text = 'active' and status = 'done' then 'active' else status end,
        next_check_in = case
          when ${u.status ?? null}::text = 'done' then null
          when ${u.status ?? null}::text = 'active' and status = 'done' then
            case check_in when 'daily' then now() + interval '1 day' when 'weekly' then now() + interval '7 days' else null end
          else next_check_in end
      where session_id = ${this.r.sessionId}::uuid and user_id = ${this.r.userId}::uuid and ${this.holds(sql)}
      returning id`;
    if (rows.length) return { ok: true };
    await this.assertLease();
    return { error: 'This task isn’t for one of the user’s goals.' };
  }

  /** Live-view frame for this run (only from the worker holding the lease). */
  async live(frame: { image: string; url?: string | null; title?: string | null }) {
    const sql = db();
    const rows = await sql`
      insert into public.run_live (run_id, user_id, session_id, image, url, title, updated_at)
      select ${this.r.runId}::uuid, ${this.r.userId}::uuid, ${this.r.sessionId}::uuid, ${frame.image}, ${frame.url ?? null}, ${frame.title ?? null}, now()
      where ${this.holds(sql)}
      on conflict (run_id) do update set image = excluded.image, url = excluded.url, title = excluded.title, updated_at = now()
      returning run_id`;
    if (!rows.length) await this.assertLease();
  }
}
