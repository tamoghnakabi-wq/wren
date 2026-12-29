import { z } from 'zod';
import { HttpError, requireUser } from '@/lib/auth';
import { db } from '@/lib/db';
import { assertAgentWorks } from '@/lib/guest';
import { body, json, notFound, route } from '@/lib/http';
import { MAX_START_LINKS, newAddress } from '@/lib/start-links';

// A new start link. Its address is in this answer only: Wren keeps just its hash.
const Schema = z.object({ agentId: z.string().uuid(), name: z.string().trim().min(1).max(80), instructions: z.string().trim().max(4000).default('') });

export const POST = route(async (req) => {
  const user = await requireUser(req);
  const b = await body(req, Schema);
  const sql = db();
  const made = await sql.begin(async (tx) => {
    // The account's row is locked, so two at once can't both be the last one allowed.
    await tx`select id from public.profiles where id = ${user.id} for no key update`;
    const [agent] = await tx`select id, runtime, model from public.agents where id = ${b.agentId} and user_id = ${user.id} and archived_at is null`;
    if (!agent) notFound('Agent not found.');
    assertAgentWorks(user, agent);
    const [{ n }] = await tx`select count(*)::int as n from public.start_links where user_id = ${user.id}`;
    if (n >= MAX_START_LINKS) throw new HttpError(400, `You can have up to ${MAX_START_LINKS} start links. Delete one you don’t use first.`, 'too_many');
    const [l] = await tx`insert into public.start_links (user_id, agent_id, name, instructions) values (${user.id}, ${b.agentId}, ${b.name}, ${b.instructions}) returning *`;
    return { link: l, address: await newAddress(l.id, tx) };
  });
  return json(made, 201);
});
