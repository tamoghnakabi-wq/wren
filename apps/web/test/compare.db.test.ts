import { createHash, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// "Ask two agents" (lib/compare.ts) against a real Postgres with Wren's migrations. Runs only when WREN_TEST_DB
// names a local database.
const URL = process.env.WREN_TEST_DB ?? '';
const local = /@(127\.0\.0\.1|localhost)[:/]/.test(URL);

vi.stubGlobal('fetch', async () => new Response('{}'));
const userId = randomUUID();

describe.skipIf(!local)('ask two agents (database)', () => {
  let sql: postgres.Sql;
  let compare: typeof import('../src/lib/compare');
  let runs: typeof import('../src/lib/runs');
  const agents: Record<string, string> = {};

  const agent = async (name: string, model: object | null, device: string | null) =>
    (await sql`insert into public.agents (user_id, name, instructions, model, runtime, device_id, autonomy, tools)
      values (${userId}, ${name}, 'I help.', ${sql.json((model ?? {}) as never)}, 'desktop', ${device}, 'autonomous', '{}'::jsonb) returning id`)[0].id as string;
  const tasks = (id: string) => sql`select s.*, a.name, r.id as run_id, r.status as run_status, r.autonomy_cap from public.sessions s join public.agents a on a.id = s.agent_id join public.runs r on r.session_id = s.id where s.compare_id = ${id} order by a.name`;
  const context = async (sessionId: string) => (await sql`select data->>'context' as c from public.events where session_id = ${sessionId} and type = 'message' order by seq desc limit 1`)[0].c as string;

  beforeAll(async () => {
    process.env.DATABASE_URL = URL;
    sql = postgres(URL, { onnotice: () => {} });
    compare = await import('../src/lib/compare');
    runs = await import('../src/lib/runs');
    await sql`insert into auth.users (id, email, aud, role) values (${userId}, ${`compare-${userId.slice(0, 8)}@example.test`}, 'authenticated', 'authenticated')`;
    const [d] = await sql`insert into public.devices (user_id, name, platform, last_seen_at) values (${userId}, 'Test Mac', 'darwin', now()) returning id`;
    await sql`insert into public.device_secrets (device_id, token_hash, channel_key) values (${d.id}, ${createHash('sha256').update('t').digest('hex')}, ${randomUUID()})`;
    agents.kit = await agent('Kit', { source: 'claude-code', model: 'default' }, d.id);
    agents.sol = await agent('Sol', { source: 'codex', model: 'default' }, d.id);
    agents.bare = await agent('Bare', null, d.id);
  });
  afterAll(async () => {
    if (!sql) return;
    for (const t of ['notifications', 'sessions', 'agents', 'devices']) await sql`delete from ${sql(`public.${t}`)} where user_id = ${userId}`;
    await sql`delete from auth.users where id = ${userId}`;
    await sql.end();
    await (await import('../src/lib/db')).db().end();
  });
  beforeEach(async () => {
    await sql`delete from public.sessions where user_id = ${userId}`;
  });

  it('gives both the same task, each told about the other and to change nothing', async () => {
    const r = await compare.startCompare({ userId, agentId: agents.kit, text: 'Which laptop should I buy?' }, agents.sol);
    const both = await tasks(r.compareId);
    expect(both.map((t) => t.name)).toEqual(['Kit', 'Sol']);
    expect(both[0].id).toBe(r.sessionId);
    // A worker can see both tasks or neither. First and second remain in display order.
    const committed = await sql`select id, xmin::text as tx from public.sessions where compare_id = ${r.compareId} order by created_at`;
    expect(committed[0].tx).toBe(committed[1].tx);
    expect(committed[0].id).toBe(r.sessionId);
    expect(both.every((t) => t.title === 'Which laptop should I buy?' && t.autonomy_cap === 'balanced')).toBe(true);
    expect(await context(both[0].id)).toMatch(/gave this same task to Sol.*don't create, change or delete files/s);
    expect(await context(both[1].id)).toContain('gave this same task to Kit');
  });

  it('starts neither when one can’t start, and says why', async () => {
    await sql`update public.agents set last_active_at = null where id = ${agents.kit}`;
    await expect(compare.startCompare({ userId, agentId: agents.kit, text: 'Hi' }, agents.bare)).rejects.toThrow(/Bare couldn’t start, so neither did\. Choose a model/);
    expect((await sql`select count(*)::int as n from public.sessions where user_id = ${userId}`)[0].n).toBe(0);
    expect((await sql`select last_active_at from public.agents where id = ${agents.kit}`)[0].last_active_at).toBeNull();
    await expect(compare.startCompare({ userId, agentId: agents.kit, text: 'Hi' }, agents.kit)).rejects.toThrow(/two different agents/);
    await expect(compare.startCompare({ userId, agentId: agents.kit, text: 'Hi' }, randomUUID())).rejects.toThrow(/not found/);
  });

  it('regenerating the original comparison keeps its instructions and autonomy cap', async () => {
    const { sessionId, runId } = await compare.startCompare({ userId, agentId: agents.kit, text: 'A plan' }, agents.sol);
    await sql`update public.runs set status = 'completed', ended_at = now() where id = ${runId}`;
    const [m] = await sql`select seq from public.events where session_id = ${sessionId} and type = 'message'`;
    const again = await runs.editSessionMessage({ userId, sessionId, seq: Number(m.seq), text: 'A plan', regenerate: true });
    expect((await sql`select autonomy_cap from public.runs where id = ${again.runId}`)[0].autonomy_cap).toBe('balanced');
    expect(await context(sessionId)).toMatch(/gave this same task to Sol.*don't create, change or delete files/s);
    await sql`update public.runs set status = 'completed', ended_at = now() where id = ${again.runId}`;
    const next = await runs.startTask({ userId, agentId: agents.kit, sessionId, text: 'Carry that out' });
    expect(await context(sessionId)).toMatch(/alongside Sol.*no longer applies/s);
    expect((await sql`select autonomy_cap from public.runs where id = ${next.runId}`)[0].autonomy_cap).toBeNull();
  });

  it('keeping one stops and archives the other, which can come back; then the kept one may act again', async () => {
    const { compareId, sessionId } = await compare.startCompare({ userId, agentId: agents.kit, text: 'Plan my week' }, agents.sol);
    const [kit, sol] = await tasks(compareId);
    await sql`update public.runs set status = 'completed', ended_at = now() where id = ${kit.run_id}`;
    await expect(compare.keepAnswer(randomUUID(), compareId, sessionId)).rejects.toThrow(/not found/);
    await expect(compare.keepAnswer(userId, compareId, randomUUID())).rejects.toThrow(/not found/);
    await compare.keepAnswer(userId, compareId, sessionId);
    let now = await tasks(compareId);
    expect(now.map((t) => [t.name, !!t.archived_at, t.run_status])).toEqual([['Kit', false, 'completed'], ['Sol', true, 'cancelled']]);
    await compare.keepAnswer(userId, compareId, null);
    now = await tasks(compareId);
    expect(now.every((t) => !t.archived_at)).toBe(true);
    expect(sol.id).not.toBe(kit.id);

    await runs.startTask({ userId, agentId: agents.kit, sessionId, text: 'Put it in my calendar' });
    expect(await context(sessionId)).toMatch(/alongside Sol.*no longer applies/s);
    await sql`update public.runs set status = 'completed', ended_at = now() where session_id = ${sessionId}`;
    await runs.startTask({ userId, agentId: agents.kit, sessionId, text: 'Thanks' });
    expect(await context(sessionId)).not.toContain('alongside Sol');
  });
});
