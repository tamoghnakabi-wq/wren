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

  it('a follow-up cannot write to a different agent’s active or finished task', async () => {
    const t = await runs.startTask({ userId, agentId: agents.Ada, text: 'For Ada' });
    const wrong = () => runs.startTask({ userId, agentId: agents.Bo, sessionId: t.sessionId, text: 'For Bo' });
    await expect(wrong()).rejects.toMatchObject({ status: 404 });
    await answer(t, 'Done');
    await expect(wrong()).rejects.toMatchObject({ status: 404 });
    expect(await userMessages(t.sessionId)).toHaveLength(1);
  });

  it('keeps a follow-up out of a run that is already stopping', async () => {
    const agentId = agents.Ada;
    const t = await runs.startTask({ userId, agentId, text: 'First' });
    const lease = randomUUID();
    await sql`update public.runs set status = 'running', lease_id = ${lease}, lease_until = now() + interval '1 minute' where id = ${t.runId}`;
    expect(await runs.cancelRun(userId, t.runId)).toBe(false);
    const send = () => runs.startTask({ userId, agentId, sessionId: t.sessionId, text: 'Continue differently' });
    await expect(send()).rejects.toMatchObject({ status: 409, code: 'task_stopping' });
    expect(await userMessages(t.sessionId)).toHaveLength(1);
    await runs.finishRun(t.runId, { kind: 'cancelled', steps: 1 }, lease);
    expect((await send()).runId).not.toBe(t.runId);
  });

  it.each(['cancelled', 'paused', 'queued'])('a late answer with an unseen follow-up leaves the task %s', async (status) => {
    const agentId = agents.Ada;
    const t = await runs.startTask({ userId, agentId, text: 'Read the file' });
    const lease = randomUUID();
    await sql`update public.runs set status = 'running', lease_id = ${lease}, lease_until = now() + interval '1 minute' where id = ${t.runId}`;
    const seenSeq = Number((await userMessages(t.sessionId))[0].seq);
    await runs.startTask({ userId, agentId, sessionId: t.sessionId, text: 'Now summarize it' });
    if (status === 'cancelled') await runs.cancelRun(userId, t.runId);
    if (status === 'paused') await runs.pauseRun(userId, t.runId);
    await runs.finishRun(t.runId, { kind: 'completed', result: 'Read it.', steps: 1, seenSeq }, lease);
    const [row] = await sql`select s.status, r.status as run_status, r.lease_id from public.sessions s join public.runs r on s.id = r.session_id where r.id = ${t.runId}`;
    expect(row).toMatchObject({ status, run_status: status, lease_id: null });
  });

  it('drops late notifications after a task or account was deleted', async () => {
    const { notifyUser } = await import('../src/lib/notify');
    const notice = { kind: 'run_completed', title: 'Finished', userId };
    const t = await runs.startTask({ userId, agentId: agents.Ada, text: 'Finished' });
    await sql`delete from public.sessions where id = ${t.sessionId}`;
    expect(await notifyUser({ ...notice, sessionId: t.sessionId })).toBe(false);
    expect(await notifyUser({ ...notice, kind: 'run_failed', userId: randomUUID() })).toBe(false);
  });

  it('only one worker stops an idle computer, and deleted agents need no stop marker', async () => {
    const { stopComputersIfIdle } = await import('../src/lib/runner/tick');
    const stop = vi.fn(async () => {});
    await stopComputersIfIdle(agents.Ada, { stop: async () => {
      await stopComputersIfIdle(agents.Ada, { stop });
      const [mark] = await sql`select stopping from public.agent_computers where agent_id = ${agents.Ada}`;
      expect(mark.stopping).toBeTruthy();
    } });
    await stopComputersIfIdle(randomUUID(), { stop });
    expect(stop).not.toHaveBeenCalled();
    expect((await sql`select stopping from public.agent_computers where agent_id = ${agents.Ada}`)[0].stopping).toBeNull();
  });

  it('cloud workers claim a run once and change the task status atomically', async () => {
    const { claimCloudRun } = await import('../src/lib/runner/tick');
    const [s] = await sql`insert into public.sessions (user_id, agent_id, title, status) values (${userId}, ${agents.Ada}, 'Cloud test', 'queued') returning id`;
    const [r] = await sql`insert into public.runs (user_id, agent_id, session_id, status, runtime)
      values (${userId}, ${agents.Ada}, ${s.id}, 'queued', 'cloud') returning id`;
    await sql`insert into public.agent_computers (agent_id, stopping, stopping_since) values (${agents.Ada}, gen_random_uuid(), now())
      on conflict (agent_id) do update set stopping = excluded.stopping, stopping_since = now()`;
    expect(await claimCloudRun(r.id, randomUUID())).toBeNull();
    expect((await sql`select status, lease_id from public.runs where id = ${r.id}`)[0]).toMatchObject({ status: 'queued', lease_id: null });
    await sql`update public.agent_computers set stopping_since = now() - interval '4 minutes' where agent_id = ${agents.Ada}`;
    const claims = await Promise.all([claimCloudRun(r.id, randomUUID()), claimCloudRun(r.id, randomUUID())]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const [row] = await sql`select s.status, s.xmin = r.xmin as together from public.sessions s join public.runs r on r.session_id = s.id where r.id = ${r.id}`;
    expect(row).toMatchObject({ status: 'running', together: true });
    await sql`update public.runs set status = 'completed', lease_id = null, lease_until = null where id = ${r.id}`;
    await sql`update public.sessions set status = 'completed' where id = ${s.id}`;
    expect(await claimCloudRun(r.id, randomUUID())).toBeNull();
    expect((await sql`select status from public.sessions where id = ${s.id}`)[0].status).toBe('completed');
  });

  it.each(['cancelled', 'paused', 'yield'])('honors %s when a worker hands off a delayed retry', async (action) => {
    const { deferCloudRun } = await import('../src/lib/runner/tick');
    const lease = randomUUID();
    const t = await runs.startTask({ userId, agentId: agents.Ada, text: 'Continue later' });
    await sql`update public.runs set runtime = 'cloud', status = 'running', lease_id = ${lease}, lease_until = now() + interval '1 minute',
      cancel_requested = ${action === 'cancelled'}, pause_requested = ${action === 'paused'} where id = ${t.runId}`;
    const next = { steps: 2, retries: 3, crashes: 1, wakeMs: 240000 };
    expect(await deferCloudRun(t.runId, randomUUID(), next)).toBe('lease-lost');
    expect(await deferCloudRun(t.runId, lease, next)).toBe(action);
    const [r] = await sql`select lease_id, retry_count, wake_at > now() as deferred from public.runs where id = ${t.runId}`;
    if (action === 'yield') expect(r).toMatchObject({ lease_id: null, retry_count: 3, deferred: true });
    else expect(r).toMatchObject({ lease_id: lease, deferred: null });
  });

  it('a completed task stays on its chosen computer when the agent defaults to the cloud', async () => {
    const [a] = await sql`insert into public.agents (user_id, name, instructions, model, runtime) values (${userId}, 'Dee', 'I help.', ${sql.json({ source: 'test', model: 'test' })}, 'cloud') returning id`;
    const t = await runs.startTask({ userId, agentId: a.id, text: 'First', runtime: 'desktop' });
    await answer(t, 'Ready');
    const next = await runs.startTask({ userId, agentId: a.id, sessionId: t.sessionId, text: 'Second' });
    const [original, followUp] = await sql`select runtime, device_id from public.runs where session_id = ${t.sessionId} order by created_at`;
    expect(next.continued).toBe(false);
    expect(original.runtime).toBe('desktop');
    expect(followUp).toEqual(original);
  });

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

  it('a task that ends stops asking and closes any interrupted stream or tool', async () => {
    for (const kind of ['failed', 'completed', 'cancelled'] as const) {
      const t = await runs.startTask({ userId, agentId: agents.Ada, text: `Clean up ${kind}` });
      const [e] = await sql`insert into public.events (user_id, session_id, run_id, type, status, data) values (${userId}, ${t.sessionId}, ${t.runId}, 'tool', 'awaiting_approval', ${sql.json({ name: 'computer.shell', title: 'Run rm' })}) returning id`;
      await sql`insert into public.approvals (user_id, agent_id, session_id, run_id, event_id, tool, title, detail, risk) values (${userId}, ${agents.Ada}, ${t.sessionId}, ${t.runId}, ${e.id}, 'computer.shell', 'Run rm', '{}'::jsonb, 'high')`;
      await sql`update public.runs set status = 'running' where id = ${t.runId}`;
      await sql`insert into public.events (user_id, session_id, run_id, type, status, data) values
        (${userId}, ${t.sessionId}, ${t.runId}, 'message', 'streaming', '{"role":"assistant","text":"Partial"}'),
        (${userId}, ${t.sessionId}, ${t.runId}, 'tool', 'running', '{}'),
        (${userId}, ${t.sessionId}, ${t.runId}, 'tool', 'awaiting_agent', '{}')`;
      await runs.finishRun(t.runId, kind === 'failed' ? { kind, error: 'It broke.', steps: 1 } : kind === 'cancelled' ? { kind, steps: 1 } : { kind, result: 'Done.', steps: 1 });
      expect(await sql`select id from public.events where run_id = ${t.runId} and status in ('running', 'streaming', 'awaiting_agent')`).toHaveLength(0);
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
