import { z } from 'zod';
import { accessToken, HttpError, requireUser } from '@/lib/auth';
import { db } from '@/lib/db';
import { revokeDevice } from '@/lib/devices';
import { body, json, route } from '@/lib/http';
import { changePassword } from '@/lib/mfa';

// Choose a new password (after a reset link, or from a signed-in session). Accounts with two-step
// sign-in confirm it's them first (a second step in the last few minutes). With email codes on this
// is the only way to change the password: Supabase Auth's own endpoint refuses it (migration 0010).
export const POST = route(async (req) => {
  const user = await requireUser(req);
  const s = user.mfa!;
  if (s.method !== 'none' && !s.stepUpUntil) throw new HttpError(403, 'Confirm it’s you to continue.', 'step_up_required');
  const { password } = await body(req, z.object({ password: z.string().min(8).max(200) }));
  const token = await accessToken(req);
  if (!token) throw new HttpError(401, 'Sign in required.', 'unauthenticated');
  // Signed in with a reset link from the address's mail, not with the password or as the guest this account was.
  const byLink = !!user.amr?.length && !user.amr.some((m) => ['password', 'anonymous', 'email_change'].includes(m.method));
  try {
    await changePassword(user, token, password, s.facts.email);
  } catch (e) {
    // The new password may have gone through before, and only what comes after it failed: that is made up for here.
    if (byLink && e instanceof HttpError && e.code === 'same_password') await endGuestsAccess(user.id);
    throw e;
  }
  return json({ ok: true, ...(byLink ? await endGuestsAccess(user.id) : { unlinked: 0, paused: 0 }) });
});

/**
 * An account that began without one: somebody used it, on their own computers, before anyone showed that the address is
 * theirs. That can have been someone else who typed this address. So when its owner takes it over through their mail, a
 * new password alone isn't enough: linked computers and start links would still get in. Theirs are a minute to link again.
 */
async function endGuestsAccess(userId: string): Promise<{ unlinked: number; paused: number }> {
  const sql = db();
  const [p] = await sql`select guest_until from public.profiles where id = ${userId}`;
  if (!p?.guest_until) return { unlinked: 0, paused: 0 };
  // A computer that was allowed but hasn't fetched its sign-in yet: first these, so one fetching it right now is in the list below.
  await sql`update public.device_pairings set expires_at = now() where user_id = ${userId} and delivered_at is null and expires_at > now()`;
  const links = await sql`update public.start_links set paused = true where user_id = ${userId} and not paused returning id`;
  const devices = await sql`select id from public.devices where user_id = ${userId} and revoked_at is null`;
  for (const d of devices) await revokeDevice(d.id);
  // Done once: what is linked from here on is linked by whoever has the address and the new password.
  await sql`update public.profiles set guest_until = null where id = ${userId}`;
  return { unlinked: devices.length, paused: links.length };
}
