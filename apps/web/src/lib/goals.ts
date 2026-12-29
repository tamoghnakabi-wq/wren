import { cleanSteps, GOAL_NOTE_CHARS, type GoalInfo, type GoalStep } from '@wren/core';
import { HttpError } from './auth';
import { db, type Json } from './db';
import { startTask } from './runs';

// Goals (Goals page, /api/goals): something the user works towards with one agent. Creating one starts its task
// (the goal's own conversation, `goals.session_id`); the agent keeps the steps current with task.update_goal, the
// user can tick them, and the cron carries the task on every day or week (`checkInGoals`).

export const CHECK_INS = ['none', 'daily', 'weekly'] as const;
export type CheckIn = (typeof CHECK_INS)[number];
/** Goals per account that aren't done. */
export const MAX_OPEN_GOALS = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

/** When the next check-in is due: a day or a week from `from`, or never. */
export function nextCheckIn(checkIn: CheckIn, from = new Date()): Date | null {
  return checkIn === 'daily' ? new Date(from.getTime() + DAY_MS) : checkIn === 'weekly' ? new Date(from.getTime() + 7 * DAY_MS) : null;
}

/** The goal's first message, as the user's own words. */
export function goalStartText(title: string, details: string): string {
  return `My goal: ${title}${details.trim() ? `\n\n${details.trim()}` : ''}\n\nHelp me get there: break it into a short list of concrete steps, then start on the first.`;
}

/** What a check-in says (a message in the goal's task, sent on the user's behalf by the schedule). */
export function checkInText(title: string): string {
  return `Check-in on my goal "${title}": where do things stand? Update the steps, then tell me what's next.`;
}

interface GoalRow {
  id: string;
  title: string;
  details: string;
  steps: unknown;
  status: string;
  note: string;
}
export const goalInfo = (g: GoalRow): GoalInfo => ({ title: g.title, details: g.details, steps: cleanSteps(g.steps), status: g.status, note: g.note || undefined });

export async function createGoal(userId: string, i: { agentId: string; title: string; details: string; checkIn: CheckIn }): Promise<{ goalId: string; sessionId: string }> {
  const sql = db();
  const title = i.title.replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!title) throw new HttpError(400, 'Give the goal a name.', 'invalid');
  const [agent] = await sql`select id from public.agents where id = ${i.agentId} and user_id = ${userId} and archived_at is null`;
  if (!agent) throw new HttpError(404, 'Agent not found.', 'not_found');
  const g = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${'wren-goals:' + userId}))`;
    const [row] = await tx`
      insert into public.goals (user_id, agent_id, title, details, check_in, next_check_in)
      select ${userId}::uuid, ${i.agentId}::uuid, ${title}, ${i.details.trim().slice(0, 4000)}, ${i.checkIn}, ${nextCheckIn(i.checkIn)}
      where (select count(*) from public.goals where user_id = ${userId}::uuid and status <> 'done') < ${MAX_OPEN_GOALS}
      returning id`;
    return row;
  });
  if (!g) throw new HttpError(429, `You have ${MAX_OPEN_GOALS} goals on the go. Mark one done or delete it first.`, 'too_many');
  try {
    const t = await startTask({ userId, agentId: i.agentId, text: goalStartText(title, i.details), goalId: g.id as string });
    return { goalId: g.id as string, sessionId: t.sessionId };
  } catch (e) {
    await sql`delete from public.goals where id = ${g.id}`.catch(() => {});
    throw e;
  }
}

/** The user's changes from the Goals page (ticking steps, pausing, check-ins, the name). */
export async function updateGoal(userId: string, id: string, p: { steps?: unknown; status?: 'active' | 'paused' | 'done'; checkIn?: CheckIn; title?: string; details?: string }): Promise<void> {
  const sql = db();
  const steps: GoalStep[] | null = p.steps === undefined ? null : cleanSteps(p.steps);
  let title: string | null = null;
  if (p.title !== undefined) {
    title = p.title.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!title) throw new HttpError(400, 'Give the goal a name.', 'invalid');
  }
  const reopening = p.status === 'active' || p.status === 'paused';
  const result = await sql.begin(async (tx) => {
    if (reopening) await tx`select pg_advisory_xact_lock(hashtext(${'wren-goals:' + userId}))`;
    const [cur] = await tx`select status from public.goals where id = ${id} and user_id = ${userId} for update`;
    if (!cur) return 'not_found' as const;
    if (reopening && cur.status === 'done') {
      const [{ n }] = await tx`select count(*)::int as n from public.goals where user_id = ${userId}::uuid and status <> 'done'`;
      if (n >= MAX_OPEN_GOALS) return 'too_many' as const;
    }
    await tx`
      update public.goals set
        steps = coalesce(${steps === null ? null : tx.json(steps as unknown as Json)}, steps),
        status = coalesce(${p.status ?? null}, status),
        check_in = coalesce(${p.checkIn ?? null}, check_in),
        title = coalesce(${title}, title),
        details = coalesce(${p.details === undefined ? null : p.details.trim().slice(0, 4000)}, details),
        next_check_in = case
          when coalesce(${p.status ?? null}, status) <> 'active' then null
          when ${p.checkIn ?? null}::text is not null or (${p.status ?? null}::text = 'active' and status <> 'active') then
            case coalesce(${p.checkIn ?? null}, check_in) when 'daily' then now() + interval '1 day' when 'weekly' then now() + interval '7 days' else null end
          else next_check_in end
      where id = ${id} and user_id = ${userId}`;
    return 'ok' as const;
  });
  if (result === 'not_found') throw new HttpError(404, 'Goal not found.', 'not_found');
  if (result === 'too_many') throw new HttpError(429, `You have ${MAX_OPEN_GOALS} goals on the go. Mark one done or delete it first.`, 'too_many');
}

/** The goal a task is for, if any (for its context and for offering task.update_goal). */
export async function goalForSession(userId: string, sessionId: string): Promise<GoalInfo | null> {
  const [g] = await db()`select id, title, details, steps, status, note from public.goals where session_id = ${sessionId} and user_id = ${userId}`;
  return g ? goalInfo(g as unknown as GoalRow) : null;
}

type GoalCheckIn = { id: string; user_id: string; agent_id: string; session_id: string | null; title: string; revision: string };

async function startCheckIn(g: GoalCheckIn) {
  if (!g.session_id) throw new HttpError(409, 'This goal’s task was deleted. Delete the goal and set it again.', 'no_task');
  const t = await startTask({
    userId: g.user_id, agentId: g.agent_id, sessionId: g.session_id, text: checkInText(g.title), trigger: 'schedule',
    scheduleName: `Check-in: ${g.title}`, checkIn: { id: g.id, revision: g.revision },
  });
  return { sessionId: t.sessionId };
}

/** A manual check-in uses the same session and goal locks as the automatic one. */
export async function checkInNow(userId: string, goalId: string): Promise<{ sessionId: string }> {
  const [g] = await db()<GoalCheckIn[]>`select id, user_id, agent_id, session_id, title, updated_at::text as revision
    from public.goals where id = ${goalId} and user_id = ${userId}`;
  if (!g) throw new HttpError(404, 'Goal not found.', 'not_found');
  return startCheckIn(g);
}

/** Only advance a due check-in together with queuing its task. A busy task can wait until the next pass. */
export async function checkInGoals(until: number, limit = 20): Promise<{ started: number; failed: number }> {
  const sql = db();
  let started = 0;
  let failed = 0;
  if (Date.now() >= until) return { started, failed };
  const due = await sql<GoalCheckIn[]>`
    select id, user_id, agent_id, session_id, title, updated_at::text as revision from public.goals
    where status = 'active' and check_in <> 'none' and next_check_in <= now() and session_id is not null
      and not exists (
        select 1 from public.runs r where r.session_id = goals.session_id and r.status in ('queued', 'running', 'paused', 'waiting')
      )
    order by exists (select 1 from public.guest_usage g where g.user_id = goals.user_id), next_check_in limit ${limit}`;
  for (const g of due) {
    if (Date.now() >= until) break;
    try {
      await startCheckIn(g);
      started++;
    } catch (e) {
      if (e instanceof HttpError && (e.code === 'check_in_busy' || e.code === 'check_in_changed')) continue;
      const [paused] = await sql`update public.goals set status = 'paused', next_check_in = null,
          note = ${`Check-ins paused: ${(e as Error).message}`.slice(0, GOAL_NOTE_CHARS)}
        where id = ${g.id} and updated_at = ${g.revision}::text::timestamptz returning id`;
      if (paused) failed++;
    }
  }
  return { started, failed };
}
