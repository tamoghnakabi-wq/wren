import { describe, expect, it } from 'vitest';
import { groupChats } from '../src/lib/client/chat-groups';
import type { Session } from '../src/lib/client/types';

const now = new Date(2026, 11, 27, 9, 0);
const at = (days: number, hour = 12) => new Date(2026, 11, 27 - days, hour).toISOString();
const chat = (id: string, last: string, status = 'completed', more: Partial<Session> = {}) => ({ id, status, last_event_at: last, archived_at: null, title: id, ...more }) as Session;

describe('the sidebar’s chats', () => {
  it('puts what needs you first, then what is going on, then the rest by day', () => {
    const active = [chat('run', at(0, 1), 'running'), chat('ask', at(3), 'waiting'), chat('approve', at(0, 2), 'running'), chat('hold', at(9), 'paused')];
    const recent = [chat('run', at(0, 1), 'running'), chat('early', at(0, 0)), chat('last-night', at(1, 23)), chat('week', at(5)), chat('month', at(20)), chat('old', at(90))];
    const groups = groupChats(active, recent, [{ session_id: 'approve' }], now);
    expect(groups.map((g) => [g.label, g.rows.map((r) => r.s.id)])).toEqual([
      ['Needs you', ['approve', 'ask']],
      ['In progress', ['run', 'hold']],
      ['Today', ['early']],
      ['Yesterday', ['last-night']],
      ['Last 7 days', ['week']],
      ['Last 30 days', ['month']],
      ['Older', ['old']],
    ]);
  });
  it('lists nothing twice, nothing archived, and no empty group', () => {
    const groups = groupChats([chat('a', at(0, 1), 'running')], [chat('a', at(0, 1), 'running'), chat('a', at(0, 1)), chat('gone', at(0, 1), 'completed', { archived_at: at(0) })], [], now);
    expect(groups).toHaveLength(1);
    expect(groups[0].rows).toHaveLength(1);
  });
});
