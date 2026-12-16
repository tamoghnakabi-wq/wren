import { z } from 'zod';
import { requireUser } from '@/lib/auth';
import { db } from '@/lib/db';
import { body, json, route } from '@/lib/http';
import { desktopBrowserPlatform, isPushServiceEndpoint } from '@/lib/notify';

const Sub = z.object({ endpoint: z.string().url().max(1000), keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }) });

const DeleteBody = z
  .object({
    endpoint: z.string().max(1000).optional(),
    id: z.string().uuid().optional(),
  })
  .refine((v) => !!(v.endpoint || v.id), 'Specify endpoint or id.');

/** Friendly browser + OS label from the stored User-Agent (never exposes raw endpoints). */
export function describePushSubscription(userAgent: string | null | undefined, endpoint: string): string {
  const ua = userAgent ?? '';
  let browser = '';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome';
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';
  else if (/push\.apple\.com/i.test(endpoint)) browser = 'Safari';
  else if (/notify\.windows\.com/i.test(endpoint)) browser = 'Edge';
  else if (/mozilla\.com/i.test(endpoint)) browser = 'Firefox';
  else if (/fcm\.googleapis\.com/i.test(endpoint)) browser = 'Chrome';
  else browser = 'Browser';

  let os = '';
  if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Linux/i.test(ua)) os = 'Linux';
  return os ? `${browser} on ${os}` : browser;
}

export const GET = route(async (req) => {
  const user = await requireUser(req);
  const rows = await db()`
    select id, endpoint, user_agent, created_at, last_used_at
    from public.push_subscriptions
    where user_id = ${user.id}
    order by coalesce(last_used_at, created_at) desc`;
  return json({
    subscriptions: rows.map((r) => ({
      id: r.id as string,
      endpoint: r.endpoint as string,
      label: describePushSubscription(r.user_agent as string | null, r.endpoint as string),
      platform: desktopBrowserPlatform(r.user_agent as string | null),
      created_at: r.created_at as string,
      last_used_at: (r.last_used_at as string | null) ?? null,
    })),
  });
});

export const POST = route(async (req) => {
  const user = await requireUser(req);
  const s = await body(req, Sub);
  if (!isPushServiceEndpoint(s.endpoint)) return json({ error: 'That isn’t a supported browser push service.' }, 400);
  // Another account can only take over an endpoint from the same browser subscription (same keys),
  // e.g. after signing out and in as someone else on that browser. The row is tied to this sign-in:
  // pushes go to it only while the sign-in is live (W-199, `wren_push_targets`), and the app
  // registers again on each visit, which moves it to the browser's current sign-in.
  const rows = await db()`
    insert into public.push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, session_id)
    values (${user.id}, ${s.endpoint}, ${s.keys.p256dh}, ${s.keys.auth}, ${req.headers.get('user-agent')?.slice(0, 300) ?? null}, ${user.sessionId ?? null})
    on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, user_agent = excluded.user_agent, session_id = excluded.session_id
    where push_subscriptions.user_id = excluded.user_id or (push_subscriptions.p256dh = excluded.p256dh and push_subscriptions.auth = excluded.auth)
    returning id`;
  if (!rows.length) return json({ error: 'This push subscription belongs to another account.' }, 409);
  return json({ ok: true });
});

// Sign-out calls this first. It only ever stops deliveries, so it also works for a sign-in that
// hasn't finished two-step sign-in (its "Sign out and use another account").
export const DELETE = route(async (req) => {
  const user = await requireUser(req, { mfa: 'skip' });
  const { endpoint, id } = await body(req, DeleteBody);
  if (id) {
    await db()`delete from public.push_subscriptions where user_id = ${user.id} and id = ${id}::uuid`;
  } else {
    await db()`delete from public.push_subscriptions where user_id = ${user.id} and endpoint = ${endpoint!}`;
  }
  return json({ ok: true });
});
