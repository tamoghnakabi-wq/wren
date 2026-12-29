import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Rows deleted elsewhere leave the lists on screen (migration 0020). Realtime matches a deletion with a list's filter
// by the row's replica identity, and doesn't apply row level security to it, so that has to hold what lists filter on
// and nothing anyone could learn from. Runs only when WREN_TEST_DB names a local database (the local Supabase stack).
const URL = process.env.WREN_TEST_DB ?? '';
const local = /@(127\.0\.0\.1|localhost)[:/]/.test(URL);

/** Every `table` + `realtimeFilter` column a live list in src has. */
function filters(): { table: string; column: string }[] {
  const src = join(__dirname, '../src');
  const found: { table: string; column: string }[] = [];
  for (const f of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(f)) continue;
    for (const [, table, rest] of readFileSync(join(src, f), 'utf8').matchAll(/table: '(\w+)'((?:(?!table: ')[\s\S]){0,600}?realtimeFilter: [^\n]*)/g)) {
      const at = rest.slice(rest.indexOf('realtimeFilter: ') + 16);
      const column = /^(?:\w+ && )?\{ column: '(\w+)'/.exec(at)?.[1] ?? (/^'?mine\b/.test(at) ? 'user_id' : /^live\b/.test(at) ? 'session_id' : undefined);
      if (!column) throw new Error(`${f}: which column does "${at.slice(0, 60)}" filter on?`);
      found.push({ table, column });
    }
  }
  return found;
}

describe.skipIf(!local)('deletions in live lists (database)', () => {
  let sql: postgres.Sql;
  /** Published table -> its replica identity: 'f' the whole row, or the columns of the index it goes by. */
  const identity = new Map<string, { kind: string; columns: string[] }>();

  beforeAll(async () => {
    sql = postgres(URL, { onnotice: () => {} });
    for (const r of await sql`
      select c.relname as name, c.relreplident::text as kind,
        (select array_agg(a.attname::text) from pg_index i join pg_attribute a on a.attrelid = c.oid and a.attnum = any(i.indkey)
          where i.indrelid = c.oid and (case when c.relreplident = 'i' then i.indisreplident else i.indisprimary end)) as columns
      from pg_publication_tables p join pg_class c on c.relname = p.tablename and c.relnamespace = 'public'::regnamespace
      where p.pubname = 'supabase_realtime' and p.schemaname = 'public'`)
      identity.set(r.name, { kind: r.kind, columns: r.columns ?? [] });
  });
  afterAll(() => sql?.end());

  it('tell other accounts nothing about what a row said', () => {
    expect(identity.size).toBeGreaterThan(10);
    for (const [table, i] of identity) {
      expect(i.kind, table).not.toBe('f');
      expect(i.columns.filter((c) => c !== 'id' && !c.endsWith('_id')), table).toEqual([]);
    }
  });

  it('reach every list whose rows can be deleted', () => {
    const used = filters();
    expect(used.length).toBeGreaterThan(15);
    for (const table of ['sessions', 'events', 'artifacts', 'schedules', 'connections', 'goals', 'approval_rules', 'start_links', 'digests', 'agent_memories', 'agent_files', 'run_live']) {
      const columns = [...new Set(used.filter((u) => u.table === table).map((u) => u.column))];
      expect(columns.length, table).toBeGreaterThan(0);
      for (const c of columns) expect(identity.get(table)?.columns, `${table}.${c}`).toContain(c);
    }
  });
});
