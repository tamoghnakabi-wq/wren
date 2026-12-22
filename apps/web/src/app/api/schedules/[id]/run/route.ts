import { HttpError, requireUser } from '@/lib/auth';
import { db } from '@/lib/db';
import { json, notFound, route, uuid } from '@/lib/http';
import { startTask } from '@/lib/runs';

export const maxDuration = 60;

// "Run now" for a schedule (a one-off one is claimed atomically and deleted once its task has started).
export const POST = route<{ params: Promise<{ id: string }> }>(async (req, ctx) => {
  const user = await requireUser(req);
  const id = uuid.parse((await ctx.params).id);
  const sql = db();
  const s = await sql.begin(async (tx) => {
    const [row] = await tx`select * from public.schedules where id = ${id} and user_id = ${user.id} for update`;
    if (!row) return null;
    if (row.run_at) {
      // Switch a one-off off while starting so double-clicks or the cron can't start it twice.
      if (!row.enabled && row.last_run_at) throw new HttpError(409, 'This reminder was already started.', 'conflict');
      await tx`update public.schedules set enabled = false, next_run_at = null, last_run_at = now() where id = ${id}`;
    }
    return row;
  });
  if (!s) notFound('Schedule not found.');
  const r = await startTask({ userId: user.id, agentId: s.agent_id, text: s.prompt, trigger: 'schedule', scheduleId: s.id, scheduleName: s.name, scheduleOnce: !s.cron }).catch(async (e) => {
    // Nothing started (its computer was unlinked, no model chosen): a one-off goes back to how it was, so it still
    // starts at its time and can be started again. It stayed off and "already started" (2026-12-22 audit).
    if (s.run_at) await sql`update public.schedules set enabled = ${s.enabled}, next_run_at = ${s.next_run_at}, last_run_at = ${s.last_run_at} where id = ${id} and run_at is not null and not enabled`;
    throw e;
  });
  // A one-off schedule started now is done; a repeating one notes its run.
  if (s.run_at) await sql`delete from public.schedules where id = ${id} and run_at is not null`;
  else await sql`update public.schedules set last_run_at = now(), last_session_id = ${r.sessionId} where id = ${id}`;
  return json(r, 201);
});
