import { requireUser } from '@/lib/auth';
import { db } from '@/lib/db';
import { json, route, uuid } from '@/lib/http';

// Take back an "Always allow" (Settings → Permissions): the agent is asked again next time.
export const DELETE = route<{ params: Promise<{ id: string }> }>(async (req, ctx) => {
  const user = await requireUser(req);
  const id = uuid.parse((await ctx.params).id);
  await db()`delete from public.approval_rules where id = ${id} and user_id = ${user.id}`;
  return json({ ok: true });
});
