import { z } from 'zod';
import { requireUser } from '@/lib/auth';
import { db } from '@/lib/db';
import { body, json, notFound, route, uuid } from '@/lib/http';
import { newAddress } from '@/lib/start-links';

type Ctx = { params: Promise<{ id: string }> };

/** `newAddress`: a new address in place of the old one, which stops working at once. */
const Schema = z.object({ name: z.string().trim().min(1).max(80).optional(), instructions: z.string().trim().max(4000).optional(), paused: z.boolean().optional(), newAddress: z.literal(true).optional() });

export const PATCH = route<Ctx>(async (req, ctx) => {
  const user = await requireUser(req);
  const id = uuid.parse((await ctx.params).id);
  const b = await body(req, Schema);
  const [link] = await db()`
    update public.start_links set name = coalesce(${b.name ?? null}, name), instructions = coalesce(${b.instructions ?? null}, instructions), paused = coalesce(${b.paused ?? null}, paused)
    where id = ${id} and user_id = ${user.id} returning *`;
  if (!link) notFound('Link not found.');
  return json({ link, address: b.newAddress ? await newAddress(id) : undefined });
});

export const DELETE = route<Ctx>(async (req, ctx) => {
  const user = await requireUser(req);
  const id = uuid.parse((await ctx.params).id);
  const [gone] = await db()`delete from public.start_links where id = ${id} and user_id = ${user.id} returning id`;
  if (!gone) notFound('Link not found.');
  return json({ ok: true });
});
