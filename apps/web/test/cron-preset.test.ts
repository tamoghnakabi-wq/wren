import { describe, expect, it } from 'vitest';
import { cronToPreset, describeCronClient, presetToCron } from '../src/lib/client/cron';

describe('schedule cron presets round-trip', () => {
  it('recognizes standard presets from saved cron expressions', () => {
    expect(cronToPreset('30 9 * * *')).toEqual({ preset: 'daily', time: '09:30', weekday: 1, dom: 1 });
    expect(cronToPreset('0 8 * * 1-5')).toEqual({ preset: 'weekdays', time: '08:00', weekday: 1, dom: 1 });
    expect(cronToPreset('15 14 * * 5')).toEqual({ preset: 'weekly', time: '14:15', weekday: 5, dom: 1 });
    expect(cronToPreset('0 10 15 * *')).toEqual({ preset: 'monthly', time: '10:00', weekday: 1, dom: 15 });
    expect(cronToPreset('0 * * * *').preset).toBe('hourly');
    expect(cronToPreset('0 */6 * * *').preset).toBe('every-6h');
    expect(cronToPreset('*/15 * * * *').preset).toBe('custom');
    const p = cronToPreset('45 7 * * 3');
    expect(presetToCron(p.preset, p.time, p.weekday, p.dom, '')).toBe('45 7 * * 3');
  });
});

describe('a schedule in words', () => {
  it('names the days when it doesn’t run every day', () => {
    expect(describeCronClient('0 */6 * * *')).toBe('Every 6 hours');
    expect(describeCronClient('15 * * * *')).toBe('Every hour');
    // These read "Every 6 hours" and "Every hour" while running on Mondays and weekdays only.
    expect(describeCronClient('0 */6 * * 1')).toBe('Every 6 hours, Mondays only');
    expect(describeCronClient('15 * * * 1-5')).toBe('Every hour, weekdays only');
    expect(describeCronClient('30 9 * * *')).toMatch(/^Every day at 9:30/);
    expect(describeCronClient('30 9 * * 1-5')).toMatch(/^Weekdays at 9:30/);
    expect(describeCronClient('30 9 * * 6,0')).toMatch(/^Weekends at 9:30/);
    expect(describeCronClient('30 9 * * 7')).toMatch(/^Every Sunday at 9:30/);
    expect(describeCronClient('30 9 5 * *')).toMatch(/^Monthly on day 5 at 9:30/);
    // Anything it has no words for stays as written.
    expect(describeCronClient('0 9 1 * 1')).toBe('0 9 1 * 1');
    expect(describeCronClient('0 */6 * 3 *')).toBe('0 */6 * 3 *');
  });
  it('is a valid one even with the time field cleared', () => {
    expect(presetToCron('daily', '', 1, 1, '')).toBe('0 0 * * *');
  });
});
