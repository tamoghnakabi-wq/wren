import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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
    await file(a, guest.ALL_GUESTS_BYTES);
    await expect(guest.assertRoom(b, 1001)).rejects.toMatchObject({ status: 413, code: 'account_needed' });
    await expect(guest.assertRoom(c, guest.ALL_GUESTS_BYTES * 2)).resolves.toBeUndefined();
    await sql`delete from public.artifacts where user_id = ${a}`;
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

    const n = Number((await sql`select public.wren_delete_idle_guests(100) as n`)[0].n);
    expect(n).toBeGreaterThanOrEqual(2);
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
      has_function_privilege('authenticated', 'public.wren_delete_idle_guests(int)', 'execute') or has_function_privilege('anon', 'public.wren_delete_idle_guests(int)', 'execute') as del,
      has_function_privilege('authenticated', 'public.wren_guest_idle_since(uuid)', 'execute') or has_function_privilege('anon', 'public.wren_guest_idle_since(uuid)', 'execute') as idle,
      has_function_privilege('authenticated', 'public.wren_mfa_state(uuid,uuid)', 'execute') or has_function_privilege('anon', 'public.wren_mfa_state(uuid,uuid)', 'execute') as state,
      has_function_privilege('wren_api', 'public.wren_delete_idle_guests(int)', 'execute') and has_function_privilege('wren_api', 'public.wren_mfa_state(uuid,uuid)', 'execute') as api`;
    expect(r).toEqual({ del: false, idle: false, state: false, api: true });
  });
});
