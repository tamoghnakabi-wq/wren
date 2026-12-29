import { HttpError, requireUser } from '@/lib/auth';
import { db } from '@/lib/db';
import { makeDigest } from '@/lib/digest';
import { json, route } from '@/lib/http';

export const maxDuration = 30;

/** "Make one now": today's summary so far, without a notification. Tomorrow's carries on from it. */
export const POST = route(async (req) => {
  const user = await requireUser(req);
  // The database always lets in the one a day the cron makes; asked for by hand, it needs room like anything else (0023).
  const [r] = await db()`select public.wren_guest_refusal(${user.id}) as why`;
  if (r?.why) throw new HttpError(403, r.why, 'account_needed');
  // Pressed again right away: the one just made.
  const [last] = await db()`select id, day::text as day, data->>'quiet' as quiet from public.digests where user_id = ${user.id} and created_at > now() - interval '15 seconds' order by created_at desc limit 1`;
  if (last) return json({ id: last.id, day: last.day, quiet: last.quiet === 'true' });
  const d = await makeDigest(user.id);
  if (!d) throw new HttpError(500, 'Couldn’t make the summary. Try again.', 'failed');
  return json({ id: d.id, day: d.day, quiet: !!d.data.quiet });
});
