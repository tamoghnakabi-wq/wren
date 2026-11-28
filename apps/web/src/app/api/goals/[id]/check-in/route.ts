import { requireUser } from '@/lib/auth';
import { checkInNow } from '@/lib/goals';
import { json, route, uuid } from '@/lib/http';

export const maxDuration = 30;

// "Check in now": the goal's task carries on with the check-in message.
export const POST = route<{ params: Promise<{ id: string }> }>(async (req, ctx) => {
  const user = await requireUser(req);
  const id = uuid.parse((await ctx.params).id);
  return json(await checkInNow(user.id, id));
});
