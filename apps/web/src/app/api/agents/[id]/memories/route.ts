import { z } from 'zod';
import { requireUser } from '@/lib/auth';
import { db } from '@/lib/db';
import { body, json, notFound, route, uuid } from '@/lib/http';
import { HttpError } from '@/lib/auth';

// Memories the user adds themself: one, or the ones they kept from "Bring over what another AI knows" (pasted from
// ChatGPT, Claude or Gemini and checked one by one on the agent's Memory tab before saving).
const MAX_MEMORIES = 200;
const Schema = z.object({ facts: z.array(z.string().trim().min(1).max(600)).min(1).max(40) });

export const POST = route<{ params: Promise<{ id: string }> }>(async (req, ctx) => {
  const user = await requireUser(req);
  const id = uuid.parse((await ctx.params).id);
  const b = await body(req, Schema);
  const seen = new Set<string>();
  const facts: string[] = [];
  for (const raw of b.facts) {
    const f = raw.replace(/\s+/g, ' ').trim();
    const k = f.toLowerCase();
    if (!f || seen.has(k)) continue;
    seen.add(k);
    facts.push(f);
  }
  const sql = db();
  const added = await sql.begin(async (tx) => {
    const [agent] = await tx`select id from public.agents where id = ${id} and user_id = ${user.id} and archived_at is null for no key update`;
    if (!agent) notFound('Agent not found.');
    const [n] = await tx`select count(*)::int as n from public.agent_memories where agent_id = ${id}`;
    const have = new Set((await tx`select lower(content) as c from public.agent_memories where agent_id = ${id}`).map((r) => r.c as string));
    const fresh = facts.filter((f) => !have.has(f.toLowerCase()));
    if (n.n + fresh.length > MAX_MEMORIES) throw new HttpError(429, `An agent keeps up to ${MAX_MEMORIES} memories; this one has ${n.n}. Remove some first.`, 'too_many');
    for (const f of fresh) await tx`insert into public.agent_memories (user_id, agent_id, content) values (${user.id}, ${id}, ${f})`;
    return fresh.length;
  });
  return json({ added, skipped: facts.length - added });
});
