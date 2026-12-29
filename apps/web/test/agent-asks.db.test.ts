import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Agents asking agents (task.ask_agent) against a real Postgres with Wren's migrations: who may ask whom,
// the link and limits, the answer reaching the asker, and Stop reaching the agents it asked. Runs only
// when WREN_TEST_DB names a local database (e.g. the local Supabase stack); a throwaway user is created
// and removed. Every agent here works on a (fake) computer, so nothing calls out to the cloud.
const URL = process.env.WREN_TEST_DB ?? '';
const local = /@(127\.0\.0\.1|localhost)[:/]/.test(URL);

vi.stubGlobal('fetch', async () => new Response('{}')); // kickTick and pushes: nothing to reach in tests

describe.skipIf(!local)('agents asking agents (database)', () => {
  let sql: postgres.Sql;
  let runs: typeof import('../src/lib/runs');
  const userId = randomUUID();
  let deviceId = '';
  const agent: Record<string, string> = {};

  beforeAll(async () => {
    process.env.DATABASE_URL = URL;
    sql = postgres(URL, { onnotice: () => {} });
    runs = await import('../src/lib/runs');
    await sql`insert into auth.users (id, email, aud, role) values (${userId}, ${`asks-${userId.slice(0, 8)}@example.test`}, 'authenticated', 'authenticated')`;
    const [d] = await sql`insert into public.devices (user_id, name, platform, last_seen_at) values (${userId}, 'Test Mac', 'darwin', now()) returning id`;
    deviceId = d.id;
    const add = async (name: string, autonomy: string, source: string) => {
      const [a] = await sql`insert into public.agents (user_id, name, instructions, model, runtime, device_id, autonomy, tools)
        values (${userId}, ${name}, ${`I am ${name}.\nMore.`}, ${sql.json({ source, model: 'default' })}, 'desktop', ${deviceId}, ${autonomy}, '{}'::jsonb) returning id`;
      agent[name] = a.id;
    };
    await add('Grok', 'balanced', 'grok-build');
    await add('Claude', 'autonomous', 'claude-code');
    await add('Scout', 'careful', 'openai');
    await sql`update public.agents set tools = ${sql.json({ agents: [agent.Claude, agent.Scout] })} where id = ${agent.Grok}`;
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`delete from public.sessions where user_id = ${userId}`;
    await sql`delete from public.agents where user_id = ${userId}`;
    await sql`delete from public.devices where user_id = ${userId}`;
    await sql`delete from auth.users where id = ${userId}`;
    await sql.end();
    const { db } = await import('../src/lib/db');
    await db().end();
  });

  beforeEach(async () => {
    await sql`delete from public.sessions where user_id = ${userId}`;
    await sql`update public.devices set last_seen_at = now() where id = ${deviceId}`;
  });

  /** A running task of Grok's with one ask_agent step (whose id is the ask key). */
  async function askingTask() {
    const t = await runs.startTask({ userId, agentId: agent.Grok, text: 'Plan the launch' });
    await sql`update public.runs set status = 'running', lease_id = ${randomUUID()}, lease_until = now() + interval '2 minutes' where id = ${t.runId}`;
    const step = async () => {
      const [e] = await sql`insert into public.events (user_id, session_id, run_id, type, status, data)
        values (${userId}, ${t.sessionId}, ${t.runId}, 'tool', 'running', ${sql.json({ callId: randomUUID(), name: 'task.ask_agent', args: {}, title: 'Ask', risk: 'low' })}) returning id`;
      return e.id as string;
    };
    return { ...t, step };
  }
  type RunRow = { id: string; user_id: string; agent_id: string; session_id: string; trigger: string; status: string; autonomy_cap: string | null };
  const run = async (id: string) => (await sql`select * from public.runs where id = ${id}`)[0] as RunRow;
  const childRun = async (sessionId: string) => (await sql`select * from public.runs where session_id = ${sessionId}`)[0] as RunRow;
  const ask = (runId: string, key: string, who = 'Claude', question = 'Is the plan sound?') => runs.askAgent({ userId, runId, key, agent: who, question });

  it('starts the asked agent’s task linked to the asker, with the stricter autonomy, once per key', async () => {
    const t = await askingTask();
    const key = await t.step();
    const r = await ask(t.runId, key, 'claude'); // names match regardless of case
    expect(r).toMatchObject({ agent: 'Claude' });
    const sessionId = (r as { sessionId: string }).sessionId;
    const [s] = await sql`select * from public.sessions where id = ${sessionId}`;
    expect(s).toMatchObject({ agent_id: agent.Claude, parent_session_id: t.sessionId, parent_run_id: t.runId, parent_ask_key: key });
    const c = await childRun(sessionId);
    // Claude is autonomous, Grok balanced: the asked task works as balanced.
    expect(c).toMatchObject({ trigger: 'agent', autonomy_cap: 'balanced', status: 'queued' });
    expect(runs.stricter('autonomous', c.autonomy_cap)).toBe('balanced');
    expect(runs.stricter('careful', c.autonomy_cap)).toBe('careful');
    const [msg] = await sql`select data from public.events where run_id = ${c.id} and type = 'message'`;
    expect(msg.data.text).toBe('Is the plan sound?');
    expect(msg.data.context).toContain('This question comes from Grok');
    expect(msg.data.context).toContain('"Plan the launch"');
    // Asked again with the same key (a re-run step): the same task, nothing new.
    expect(await ask(t.runId, key)).toEqual(r);
    expect((await sql`select count(*)::int as n from public.sessions where parent_run_id = ${t.runId}`)[0].n).toBe(1);
  });

  it('refuses agents the user didn’t pick, the asker itself, and asks from an asked agent', async () => {
    const t = await askingTask();
    const key = await t.step();
    expect(await ask(t.runId, key, 'Grok')).toMatchObject({ error: expect.stringContaining('isn’t one of the agents you may ask (you may ask: Claude, Scout)') });
    expect(await ask(t.runId, key, 'Nobody')).toMatchObject({ error: expect.stringContaining('isn’t one of the agents') });
    // Claude's own task (asked by Grok) can't ask further, even with Grok on its list.
    await sql`update public.agents set tools = ${sql.json({ agents: [agent.Grok, agent.Scout] })} where id = ${agent.Claude}`;
    const r = (await ask(t.runId, key)) as { sessionId: string };
    const c = await childRun(r.sessionId);
    expect(await runs.askAgent({ userId, runId: c.id, key: 'k', agent: 'Scout', question: 'q' })).toMatchObject({ error: expect.stringContaining('can’t ask a further agent') });
    expect(await runs.askableAgents(c, { agents: [agent.Grok, agent.Scout] })).toEqual([]);
    expect(await runs.askableAgents(await run(t.runId), { agents: [agent.Claude, agent.Scout, agent.Grok] })).toEqual([
      { name: 'Claude', brain: 'Claude Code', about: 'I am Claude.' },
      { name: 'Scout', brain: 'OpenAI', about: 'I am Scout.' },
    ]);
    await sql`update public.agents set tools = '{}'::jsonb where id = ${agent.Claude}`;
  });

  it('refuses when the asked agent’s computer is offline, and past the limits', async () => {
    const t = await askingTask();
    await sql`update public.devices set last_seen_at = now() - interval '10 minutes' where id = ${deviceId}`;
    expect(await ask(t.runId, await t.step())).toMatchObject({ error: expect.stringContaining('isn’t online right now') });
    await sql`update public.devices set last_seen_at = now() where id = ${deviceId}`;
    for (let i = 0; i < runs.MAX_ACTIVE_ASKS; i++) expect(await ask(t.runId, await t.step())).toHaveProperty('sessionId');
    expect(await ask(t.runId, await t.step())).toMatchObject({ error: expect.stringContaining('already answering') });
    await sql`update public.runs set status = 'completed' where trigger = 'agent' and user_id = ${userId}`;
    for (let i = runs.MAX_ACTIVE_ASKS; i < runs.MAX_ASKS_PER_RUN; i++) expect(await ask(t.runId, await t.step())).toHaveProperty('sessionId');
    expect(await ask(t.runId, await t.step())).toMatchObject({ error: expect.stringContaining('the most one task may') });
  });

  it('brings the answer back: the asker waits (busy, not needing the user) and is queued again when it comes', async () => {
    const t = await askingTask();
    const key = await t.step();
    const { sessionId } = (await ask(t.runId, key)) as { sessionId: string };
    await sql`update public.events set status = 'awaiting_agent' where id = ${key}`;
    expect(await runs.finishRun(t.runId, { kind: 'waiting_agent', steps: 1 })).toBe('paused');
    expect(await run(t.runId)).toMatchObject({ status: 'waiting' });
    expect((await sql`select status from public.sessions where id = ${t.sessionId}`)[0].status).toBe('running');
    expect(await runs.agentAnswer(userId, t.runId, key)).toEqual({ state: 'pending', agent: 'Claude' });

    const c = await childRun(sessionId);
    expect(await runs.finishRun(c.id, { kind: 'completed', result: 'Yes, ship it.', steps: 2 })).toBe('ended');
    expect(await run(t.runId)).toMatchObject({ status: 'queued' });
    expect(await runs.agentAnswer(userId, t.runId, key)).toEqual({ state: 'answered', agent: 'Claude', answer: 'Yes, ship it.' });
    // The answer goes to Grok, not to the user as "Claude finished".
    expect((await sql`select count(*)::int as n from public.notifications where user_id = ${userId} and kind = 'run_completed'`)[0].n).toBe(0);
  });

  it('catches an answer that came while the asker was still stopping', async () => {
    const t = await askingTask();
    const key = await t.step();
    const { sessionId } = (await ask(t.runId, key)) as { sessionId: string };
    await sql`update public.events set status = 'awaiting_agent' where id = ${key}`;
    // The asked agent finishes first: its wake-up finds the asker still running and leaves it.
    await runs.finishRun((await childRun(sessionId)).id, { kind: 'failed', error: 'no model', steps: 0 });
    expect(await run(t.runId)).toMatchObject({ status: 'running' });
    expect(await runs.finishRun(t.runId, { kind: 'waiting_agent', steps: 1 })).toBe('resumed');
    expect(await run(t.runId)).toMatchObject({ status: 'queued' });
    expect(await runs.agentAnswer(userId, t.runId, key)).toMatchObject({ state: 'failed', error: 'Claude couldn’t answer: no model.' });
  });

  it('keeps waiting for the user when the asker also waits for an approval', async () => {
    const t = await askingTask();
    const key = await t.step();
    const { sessionId } = (await ask(t.runId, key)) as { sessionId: string };
    await sql`update public.events set status = 'awaiting_agent' where id = ${key}`;
    await sql`update public.events set status = 'awaiting_approval' where id = ${await t.step()}`;
    await sql`update public.runs set status = 'waiting', lease_id = null, lease_until = null where id = ${t.runId}`;
    await runs.finishRun((await childRun(sessionId)).id, { kind: 'completed', result: 'ok', steps: 1 });
    expect(await run(t.runId)).toMatchObject({ status: 'waiting' });
  });

  it('stops the agents a task asked when it ends, saying why', async () => {
    const t = await askingTask();
    const { sessionId } = (await ask(t.runId, await t.step())) as { sessionId: string };
    expect(await runs.finishRun(t.runId, { kind: 'cancelled', steps: 1 })).toBe('ended');
    const c = await childRun(sessionId);
    expect(c.status).toBe('cancelled');
    const [note] = await sql`select data from public.events where run_id = ${c.id} and type = 'status'`;
    expect(note.data.text).toBe('Grok’s task ended, so it no longer needs this answer.');
  });

  it('stops the agent an engine stopped waiting for, saying why, and only that one', async () => {
    const t = await askingTask();
    const { sessionId } = (await ask(t.runId, 'engine:abc')) as { sessionId: string };
    const { sessionId: other } = (await ask(t.runId, 'engine:def', 'Claude', 'Another question?')) as { sessionId: string };
    await runs.cancelAsk(userId, t.runId, 'engine:abc');
    const c = await childRun(sessionId);
    expect(c.status).toBe('cancelled');
    const [note] = await sql`select data from public.events where run_id = ${c.id} and type = 'status'`;
    expect(note.data.text).toBe('Grok stopped waiting for this answer.');
    expect((await childRun(other)).status).not.toBe('cancelled');
    // Another account can't stop it.
    await runs.cancelAsk(randomUUID(), t.runId, 'engine:def');
    expect((await childRun(other)).status).not.toBe('cancelled');
  });

  it('says only once why an asked agent stops, however often it is asked to', async () => {
    const t = await askingTask();
    const key = await t.step();
    const { sessionId } = (await ask(t.runId, key)) as { sessionId: string };
    // Its computer is busy with it, so it takes a while to stop.
    await sql`update public.runs set status = 'running', lease_id = ${randomUUID()}, lease_until = now() + interval '2 minutes' where session_id = ${sessionId}`;
    for (let i = 0; i < 4; i++) await runs.cancelAsk(userId, t.runId, key);
    expect((await childRun(sessionId)) as unknown).toMatchObject({ status: 'running', cancel_requested: true });
    expect(await sql`select 1 from public.events where session_id = ${sessionId} and type = 'status'`).toHaveLength(1);
  });

  it('cron: wakes an asker whose wake-up was missed, and stops asked agents that ran too long', async () => {
    const t = await askingTask();
    const key = await t.step();
    const { sessionId } = (await ask(t.runId, key)) as { sessionId: string };
    await sql`update public.events set status = 'awaiting_agent' where id = ${key}`;
    await sql`update public.runs set status = 'waiting', lease_id = null, lease_until = null where id = ${t.runId}`;
    // The answer is in, but the wake-up never happened (as if the server died between the two).
    await sql`update public.runs set status = 'completed', result = 'done', ended_at = now() - interval '1 minute' where session_id = ${sessionId}`;
    // (It looks at everyone's: other tests share this database.)
    expect((await runs.tidyAsks()).woken).toBeGreaterThanOrEqual(1);
    expect(await run(t.runId)).toMatchObject({ status: 'queued' });

    const t2 = await askingTask();
    const { sessionId: s2 } = (await ask(t2.runId, await t2.step())) as { sessionId: string };
    await sql`update public.runs set created_at = now() - make_interval(mins => ${runs.ASK_MINUTES + 1}) where session_id = ${s2}`;
    // Also for someone without an account who has no room left (0023).
    await sql`insert into public.guest_usage (user_id, bytes, tasks) values (${userId}, ${30 * 1024 * 1024}, 900)`;
    try {
      expect((await runs.tidyAsks()).stopped).toBeGreaterThanOrEqual(1);
      expect((await childRun(s2)).status).toBe('cancelled');
    } finally {
      await sql`delete from public.guest_usage where user_id = ${userId}`;
    }
  });

  const askWith = (runId: string, key: string, more: { agent?: string; question?: string; followUp?: boolean } = {}) =>
    runs.askAgent({ userId, runId, key, agent: 'Claude', question: 'Is the plan sound?', ...more });
  const runsOf = async (sessionId: string) => (await sql`select * from public.runs where session_id = ${sessionId} order by created_at`) as unknown as RunRow[];

  it('writes back in the same conversation: a new question with its own answer, across the task’s messages', async () => {
    const t = await askingTask();
    expect(await askWith(t.runId, 'k0', { followUp: true })).toEqual({ error: 'You haven’t asked Claude anything in this task yet. Ask without follow_up, with everything it needs to know.' });
    const first = (await askWith(t.runId, 'k1')) as { sessionId: string };
    // Still working on the first question: get that answer first.
    expect(await askWith(t.runId, 'k2', { followUp: true, question: 'Why?' })).toEqual({ error: 'Claude is still busy in that conversation. Get its answer first, then write back.' });
    await runs.finishRun((await runsOf(first.sessionId))[0].id, { kind: 'completed', result: 'Yes. Which market?', steps: 1 });
    const second = (await askWith(t.runId, 'k2', { followUp: true, question: 'Australia. Still yes?' })) as { sessionId: string };
    expect(second.sessionId).toBe(first.sessionId);
    // The same key finds the same question, also now that it is being answered.
    expect(await askWith(t.runId, 'k2', { followUp: true, question: 'Australia. Still yes?' })).toEqual(second);
    const [, b] = await runsOf(first.sessionId);
    expect(await runsOf(first.sessionId)).toHaveLength(2);
    expect(b).toMatchObject({ trigger: 'agent', autonomy_cap: 'balanced' });
    expect(await runs.agentAnswer(userId, t.runId, 'k1')).toMatchObject({ state: 'answered', answer: 'Yes. Which market?' });
    expect(await runs.agentAnswer(userId, t.runId, 'k2')).toEqual({ state: 'pending', agent: 'Claude' });
    await runs.finishRun(b.id, { kind: 'completed', result: 'Still yes.', steps: 1 });
    expect(await runs.agentAnswer(userId, t.runId, 'k2')).toMatchObject({ state: 'answered', answer: 'Still yes.' });
    // The question shows whose it is, and isn't taken for the user's words.
    const [m] = await sql`select data from public.events where run_id = ${b.id} and type = 'message'`;
    expect(m.data).toMatchObject({ role: 'user', text: 'Australia. Still yes?', from: { agentId: agent.Grok, name: 'Grok', sessionId: t.sessionId } });
    expect(m.data.context).toContain('This question comes from Grok');

    // A later message of the same task still knows the conversation.
    await runs.finishRun(t.runId, { kind: 'completed', result: 'Launch.', steps: 2 });
    const next = await runs.startTask({ userId, agentId: agent.Grok, sessionId: t.sessionId, text: 'Ask again' });
    expect(((await askWith(next.runId, 'k3', { followUp: true })) as { sessionId: string }).sessionId).toBe(first.sessionId);
    // Another task doesn't.
    const other = await askingTask();
    expect(await askWith(other.runId, 'k4', { followUp: true })).toHaveProperty('error');
  });

  it('stops only the questions of the run that ended, and only the one no longer waited for', async () => {
    const t = await askingTask();
    const { sessionId } = (await askWith(t.runId, 'k1')) as { sessionId: string };
    await runs.finishRun((await runsOf(sessionId))[0].id, { kind: 'completed', result: 'Yes', steps: 1 });
    await askWith(t.runId, 'k2', { followUp: true });
    await runs.cancelAsk(userId, t.runId, 'k1');
    expect((await runsOf(sessionId)).map((r) => r.status)).toEqual(['completed', 'queued']);
    await runs.cancelAsk(userId, t.runId, 'k2');
    expect((await runsOf(sessionId)).map((r) => r.status)).toEqual(['completed', 'cancelled']);
  });

  it('wakes an agent waiting for several background answers once, when the last is in', async () => {
    const t = await askingTask();
    const [a, b] = [await t.step(), await t.step()];
    const one = (await ask(t.runId, a)) as { sessionId: string };
    const two = (await ask(t.runId, b, 'Scout')) as { sessionId: string };
    await sql`update public.events set status = 'done' where id in (${a}, ${b})`;
    const wait = await t.step();
    await sql`update public.events set status = 'awaiting_agent', data = data || ${sql.json({ name: 'task.agent_answers', waitsFor: [a, b] })} where id = ${wait}`;
    expect(await runs.finishRun(t.runId, { kind: 'waiting_agent', steps: 1 })).toBe('paused');
    await runs.finishRun((await childRun(one.sessionId)).id, { kind: 'completed', result: 'A', steps: 1 });
    expect(await run(t.runId)).toMatchObject({ status: 'waiting' });
    expect(await runs.tidyAsks()).toMatchObject({ woken: 0 });
    await runs.finishRun((await childRun(two.sessionId)).id, { kind: 'completed', result: 'B', steps: 1 });
    expect(await run(t.runId)).toMatchObject({ status: 'queued' });
  });

  it('wakes an agent whose asked agent’s task was deleted, rather than leaving it waiting', async () => {
    const t = await askingTask();
    const key = await t.step();
    const { sessionId } = (await ask(t.runId, key)) as { sessionId: string };
    await sql`update public.events set status = 'awaiting_agent' where id = ${key}`;
    await runs.finishRun(t.runId, { kind: 'waiting_agent', steps: 1 });
    await sql`delete from public.sessions where id = ${sessionId}`;
    expect(await runs.tidyAsks()).toMatchObject({ woken: 1 });
    expect(await runs.agentAnswer(userId, t.runId, key)).toMatchObject({ state: 'failed', error: expect.stringContaining('lost') });
  });

  it('lets a task ask an agent the user names with @, in that task only and never from another agent’s words', async () => {
    const named = async (sessionId: string) => (await sql`select mentioned_agents from public.sessions where id = ${sessionId}`)[0].mentioned_agents as string[];
    const askable = async (runId: string) => (await runs.askableAgents(await run(runId), {})).map((a) => a.name);
    // Scout's settings let it ask nobody.
    const t = await runs.startTask({ userId, agentId: agent.Scout, text: 'Check this with @claude, not with me@grok.example' });
    expect(await named(t.sessionId)).toEqual([agent.Claude]);
    expect(await askable(t.runId)).toEqual(['Claude']);
    const [m] = await sql`select data from public.events where run_id = ${t.runId} and type = 'message'`;
    expect(m.data.mentions).toEqual([{ id: agent.Claude, name: 'Claude', brain: 'Claude Code', about: 'I am Claude.' }]);
    expect(await askWith(t.runId, 'k1', { agent: 'Grok' })).toMatchObject({ error: expect.stringContaining('you may ask: Claude') });
    const asked = (await askWith(t.runId, 'k1', { question: 'Is it right? Ask @Grok too.' })) as { sessionId: string };
    // What Scout wrote names nobody for Claude.
    expect(await named(asked.sessionId)).toEqual([]);
    expect(await askable((await childRun(asked.sessionId)).id)).toEqual([]);

    // Sent into the running task: from now on it may ask that one too.
    await runs.startTask({ userId, agentId: agent.Scout, sessionId: t.sessionId, text: 'and @Grok' });
    expect(new Set(await named(t.sessionId))).toEqual(new Set([agent.Claude, agent.Grok]));
    expect(await askable(t.runId)).toEqual(['Grok', 'Claude']);

    // Not in its other tasks, and not from a schedule's, link's or file's text.
    const u = await runs.startTask({ userId, agentId: agent.Scout, text: 'Hello @Nobody' });
    expect(await askable(u.runId)).toEqual([]);
    const l = await runs.startTask({ userId, agentId: agent.Scout, trigger: 'link', link: { name: 'Form', instructed: false }, text: 'Do it with @Claude' });
    expect(await named(l.sessionId)).toEqual([]);
  });

  it('another agent’s question can’t be sent again as the user’s own words', async () => {
    const t = await askingTask();
    const r = (await ask(t.runId, await t.step(), 'Claude', 'Ask @Scout to look too')) as { sessionId: string };
    const child = await childRun(r.sessionId);
    await runs.finishRun(child.id, { kind: 'completed', result: 'Yes', steps: 1 });
    const [m] = await sql`select seq from public.events where session_id = ${r.sessionId} and type = 'message' and data->>'role' = 'user'`;
    for (const regenerate of [true, false]) await expect(runs.editSessionMessage({ userId, sessionId: r.sessionId, seq: Number(m.seq), text: 'Ask @Scout to look too', regenerate })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/Another agent asked this/) });
    expect((await sql`select mentioned_agents from public.sessions where id = ${r.sessionId}`)[0].mentioned_agents).toEqual([]);
  });

  it('finds a question a server from before this version asked', async () => {
    const t = await askingTask();
    const key = await t.step();
    // It noted the question on the asked agent's task only.
    const [s] = await sql`insert into public.sessions (user_id, agent_id, title, status, runtime, device_id, parent_session_id, parent_run_id, parent_ask_key)
      values (${userId}, ${agent.Claude}, 'Is it sound?', 'queued', 'desktop', ${deviceId}, ${t.sessionId}, ${t.runId}, ${key}) returning id`;
    const add = async (trigger: string) => {
      await sql`update public.runs set status = 'completed' where session_id = ${s.id}`; // one at a time in a task
      return (await sql`insert into public.runs (user_id, agent_id, session_id, status, runtime, device_id, trigger, model) values (${userId}, ${agent.Claude}, ${s.id}, 'queued', 'desktop', ${deviceId}, ${trigger}, '{}') returning id, ask_run_id, ask_key`)[0];
    };
    const asked = await add('agent');
    expect(asked).toMatchObject({ ask_run_id: t.runId, ask_key: key });
    expect(await runs.agentAnswer(userId, t.runId, key)).toMatchObject({ state: 'pending', agent: 'Claude' });
    // Only that one: what comes after it in the same task has its own link, or none.
    expect(await add('user')).toMatchObject({ ask_run_id: null });
    expect(await add('agent')).toMatchObject({ ask_run_id: null });
  });

  it('forgets an agent named only in a message the user edited away', async () => {
    const t = await runs.startTask({ userId, agentId: agent.Scout, text: 'Start with @Claude' });
    await runs.finishRun(t.runId, { kind: 'completed', result: 'ok', steps: 1 });
    const two = await runs.startTask({ userId, agentId: agent.Scout, sessionId: t.sessionId, text: 'Now @Grok' });
    await runs.finishRun(two.runId, { kind: 'completed', result: 'ok', steps: 1 });
    const [m] = await sql`select seq from public.events where run_id = ${two.runId} and type = 'message' and data->>'role' = 'user'`;
    const e = await runs.editSessionMessage({ userId, sessionId: t.sessionId, seq: Number(m.seq), text: 'Now alone' });
    expect((await runs.askableAgents(await run(e.runId), {})).map((a) => a.name)).toEqual(['Claude']);
  });
});
