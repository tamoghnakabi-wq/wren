import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { approvalRule } from '@wren/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// 0.1.56 against a real Postgres with Wren's migrations: "Always allow" rules (applied as an approval is recorded,
// saved from a decision), the agent's playbook, and goals (their task, the agent's updates, check-ins). Runs only
// when WREN_TEST_DB names a local database (the local Supabase stack); throwaway users are created and removed.
const URL = process.env.WREN_TEST_DB ?? '';
const local = /@(127\.0\.0\.1|localhost)[:/]/.test(URL);

vi.stubGlobal('fetch', async () => new Response('{}')); // pushes and kicks: nothing to reach in tests
const userId = randomUUID();

describe.skipIf(!local)('always allow, playbook and goals (database)', () => {
  let sql: postgres.Sql;
  let runs: typeof import('../src/lib/runs');
  let goals: typeof import('../src/lib/goals');
  let DbRunStore: typeof import('../src/lib/runner/store').DbRunStore;
  let claude = '';
  let scout = '';

  beforeAll(async () => {
    process.env.DATABASE_URL = URL;
    sql = postgres(URL, { onnotice: () => {} });
    runs = await import('../src/lib/runs');
    goals = await import('../src/lib/goals');
    DbRunStore = (await import('../src/lib/runner/store')).DbRunStore;
    await sql`insert into auth.users (id, email, aud, role) values (${userId}, ${`muse-${userId.slice(0, 8)}@example.test`}, 'authenticated', 'authenticated')`;
    const [d] = await sql`insert into public.devices (user_id, name, platform, last_seen_at) values (${userId}, 'Test Mac', 'darwin', now()) returning id`;
    const agent = async (name: string) =>
      (await sql`insert into public.agents (user_id, name, instructions, model, runtime, device_id, autonomy, tools)
        values (${userId}, ${name}, 'I help.', ${sql.json({ source: 'claude-code', model: 'default' })}, 'desktop', ${d.id}, 'careful', '{}'::jsonb) returning id`)[0].id as string;
    claude = await agent('Claude');
    scout = await agent('Scout');
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`delete from public.notifications where user_id = ${userId}`;
    await sql`delete from public.goals where user_id = ${userId}`;
    await sql`delete from public.sessions where user_id = ${userId}`;
    await sql`delete from public.agents where user_id = ${userId}`;
    await sql`delete from public.devices where user_id = ${userId}`;
    await sql`delete from auth.users where id = ${userId}`;
    await sql.end();
    const { db } = await import('../src/lib/db');
    await db().end();
  });

  beforeEach(async () => {
    await sql`delete from public.approval_rules where user_id = ${userId}`;
    await sql`delete from public.goals where user_id = ${userId}`;
    await sql`delete from public.sessions where user_id = ${userId}`;
    await sql`delete from public.notifications where user_id = ${userId}`;
    await sql`update public.agents set playbook = '' where user_id = ${userId}`;
  });

  async function working(text = 'Clean the build', agentId = claude) {
    const t = await runs.startTask({ userId, agentId, text });
    const lease = randomUUID();
    await sql`update public.runs set status = 'running', lease_id = ${lease}, lease_until = now() + interval '2 minutes' where id = ${t.runId}`;
    const store = new DbRunStore({ runId: t.runId, sessionId: t.sessionId, agentId, userId, agentName: 'Claude', source: 'claude-code', leaseId: lease });
    return { ...t, lease, store };
  }
  const shellStep = (store: InstanceType<typeof DbRunStore>, command: string) => store.append('tool', { callId: randomUUID(), name: 'computer.shell', args: { command }, title: `Run ${command}`, risk: 'high' }, 'pending');
  const approval = async (store: InstanceType<typeof DbRunStore>, command: string, opts: { localOnly?: boolean; risk?: 'high' | 'critical' } = {}) => {
    const step = await shellStep(store, command);
    return store.createApproval({ eventId: step.id, tool: 'computer.shell', title: `Run ${command}`, risk: opts.risk ?? 'high', args: { command } }, { localOnly: opts.localOnly });
  };
  const saveRule = (agentId: string, command: string) => {
    const r = approvalRule('computer.shell', { command }, 'high')!;
    return sql`insert into public.approval_rules (user_id, agent_id, tool, rule_key, label) values (${userId}, ${agentId}, 'computer.shell', ${r.key}, ${r.label})`;
  };

  it('records the approval as approved only for a saved rule of this agent, never local-only or critical', async () => {
    const t = await working();
    await saveRule(claude, 'rm -rf build');
    await saveRule(scout, 'rm -rf dist');
    const before = (await sql`select count(*)::int as n from public.notifications where user_id = ${userId} and kind = 'approval'`)[0].n;

    const ruled = await approval(t.store, 'rm -rf build');
    expect(await t.store.approvalState(ruled)).toBe('approved');
    const [row] = await sql`select decided_via, detail from public.approvals where id = ${ruled}`;
    expect(row.decided_via).toBe('rule');
    expect(row.detail.rule).toBe('Run `rm -rf build`');
    expect((await sql`select uses from public.approval_rules where agent_id = ${claude}`)[0].uses).toBe(1);
    // No card, so no notification for it.
    expect((await sql`select count(*)::int as n from public.notifications where user_id = ${userId} and kind = 'approval'`)[0].n).toBe(before);

    expect(await t.store.approvalState(await approval(t.store, 'rm -rf build2'))).toBe('pending');
    expect(await t.store.approvalState(await approval(t.store, 'rm -rf dist'))).toBe('pending'); // Scout's rule, not Claude's
    expect(await t.store.approvalState(await approval(t.store, 'rm -rf build', { localOnly: true }))).toBe('pending');
    expect(await t.store.approvalState(await approval(t.store, 'rm -rf build', { risk: 'critical' }))).toBe('pending');
  });

  it('saves a rule from "Always allow", refuses one that can’t be, and leaves local-only ones to the computer', async () => {
    const t = await working();
    const id = await approval(t.store, 'npm run lint');
    const r = await runs.decideApproval(userId, id, true, 'web', undefined, true);
    expect(r).toMatchObject({ status: 'approved', rule: 'Run `npm run lint`' });
    expect(await t.store.approvalState(await approval(t.store, 'npm run lint'))).toBe('approved');

    const step = await t.store.append('tool', { callId: 'c-s', name: 'task.schedule', args: { when: '2026-12-01T09:00:00+11:00', task: 'x' }, title: 'Schedule', risk: 'high' }, 'pending');
    const sched = await t.store.createApproval({ eventId: step.id, tool: 'task.schedule', title: 'Schedule', risk: 'high', args: { when: '2026-12-01T09:00:00+11:00', task: 'x' } });
    await expect(runs.decideApproval(userId, sched, true, 'web', undefined, true)).rejects.toMatchObject({ code: 'not_rememberable' });
    expect(await t.store.approvalState(sched)).toBe('pending');

    const local = await approval(t.store, 'npm run build', { localOnly: true });
    await expect(runs.decideApproval(userId, local, true, 'web', undefined, true)).rejects.toMatchObject({ code: 'local_only' });
    expect((await sql`select count(*)::int as n from public.approval_rules where user_id = ${userId}`)[0].n).toBe(1);
  });

  it('marks an approval’s notification read once it is answered or its task is stopped, and no other', async () => {
    const t = await working();
    const unread = async (id: string) => (await sql`select count(*)::int as n from public.notifications where user_id = ${userId} and kind = 'approval' and read_at is null and url like ${`%approval=${id}%`}`)[0].n;
    const [first, second] = [await approval(t.store, 'npm publish one'), await approval(t.store, 'npm publish two')];
    expect([await unread(first), await unread(second)]).toEqual([1, 1]);
    await runs.decideApproval(userId, first, false, 'web');
    expect([await unread(first), await unread(second)]).toEqual([0, 1]);
    await runs.cancelRun(userId, t.runId);
    expect(await unread(second)).toBe(0);
  });

  it('marks it read too when the task ends by itself with the approval open', async () => {
    const t = await working();
    const id = await approval(t.store, 'npm publish three');
    const left = async () => (await sql`select count(*)::int as n from public.notifications where user_id = ${userId} and session_id = ${t.sessionId} and kind = 'approval' and read_at is null`)[0].n;
    expect(await left()).toBe(1);
    await runs.finishRun(t.runId, { kind: 'failed', error: 'The model stopped', steps: 1 }, t.lease);
    expect((await sql`select status from public.approvals where id = ${id}`)[0].status).toBe('cancelled');
    expect(await left()).toBe(0);
  });

  it('adds lessons to the playbook once, until it is full, and gives it to the next task', async () => {
    const t = await working();
    expect(await t.store.addLesson('Use pnpm, not npm')).toBe('added');
    expect(await t.store.addLesson('use PNPM, not npm')).toBe('duplicate');
    expect(await t.store.addLesson('Ask before pushing')).toBe('added');
    expect((await sql`select playbook from public.agents where id = ${claude}`)[0].playbook).toBe('- Use pnpm, not npm\n- Ask before pushing');
    await sql`update public.agents set playbook = ${'x'.repeat(7990)} where id = ${claude}`;
    expect(await t.store.addLesson('One more thing to remember')).toBe('full');
    await sql`update public.agents set playbook = '- Use pnpm, not npm' where id = ${claude}`;
    const next = await runs.startTask({ userId, agentId: claude, text: 'Install the deps' });
    const [msg] = await sql`select data from public.events where run_id = ${next.runId} and type = 'message'`;
    expect(msg.data.context).toContain('Your playbook');
    expect(msg.data.context).toContain('- Use pnpm, not npm');
  });

  it('a goal starts its task, takes the agent’s steps and checks in when due', async () => {
    const g = await goals.createGoal(userId, { agentId: claude, title: 'Run a 10k', details: 'By March', checkIn: 'weekly' });
    const [row] = await sql`select session_id, next_check_in from public.goals where id = ${g.goalId}`;
    expect(row.session_id).toBe(g.sessionId);
    expect(new Date(row.next_check_in).getTime()).toBeGreaterThan(Date.now() + 6 * 86400_000);
    const [first] = await sql`select data from public.events where session_id = ${g.sessionId} and type = 'message'`;
    expect(first.data.text).toContain('My goal: Run a 10k');
    expect(first.data.context).toContain('This task is for the user\'s goal "Run a 10k"');

    const [run] = await sql`select id from public.runs where session_id = ${g.sessionId}`;
    const lease = randomUUID();
    await sql`update public.runs set status = 'running', lease_id = ${lease}, lease_until = now() + interval '2 minutes' where id = ${run.id}`;
    const store = new DbRunStore({ runId: run.id, sessionId: g.sessionId, agentId: claude, userId, agentName: 'Claude', source: 'claude-code', leaseId: lease });
    expect(await store.updateGoal({ steps: [{ text: 'Run 3 km', done: true }, { text: 'Run 5 km', done: false }], note: 'Started' })).toEqual({ ok: true });
    const [after] = await sql`select steps, note, status from public.goals where id = ${g.goalId}`;
    expect(after).toMatchObject({ steps: [{ text: 'Run 3 km', done: true }, { text: 'Run 5 km', done: false }], note: 'Started', status: 'active' });
    // Another task isn't the goal's.
    const other = await working('Something else');
    expect(await other.store.updateGoal({ steps: [] })).toEqual({ error: 'This task isn’t for one of the user’s goals.' });
    // A check-in that's due carries the goal's task on.
    await runs.finishRun(run.id, { kind: 'completed', result: 'Planned.', steps: 1, seenSeq: 999999 }, lease);
    await sql`update public.goals set next_check_in = now() - interval '1 minute' where id = ${g.goalId}`;
    const r = await goals.checkInGoals(Date.now() + 30_000);
    expect(r).toEqual({ started: 1, failed: 0 });
    const msgs = await sql`select data->>'text' as text from public.events where session_id = ${g.sessionId} and type = 'message' order by seq`;
    expect(msgs.at(-1)?.text).toBe('Check-in on my goal "Run a 10k": where do things stand? Update the steps, then tell me what\'s next.');
    const [moved] = await sql`select next_check_in, last_check_in from public.goals where id = ${g.goalId}`;
    expect(new Date(moved.next_check_in).getTime()).toBeGreaterThan(Date.now() + 6 * 86400_000);
    expect(moved.last_check_in).not.toBeNull();
    // Done: no more check-ins.
    await goals.updateGoal(userId, g.goalId, { status: 'done' });
    expect((await sql`select next_check_in from public.goals where id = ${g.goalId}`)[0].next_check_in).toBeNull();
  });

  it('a check-in cannot answer a question that appeared before the run finished switching to waiting', async () => {
    const g = await goals.createGoal(userId, { agentId: claude, title: 'Write the report', details: '', checkIn: 'weekly' });
    const [r] = await sql`update public.runs set status = 'running' where session_id = ${g.sessionId} returning id`;
    await sql`insert into public.events (user_id, session_id, run_id, type, status, data)
      values (${userId}, ${g.sessionId}, ${r.id}, 'tool', 'awaiting_input', '{}'::jsonb)`;
    await sql`update public.goals set next_check_in = now() - interval '1 minute' where id = ${g.goalId}`;
    await expect(goals.checkInNow(userId, g.goalId)).rejects.toMatchObject({ status: 409 });
    expect(await goals.checkInGoals(Date.now() + 30_000)).toEqual({ started: 0, failed: 0 });
    expect(await sql`select id from public.events where session_id = ${g.sessionId} and type = 'message' and data->>'role' = 'user'`).toHaveLength(1);
    expect((await sql`select last_check_in from public.goals where id = ${g.goalId}`)[0].last_check_in).toBeNull();
  });

  it('pauses a goal whose check-in can’t start', async () => {
    const g = await goals.createGoal(userId, { agentId: scout, title: 'Learn Spanish', details: '', checkIn: 'daily' });
    await sql`update public.runs set status = 'cancelled' where session_id = ${g.sessionId}`;
    await sql`update public.agents set archived_at = now() where id = ${scout}`;
    await sql`update public.goals set next_check_in = now() - interval '1 minute' where id = ${g.goalId}`;
    try {
      expect(await goals.checkInGoals(Date.now() + 30_000)).toEqual({ started: 0, failed: 1 });
      const [row] = await sql`select status, note, next_check_in from public.goals where id = ${g.goalId}`;
      expect(row.status).toBe('paused');
      expect(row.next_check_in).toBeNull();
      expect(row.note).toMatch(/^Check-ins paused: /);
    } finally {
      await sql`update public.agents set archived_at = null where id = ${scout}`;
    }
  });
});
