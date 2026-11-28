import { z } from 'zod';
import { PLAYBOOK_MAX_CHARS } from '@wren/core';
import { requireUser } from '@/lib/auth';
import { db } from '@/lib/db';
import { body, json, notFound, route, uuid } from '@/lib/http';

// The agent's playbook (what it wrote down about how to work here, memory.add_lesson), as the user edits it on
// the agent's page. Given with every new task of that agent.
const Schema = z.object({ playbook: z.string().max(PLAYBOOK_MAX_CHARS) });

export const PUT = route<{ params: Promise<{ id: string }> }>(async (req, ctx) => {
  const user = await requireUser(req);
  const id = uuid.parse((await ctx.params).id);
  const b = await body(req, Schema);
  const text = b.playbook.replace(/\r\n?/g, '\n').trim();
  const [a] = await db()`update public.agents set playbook = ${text} where id = ${id} and user_id = ${user.id} and archived_at is null returning id`;
  if (!a) notFound('Agent not found.');
  return json({ ok: true });
});
