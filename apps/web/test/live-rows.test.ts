import { describe, expect, it } from 'vitest';
import { mergeLiveRows, orderLiveRows } from '../src/lib/client/live-rows';

describe('live rows received during a refresh', () => {
  const snapshot = [{ id: 'a', seq: 3, text: 'before' }, { id: 'b', seq: 2 }, { id: 'c', seq: 1 }];
  const query = { table: 'events', order: { column: 'seq' }, limit: 3 };

  it('keeps the latest update, removes a deleted message and inserts new messages in order', () => {
    const changes = new Map<string, { id: string; seq?: number; text?: string } | null>();
    changes.set('a', { id: 'a', text: 'part' });
    changes.set('b', null);
    changes.set('a', { id: 'a', text: 'after' });
    changes.set('d', { id: 'd', seq: 4 });
    expect(mergeLiveRows(snapshot, changes, query)).toEqual([{ id: 'd', seq: 4 }, { id: 'a', seq: 3, text: 'after' }, { id: 'c', seq: 1 }]);
    expect(snapshot[0].text).toBe('before');
  });

  it('respects custom primary keys and sorts before applying the limit in either direction', () => {
    const rows = [{ run_id: 'r', seq: 2 }, { run_id: 's', seq: 4 }];
    const changed = new Map([['s', { run_id: 's', seq: 1 }], ['t', { run_id: 't', seq: 5 }]]);
    const opts = { ...query, pk: 'run_id', limit: 2 };
    expect(mergeLiveRows(rows, changed, opts).map((r) => r.seq)).toEqual([5, 2]);
    expect(mergeLiveRows(rows, changed, { ...opts, order: { column: 'seq', ascending: true } }).map((r) => r.seq)).toEqual([1, 2]);
    expect(mergeLiveRows(rows, changed, { ...opts, keepAll: true }).map((r) => r.seq)).toEqual([5, 2, 1]);
    expect(orderLiveRows([...snapshot].reverse(), { ...query, keepAll: true, limit: 1 })).toEqual(snapshot);
  });
});
