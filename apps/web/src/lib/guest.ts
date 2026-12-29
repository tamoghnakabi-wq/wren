import { DESKTOP_ONLY_SOURCES, type ModelRef } from '@wren/core';
import type { Sql, TransactionSql } from 'postgres';
import { HttpError } from './auth';
import { db } from './db';
import { env } from './env';

// Using Wren without an account. A guest is a Supabase Auth anonymous user (migration 0023): a real, private profile
// that only the sign-in on this device opens. A guest's agents work on the guest's own computer. What an account adds
// is what costs the operator something or needs a way back in: cloud computers, other devices, more room. What a guest
// keeps in the database is counted and limited there (wren_count_guest, migration 0023), files here.

/** Room for a guest's files, and for all guests' together: an account takes an address, a guest only a press. */
export const GUEST_BYTES = 100 * 1024 * 1024;
export const ALL_GUESTS_BYTES = 500 * 1024 * 1024;
/** Files a guest may have on their way at a time, schedules they may have, and how often one may run. */
export const GUEST_PENDING_UPLOADS = 5;
export const GUEST_SCHEDULES = 5;
export const GUEST_SCHEDULE_GAP_MS = 60 * 60 * 1000;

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

/** Refuses a schedule or start link for a guest's agent that works on a cloud computer: it could never start. */
export function assertAgentWorks(user: { guest?: boolean }, agent: { runtime?: string | null; model?: Partial<ModelRef> | null }): void {
  const here = agent.runtime === 'desktop' || (!!agent.model?.source && agent.model.source !== 'chatgpt' && DESKTOP_ONLY_SOURCES.includes(agent.model.source));
  if (user.guest && !here) throw new HttpError(403, CLOUD_NEEDS_ACCOUNT, 'account_needed');
}

/**
 * Refuses a file there is no room left for without an account. Files on their way count with the size they were said
 * to have (external_cleanups.size), except the one at `arrived`. A guest gets at most a quarter of what the others
 * left, so the shared room shrinks as it fills instead of running out for whoever comes last.
 */
export async function assertRoom(userId: string, size: number, o: { arrived?: string } = {}): Promise<void> {
  if (await isGuest(userId)) await assertGuestRoom(db(), userId, size, o.arrived);
}

/** The same for someone known to be a guest, inside a transaction too. */
export async function assertGuestRoom(sql: Sql | TransactionSql, userId: string, size: number, arrived = ''): Promise<void> {
  const [r] = await sql`
    select coalesce(sum(size) filter (where user_id = ${userId}), 0)::float8 as own, coalesce(sum(size) filter (where user_id <> ${userId}), 0)::float8 as others
    from (
      select a.user_id, a.size from public.artifacts a join public.guest_usage g on g.user_id = a.user_id
      union all
      select g.user_id, c.size from public.external_cleanups c join public.guest_usage g on c.ref like 'u/' || g.user_id || '/%'
      where c.kind = 'blob' and c.size is not null and c.ref <> ${arrived}
    ) files`;
  const own = Number(r.own) + size;
  if (own > GUEST_BYTES) {
    throw new HttpError(413, `Without an account you can keep ${GUEST_BYTES / 1024 / 1024} MB of files. Delete some in Files, or create an account in Settings.`, 'account_needed');
  }
  if (own > (ALL_GUESTS_BYTES - Number(r.others)) / 4) throw new HttpError(413, 'There’s no room for a file this big without an account just now. Create an account in Settings to add it.', 'account_needed');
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
