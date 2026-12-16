import { describe, expect, it } from 'vitest';
import { cronToPreset, presetToCron } from '../src/lib/client/cron';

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
