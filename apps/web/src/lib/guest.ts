import { HttpError } from './auth';
import { db } from './db';
import { env } from './env';

// Using Wren without an account. A guest is a Supabase Auth anonymous user (migration 0023): a real, private profile
// that only the sign-in on this device opens. A guest's agents work on the guest's own computer. What an account adds
// is what costs the operator something or needs a way back in: cloud computers, other devices, more room for files.

/** Room for a guest's files, and for all guests' together: an account takes an address, a guest only a press. */
export const GUEST_BYTES = 100 * 1024 * 1024;
export const ALL_GUESTS_BYTES = 500 * 1024 * 1024;

export const CLOUD_NEEDS_ACCOUNT = 'Cloud computers need a Wren account. Create one in Settings, or run this on your own computer.';

/** Whether this user has no account: the profile's address is Supabase Auth's own (kept by a trigger; no browser can write it). */
export async function isGuest(userId: string): Promise<boolean> {
  const [p] = await db()`select email from public.profiles where id = ${userId}`;
  return !p?.email;
}

/** Refuses work on a cloud computer for someone without an account. */
export async function assertCloudAllowed(userId: string): Promise<void> {
  if (await isGuest(userId)) throw new HttpError(403, CLOUD_NEEDS_ACCOUNT, 'account_needed');
}

/** Refuses a file there is no room left for without an account. */
export async function assertRoom(userId: string, size: number): Promise<void> {
  if (!(await isGuest(userId))) return;
  const [r] = await db()`
    select coalesce(sum(a.size) filter (where a.user_id = ${userId}), 0)::float8 as own, coalesce(sum(a.size), 0)::float8 as everyone
    from public.artifacts a join public.profiles p on p.id = a.user_id where coalesce(p.email, '') = ''`;
  if (Number(r.own) + size > GUEST_BYTES) {
    throw new HttpError(413, `Without an account you can keep ${GUEST_BYTES / 1024 / 1024} MB of files. Delete some in Files, or create an account in Settings.`, 'account_needed');
  }
  if (Number(r.everyone) + size > ALL_GUESTS_BYTES) throw new HttpError(413, 'There’s no room for more files without an account just now. Create an account in Settings to add this one.', 'account_needed');
}

let asked: { at: number; allowed: boolean } | undefined;

/**
 * Whether Supabase Auth lets people in without an account (Authentication → Sign In / Providers → "Allow anonymous
 * sign-ins"). While it doesn't, Wren doesn't offer it. Asked at most once a minute; if there is no answer, the last one holds.
 */
export async function guestsAllowed(): Promise<boolean> {
  if (asked && Date.now() - asked.at < 60_000) return asked.allowed;
  try {
    const res = await fetch(`${env.supabaseUrl}/auth/v1/settings`, { headers: { apikey: env.supabaseKey }, cache: 'no-store', signal: AbortSignal.timeout(4000) });
    if (!res.ok) throw new Error(String(res.status));
    const s = (await res.json()) as { external?: { anonymous_users?: boolean }; disable_signup?: boolean };
    asked = { at: Date.now(), allowed: s.external?.anonymous_users === true && s.disable_signup !== true };
  } catch {
    asked = { at: Date.now(), allowed: asked?.allowed ?? false };
  }
  return asked.allowed;
}
