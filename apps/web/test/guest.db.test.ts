import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Using Wren without an account (migration 0023) against a real Postgres with Wren's migrations: what a guest may do,
// what an account adds, and which profiles the clean-up takes. Runs only when WREN_TEST_DB names a local database.
const URL = process.env.WREN_TEST_DB ?? '';
const local = /@(127\.0\.0\.1|localhost)[:/]/.test(URL);

vi.stubGlobal('fetch', async () => new Response('{}'));

describe.skipIf(!local)('without an account (database)', () => {
  let sql: postgres.Sql;
  let runs: typeof import('../src/lib/runs');
  let guest: typeof import('../src/lib/guest');
  const made: string[] = [];

  const person = async (days = 0, anonymous = true) => {
    const id = randomUUID();
    made.push(id);
    await sql`insert into auth.users (id, email, aud, role, is_anonymous, created_at, last_sign_in_at)
      values (${id}, ${anonymous ? null : `p-${id.slice(0, 8)}@example.test`}, 'authenticated', 'authenticated', ${anonymous}, now() - make_interval(days => ${days}), now() - make_interval(days => ${days}))`;
    return id;
  };
  const device = async (userId: string, days = 0) => (await sql`insert into public.devices (user_id, name, platform, last_seen_at) values (${userId}, 'Test Mac', 'darwin', now() - make_interval(days => ${days})) returning id`)[0].id as string;
  const agent = async (userId: string, runtime: string, source = 'claude-code') =>
    (await sql`insert into public.agents (user_id, name, instructions, model, runtime, autonomy, tools) values (${userId}, 'Pip', '', ${sql.json({ source, model: 'default' })}, ${runtime}, 'balanced', '{}'::jsonb) returning id`)[0].id as string;
  const file = (userId: string, size: number, path = `u/${userId}/${randomUUID()}/a.txt`) => sql`insert into public.artifacts (user_id, name, size, blob_path) values (${userId}, 'a.txt', ${size}, ${path})`;
  const there = async (id: string) => (await sql`select 1 from auth.users where id = ${id}`).length === 1;

  beforeAll(async () => {
    process.env.DATABASE_URL = URL;
    sql = postgres(URL, { onnotice: () => {} });
    runs = await import('../src/lib/runs');
    guest = await import('../src/lib/guest');
  });

  // What one test used up isn't gone for the next one's guests (they share it).
  afterEach(async () => {
    await sql`update public.guest_usage set bytes = 0, written = 0, tasks = 0 where user_id = any(${made})`;
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`delete from public.external_cleanups where ref like any(${made.map((id) => `u/${id}/%`)})`;
    await sql`delete from auth.users where id = any(${made})`;
    await sql.end();
    const { db } = await import('../src/lib/db');
    await db().end();
  });

  it('works on the guest’s own computer, but gets no cloud computer until there is an account', async () => {
    const id = await person();
    expect(await guest.isGuest(id)).toBe(true);
    const here = await agent(id, 'desktop');
    const cloud = await agent(id, 'cloud', 'xai'); // a model that can work in either place
    await expect(runs.startTask({ userId: id, agentId: here, text: 'Hi' })).rejects.toThrow(/computer/i); // none linked yet
    await device(id);
    expect((await runs.startTask({ userId: id, agentId: here, text: 'Hi' })).runId).toBeTruthy();
    for (const ask of [{ agentId: cloud }, { agentId: await agent(id, 'desktop', 'xai'), runtime: 'cloud' as const }])
      await expect(runs.startTask({ userId: id, text: 'Hi', ...ask } as Parameters<typeof runs.startTask>[0])).rejects.toMatchObject({ status: 403, code: 'account_needed' });

    // An email added and confirmed: the same person, now with an account.
    await sql`update auth.users set email = ${`p-${id.slice(0, 8)}@example.test`}, is_anonymous = false where id = ${id}`;
    expect(await guest.isGuest(id)).toBe(false);
    await expect(guest.assertCloudAllowed(id)).resolves.toBeUndefined();
    expect(await sql`select id from public.agents where user_id = ${id}`).toHaveLength(3);
  });

  it('says who is a guest, from the user as it is now', async () => {
    const state = async (id: string) => (await sql`select guest, user_email from public.wren_mfa_state(${id}, ${randomUUID()})`)[0];
    const a = await person();
    expect(await state(a)).toEqual({ guest: true, user_email: null });
    await sql`update auth.users set email = ${`p-${a.slice(0, 8)}@example.test`}, is_anonymous = false where id = ${a}`;
    expect((await state(a)).guest).toBe(false);
  });

  it('keeps only so much for a guest, and for all of them together; an account has no such limit', async () => {
    const [a, b, c] = [await person(), await person(), await person(0, false)];
    await file(a, guest.GUEST_BYTES - 1000);
    await expect(guest.assertRoom(a, 1000)).resolves.toBeUndefined();
    await expect(guest.assertRoom(a, 1001)).rejects.toMatchObject({ status: 413, code: 'account_needed' });
    await expect(guest.assertRoom(b, 1001)).resolves.toBeUndefined();
    // The others left 100 MB: a quarter of that is this one's, so there is still room for whoever comes next.
    await file(a, guest.ALL_GUESTS_BYTES - 2 * guest.GUEST_BYTES + 1000);
    await expect(guest.assertRoom(b, guest.GUEST_BYTES / 4 - 100_000)).resolves.toBeUndefined();
    await expect(guest.assertRoom(b, guest.GUEST_BYTES / 4 + 1)).rejects.toMatchObject({ status: 413, code: 'account_needed' });
    await expect(guest.assertRoom(c, guest.ALL_GUESTS_BYTES * 2)).resolves.toBeUndefined();
    await sql`delete from public.artifacts where user_id = ${a}`;
  });

  it('counts files on their way, and hands out a guest’s upload for the size it was said to have', async () => {
    process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_test_secret';
    const blob = await import('../src/lib/blob');
    const mb = 1024 * 1024;
    const a = await person();
    const start = (size: number) => blob.startUpload({ userId: a, name: 'a.txt', size, maxBytes: 50 * mb });
    // Five at once: only those that fit together are let through.
    const got = await Promise.allSettled([start(40 * mb), start(40 * mb), start(40 * mb), start(40 * mb)]);
    expect(got.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    const one = got.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<{ token: string }>;
    const signed = Buffer.from(one.value.token.split('_').pop()!, 'base64').toString();
    expect(JSON.parse(Buffer.from(signed.slice(signed.indexOf('.') + 1), 'base64').toString()).maximumSizeInBytes).toBe(40 * mb);
    for (let i = 0; i < guest.GUEST_PENDING_UPLOADS - 2; i++) await start(10);
    await expect(start(10)).rejects.toMatchObject({ status: 429 });
  });

  it('counts what a guest keeps in the database, whichever way it gets there, and stops at the limit', async () => {
    const [a, c] = [await person(), await person(0, false)];
    const usage = async (id: string) => (await sql`select bytes::int, written::int, tasks from public.guest_usage where user_id = ${id}`)[0];
    expect(await usage(c)).toBeUndefined();
    const start = await usage(a);
    const mac = await device(a);
    const id = await agent(a, 'desktop');
    const run = await runs.startTask({ userId: a, agentId: id, text: 'Hi' });
    const one = await usage(a);
    expect(one.tasks).toBe(1);
    expect(one.bytes).toBeGreaterThan(start.bytes + 1000);

    // A computer checking in changes nothing worth counting.
    await sql`update public.devices set last_seen_at = now() where id = ${mac}`;
    expect(await usage(a)).toEqual(one);

    // Steps as a computer sends them. Text that doesn't compress, so it takes the room it says.
    const { randomBytes } = await import('node:crypto');
    const { DbRunStore } = await import('../src/lib/runner/store');
    const store = new DbRunStore({ runId: run.runId, sessionId: run.sessionId, userId: a, agentId: id, agentName: 'Pip' } as ConstructorParameters<typeof DbRunStore>[0]);
    const big = () => randomBytes(1.5 * 1024 * 1024).toString('base64'); // 2 MB of text
    const step = await store.append('tool', { output: big() });
    expect((await usage(a)).bytes).toBeGreaterThan(one.bytes + 1024 * 1024);
    // Made small again: the room comes back, but it was written.
    await store.update(step.id, { data: { output: '' } });
    expect((await usage(a)).bytes).toBeLessThan(one.bytes + 5000);
    expect((await usage(a)).written).toBeGreaterThan(1024 * 1024);

    let refused: Error | undefined;
    for (let i = 0; i < 40 && !refused; i++) await store.append('tool', { output: big() }).catch((e: Error) => (refused = e));
    expect(refused).toMatchObject({ code: 'WRG01', message: expect.stringMatching(/keeps up to 25 MB/) });
    expect((await usage(a)).bytes).toBeLessThanOrEqual(25 * 1024 * 1024);
    // Whoever asked for it reads those words, not "something went wrong".
    const { route } = await import('../src/lib/http');
    const res = await route(() => Promise.reject(refused))(new Request('http://x'), undefined);
    expect([res.status, await res.json()]).toEqual([403, { error: refused!.message, code: 'account_needed' }]);
    // The task can still end and say why; a new one can't start.
    await expect(store.append('status', { text: 'Stopped: no more room.' })).resolves.toBeTruthy();
    await sql`update public.guest_usage set bytes = ${25 * 1024 * 1024 + 1} where user_id = ${a}`;
    await expect(runs.startTask({ userId: a, agentId: id, text: 'More' })).rejects.toMatchObject({ code: 'WRG01' });

    // Deleting the task gives the room back, in one go.
    await sql`delete from public.sessions where id = ${run.sessionId}`;
    expect((await usage(a)).bytes).toBeLessThan(10 * 1024 * 1024);
    await expect(runs.startTask({ userId: a, agentId: id, text: 'Again' })).resolves.toBeTruthy();

    // So many tasks a day, and none of it for someone with an account.
    await sql`update public.guest_usage set tasks = 300 where user_id = ${a}`;
    await expect(runs.startTask({ userId: a, agentId: id, text: 'One more' })).rejects.toMatchObject({ code: 'WRG01', message: expect.stringMatching(/300 tasks a day/) });
    await sql`update public.guest_usage set day = current_date - 1 where user_id = ${a}`;
    await expect(runs.startTask({ userId: a, agentId: id, text: 'Tomorrow' })).resolves.toBeTruthy();
    await sql`update auth.users set email = ${`p-${a.slice(0, 8)}@example.test`}, is_anonymous = false where id = ${a}`;
    expect(await usage(a)).toBeUndefined();
  });

  it('refuses before writing: what is refused takes no room in the database', async () => {
    const { randomBytes } = await import('node:crypto');
    const a = await person();
    await device(a);
    const run = await runs.startTask({ userId: a, agentId: await agent(a, 'desktop'), text: 'Hi' });
    await sql`update public.guest_usage set bytes = ${25 * 1024 * 1024 + 1} where user_id = ${a}`;
    const size = async () => Number((await sql`select pg_total_relation_size('public.events') as n`)[0].n);
    const before = await size();
    for (let i = 0; i < 20; i++)
      await expect(sql`insert into public.events (user_id, session_id, run_id, type, status, data) values (${a}, ${run.sessionId}, ${run.runId}, 'tool', 'done', ${sql.json({ output: randomBytes(700_000).toString('base64') })})`).rejects.toMatchObject({ code: 'WRG01' });
    expect((await size()) - before).toBeLessThan(200_000);
  });

  it('lets a guest with no room left end, stop, unlink and switch off everything', async () => {
    const { revokeDevice, endOrphanedRuns } = await import('../src/lib/devices');
    const long = 'x'.repeat(6000);
    const id = await person();
    const g = { id, mac: await device(id), agentId: await agent(id, 'desktop') };
    await sql`update public.agents set instructions = ${long} where id = ${g.agentId}`;
    const task = () => runs.startTask({ userId: id, agentId: g.agentId, text: long });
    const [finishing, stopping, left] = [await task(), await task(), await task()];
    const [sch] = await sql`insert into public.schedules (user_id, agent_id, name, prompt, cron, timezone, enabled) values (${g.id}, ${g.agentId}, 'S', ${long}, '0 9 * * *', 'UTC', true) returning id`;
    const [ev] = await sql`insert into public.events (user_id, session_id, run_id, type, status, data) values (${g.id}, ${stopping.sessionId}, ${stopping.runId}, 'tool', 'awaiting_approval', ${sql.json({ args: { long } })}) returning id`;
    const [ap] = await sql`insert into public.approvals (user_id, agent_id, session_id, run_id, event_id, tool, title, detail, risk, expires_at) values (${g.id}, ${g.agentId}, ${stopping.sessionId}, ${stopping.runId}, ${ev.id}, 't', 'T', ${sql.json({ long })}, 'low', now() - interval '1 minute') returning id`;
    const lease = randomUUID();
    await sql`update public.runs set status = 'running', lease_id = ${lease}, lease_until = now() + interval '2 minutes' where id = ${finishing.runId}`;

    // Full in every way there is.
    await sql`update public.guest_usage set bytes = ${30 * 1024 * 1024}, written = ${400 * 1024 * 1024}, tasks = 900, day = current_date where user_id = ${g.id}`;
    const status = async (t: { runId: string }) => (await sql`select status from public.runs where id = ${t.runId}`)[0].status;
    expect(await runs.finishRun(finishing.runId, { kind: 'failed', error: '错'.repeat(10_000), steps: 2 }, lease)).toBe('ended');
    // Declining what a long step asks for adds a word to it.
    await sql`update public.events set data = data || '{"secretAnswer": "declined"}' where id = ${ev.id}`;
    await sql`update public.approvals set status = 'expired' where id = ${ap.id}`;
    expect(await runs.cancelRun(g.id, stopping.runId)).toBe(true);
    await sql`update public.schedules set enabled = false, next_run_at = null where id = ${sch.id}`;
    await revokeDevice(g.mac);
    await endOrphanedRuns(g.mac);
    expect([await status(finishing), await status(stopping), await status(left)]).toEqual(['failed', 'cancelled', 'cancelled']);
    await sql`update public.agents set archived_at = now() where id = ${g.agentId}`;
    // But nothing long is written anew.
    await expect(sql`update public.schedules set prompt = ${'y'.repeat(6000)} where id = ${sch.id}`).rejects.toMatchObject({ code: 'WRG01' });
    await expect(sql`update public.events set data = ${sql.json({ args: { long: long + 'more' } })} where id = ${ev.id}`).rejects.toMatchObject({ code: 'WRG01' });
  });

  it('erasing a guest waits for a step being saved, instead of failing', async () => {
    const a = await person();
    await device(a);
    const run = await runs.startTask({ userId: a, agentId: await agent(a, 'desktop'), text: 'Hi' });
    let erased: Promise<unknown> | undefined;
    await sql.begin(async (tx) => {
      await tx`insert into public.events (user_id, session_id, run_id, type, status, data) values (${a}, ${run.sessionId}, ${run.runId}, 'tool', 'done', '{}')`;
      erased = sql`select public.wren_delete_account(${a})`.then(() => 'erased', (e: Error) => e.message);
      await new Promise((r) => setTimeout(r, 200));
    });
    expect(await erased).toBe('erased');
    expect(await there(a)).toBe(false);
  });

  it('gives back exactly what was counted, a file’s words too, when everything is deleted', async () => {
    const a = await person();
    const bytes = async () => Number((await sql`select bytes from public.guest_usage where user_id = ${a}`)[0].bytes);
    const start = await bytes();
    await device(a);
    const run = await runs.startTask({ userId: a, agentId: await agent(a, 'desktop'), text: 'Hi' });
    for (let i = 0; i < 3; i++) {
      const [f] = await sql`insert into public.artifacts (user_id, session_id, name, size, blob_path) values (${a}, ${run.sessionId}, 'a.pdf', 10, ${`u/${a}/${randomUUID()}/a.pdf`}) returning id`;
      await sql`insert into public.artifact_texts (artifact_id, text) values (${f.id}, ${'words '.repeat(50_000)})`;
    }
    expect(await bytes()).toBeGreaterThan(start + 5000);
    for (const t of ['artifacts', 'sessions', 'agents', 'devices']) await sql`delete from ${sql('public.' + t)} where user_id = ${a}`;
    expect(await bytes()).toBe(start);
  });

  it('counting makes no two of a guest’s tasks wait for each other', async () => {
    const a = await person();
    await device(a);
    const id = await agent(a, 'desktop');
    const run = await runs.startTask({ userId: a, agentId: id, text: 'Hi' });
    const { DbRunStore } = await import('../src/lib/runner/store');
    const store = new DbRunStore({ runId: run.runId, sessionId: run.sessionId, userId: a, agentId: id, agentName: 'Pip', source: 'claude-code' } as ConstructorParameters<typeof DbRunStore>[0]);
    const all = await Promise.allSettled(Array.from({ length: 150 }, (_, i) => (i % 2 ? store.append('tool', { output: 'x'.repeat(500) }) : store.recordUsage({ inputTokens: 1, outputTokens: 1, cachedTokens: 0 }, 'm'))));
    expect(all.filter((r) => r.status === 'rejected')).toEqual([]);
  });

  it('keeps what the sign-in service itself stores about a person small', async () => {
    const a = await person();
    await expect(sql`update auth.users set raw_user_meta_data = ${sql.json({ x: 'y'.repeat(20_000) })} where id = ${a}`).rejects.toThrow(/Too much user metadata/);
    await expect(sql`update auth.users set raw_user_meta_data = ${sql.json({ name: 'Robin' })} where id = ${a}`).resolves.toBeTruthy();
  });

  it('watches every table that keeps someone’s rows', async () => {
    const missing = await sql`
      select c.relname from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attname = 'user_id' and not a.attisdropped
      where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and c.relname <> 'guest_usage'
        and (select count(*) from pg_trigger t where t.tgrelid = c.oid and (t.tgname = 'wren_limit_guest' or (t.tgname = 'wren_count_guest' and t.tginitdeferred))) <> 2`;
    // A new table with a user_id needs both triggers (the loop at the end of migration 0023).
    expect(missing.map((m) => m.relname)).toEqual([]);
  });

  it('starts due schedules in turns, accounts’ before guests’', async () => {
    const { dueSchedules } = await import('../src/lib/schedules');
    const [busy, other, g] = [await person(0, false), await person(0, false), await person()];
    const due = async (userId: string, name: string, minutes: number) =>
      sql`insert into public.schedules (user_id, agent_id, name, prompt, cron, timezone, enabled, next_run_at) values (${userId}, ${await agent(userId, 'desktop')}, ${name}, 'Hi', '0 9 * * *', 'UTC', true, now() - make_interval(mins => ${minutes}))`;
    await due(g, 'guest 1', 999_999);
    for (const [name, minutes] of [['busy 1', 90], ['busy 2', 80], ['busy 3', 70]] as const) await due(busy, name, 900_000 + minutes);
    await due(other, 'other 1', 900_000);
    await sql.begin(async (tx) => {
      const names = (await dueSchedules(tx, 1000)).map((r) => r.name as string).filter((n) => /^(busy|other|guest) \d$/.test(n));
      expect(names).toEqual(['busy 1', 'other 1', 'busy 2', 'busy 3', 'guest 1']);
    });
  });

  it('gives a guest a few schedules, at most hourly, and none for an agent that needs a cloud computer', async () => {
    const schedules = await import('../src/lib/schedules');
    const a = await person();
    const id = await agent(a, 'desktop');
    const add = () => schedules.insertSchedule({ userId: a, agentId: id, name: 'Daily', prompt: 'Hi', cron: '0 9 * * *', runAt: null, timezone: 'UTC', enabled: true });
    for (let i = 0; i < guest.GUEST_SCHEDULES; i++) await add();
    await expect(add()).rejects.toMatchObject({ code: 'limit', message: expect.stringMatching(/up to 5 schedules without an account/) });
    expect(() => schedules.validateCron('0,30 * * * *', 'UTC', undefined, { guest: true })).toThrow(/once an hour/);
    expect(() => schedules.validateCron('0 * * * *', 'UTC', undefined, { guest: true })).not.toThrow();
    expect(() => schedules.validateCron('0,30 * * * *', 'UTC', undefined, { guest: false })).not.toThrow();
    const model = { source: 'xai', model: 'x' } as const;
    expect(() => guest.assertAgentWorks({ guest: true }, { runtime: 'cloud', model })).toThrow(/Cloud computers need/);
    for (const ok of [{ runtime: 'desktop', model }, { runtime: 'cloud', model: { source: 'codex', model: 'x' } as const }]) expect(() => guest.assertAgentWorks({ guest: true }, ok)).not.toThrow();
    expect(() => guest.assertAgentWorks({ guest: false }, { runtime: 'cloud', model })).not.toThrow();
  });

  it('deletes only guests nobody has used for long, with their files', async () => {
    const session = (userId: string, days: number) => sql`insert into auth.sessions (id, user_id, created_at, updated_at, refreshed_at) values (${randomUUID()}, ${userId}, now() - interval '200 days', now() - interval '200 days', (now() - make_interval(days => ${days})) at time zone 'utc')`;
    const fresh = await person(6);
    const empty = await person(8);
    const emptyBack = await person(200);
    await session(emptyBack, 1);
    const maker = await person(80);
    await agent(maker, 'desktop');
    const old = await person(91);
    await agent(old, 'desktop');
    await file(old, 10, `u/${old}/x/a.txt`);
    const oldBack = await person(200);
    await agent(oldBack, 'desktop');
    await session(oldBack, 89);
    const oldLinked = await person(200);
    await device(oldLinked, 2);
    const account = await person(400, false);

    const idle = (await sql`select public.wren_idle_guests(200) as id`).map((r) => r.id as string);
    expect(idle).toEqual(expect.arrayContaining([empty, old]));
    // Asked for by name too, only the idle ones go: each is looked at again when its turn comes.
    for (const id of made) await sql`select public.wren_delete_idle_guest(${id})`;
    expect({ fresh: await there(fresh), empty: await there(empty), emptyBack: await there(emptyBack), maker: await there(maker), old: await there(old), oldBack: await there(oldBack), oldLinked: await there(oldLinked), account: await there(account) }).toEqual({
      fresh: true,
      empty: false,
      emptyBack: true,
      maker: true,
      old: false,
      oldBack: true,
      oldLinked: true,
      account: true,
    });
    expect(await sql`select kind from public.external_cleanups where ref = ${`u/${old}/x/a.txt`}`).toEqual([{ kind: 'blob' }]);
  });

  it('can’t be asked by a browser to look someone up or delete anyone', async () => {
    const [r] = await sql`select
      has_function_privilege('authenticated', 'public.wren_delete_idle_guest(uuid)', 'execute') or has_function_privilege('anon', 'public.wren_delete_idle_guest(uuid)', 'execute')
        or has_function_privilege('authenticated', 'public.wren_idle_guests(int)', 'execute') or has_table_privilege('authenticated', 'public.guest_usage', 'select, insert, update, delete') as del,
      has_function_privilege('authenticated', 'public.wren_guest_idle_since(uuid)', 'execute') or has_function_privilege('anon', 'public.wren_guest_idle_since(uuid)', 'execute') as idle,
      has_function_privilege('authenticated', 'public.wren_mfa_state(uuid,uuid)', 'execute') or has_function_privilege('anon', 'public.wren_mfa_state(uuid,uuid)', 'execute') as state,
      has_function_privilege('wren_api', 'public.wren_delete_idle_guest(uuid)', 'execute') and has_function_privilege('wren_api', 'public.wren_idle_guests(int)', 'execute') and has_function_privilege('wren_api', 'public.wren_mfa_state(uuid,uuid)', 'execute') as api`;
    expect(r).toEqual({ del: false, idle: false, state: false, api: true });
  });
});
