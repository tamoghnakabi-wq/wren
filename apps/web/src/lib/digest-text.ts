import { limitPace } from './plan-limits';
import type { LimitWindow } from './client/desktop';

// The morning summary (Settings → Notifications → Morning summary): what it holds, when it is due and how its
// notification reads. Pure, shared by the server that makes it (lib/digest.ts) and the page that shows it.

export interface DigestTask {
  sessionId: string;
  title: string;
  agentId: string;
}
export interface DigestLimits {
  app: 'claude-code' | 'codex' | 'grok-build';
  plan?: string;
  windows: LimitWindow[];
  /** When the computer last read them (ms since 1970). */
  at: number;
}
export interface DigestData {
  finished: (DigestTask & { failed: boolean; at: string; text: string })[];
  /** All that finished, also those not listed. */
  finishedTotal: number;
  /** Earlier summaries only counted failures in the displayed rows. */
  failedTotal?: number;
  todayTotal?: number;
  waiting: (DigestTask & { why: 'approval' | 'question' | 'limit' })[];
  waitingTotal: number;
  today: { kind: 'schedule' | 'goal'; name: string; agentId: string; at: string }[];
  limits: DigestLimits[];
  /** Nothing to report: kept only so that it isn't made again that day. */
  quiet?: boolean;
}

export const MORNING_HOUR = 8;
/** A summary that couldn't be made at its time (Wren was down) may still come this long after. */
const LATE_HOURS = 3;

/** The time zone, or UTC when it isn't one this server knows. */
export function safeZone(zone: string | null | undefined): string {
  try {
    if (zone) new Intl.DateTimeFormat('en', { timeZone: zone });
    return zone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** The day (YYYY-MM-DD) and minutes since midnight in a time zone. */
export function localTime(now: number, zone: string): { day: string; minutes: number } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: safeZone(zone), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map((x) => [x.type, x.value]),
  );
  return { day: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

/** First minute outside this local date. A clock change can make today shorter or longer than 24 hours. */
export function localDayEnd(now: number, zone: string): Date {
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: safeZone(zone) });
  const today = date.format(now);
  let lo = Math.floor(now / 60_000);
  let hi = lo + 48 * 60;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (date.format(mid * 60_000) === today) lo = mid;
    else hi = mid;
  }
  return new Date(hi * 60_000);
}

/** Whether today's summary should be made now: its time has come and none was made since. */
export function digestDue(o: { hour: number; zone: string; last: number | null; now: number }): boolean {
  const today = localTime(o.now, o.zone);
  const past = today.minutes - o.hour * 60;
  if (past < 0 || past >= LATE_HOURS * 60) return false;
  if (o.last === null) return true;
  if (o.last >= o.now) return false;
  const last = localTime(o.last, o.zone);
  return last.day !== today.day || last.minutes < o.hour * 60;
}

export const morningHour = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 23 ? v : MORNING_HOUR);

/** "8:00 am", "8:00": an hour of the day as the reader writes it. */
export const hourText = (h: number) => new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** Windows as they stand now: one whose reset has passed starts again from nothing used. */
export function currentWindows(windows: LimitWindow[], now: number): LimitWindow[] {
  return windows.map((w) => (w.resetsAt !== null && w.resetsAt <= now ? { ...w, used: 0, resetsAt: null } : w));
}

const APPS: Record<DigestLimits['app'], string> = { 'claude-code': 'Claude', codex: 'Codex', 'grok-build': 'Grok' };
const tasks = (n: number) => `${n} ${n === 1 ? 'task' : 'tasks'}`;

/** The notification's text: "3 tasks finished. 2 wait for you. Weekly report runs at 10:00 am. Claude: 38% left this week." */
export function digestLine(d: DigestData, time: (iso: string) => string, now: number): string {
  const out: string[] = [];
  const failed = d.failedTotal ?? d.finished.filter((f) => f.failed).length;
  const done = d.finishedTotal - failed;
  if (done) out.push(`${tasks(done)} finished.`);
  if (failed) out.push(`${done ? failed : tasks(failed)} couldn’t finish.`);
  if (d.waitingTotal) out.push(`${d.waitingTotal} ${d.waitingTotal === 1 ? 'waits' : 'wait'} for you.`);
  const next = d.today[0];
  const scheduled = d.todayTotal ?? d.today.length;
  if (next) out.push(`${next.kind === 'goal' ? `Check-in on “${next.name}”` : `“${next.name}” runs`} ${time(next.at)}${scheduled > 1 ? `, and ${scheduled - 1} more today` : ''}.`);
  // The limit closest to running out, only when it is worth a thought.
  const tight = d.limits
    .flatMap((l) => l.windows.map((w) => ({ app: APPS[l.app], w })))
    .filter(({ w }) => w.used >= 75 || limitPace(w, now).runsOutAt !== null)
    .sort((a, b) => b.w.used - a.w.used)[0];
  if (tight) out.push(`${tight.app}’s ${tight.w.label.toLowerCase()} is ${Math.round(tight.w.used)}% used.`);
  return out.join(' ');
}
