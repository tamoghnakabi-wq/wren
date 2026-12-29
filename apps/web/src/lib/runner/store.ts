import { approvalNotice, approvalRule, PLAYBOOK_MAX_CHARS, pageFileName, type GoalUpdate, type TaskSecret, type AgentAnswer, type ApprovalRequest, type ApprovalState, type AskAgentRequest, type AskAgentStart, type ModelUsage, type RunStore, type ScheduleRequest, type ScheduleResult, type SessionEvent } from '@wren/core';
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
    const clean = await this.scrub(page);
    const a = await saveArtifact({ userId: this.r.userId, agentId: this.r.agentId, sessionId: this.r.sessionId, runId: this.r.runId, name: pageFileName(clean.title), mime: 'text/html', data: Buffer.from(clean.html, 'utf8'), kind: 'page', source: 'cloud', leaseId: this.r.leaseId });
    return { id: a.id, name: a.name };
  }

  /** task.schedule, approved by the user: a one-off schedule for this agent, from this task. */
  async schedule(req: ScheduleRequest): Promise<ScheduleResult> {
    const clean = await this.scrub(req);
    return createReminder({ userId: this.r.userId, agentId: this.r.agentId, sessionId: this.r.sessionId, lease: this.r.leaseId ? { runId: this.r.runId, leaseId: this.r.leaseId } : undefined, ...clean });
  }

  async control() {
    const [r] = await db()`select cancel_requested, pause_requested from public.runs where id = ${this.r.runId}`;
    return { cancel: !!r?.cancel_requested, pause: !!r?.pause_requested };
  }

  async createApproval(req: ApprovalRequest, opts: { localOnly?: boolean } = {}): Promise<string> {
    return (await this.createApprovalRecord(req, opts)).id;
  }

  /** Creates an approval and reports whether an "Always allow" rule approved it straight away. */
  async createApprovalRecord(req: ApprovalRequest, opts: { localOnly?: boolean } = {}): Promise<{ id: string; approved: boolean }> {
    const sql = db();
    // Blank any task secrets out of approval titles, reasons and args before saving or pushing them.
    const cleanArgs = await this.scrub(req.args);
    const cleanTitle = await this.scrub(req.title);
    const cleanReason = req.reason ? await this.scrub(req.reason) : undefined;
    const leakedSecret = cleanArgs !== req.args || cleanTitle !== req.title || cleanReason !== req.reason;
    // "Always allow": the user saved a rule for exactly this action with this agent, so it is recorded as
    // approved straight away (no card, no notification) and the worker carries on. Never where the computer takes
    // its approvals itself (remote approvals off), never when args carried a secret, and never for a critical
    // action or one always asked (approvalRule).
    const rule = opts.localOnly || leakedSecret ? null : approvalRule(req.tool, req.args, req.risk);
    if (rule) {
      const [auto] = await sql`
        with r as (
          update public.approval_rules set last_used_at = now(), uses = uses + 1
          where user_id = ${this.r.userId}::uuid and agent_id = ${this.r.agentId}::uuid and rule_key = ${rule.key}
            and exists (select 1 from public.events where id = ${req.eventId}::uuid and run_id = ${this.r.runId}::uuid)
            and ${this.holds(sql)}
          returning id)
        insert into public.approvals (user_id, agent_id, session_id, run_id, event_id, tool, title, detail, risk, status, decided_at, decided_via)
        select ${this.r.userId}::uuid, ${this.r.agentId}::uuid, ${this.r.sessionId}::uuid, ${this.r.runId}::uuid, ${req.eventId}::uuid, ${req.tool}, ${cleanTitle.slice(0, 300)},
               ${sql.json({ args: cleanArgs as Json, reason: cleanReason ?? null, rule: rule.label })}, ${req.risk}, 'approved', now(), 'rule'
        where exists (select 1 from r)
        returning id`;
      if (auto) return { id: auto.id, approved: true };
    }
    const title = `${this.r.agentName} needs your approval`;
    const notice = approvalNotice({ tool: req.tool, title: cleanTitle, risk: req.risk, reason: cleanReason, args: cleanArgs });
    const body = notice.body;
    const page = `/app/s/${this.r.sessionId}`;
    // Only for one of this run's own events, and only while holding the lease. The approval and its
    // in-app notification go in together, in one statement, so a worker that lost the lease adds
    // neither (W-200); the push follows only for a saved one.
    const [row] = await sql`
      with a as (
        insert into public.approvals (user_id, agent_id, session_id, run_id, event_id, tool, title, detail, risk)
        select ${this.r.userId}::uuid, ${this.r.agentId}::uuid, ${this.r.sessionId}::uuid, ${this.r.runId}::uuid, ${req.eventId}::uuid, ${req.tool}, ${cleanTitle.slice(0, 300)},
               ${sql.json({ args: cleanArgs as Json, reason: cleanReason ?? null, ...(opts.localOnly ? { localOnly: true } : {}) })}, ${req.risk}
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
    await sendPush({ userId: this.r.userId, kind: 'approval', title, body, url: `${page}?approval=${row.id}`, sessionId: this.r.sessionId, tag: `approval-${row.id}`, ...(opts.localOnly ? {} : { approval: { id: row.id, whole: notice.whole && !leakedSecret } }) }).catch((e) =>
      console.warn('push failed', e?.message),
    );
    return { id: row.id, approved: false };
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
    const cleanTitle = await this.scrub(title);
    const cleanBody = await this.scrub(body);
    const saved = await notifyUser({ userId: this.r.userId, kind, title: `${this.r.agentName}: ${cleanTitle}`, body: cleanBody, url: `/app/s/${this.r.sessionId}`, sessionId: this.r.sessionId }, this.holds(sql));
    if (!saved) throw new LeaseLostError();
  }

  /** Ask another of the user's agents; the asking run's lease is checked as the task is created. */
  async askAgent(req: AskAgentRequest): Promise<AskAgentStart> {
    const clean = await this.scrub(req);
    const r = await askAgent({ userId: this.r.userId, runId: this.r.runId, lease: this.r.leaseId, ...clean }).catch((e: HttpError) => {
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
      // Match the Memory tab's single-line facts and case-insensitive duplicate check.
      const clean = (await this.scrub(fact)).replace(/\s+/g, ' ').trim();
      if (!clean) throw new HttpError(400, 'Nothing to remember.', 'invalid');
      const key = clean.toLowerCase();
      return sql.begin(async (tx) => {
        // The Memory tab locks this same row. Count only after a concurrent saver has committed.
        const [agent] = await tx`select id from public.agents where id = ${this.r.agentId} and user_id = ${this.r.userId}
          and archived_at is null and ${this.holds(sql)} for no key update`;
        if (!agent) {
          // Removed while this task still holds its lease: said as it is, so the run can end instead of being left leased.
          const [held] = await tx`select 1 where ${this.holds(sql)}`;
          throw held ? new HttpError(404, 'This agent was removed.', 'not_found') : new LeaseLostError();
        }
        const memories = await tx`select id, content from public.agent_memories where agent_id = ${this.r.agentId}`;
        const existing = memories.find((m) => m.content.replace(/\s+/g, ' ').trim().toLowerCase() === key);
        if (!existing && memories.length >= 200) throw new Error('This agent already has 200 memories (the limit). Ask the user to remove some first.');
        const row = existing ?? (await tx`insert into public.agent_memories (user_id, agent_id, content)
          values (${this.r.userId}, ${this.r.agentId}, ${clean}) returning id`)[0];
        const id = String(row.id);
        const prefix = id.slice(0, 8);
        return memories.some((m) => m.id !== id && m.id.startsWith(prefix)) ? id : prefix;
      });
    },
    remove: async (id: string) => {
      if (!/^[a-f0-9-]{6,36}$/i.test(id)) return false;
      const sql = db();
      const rows = await sql`with matches as (
          select id from public.agent_memories where agent_id = ${this.r.agentId} and user_id = ${this.r.userId}
            and id::text like ${id.toLowerCase() + '%'} limit 2
        )
        delete from public.agent_memories where id in (select id from matches)
          and (select count(*) from matches) = 1 and ${this.holds(sql)} returning id`;
      if (!rows.length) await this.assertLease();
      return rows.length > 0;
    },
  };

  /**
   * memory.add_lesson: a line at the end of the agent's playbook, unless the exact same line is already there
   * (ignoring case and leading `- `) or the playbook would go over its 8,000 characters. Only while holding the lease.
   */
  async addLesson(lesson: string): Promise<'added' | 'duplicate' | 'full'> {
    const sql = db();
    const clean = await this.scrub(lesson);
    const line = `- ${clean}`;
    const hasLine = sql`exists (
      select 1 from unnest(string_to_array(playbook, E'\n')) as l
      where lower(btrim(regexp_replace(l, '^\\s*-\\s*', ''))) = lower(${clean})
    )`;
    const [row] = await sql`
      update public.agents set playbook = case when playbook = '' then ${line} else playbook || E'\n' || ${line} end
      where id = ${this.r.agentId}::uuid and user_id = ${this.r.userId}::uuid
        and not ${hasLine}
        and (case when playbook = '' then char_length(${line}) else char_length(playbook) + char_length(${line}) + 1 end) <= ${PLAYBOOK_MAX_CHARS}
        and ${this.holds(sql)}
      returning id`;
    if (row) return 'added';
    await this.assertLease();
    const [a] = await sql`select ${hasLine} as dup from public.agents where id = ${this.r.agentId}::uuid and user_id = ${this.r.userId}::uuid`;
    return a?.dup ? 'duplicate' : 'full';
  }

  /** task.update_goal: the goal this task is for gets the agent's steps, note and (done) status. */
  async updateGoal(u: GoalUpdate): Promise<{ ok: true } | { error: string }> {
    const sql = db();
    const clean = await this.scrub(u);
    const rows = await sql`
      update public.goals set steps = ${sql.json(clean.steps as unknown as Json)},
        note = coalesce(${clean.note ?? null}, note),
        status = case when ${clean.status ?? null}::text = 'done' then 'done' when ${clean.status ?? null}::text = 'active' and status = 'done' then 'active' else status end,
        next_check_in = case
          when ${clean.status ?? null}::text = 'done' then null
          when ${clean.status ?? null}::text = 'active' and status = 'done' then
            case check_in when 'daily' then now() + interval '1 day' when 'weekly' then now() + interval '7 days' else null end
          else next_check_in end
      where session_id = ${this.r.sessionId}::uuid and user_id = ${this.r.userId}::uuid and ${this.holds(sql)}
        and not (${clean.status ?? null}::text = 'active' and status = 'done' and (select count(*) from public.goals where user_id = ${this.r.userId}::uuid and status <> 'done') >= 20)
      returning id`;
    if (rows.length) return { ok: true };
    await this.assertLease();
    const [g] = await sql`select status from public.goals where session_id = ${this.r.sessionId}::uuid and user_id = ${this.r.userId}::uuid`;
    if (g && clean.status === 'active' && g.status === 'done') return { error: 'The user already has 20 open goals; they need to close or delete one before reopening this one.' };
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
