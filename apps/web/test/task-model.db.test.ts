import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// A task's own model (sessions.model) against a real Postgres with Wren's migrations: chosen with a new task or in its
// chat, used by the turns after that, never by one already running. Runs only when WREN_TEST_DB names a local database.
const URL = process.env.WREN_TEST_DB ?? '';
const local = /@(127\.0\.0\.1|localhost)[:/]/.test(URL);

vi.stubGlobal('fetch', async () => new Response('{}'));

describe.skipIf(!local)('the model of a task (database)', () => {
  let sql: postgres.Sql;
  let runs: typeof import('../src/lib/runs');
  const userId = randomUUID();
  let agentId = '';
  let otherId = '';
  const usual = { source: 'claude-code', model: 'default', effort: 'high' };
  const sonnet = { source: 'claude-code', model: 'sonnet', effort: 'low' } as const;

  beforeAll(async () => {
    process.env.DATABASE_URL = URL;
    sql = postgres(URL, { onnotice: () => {} });
    runs = await import('../src/lib/runs');
    await sql`insert into auth.users (id, email, aud, role) values (${userId}, ${`model-${userId.slice(0, 8)}@example.test`}, 'authenticated', 'authenticated')`;
    const [d] = await sql`insert into public.devices (user_id, name, platform, last_seen_at) values (${userId}, 'Test Mac', 'darwin', now()) returning id`;
    const add = async (name: string, model: postgres.JSONValue) =>
      (await sql`insert into public.agents (user_id, name, instructions, model, runtime, device_id, autonomy, tools) values (${userId}, ${name}, '', ${sql.json(model)}, 'desktop', ${d.id}, 'balanced', '{}'::jsonb) returning id`)[0].id as string;
    agentId = await add('Builder', usual);
    otherId = await add('Coder', { source: 'codex', model: 'gpt-6.3-astra' });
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
    await sql`update public.agents set model = ${sql.json(usual)} where id = ${agentId}`;
    await sql`update public.devices set last_seen_at = now() where user_id = ${userId}`;
  });

  const start = (model?: typeof sonnet) => runs.startTask({ userId, agentId, text: 'Tidy the notes', model });
  const session = async (id: string) => (await sql`select model from public.sessions where id = ${id}`)[0].model;
  const model = async (runId: string) => (await sql`select model from public.runs where id = ${runId}`)[0].model;
  const set = (runId: string, status: string) => sql`update public.runs set status = ${status}, lease_id = ${status === 'running' ? randomUUID() : null}, lease_until = ${status === 'running' ? new Date(Date.now() + 120_000) : null} where id = ${runId}`;

  it('a new task uses the model chosen with it, and so does what follows', async () => {
    const t = await start(sonnet);
    expect(await session(t.sessionId)).toEqual(sonnet);
    expect(await model(t.runId)).toEqual(sonnet);
    await set(t.runId, 'completed');
    const next = await runs.startTask({ userId, agentId, sessionId: t.sessionId, text: 'And the index' });
    expect(await model(next.runId)).toEqual(sonnet);
  });

  it('without a choice it follows the agent, also after the agent changes', async () => {
    const t = await start();
    expect(await session(t.sessionId)).toBeNull();
    expect(await model(t.runId)).toEqual(usual);
    await set(t.runId, 'completed');
    await sql`update public.agents set model = ${sql.json({ source: 'claude-code', model: 'opus' })} where id = ${agentId}`;
    const next = await runs.startTask({ userId, agentId, sessionId: t.sessionId, text: 'More' });
    expect(await model(next.runId)).toEqual({ source: 'claude-code', model: 'opus' });
  });

  it('choosing the agent’s own model keeps no separate choice', async () => {
    const t = await runs.startTask({ userId, agentId, text: 'x', model: { source: 'claude-code', model: 'default', effort: 'high' } });
    expect(await session(t.sessionId)).toBeNull();
  });

  it('a choice in the chat is for the next turn; the one running keeps its model', async () => {
    const t = await start();
    await set(t.runId, 'running');
    expect(await runs.setTaskModel(userId, t.sessionId, sonnet)).toEqual(sonnet);
    expect(await model(t.runId)).toEqual(usual);
    await set(t.runId, 'completed');
    const next = await runs.startTask({ userId, agentId, sessionId: t.sessionId, text: 'Next' });
    expect(await model(next.runId)).toEqual(sonnet);
    // And back again.
    await set(next.runId, 'completed');
    expect(await runs.setTaskModel(userId, t.sessionId, null)).toBeNull();
    const last = await runs.startTask({ userId, agentId, sessionId: t.sessionId, text: 'Last' });
    expect(await model(last.runId)).toEqual(usual);
  });

  it('a message to a turn already running takes the choice with it, and the agent’s own model back again', async () => {
    const t = await start();
    await set(t.runId, 'running');
    const say = (text: string) => runs.startTask({ userId, agentId, sessionId: t.sessionId, text });
    await runs.setTaskModel(userId, t.sessionId, sonnet);
    expect((await say('Use the other one')).runId).toBe(t.runId);
    expect(await model(t.runId)).toEqual(sonnet);
    await runs.setTaskModel(userId, t.sessionId, null);
    await say('And back');
    expect(await model(t.runId)).toEqual(usual);
  });

  it('a turn still waiting to start, or paused, takes the new model', async () => {
    for (const status of ['queued', 'paused']) {
      const t = await start();
      await set(t.runId, status);
      await runs.setTaskModel(userId, t.sessionId, sonnet);
      expect(await model(t.runId)).toEqual(sonnet);
    }
  });

  it('refuses another provider’s model, someone else’s task and a task that is gone', async () => {
    const t = await start();
    await expect(runs.setTaskModel(userId, t.sessionId, { source: 'codex', model: 'gpt-6.3-astra' })).rejects.toMatchObject({ status: 409, code: 'model_changed' });
    await expect(runs.setTaskModel(randomUUID(), t.sessionId, sonnet)).rejects.toMatchObject({ status: 404 });
    await expect(runs.setTaskModel(userId, randomUUID(), sonnet)).rejects.toMatchObject({ status: 404 });
    expect(await session(t.sessionId)).toBeNull();
  });

  it('a choice for a provider the agent has left is no longer used', async () => {
    const t = await start(sonnet);
    await set(t.runId, 'completed');
    const codex = { source: 'codex', model: 'gpt-6.3-astra' };
    await sql`update public.agents set model = ${sql.json(codex)} where id = ${agentId}`;
    const next = await runs.startTask({ userId, agentId, sessionId: t.sessionId, text: 'Next' });
    expect(await model(next.runId)).toEqual(codex);
  });

  it('compared with a second agent, the choice is the first agent’s only', async () => {
    const { startCompare } = await import('../src/lib/compare');
    const c = await startCompare({ userId, agentId, text: 'Which is better?', model: sonnet }, otherId);
    const rows = await sql`select agent_id, model from public.runs where session_id in (select id from public.sessions where compare_id = ${c.compareId})`;
    expect(rows.find((r) => r.agent_id === agentId)?.model).toEqual(sonnet);
    expect(rows.find((r) => r.agent_id === otherId)?.model).toEqual({ source: 'codex', model: 'gpt-6.3-astra' });
  });

  it('the database keeps out what isn’t a model', async () => {
    const t = await start();
    for (const bad of [[], 'x', { model: 'sonnet' }, { source: 'claude-code' }, { source: 'claude-code', model: 'x'.repeat(5000) }]) await expect(sql`update public.sessions set model = ${sql.json(bad as postgres.JSONValue)} where id = ${t.sessionId}`).rejects.toThrow();
  });
});
