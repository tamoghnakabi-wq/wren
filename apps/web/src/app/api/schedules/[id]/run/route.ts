import { requireUser } from '@/lib/auth';
import { db } from '@/lib/db';
import { json, notFound, route, uuid } from '@/lib/http';
import { startTask } from '@/lib/runs';

export const maxDuration = 60;

// A one-off is consumed by startTask in the same transaction as the run. Until then it can be
// edited or cancelled, and a failure to start leaves it exactly as it was.
export const POST = route<{ params: Promise<{ id: string }> }>(async (req, ctx) => {
  const user = await requireUser(req);
  const id = uuid.parse((await ctx.params).id);
  const sql = db();
  const [s] = await sql`select *, updated_at::text as revision from public.schedules where id = ${id} and user_id = ${user.id}`;
  if (!s) notFound('Schedule not found.');
  const r = await startTask({
    userId: user.id, agentId: s.agent_id, text: s.prompt, trigger: 'schedule', scheduleId: s.id,
    scheduleName: s.name, scheduleOnce: !s.cron, scheduleRevision: s.revision,
  });
  if (s.cron) await sql`update public.schedules set last_run_at = now(), last_session_id = ${r.sessionId} where id = ${id} and cron is not null`;
  return json(r, 201);
});
