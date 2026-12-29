import type postgres from 'postgres';
import webpush from 'web-push';
import { db } from './db';
import { env } from './env';

// Notifications: an in-app row (shown live through Realtime), a Web Push to every browser/phone
// subscribed from a sign-in that is still live, and a wake-up for the user's desktop apps.

let vapidReady = false;
function vapid() {
  if (vapidReady || !env.vapidPublic || !env.vapidPrivate) return vapidReady;
  webpush.setVapidDetails(env.vapidSubject, env.vapidPublic, env.vapidPrivate);
  vapidReady = true;
  return true;
}

export interface NotifyInput {
  userId: string;
  kind: string;
  title: string;
  body?: string;
  url?: string;
  sessionId?: string | null;
  tag?: string;
  /** An approval, to answer from the notification: `whole` when it says everything, so Approve can be a button. */
  approval?: { id: string; whole: boolean };
}

/**
 * Saves the in-app notification and pushes it. With `when` (a SQL condition, e.g. that a worker still
 * holds its run's lease) the row goes in only if the condition holds in that same statement, and
 * nothing is pushed otherwise (W-200). Returns whether it was saved.
 */
export async function notifyUser(n: NotifyInput, when?: postgres.Fragment): Promise<boolean> {
  const sql = db();
  if (n.kind === 'run_completed' && !when) {
    const [prof] = await sql`select settings from public.profiles where id = ${n.userId}::uuid`;
    if (!shouldNotifyKind(n.kind, prof?.settings as { notifyOnComplete?: unknown; notifyOnApproval?: unknown } | null)) return false;
  }
  try {
    const rows = await sql`
      insert into public.notifications (user_id, kind, title, body, url, session_id)
      select ${n.userId}::uuid, ${n.kind}, ${n.title.slice(0, 200)}, ${(n.body ?? '').slice(0, 2000)}, ${n.url ?? null}, ${n.sessionId ?? null}::uuid
      where ${when ?? sql`true`}
      returning id`;
    if (!rows.length) return false;
  } catch (err) {
    // A run can finish just before its account or task is deleted. Let the FK decide
    // atomically and send nothing when the notification has lost its recipient.
    const e = err as { code?: string; constraint_name?: string };
    if (e.code === '23503' && (e.constraint_name === 'notifications_user_id_fkey' || e.constraint_name === 'notifications_session_id_fkey')) return false;
    throw err;
  }
  await sendPush(n).catch((e) => console.warn('push failed', e?.message));
  return true;
}

/** Only the browsers' own push services: the server makes requests to these URLs. */
export function isPushServiceEndpoint(endpoint: string): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || (u.port && u.port !== '443') || u.username || u.password) return false;
  return /^(fcm\.googleapis\.com|android\.googleapis\.com|updates\.push\.services\.mozilla\.com|([a-z0-9-]+\.)*push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)$/i.test(u.hostname);
}

/**
 * Desktop OS (`darwin`, `win32`, `linux`) inferred from a Web Push subscription's User-Agent,
 * or `null` for mobile/tablet browsers (iPhone, iPad, Android) and unknown UAs so phones always
 * keep receiving Web Push even while the Wren desktop app is online.
 */
export function desktopBrowserPlatform(userAgent: string | null | undefined): 'darwin' | 'win32' | 'linux' | null {
  if (!userAgent) return null;
  if (/iPhone|iPad|iPod|Android|Mobile/i.test(userAgent)) return null;
  if (/Macintosh|Mac OS X/i.test(userAgent)) return 'darwin';
  if (/Windows/i.test(userAgent)) return 'win32';
  if (/Linux|X11/i.test(userAgent)) return 'linux';
  return null;
}

/** Respect the user's notification toggles (both default to on when unset). */
export function shouldNotifyKind(kind: string, settings?: { notifyOnComplete?: unknown; notifyOnApproval?: unknown } | null): boolean {
  if (!settings || typeof settings !== 'object') return true;
  if (kind === 'run_completed' && settings.notifyOnComplete === false) return false;
  if (kind === 'approval' && settings.notifyOnApproval === false) return false;
  return true;
}

export async function sendPush(n: NotifyInput): Promise<number> {
  if (!vapid()) return 0;
  const sql = db();
  if (n.kind === 'run_completed' || n.kind === 'approval') {
    const [prof] = await sql`select settings from public.profiles where id = ${n.userId}::uuid`;
    if (!shouldNotifyKind(n.kind, prof?.settings as { notifyOnComplete?: unknown; notifyOnApproval?: unknown } | null)) return 0;
  }
  // Only browsers whose own sign-in is still live and has finished two-step sign-in (W-199): one that
  // signed out, or whose session ended or was revoked, gets nothing more (migration 0013).
  const subs = await sql`
    select t.id, t.endpoint, t.p256dh, t.auth, p.user_agent
    from public.wren_push_targets(${n.userId}::uuid) t
    left join public.push_subscriptions p on p.id = t.id`;
  if (!subs.length) return 0;
  // When the Wren desktop app is online on a Mac/Windows/Linux computer, skip desktop browsers on that
  // same OS so Safari/Chrome don't fire duplicate browser banners over the native desktop app.
  // Phones/tablets (iOS/Android) and explicit browser test pushes still deliver normally.
  let onlinePlatforms = new Set<string>();
  if (n.kind !== 'test') {
    const online = await sql`
      select distinct platform from public.devices
      where user_id = ${n.userId}::uuid and revoked_at is null and last_seen_at > now() - interval '3 minutes'`;
    onlinePlatforms = new Set(online.map((r) => String(r.platform)));
  }
  const payload = JSON.stringify({ title: n.title, body: n.body ?? '', url: n.url ?? '/app', tag: n.tag ?? n.kind, approval: n.approval });
  let sent = 0;
  await Promise.all(
    subs.map(async (s) => {
      if (!isPushServiceEndpoint(s.endpoint)) return;
      const bp = desktopBrowserPlatform(s.user_agent as string | null | undefined);
      if (bp && onlinePlatforms.has(bp)) return;
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 3600, urgency: n.kind === 'approval' ? 'high' : 'normal', timeout: 8000 });
        sent++;
        await sql`update public.push_subscriptions set last_used_at = now() where id = ${s.id}`;
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) await sql`delete from public.push_subscriptions where id = ${s.id}`;
      }
    }),
  );
  return sent;
}

/**
 * Wake a desktop device so it fetches new work immediately. A public broadcast channel named by a random
 * key only the device and the server know (not a private, RLS-checked one): send nothing on it but this.
 */
export async function nudgeDevice(deviceId: string, reason: string): Promise<void> {
  const sql = db();
  const rows = await sql`select channel_key from public.device_secrets where device_id = ${deviceId}`;
  if (!rows.length) return;
  await sql`select realtime.send(${sql.json({ reason, at: Date.now() })}, 'wake', ${'device:' + rows[0].channel_key}, false)`;
}

export async function nudgeUserDevices(userId: string, reason: string): Promise<void> {
  const sql = db();
  const rows = await sql`
    select s.channel_key from public.device_secrets s join public.devices d on d.id = s.device_id
    where d.user_id = ${userId} and d.revoked_at is null`;
  for (const r of rows) await sql`select realtime.send(${sql.json({ reason, at: Date.now() })}, 'wake', ${'device:' + r.channel_key}, false)`;
}
