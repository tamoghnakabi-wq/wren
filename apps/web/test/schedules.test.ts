import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/auth', () => ({
  HttpError: class HttpError extends Error {
    constructor(
      public status: number,
      message: string,
      public code?: string,
    ) {
      super(message);
    }
  },
}));
vi.mock('../src/lib/db', () => ({ db: () => { throw new Error('no database in this test'); } }));
const { describeCron, nextRunAfter, parseWhen, ScheduleSchema, validateCron, validateRunAt } = await import('../src/lib/schedules');
import { describeCronClient } from '../src/lib/client/cron';

// W-85: the 15-minute minimum holds for every gap, and again when a schedule runs.
describe('schedules', () => {
  it('rejects an expression with any gap under 15 minutes, whenever it is saved', () => {
    // Just after midnight UTC the next two runs (00:01, 12:00) look far apart; 12:00 -> 12:01 isn't.
    expect(() => validateCron('0,1 0,12 * * *', 'UTC', new Date('2026-10-06T00:00:30Z'))).toThrow(/at most every 15 minutes/);
    expect(() => validateCron('0,1 0,12 * * *', 'UTC', new Date('2026-10-06T06:00:00Z'))).toThrow(/at most every 15 minutes/);
    // Only on the 1st of the month, two minutes apart: found further ahead.
    expect(() => validateCron('0,2 9 1 * *', 'UTC', new Date('2026-10-06T00:00:00Z'))).toThrow(/at most every 15 minutes/);
  });
  it('says so when the time zone is unknown (it said "CronDate: unhandled timestamp: Tue Nov 10 2026 …")', () => {
    for (const tz of ['Not/AZone', '', 'Mars/Olympus_Mons']) expect(() => validateCron('0 9 * * *', tz)).toThrow('Unknown time zone.');
    expect(() => validateCron('0 9 * * *', 'America/New_York')).not.toThrow();
  });
  it('accepts ordinary schedules', () => {
    for (const c of ['*/15 * * * *', '0 9 * * 1-5', '30 7 * * *', '0 */6 * * *', '0 9 1 * *']) expect(() => validateCron(c, 'Australia/Melbourne')).not.toThrow();
  });
  it('finds a short gap where the clocks change, and from 23:xx to 00:xx on two days in a row', () => {
    // The night Melbourne's clocks go forward (4 Oct 2026), 1:55 is followed by 3:05; 1:50 to 3:05 is 15 minutes.
    const spring = new Date('2026-09-20T05:00:00Z');
    expect(() => validateCron('5,55 1,3 * * *', 'Australia/Melbourne', spring)).toThrow(/at most every 15 minutes/);
    expect(() => validateCron('5,50 1,3 * * *', 'Australia/Melbourne', spring)).not.toThrow();
    // 23:55 to 00:05: the 31st and the 1st, Saturday and Sunday, but never Sunday and Tuesday.
    const now = new Date('2026-11-29T00:00:00Z');
    expect(() => validateCron('5,55 0,23 1,31 * *', 'UTC', now)).toThrow(/at most every 15 minutes/);
    expect(() => validateCron('5,55 0,23 * * 0,6', 'UTC', now)).toThrow(/at most every 15 minutes/);
    expect(() => validateCron('5,55 0,23 * * 0,2', 'UTC', now)).not.toThrow();
  });
  it('spaces runs at least 15 minutes apart when it runs them', () => {
    const slot = new Date('2026-10-06T12:00:00Z');
    // On time, a quarter-hourly schedule keeps its rhythm.
    expect(nextRunAfter('*/15 * * * *', 'UTC', slot, new Date('2026-10-06T12:00:05Z')).toISOString()).toBe('2026-10-06T12:15:00.000Z');
    // Whatever the expression says, the next start is 15 minutes on.
    expect(nextRunAfter('* * * * *', 'UTC', slot, new Date('2026-10-06T12:00:05Z')).toISOString()).toBe('2026-10-06T12:15:00.000Z');
    // Started late (an outage): no catch-up burst right after.
    const late = new Date('2026-10-06T12:20:00Z');
    expect(nextRunAfter('*/15 * * * *', 'UTC', slot, late).getTime() - late.getTime()).toBeGreaterThanOrEqual(14 * 60_000);
  });
});

// One-off schedules (0.1.55): a time, from a minute to a year ahead; an agent's must carry its UTC offset.
describe('one-off schedules', () => {
  const now = new Date('2026-11-26T06:00:00Z');
  it('take a time from a minute to a year ahead', () => {
    expect(() => validateRunAt(new Date('2026-11-26T06:00:30Z'), now)).toThrow(/at least a minute/);
    expect(() => validateRunAt(new Date('2027-12-01T00:00:00Z'), now)).toThrow(/within a year/);
    expect(() => validateRunAt(new Date('nope'), now)).toThrow(/isn’t a date/);
    expect(() => validateRunAt(new Date('2026-11-27T06:00:00Z'), now)).not.toThrow();
  });

  it('read an agent’s time only with its offset', () => {
    expect(parseWhen('2026-11-27T17:00:00+11:00')?.toISOString()).toBe('2026-11-27T06:00:00.000Z');
    expect(parseWhen('2026-11-27T06:00Z')?.toISOString()).toBe('2026-11-27T06:00:00.000Z');
    expect(parseWhen('2026-11-27T17:00:00+1100')?.toISOString()).toBe('2026-11-27T06:00:00.000Z');
    expect(parseWhen('2026-11-27T17:00:00')).toBeNull();
    expect(parseWhen('tomorrow at 5')).toBeNull();
    expect(parseWhen('2026-13-45T17:00:00Z')).toBeNull();
  });

  it('are either repeating or once, never both', () => {
    const base = { agentId: '00000000-0000-4000-8000-000000000000', name: 'n', prompt: 'p' };
    expect(ScheduleSchema.safeParse({ ...base, cron: '0 8 * * *' }).success).toBe(true);
    expect(ScheduleSchema.safeParse({ ...base, runAt: '2026-11-27T06:00:00.000Z' }).success).toBe(true);
    expect(ScheduleSchema.safeParse({ ...base, cron: '0 8 * * *', runAt: '2026-11-27T06:00:00.000Z' }).success).toBe(false);
    expect(ScheduleSchema.safeParse(base).success).toBe(false);
  });

  it('rejects Jenkins H crons, rejects impossible calendar rollover dates, and treats dow 7 as Sunday (0.1.58)', () => {
    for (const bad of ['H * * * *', 'H/15 * * * *', '0 H * * *']) {
      expect(() => validateCron(bad, 'UTC'), bad).toThrow();
    }
    expect(parseWhen('2026-02-31T10:00:00Z')).toBeNull();
    expect(parseWhen('2026-04-31T10:00:00Z')).toBeNull();
    expect(parseWhen('2026-02-28T10:00:00Z')?.toISOString()).toBe('2026-02-28T10:00:00.000Z');
    expect(describeCron('0 9 * * 7')).toBe('Every Sun at 09:00');
    expect(describeCronClient('0 9 * * 7')).toContain('Sunday');
    expect(describeCronClient('0 9 * * 6,7')).toContain('Weekends');
  });
});
