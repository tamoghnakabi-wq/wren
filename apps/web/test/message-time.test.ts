import { describe, expect, it } from 'vitest';
import { formatFullTime, formatMessageTime } from '../src/lib/client/message-time';

describe('message timestamps', () => {
  const now = new Date(2026, 11, 17, 14, 30, 0).getTime(); // 17 Dec 2026 14:30 local

  it('formats same-day timestamps as time only', () => {
    const iso = new Date(2026, 11, 17, 9, 5, 0).toISOString();
    const out = formatMessageTime(iso, now);
    expect(out).not.toContain('Yesterday');
    expect(out).not.toContain('2026');
    expect(out).toMatch(/9:05|09:05/);
  });

  it('formats yesterday timestamps with Yesterday prefix', () => {
    const iso = new Date(2026, 11, 16, 23, 11, 0).toISOString();
    const out = formatMessageTime(iso, now);
    expect(out.startsWith('Yesterday, ')).toBe(true);
  });

  it('includes date for earlier days and year for prior years', () => {
    const sameYear = new Date(2026, 10, 5, 8, 0, 0).toISOString();
    const prevYear = new Date(2025, 10, 5, 8, 0, 0).toISOString();
    expect(formatMessageTime(sameYear, now)).not.toContain('2026');
    expect(formatMessageTime(prevYear, now)).toContain('2025');
  });

  it('returns empty strings for invalid or missing inputs', () => {
    expect(formatMessageTime(null, now)).toBe('');
    expect(formatMessageTime('not-a-date', now)).toBe('');
    expect(formatFullTime(undefined)).toBe('');
    expect(formatFullTime(new Date(2026, 11, 17, 9, 5, 4).toISOString())).toContain('2026');
  });
});
