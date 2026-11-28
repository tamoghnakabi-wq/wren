import { z } from 'zod';
import { requireUser } from '@/lib/auth';
import { db } from '@/lib/db';
import { CHECK_INS, updateGoal } from '@/lib/goals';
import { body, json, route, uuid } from '@/lib/http';

type Ctx = { params: Promise<{ id: string }> };

// The user's changes on the Goals page: ticking steps, pausing or finishing it, how often to check in, its name.
const Schema = z.object({
  steps: z.array(z.object({ text: z.string().max(400), done: z.boolean() })).max(30).optional(),
  status: z.enum(['active', 'paused', 'done']).optional(),
  checkIn: z.enum(CHECK_INS).optional(),
  title: z.string().max(200).optional(),
  details: z.string().max(4000).optional(),
});

export const PATCH = route<Ctx>(async (req, ctx) => {
  const user = await requireUser(req);
  const id = uuid.parse((await ctx.params).id);
  await updateGoal(user.id, id, await body(req, Schema));
  return json({ ok: true });
});

// The goal only: its task stays with the user's other tasks.
export const DELETE = route<Ctx>(async (req, ctx) => {
  const user = await requireUser(req);
  const id = uuid.parse((await ctx.params).id);
  await db()`delete from public.goals where id = ${id} and user_id = ${user.id}`;
  return json({ ok: true });
});
