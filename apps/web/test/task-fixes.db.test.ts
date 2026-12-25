import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The 2026-12-25 bug hunt's server fixes against a real Postgres with Wren's migrations. Runs only when
// WREN_TEST_DB names a local database (the local Supabase stack); the throwaway user is removed after.
const URL = process.env.WREN_TEST_DB ?? '';
const local = /@(127\.0\.0\.1|localhost)[:/]/.test(URL);

vi.stubGlobal('fetch', async () => new Response('{}')); // pushes and kicks: nothing to reach in tests
const userId = randomUUID();

describe.skipIf(!local)('hand-offs, ended tasks, check-ins and app servers (database)', () => {
  let sql: postgres.Sql;
  let runs: typeof import('../src/lib/runs');
  let goals: typeof import('../src/lib/goals');
  const agents: Record<string, string> = {};

  beforeAll(async () => {
    process.env.DATABASE_URL = URL;
    sql = postgres(URL, { onnotice: () => {} });
    runs = await import('../src/lib/runs');
    goals = await import('../src/lib/goals');
    await sql`insert into auth.users (id, email, aud, role) values (${userId}, ${`hunt-${userId.slice(0, 8)}@example.test`}, 'authenticated', 'authenticated')`;
    const [d] = await sql`insert into public.devices (user_id, name, platform, last_seen_at) values (${userId}, 'Test Mac', 'darwin', now()) returning id`;
    for (const [name, source] of [['Ada', 'claude-code'], ['Bo', 'codex'], ['Cy', 'local']])
      agents[name] = (await sql`insert into public.agents (user_id, name, instructions, model, runtime, device_id, autonomy, tools)
        values (${userId}, ${name}, 'I help.', ${sql.json({ source, model: 'default' })}, 'desktop', ${d.id}, 'careful', '{}'::jsonb) returning id`)[0].id as string;
  });

  afterAll(async () => {
    if (!sql) return;
    for (const t of ['notifications', 'goals', 'sessions', 'agents', 'devices']) await sql`delete from ${sql(`public.${t}`)} where user_id = ${userId}`;
    await sql`delete from auth.users where id = ${userId}`;
    await sql.end();
    const { db } = await import('../src/lib/db');
    await db().end();
  });

  beforeEach(async () => {
    await sql`delete from public.goals where user_id = ${userId}`;
    await sql`delete from public.sessions where user_id = ${userId}`;
  });

  /** The run answers and ends. */
  async function answer(t: { sessionId: string; runId: string }, text: string) {
    await sql`insert into public.events (user_id, session_id, run_id, type, status, data) values (${userId}, ${t.sessionId}, ${t.runId}, 'message', 'done', ${sql.json({ role: 'assistant', text })})`;
    await sql`update public.runs set status = 'running' where id = ${t.runId}`;
    await runs.finishRun(t.runId, { kind: 'completed', result: text, steps: 1 });
  }
  const userMessages = (sessionId: string) => sql`select seq, data->>'text' as text, data->>'context' as context from public.events where session_id = ${sessionId} and type = 'message' and data->>'role' = 'user' order by seq`;

  it('a carried-on task keeps the conversation it was given when a message is edited, and when it’s carried on again', async () => {
    const first = await runs.startTask({ userId, agentId: agents.Ada, text: 'Plan the MARBLE trip' });
    await answer(first, 'Day one is the QUARRY.');
    const second = await runs.handOff(userId, first.sessionId, agents.Bo);
    let [m1] = await userMessages(second.sessionId);
    expect(m1.context).toContain('QUARRY');
    await answer(second, 'Booked the FERRY.');

    // Its first message edited.
    const edited = await runs.editSessionMessage({ userId, sessionId: second.sessionId, seq: Number(m1.seq), text: 'Carry on, but cheaper' });
    [m1] = await userMessages(second.sessionId);
    expect(m1.text).toBe('Carry on, but cheaper');
    expect(m1.context).toContain('MARBLE');
    expect(m1.context).toContain('QUARRY');
    await answer(edited, 'Booked the BUS.');

    // A later message edited: a CLI engine starts afresh, so it gets both conversations again.
    const later = await runs.startTask({ userId, agentId: agents.Bo, sessionId: second.sessionId, text: 'And a hotel' });
    await answer(later, 'Which town?');
    const m2 = (await userMessages(second.sessionId))[1];
    const again = await runs.editSessionMessage({ userId, sessionId: second.sessionId, seq: Number(m2.seq), text: 'And a hostel' });
    const after = (await userMessages(second.sessionId))[1];
    expect(after.text).toBe('And a hostel');
    expect(after.context).toContain('QUARRY');
    expect(after.context).toContain('Booked the BUS.');
    expect(after.context).not.toContain('Which town?');
    await answer(again, 'Found a HOSTEL.');

    // Carried on once more: the third agent gets the first one's part too.
    const third = await runs.handOff(userId, second.sessionId, agents.Cy);
    const [t] = await userMessages(third.sessionId);
    for (const part of ['MARBLE', 'QUARRY', 'Booked the BUS.', 'Found a HOSTEL.']) expect(t.context).toContain(part);
  });

  it('a task that fails or completes stops asking', async () => {
    for (const kind of ['failed', 'completed'] as const) {
      const t = await runs.startTask({ userId, agentId: agents.Ada, text: `Clean up ${kind}` });
      const [e] = await sql`insert into public.events (user_id, session_id, run_id, type, status, data) values (${userId}, ${t.sessionId}, ${t.runId}, 'tool', 'awaiting_approval', ${sql.json({ name: 'computer.shell', title: 'Run rm' })}) returning id`;
      await sql`insert into public.approvals (user_id, agent_id, session_id, run_id, event_id, tool, title, detail, risk) values (${userId}, ${agents.Ada}, ${t.sessionId}, ${t.runId}, ${e.id}, 'computer.shell', 'Run rm', '{}'::jsonb, 'high')`;
      await sql`update public.runs set status = 'running' where id = ${t.runId}`;
      await runs.finishRun(t.runId, kind === 'failed' ? { kind, error: 'It broke.', steps: 1 } : { kind, result: 'Done.', steps: 1 });
      const [r] = await sql`select r.status, (select status from public.approvals where run_id = r.id) as approval, (select status from public.events where id = ${e.id}) as step from public.runs r where r.id = ${t.runId}`;
      expect({ ...r }).toEqual({ status: kind, approval: 'cancelled', step: 'cancelled' });
    }
  });

  it('a goal’s check-in never answers a question', async () => {
    const g = await goals.createGoal(userId, { agentId: agents.Ada, title: 'Run 10k', details: '', checkIn: 'weekly' });
    const [goal] = await sql`select id, session_id from public.goals where user_id = ${userId}`;
    expect(goal.session_id).toBe(g.sessionId);
    const [run] = await sql`select id from public.runs where session_id = ${goal.session_id}`;
    await sql`insert into public.events (user_id, session_id, run_id, type, status, data) values (${userId}, ${goal.session_id}, ${run.id}, 'tool', 'awaiting_input', ${sql.json({ name: 'user.ask', args: { question: 'Which race?' } })})`;
    await sql`update public.runs set status = 'waiting' where id = ${run.id}`;
    await expect(goals.checkInNow(userId, goal.id)).rejects.toThrow('waiting for your answer');
    expect(await userMessages(goal.session_id)).toHaveLength(1);
    expect((await sql`select status from public.runs where id = ${run.id}`)[0].status).toBe('waiting');
  });

  it('testing an app server saves the tools it has now', async () => {
    const tools = [{ name: 'new_tool', description: 'New', inputSchema: { type: 'object' } }];
    const [c] = await sql`insert into public.connections (user_id, kind, provider, label, config, status) values (${userId}, 'service', 'mcp', 'Notes', ${sql.json({ url: 'https://mcp.example.test/mcp', tools: [] })}, 'error') returning id`;
    // `@/…` isn't resolved in tests: each is handed over by hand.
    const auth = await import('../src/lib/auth');
    vi.doMock('@/lib/auth', () => ({ ...auth, requireUser: async () => ({ id: userId }) }));
    vi.doMock('@/lib/mcp', () => ({ probeMcp: async () => tools }));
    vi.doMock('@/lib/db', () => import('../src/lib/db'));
    vi.doMock('@/lib/http', () => import('../src/lib/http'));
    vi.doMock('@/lib/models', () => import('../src/lib/models'));
    const { POST } = await import('../src/app/api/connections/[id]/route');
    const res = await POST(new Request('http://localhost/api', { method: 'POST', body: '{}' }), { params: Promise.resolve({ id: c.id }) });
    expect(await res.json()).toEqual({ ok: true, error: null, tools: 1 });
    const [now] = await sql`select status, config from public.connections where id = ${c.id}`;
    expect({ ...now }).toEqual({ status: 'active', config: { url: 'https://mcp.example.test/mcp', tools } });
    await sql`delete from public.connections where id = ${c.id}`;
  });
});
