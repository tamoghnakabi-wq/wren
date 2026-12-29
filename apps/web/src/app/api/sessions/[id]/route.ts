import { z } from 'zod';
import { requireUser } from '@/lib/auth';
import { db } from '@/lib/db';
import { body, json, notFound, route, uuid } from '@/lib/http';
import { setTaskModel, taskTx } from '@/lib/runs';
import { TaskModelSchema } from '@/lib/agents';

type Ctx = { params: Promise<{ id: string }> };

export const PATCH = route<Ctx>(async (req, ctx) => {
  const user = await requireUser(req);
  const id = uuid.parse((await ctx.params).id);
  const b = await body(req, z.object({ title: z.string().trim().min(1).max(120).optional(), archived: z.boolean().optional(), model: TaskModelSchema.nullable().optional() }));
  if (b.model !== undefined) {
    const model = await setTaskModel(user.id, id, b.model);
    if (b.title === undefined && b.archived === undefined) return json({ id, model });
  }
  const sql = db();
  const [s] = await sql`
    update public.sessions set
      title = coalesce(${b.title ?? null}, title),
      archived_at = case when ${b.archived ?? null}::boolean is null then archived_at when ${b.archived ?? false} then now() else null end
    where id = ${id} and user_id = ${user.id} returning id, title, archived_at`;
  if (!s) notFound('Task not found.');
  return json(s);
});

export const DELETE = route<Ctx>(async (req, ctx) => {
  const user = await requireUser(req);
  const id = uuid.parse((await ctx.params).id);
  const outcome = await taskTx(async (tx) => {
    const [session] = await tx`select id from public.sessions where id = ${id} and user_id = ${user.id} for no key update`;
    if (!session) return 'missing' as const;
    const active = await tx`select 1 from public.runs where session_id = ${id} and user_id = ${user.id} and status in ('queued', 'running', 'waiting', 'paused') limit 1`;
    if (active.length) return 'active' as const;
    await tx`delete from public.sessions where id = ${id} and user_id = ${user.id}`;
    return 'deleted' as const;
  });
  if (outcome === 'missing') notFound('Task not found.');
  if (outcome === 'active') return json({ error: 'Stop the task before deleting it.' }, 409);
  return json({ ok: true });
});
