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
  const [g] = await sql`
    insert into public.goals (user_id, agent_id, title, details, check_in, next_check_in)
    select ${userId}::uuid, ${i.agentId}::uuid, ${title}, ${i.details.trim().slice(0, 4000)}, ${i.checkIn}, ${nextCheckIn(i.checkIn)}
    where (select count(*) from public.goals where user_id = ${userId}::uuid and status <> 'done') < ${MAX_OPEN_GOALS}
    returning id`;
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
  const title = p.title === undefined ? null : p.title.replace(/\s+/g, ' ').trim().slice(0, 200) || null;
  const rows = await sql`
    update public.goals set
      steps = coalesce(${steps === null ? null : sql.json(steps as unknown as Json)}, steps),
      status = coalesce(${p.status ?? null}, status),
      check_in = coalesce(${p.checkIn ?? null}, check_in),
      title = coalesce(${title}, title),
      details = coalesce(${p.details === undefined ? null : p.details.trim().slice(0, 4000)}, details),
      next_check_in = case
        when coalesce(${p.status ?? null}, status) <> 'active' then null
        when ${p.checkIn ?? null}::text is not null or (${p.status ?? null}::text = 'active' and status <> 'active') then
          case coalesce(${p.checkIn ?? null}, check_in) when 'daily' then now() + interval '1 day' when 'weekly' then now() + interval '7 days' else null end
        else next_check_in end
    where id = ${id} and user_id = ${userId}
    returning id`;
  if (!rows.length) throw new HttpError(404, 'Goal not found.', 'not_found');
}

/** The goal a task is for, if any (for its context and for offering task.update_goal). */
export async function goalForSession(userId: string, sessionId: string): Promise<GoalInfo | null> {
  const [g] = await db()`select id, title, details, steps, status, note from public.goals where session_id = ${sessionId} and user_id = ${userId}`;
  return g ? goalInfo(g as unknown as GoalRow) : null;
}

/** Check in on one goal now: its task carries on with the check-in message. */
export async function checkInNow(userId: string, goalId: string): Promise<{ sessionId: string }> {
  const sql = db();
  const [g] = await sql`select id, agent_id, session_id, title, check_in from public.goals where id = ${goalId} and user_id = ${userId}`;
  if (!g) throw new HttpError(404, 'Goal not found.', 'not_found');
  if (!g.session_id) throw new HttpError(409, 'This goal’s task was deleted. Delete the goal and set it again.', 'no_task');
  const t = await startTask({ userId, agentId: g.agent_id as string, sessionId: g.session_id as string, text: checkInText(g.title as string), trigger: 'schedule', scheduleName: `Check-in: ${g.title}` });
  await sql`update public.goals set last_check_in = now(), next_check_in = case check_in when 'daily' then now() + interval '1 day' when 'weekly' then now() + interval '7 days' else null end where id = ${goalId} and status = 'active'`;
  return { sessionId: t.sessionId };
}

/**
 * The cron's `goals` stage: carry on each active goal whose check-in is due. A goal is claimed by moving its next
 * check-in on first (skip-locked, so two crons never both take it), then its task gets the check-in message; one
 * that can't (its agent removed, its computer unlinked) is paused with the reason in its note.
 */
export async function checkInGoals(until: number, limit = 20): Promise<{ started: number; failed: number }> {
  const sql = db();
  const due = await sql`
    update public.goals g set last_check_in = now(),
      next_check_in = case g.check_in when 'daily' then now() + interval '1 day' else now() + interval '7 days' end
    where g.id in (
      select id from public.goals where status = 'active' and check_in <> 'none' and next_check_in <= now() and session_id is not null
      order by next_check_in limit ${limit} for update skip locked)
    returning g.id, g.user_id, g.agent_id, g.session_id, g.title`;
  let started = 0;
  let failed = 0;
  for (const g of due) {
    if (Date.now() > until) break;
    try {
      await startTask({ userId: g.user_id as string, agentId: g.agent_id as string, sessionId: g.session_id as string, text: checkInText(g.title as string), trigger: 'schedule', scheduleName: `Check-in: ${g.title}` });
      started++;
    } catch (e) {
      failed++;
      await sql`update public.goals set status = 'paused', next_check_in = null, note = ${`Check-ins paused: ${(e as Error).message}`.slice(0, GOAL_NOTE_CHARS)} where id = ${g.id}`.catch(() => {});
    }
  }
  return { started, failed };
}
