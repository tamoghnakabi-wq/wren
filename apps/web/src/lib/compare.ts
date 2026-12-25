import { db } from './db';
import { HttpError } from './auth';
import { cancelRun, startTask, type StartTaskInput } from './runs';

// "Ask two agents": the same task goes to two of the user's agents at once, as two ordinary tasks that share a
// `compare_id`, and /app/compare/<id> shows both answers side by side. While comparing, both are told to answer
// without changing anything (they may be on the same computer). Keeping one puts the other away: stopped if it was
// still working, and archived, so nothing is lost and it can be brought back.

/** Start the same task with both agents. Both start, or neither does and the reason is thrown. */
export async function startCompare(i: Pick<StartTaskInput, 'userId' | 'agentId' | 'text' | 'attachments' | 'runtime' | 'deviceId'>, withAgentId: string): Promise<{ sessionId: string; runId: string; compareId: string }> {
  if (withAgentId === i.agentId) throw new HttpError(400, 'Choose two different agents to compare.', 'invalid');
  const names = await db()`select id, name from public.agents where user_id = ${i.userId} and archived_at is null and id = any(${[i.agentId, withAgentId]}::uuid[])`;
  const nameOf = (id: string) => names.find((a) => a.id === id)?.name as string | undefined;
  const [one, two] = [nameOf(i.agentId), nameOf(withAgentId)];
  if (!one || !two) throw new HttpError(404, 'Agent not found.', 'not_found');
  const compareId = crypto.randomUUID();
  const first = await startTask({ ...i, compare: { id: compareId, withAgent: two } });
  try {
    // Where the first one runs was the user's choice for that agent; the other runs where it usually does.
    await startTask({ userId: i.userId, agentId: withAgentId, text: i.text, attachments: i.attachments, compare: { id: compareId, withAgent: one } });
  } catch (e) {
    const sql = db();
    const ended = await cancelRun(i.userId, first.runId).catch(() => false);
    if (ended) await sql`delete from public.sessions where id = ${first.sessionId} and user_id = ${i.userId}`;
    else await sql`update public.sessions set archived_at = now(), compare_id = null where id = ${first.sessionId} and user_id = ${i.userId}`;
    if (e instanceof HttpError) throw new HttpError(e.status, `${two} couldn’t start, so neither did. ${e.message}`, e.code);
    throw e;
  }
  return { sessionId: first.sessionId, runId: first.runId, compareId };
}

/** Keep one answer (the others are stopped and archived), or with `null` bring them all back. */
export async function keepAnswer(userId: string, compareId: string, keep: string | null): Promise<void> {
  const sql = db();
  const tasks = await sql`select id from public.sessions where compare_id = ${compareId} and user_id = ${userId}`;
  if (!tasks.length || (keep && !tasks.some((t) => t.id === keep))) throw new HttpError(404, 'Task not found.', 'not_found');
  const others = keep ? tasks.filter((t) => t.id !== keep).map((t) => String(t.id)) : [];
  await sql`update public.sessions set archived_at = case when id = any(${others}::uuid[]) then coalesce(archived_at, now()) else null end
    where compare_id = ${compareId} and user_id = ${userId}`;
  if (!others.length) return;
  const going = await sql`select id from public.runs where session_id = any(${others}::uuid[]) and user_id = ${userId} and status in ('queued', 'running', 'waiting', 'paused')`;
  for (const r of going) await cancelRun(userId, String(r.id));
}
