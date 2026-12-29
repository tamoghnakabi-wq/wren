import { describe, expect, it } from 'vitest';
import { currentWindows, digestDue, digestLine, localTime, type DigestData } from '../src/lib/digest-text';

const at = (iso: string) => Date.parse(iso);
const time = (iso: string) => `at ${iso.slice(11, 16)}`;
const empty: DigestData = { finished: [], finishedTotal: 0, waiting: [], waitingTotal: 0, today: [], limits: [] };
const ended = (failed: boolean) => ({ sessionId: 's', agentId: 'a', title: 'T', failed, at: '2026-12-25T01:00:00Z', text: '' });

describe('when a morning summary is due', () => {
  const due = (now: string, last: string | null, zone = 'Australia/Melbourne', hour = 8) => digestDue({ hour, zone, last: last ? at(last) : null, now: at(now) });
  it('at the chosen hour in the account’s time zone, once', () => {
    // 8:00 in Melbourne (UTC+11 in summer) is 21:00 UTC the day before.
    expect(due('2026-12-24T20:59:00Z', null)).toBe(false);
    expect(due('2026-12-24T21:00:00Z', null)).toBe(true);
    expect(due('2026-12-24T21:01:00Z', '2026-12-24T21:00:20Z')).toBe(false);
    expect(due('2026-12-25T21:00:30Z', '2026-12-24T21:00:20Z')).toBe(true);
  });
  it('up to three hours late, never the whole day after it was turned on', () => {
    expect(due('2026-12-24T23:59:00Z', null)).toBe(true);
    expect(due('2026-12-25T00:00:00Z', null)).toBe(false);
  });
  it('still comes when one was made by hand earlier that day', () => {
    expect(due('2026-12-24T21:00:30Z', '2026-12-24T15:00:00Z')).toBe(true);
  });
  it('uses local clock boundaries even for a manual summary a second before the hour or a repeated hour', () => {
    expect(due('2026-12-25T08:00:15Z', '2026-12-25T07:59:59Z', 'UTC')).toBe(true);
    expect(due('2026-11-01T06:05:00Z', '2026-11-01T05:01:00Z', 'America/New_York', 1)).toBe(false);
    expect(due('2026-03-08T07:01:00Z', '2026-03-08T06:01:00Z', 'America/New_York', 2)).toBe(true);
  });

  it('treats an unknown time zone as UTC', () => {
    expect(due('2026-12-25T08:00:00Z', null, 'Mars/Olympus')).toBe(true);
    expect(localTime(at('2026-12-25T00:05:00Z'), 'Mars/Olympus')).toEqual({ day: '2026-12-25', minutes: 5 });
  });
});

describe('what its notification says', () => {
  it('names what finished, failed, waits and runs next', () => {
    const d: DigestData = { ...empty, finished: [ended(false), ended(false), ended(true)], finishedTotal: 5, waitingTotal: 1, today: [{ kind: 'schedule', name: 'Weekly report', agentId: 'a', at: '2026-12-25T10:00:00Z' }, { kind: 'goal', name: 'Run 5 km', agentId: 'a', at: '2026-12-25T12:00:00Z' }] };
    expect(digestLine(d, time, 0)).toBe('4 tasks finished. 1 couldn’t finish. 1 waits for you. “Weekly report” runs at 10:00, and 1 more today.');
    expect(digestLine({ ...empty, finished: [ended(true)], finishedTotal: 1 }, time, 0)).toBe('1 task couldn’t finish.');
  });
  it('mentions a plan limit only when it is running out', () => {
    const now = at('2026-12-25T08:00:00Z');
    const limits = (used: number): DigestData => ({ ...empty, finished: [ended(false)], finishedTotal: 1, limits: [{ app: 'claude-code', at: now, windows: [{ id: 'weekly', label: 'Weekly limit', minutes: 10080, used, resetsAt: now + 3_600_000 }] }] });
    expect(digestLine(limits(82), time, now)).toBe('1 task finished. Claude’s weekly limit is 82% used.');
    expect(digestLine(limits(40), time, now)).toBe('1 task finished.');
  });
  it('counts a limit whose reset has passed as unused', () => {
    expect(currentWindows([{ id: 's', label: '5-hour limit', minutes: 300, used: 90, resetsAt: 100 }], 101)).toEqual([{ id: 's', label: '5-hour limit', minutes: 300, used: 0, resetsAt: null }]);
  });
});
