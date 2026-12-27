import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { appQueries } from '../src/lib/app-queries';
import { startData } from '../src/lib/start-data';

/** A stand-in for the database client: answers each table with `answer`, and notes what was asked of it. */
function fakeDb(answer: (table: string) => { data: object[] | null; error: { message: string } | null }) {
  const asked: { table: string; calls: [string, ...unknown[]][] }[] = [];
  const sb = {
    from(table: string) {
      const calls: [string, ...unknown[]][] = [];
      asked.push({ table, calls });
      const q: Record<string, unknown> = { then: (ok: (v: unknown) => void, no: (e: unknown) => void) => Promise.resolve().then(() => answer(table)).then(ok, no) };
      for (const m of ['select', 'eq', 'is', 'not', 'in', 'order', 'limit', 'abortSignal']) q[m] = (...a: unknown[]) => (calls.push([m, ...a]), q);
      return q;
    },
  };
  return { sb: sb as unknown as SupabaseClient, asked };
}

describe('the rows sent with the page', () => {
  it('reads every list the app starts with, each only for this user', async () => {
    const { sb, asked } = fakeDb((table) => ({ data: [{ id: table }], error: null }));
    const start = await startData(sb, 'u1');
    expect(Object.keys(start).sort()).toEqual(Object.keys(appQueries('u1')).sort());
    expect(start.agents).toEqual([{ id: 'agents' }]);
    for (const { calls } of asked) expect(calls.some((c) => c[0] === 'eq' && c[2] === 'u1')).toBe(true);
  });

  it('leaves a list that could not be read to the browser, and still sends the others', async () => {
    const { sb } = fakeDb((table) => {
      if (table === 'devices') throw new Error('gone');
      return table === 'agents' ? { data: null, error: { message: 'no' } } : { data: [], error: null };
    });
    const start = await startData(sb, 'u1');
    expect(start.agents).toBeNull();
    expect(start.devices).toBeNull();
    expect(start.profile).toEqual([]);
  });
});
