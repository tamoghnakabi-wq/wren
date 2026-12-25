import { z } from 'zod';
import { requireUser } from '@/lib/auth';
import { keepAnswer } from '@/lib/compare';
import { body, json, route, uuid } from '@/lib/http';

export const maxDuration = 60;

/** Keep one of two compared answers (`keep`: its task), or bring both back (`keep: null`). */
export const POST = route<{ params: Promise<{ id: string }> }>(async (req, ctx) => {
  const user = await requireUser(req);
  const id = uuid.parse((await ctx.params).id);
  const { keep } = await body(req, z.object({ keep: uuid.nullable() }));
  await keepAnswer(user.id, id, keep);
  return json({ ok: true });
});
