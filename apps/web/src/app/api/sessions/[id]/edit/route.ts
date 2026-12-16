import { z } from 'zod';
import { requireUser } from '@/lib/auth';
import { body, json, route, uuid } from '@/lib/http';
import { editSessionMessage } from '@/lib/runs';

export const maxDuration = 60;

const Schema = z.object({
  seq: z.number().int().positive(),
  text: z.string().max(20000),
  regenerate: z.boolean().optional(),
});

export const POST = route<{ params: Promise<{ id: string }> }>(async (req, ctx) => {
  const user = await requireUser(req);
  const id = uuid.parse((await ctx.params).id);
  const b = await body(req, Schema);
  return json(await editSessionMessage({ userId: user.id, sessionId: id, seq: b.seq, text: b.text, regenerate: b.regenerate }), 200);
});
