import { CronExpressionParser } from 'cron-parser';
import type { ScheduleRequest, ScheduleResult } from '@wren/core';
import type { TransactionSql } from 'postgres';
import { z } from 'zod';
import { HttpError } from './auth';
import { db } from './db';
import { GUEST_SCHEDULE_GAP_MS, GUEST_SCHEDULES, isGuest } from './guest';

// Schedules use standard 5-field cron expressions evaluated in the user's
// timezone. The UI offers friendly presets that compile to cron. A schedule can
// instead run once (`run_at`, migration 0017): set by the user, or by an agent
// with the user's approval (task.schedule). A one-off is deleted as its task is queued.

/** Schedules an account can have. */
export const MAX_SCHEDULES = 50;
/** A one-off schedule starts at least this far ahead, and at most a year ahead. */
const RUN_AT_MIN_MS = 60_000;
const RUN_AT_MAX_MS = 366 * 86_400_000;

/** Checks a one-off schedule's time. */
export function validateRunAt(at: Date, now = new Date()): void {
  if (!Number.isFinite(at.getTime())) throw new HttpError(400, 'That isn’t a date and time Wren understands.', 'invalid');
  if (at.getTime() < now.getTime() + RUN_AT_MIN_MS) throw new HttpError(400, 'Pick a time at least a minute from now.', 'invalid');
  if (at.getTime() > now.getTime() + RUN_AT_MAX_MS) throw new HttpError(400, 'Pick a time within a year from now.', 'invalid');
}

/**
 * An agent's `when` (task.schedule): ISO 8601 with a UTC offset or Z, so it can't be read in the wrong time
 * zone; null when it isn't one.
 */
export function parseWhen(when: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|([+-])(\d{2}):?(\d{2}))$/i.exec(when.trim());
  if (!m) return null;
  const [yr, mo, dy, hr, mi, sc] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0)];
  if (mo < 1 || mo > 12 || dy < 1 || dy > 31 || hr > 23 || mi > 59 || sc > 59) return null;
  // Verify calendar date didn't roll over (e.g. 2026-02-31 -> March 3).
  const check = new Date(Date.UTC(yr, mo - 1, dy));
  if (check.getUTCFullYear() !== yr || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== dy) return null;
  if (m[8]) {
    const offH = Number(m[9]);
    const offM = Number(m[10]);
    if (offH > 23 || offM > 59) return null;
  }
  const at = new Date(when.trim());
  return Number.isFinite(at.getTime()) ? at : null;
}

export interface NewSchedule {
  userId: string;
  agentId: string;
  name: string;
  prompt: string;
  cron: string | null;
  runAt: Date | null;
  timezone: string;
  enabled: boolean;
  /** The task an agent set it in (task.schedule). */
  sourceSessionId?: string;
  /** When created by an agent run, fenced by the run's lease in the same transaction. */
  lease?: { runId: string; leaseId: string };
}

/**
 * The schedules whose time has come, locked for this caller. Accounts before guests (who can be made by the dozen), and
 * in turns: everyone's first due one before anyone's second, so nobody's pile of schedules holds up the others'.
 */
export const dueSchedules = (tx: TransactionSql, limit: number) => tx`
  select s.*, s.updated_at::text as revision from public.schedules s
  join (
    select d.id, row_number() over (partition by d.user_id order by d.next_run_at) as turn,
      exists (select 1 from public.guest_usage g where g.user_id = d.user_id) as guest
    from public.schedules d where d.enabled and d.next_run_at <= now()
  ) q on q.id = s.id
  where s.enabled and s.next_run_at <= now()
  order by q.guest, q.turn, s.next_run_at limit ${limit} for update of s skip locked`;

/** Adds a schedule, counted under the account's lock so creating several at once can't pass the limit. */
export async function insertSchedule(n: NewSchedule) {
  const guest = await isGuest(n.userId);
  const most = guest ? GUEST_SCHEDULES : MAX_SCHEDULES;
  const next = !n.enabled ? null : n.runAt ?? nextRun(n.cron!, n.timezone);
  const row = await db().begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${'wren-schedules:' + n.userId}))`;
    if (n.lease) {
      const [held] = await tx`select 1 from public.runs where id = ${n.lease.runId}::uuid and lease_id = ${n.lease.leaseId}::uuid for share`;
      if (!held) throw new HttpError(409, 'This worker no longer holds this run.', 'lease_lost');
    }
    if (n.sourceSessionId && n.runAt) {
      // The same request again from the same task (a call run again after a crash) finds the one it set.
      const [same] = await tx`select * from public.schedules where user_id = ${n.userId} and source_session_id = ${n.sourceSessionId} and run_at = ${n.runAt} and prompt = ${n.prompt}`;
      if (same) return same;
    }
    const [c] = await tx`select count(*)::int as n from public.schedules where user_id = ${n.userId}`;
    if (c.n >= most) return null;
    const [r] = await tx`
      insert into public.schedules (user_id, agent_id, name, prompt, cron, run_at, timezone, enabled, next_run_at, source_session_id)
      values (${n.userId}, ${n.agentId}, ${n.name}, ${n.prompt}, ${n.cron}, ${n.runAt}, ${n.timezone}, ${n.enabled}, ${next}, ${n.sourceSessionId ?? null})
      returning *`;
    return r;
  });
  if (!row) throw new HttpError(400, guest ? `You can have up to ${most} schedules without an account. Delete one, or create an account in Settings.` : `You can have up to ${most} schedules.`, 'limit');
  return row;
}

/** An agent's task.schedule, approved by the user: a one-off schedule for this agent, from this task. */
export async function createReminder(r: { userId: string; agentId: string; sessionId: string; lease?: { runId: string; leaseId: string } } & ScheduleRequest): Promise<ScheduleResult> {
  const sql = db();
  const [p] = await sql`select timezone from public.profiles where id = ${r.userId}`;
  const timezone = knownTimeZone(String(p?.timezone ?? '')) ? String(p!.timezone) : 'UTC';
  const at = parseWhen(r.when);
  if (!at) return { error: `“${r.when.slice(0, 64)}” isn’t a date and time with its UTC offset. Give one like 2026-11-27T17:00:00+11:00 (the user’s time zone is ${timezone}).` };
  const prompt = r.task.trim().slice(0, 8000);
  const name = (r.title?.trim() || prompt.split('\n')[0]).slice(0, 80);
  if (!prompt) return { error: 'Say what the task is.' };
  try {
    validateRunAt(at);
    const row = await insertSchedule({ userId: r.userId, agentId: r.agentId, name, prompt, cron: null, runAt: at, timezone, enabled: true, sourceSessionId: r.sessionId, lease: r.lease });
    return { id: String(row.id), at: formatAt(at, timezone), name: String(row.name) };
  } catch (e) {
    if (e instanceof HttpError) {
      if (e.code === 'lease_lost') throw e;
      return { error: e.message };
    }
    throw e;
  }
}

/** A time as the user reads it, in their time zone ("Thursday, 27 November 2026 at 5:00 pm (Australia/Melbourne)"). */
export function formatAt(at: Date, timezone: string): string {
  try {
    return `${at.toLocaleString('en-AU', { timeZone: timezone, dateStyle: 'full', timeStyle: 'short' })} (${timezone})`;
  } catch {
    return at.toISOString();
  }
}

export function nextRun(cron: string, timezone: string, from = new Date()): Date {
  try {
    const it = CronExpressionParser.parse(cron, { tz: timezone, currentDate: from });
    return it.next().toDate();
  } catch (e) {
    throw new HttpError(400, `Invalid schedule: ${(e as Error).message}`, 'invalid');
  }
}

/** Schedules run at most this often. */
const MIN_GAP_MS = 15 * 60 * 1000;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** Saving checks the gaps between runs this many days ahead. */
const CHECK_DAYS = 400;

/** Whether this is a time zone the server knows (cron-parser reports an unknown one as "unhandled timestamp"). */
export function knownTimeZone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
    return !!timezone;
  } catch {
    return false;
  }
}

/**
 * Checks a repeating schedule: a known time zone, 5 fields, and every gap between runs over the
 * coming year at least 15 minutes, not just the next one ("0,1 0,12 * * *" looks like twice a day
 * from just after midnight, but runs at 12:00 and again at 12:01).
 *
 * The gaps are worked out from the fields rather than by walking a year of runs one at a time,
 * which took seconds (cron-parser works out the zone's offset at every step). Away from a clock
 * change, runs follow the wall clock, so the gaps are those between the minutes of an hour, from
 * an hour's last minute to the next hour's first, and from 23:xx to 00:xx on two days in a row
 * that both run. Around each clock change in the year, cron-parser's own runs are walked, since
 * they don't follow the wall clock there: "5,55 1,3 * * *" runs at 1:55 and then 3:05 the night
 * Melbourne's clocks go forward.
 */
export function validateCron(cron: string, timezone: string, from = new Date(), user?: { guest?: boolean }) {
  const gap = user?.guest ? GUEST_SCHEDULE_GAP_MS : MIN_GAP_MS;
  if (!knownTimeZone(timezone)) throw new HttpError(400, 'Unknown time zone.', 'invalid');
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) throw new HttpError(400, 'Use a 5-field cron expression (minute hour day month weekday).', 'invalid');
  // cron-parser v5 accepts Jenkins `H` random-hash syntax, which rolls a different time on every parse.
  if (/(?:^|[^a-zA-Z])H(?:[^a-zA-Z]|$)/i.test(cron)) throw new HttpError(400, 'Use fixed numbers or steps (not H) in cron schedules.', 'invalid');
  const first = nextRun(cron, timezone, from).getTime(); // reports an invalid expression
  const end = first + CHECK_DAYS * DAY_MS;
  const tooOften = () => new HttpError(400, user?.guest ? 'Without an account, schedules can run at most once an hour.' : 'Schedules can run at most every 15 minutes.', 'invalid');
  const { minute, hour } = CronExpressionParser.parse(cron, { tz: timezone }).fields;
  const minutes = minute.values; // in order, no repeats (cron-parser refuses them)
  const hours = new Set<number>(hour.values);
  for (let i = 1; i < minutes.length; i++) if ((minutes[i] - minutes[i - 1]) * MINUTE_MS < gap) throw tooOften();
  const offset = offsetIn(timezone);
  if ((60 - minutes[minutes.length - 1] + minutes[0]) * MINUTE_MS < gap) {
    // An hour's last run is too close to the next hour's first.
    for (let h = 0; h < 23; h++) if (hours.has(h) && hours.has(h + 1)) throw tooOften();
    if (hours.has(23) && hours.has(0)) {
      // 23:xx to 00:xx, on two days in a row that both run (the days are read as UTC dates).
      const days = CronExpressionParser.parse(cron, { tz: 'UTC' });
      const firstDay = Math.floor((first + offset(first)) / DAY_MS);
      let runs = false;
      for (let d = firstDay; d <= firstDay + CHECK_DAYS + 1; d++) {
        const before = runs;
        runs = days.includesDate(new Date(d * DAY_MS + minutes[0] * MINUTE_MS));
        if (runs && before) throw tooOften();
      }
    }
  }
  for (const { at, shift } of clockChanges(offset, first - DAY_MS, end + DAY_MS)) {
    // The runs a change moves are within `shift` of it; two hours more covers cron-parser's
    // handling of the hours either side and a gap with a run outside them.
    const reach = shift + 2 * HOUR_MS;
    const it = CronExpressionParser.parse(cron, { tz: timezone, currentDate: new Date(at - reach) });
    let prev = it.next().getTime();
    while (prev < at + reach) {
      const next = it.next().getTime();
      if (next - prev < gap) throw tooOften();
      prev = next;
    }
  }
}

/** The UTC offset of `timezone` (ms) at an instant. */
function offsetIn(timezone: string): (t: number) => number {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });
  return (t) => {
    const p: Record<string, number> = {};
    for (const { type, value } of format.formatToParts(t)) p[type] = Number(value);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000;
  };
}

/** Where the offset changes between `start` and `end`, to the minute, and by how much (ms). */
function clockChanges(offset: (t: number) => number, start: number, end: number): { at: number; shift: number }[] {
  const changes: { at: number; shift: number }[] = [];
  // A day at a time: clocks change months apart.
  let before = offset(start);
  for (let t = start; t < end; t += DAY_MS) {
    const after = offset(t + DAY_MS);
    if (after === before) continue;
    let lo = t;
    let hi = t + DAY_MS;
    while (hi - lo > MINUTE_MS) {
      const mid = Math.floor((lo + hi) / 2);
      if (offset(mid) === before) lo = mid;
      else hi = mid;
    }
    changes.push({ at: hi, shift: Math.abs(after - before) });
    before = after;
  }
  return changes;
}

/**
 * When a schedule runs next, having just started for the occurrence `slot`: the first occurrence
 * at least 15 minutes after that slot and after this start (allowing a minute for the cron's own
 * delay). Enforced here as well as when saving, so starts never bunch up, even after an outage.
 */
export function nextRunAfter(cron: string, timezone: string, slot: Date, now = new Date()): Date {
  return nextRun(cron, timezone, new Date(Math.max(slot.getTime(), now.getTime() - 60_000) + MIN_GAP_MS - 1000));
}

export function describeCron(cron: string): string {
  const [m, h, dom, mon, dow] = cron.split(/\s+/);
  const time = /^\d+$/.test(h) && /^\d+$/.test(m) ? `${h.padStart(2, '0')}:${m.padStart(2, '0')}` : null;
  if (time && dom === '*' && mon === '*') {
    if (dow === '*') return `Every day at ${time}`;
    if (dow === '1-5') return `Weekdays at ${time}`;
    if (dow === '0,6' || dow === '6,0') return `Weekends at ${time}`;
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    if (/^[0-7]$/.test(dow)) return `Every ${days[Number(dow) % 7]} at ${time}`;
  }
  if (time && /^\d+$/.test(dom) && mon === '*' && dow === '*') return `Monthly on day ${dom} at ${time}`;
  if (m === '0' && h.startsWith('*/')) return h === '*/1' ? 'Every hour' : `Every ${h.slice(2)} hours`;
  if (h === '*' && /^\d+$/.test(m)) return `Every hour at :${m.padStart(2, '0')}`;
  return cron;
}

/** A repeating schedule has `cron`; a one-off one has `runAt` (ISO 8601). */
export const ScheduleSchema = z
  .object({
    agentId: z.string().uuid(),
    name: z.string().trim().min(1).max(80),
    prompt: z.string().trim().min(1).max(8000),
    cron: z.string().trim().min(1).max(100).optional(),
    runAt: z.string().datetime({ offset: true }).optional(),
    timezone: z.string().max(64).default('UTC'),
    enabled: z.boolean().default(true),
  })
  .refine((b) => !b.runAt || knownTimeZone(b.timezone), { message: 'Unknown time zone.' })
  .refine((b) => !b.cron !== !b.runAt, { message: 'Give either a repeat (cron) or a time (runAt).' });

/** `cron` makes it repeat and `runAt` makes it run once (the other is cleared). */
export const SchedulePatchSchema = z
  .object({
    agentId: z.string().uuid().optional(),
    name: z.string().trim().min(1).max(80).optional(),
    prompt: z.string().trim().min(1).max(8000).optional(),
    cron: z.string().trim().min(1).max(100).optional(),
    runAt: z.string().datetime({ offset: true }).optional(),
    timezone: z.string().max(64).optional(),
    enabled: z.boolean().optional(),
  })
  .refine((b) => !(b.cron && b.runAt), { message: 'Give a repeat (cron) or a time (runAt), not both.' });
