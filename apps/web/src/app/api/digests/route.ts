import { HttpError, requireUser } from '@/lib/auth';
import { makeDigest } from '@/lib/digest';
import { json, route } from '@/lib/http';

export const maxDuration = 30;

/** "Make one now": today's summary so far, without a notification. Tomorrow's carries on from it. */
export const POST = route(async (req) => {
  const user = await requireUser(req);
  const d = await makeDigest(user.id);
  if (!d) throw new HttpError(500, 'Couldn’t make the summary. Try again.', 'failed');
  return json({ id: d.id, day: d.day, quiet: !!d.data.quiet });
});
