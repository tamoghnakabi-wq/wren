import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Someone without an account can type any address when they add one. If its owner takes the account over through their
// mail, whoever began it keeps nothing: not the password, and not a linked computer or a start link either.
// Runs only when WREN_TEST_DB names a local database.
const URL = process.env.WREN_TEST_DB ?? '';
const local = /@(127\.0\.0\.1|localhost)[:/]/.test(URL);

const h = vi.hoisted(() => ({ fail: false, user: { id: '', email: 'x@example.test', amr: [] as { method: string; timestamp: number }[], mfa: { method: 'none', facts: { email: false } } } }));
vi.mock('@/lib/auth', async () => ({ ...(await import('../src/lib/auth')), requireUser: async () => h.user, accessToken: async () => 'token' }));
vi.mock('@/lib/mfa', () => ({
  changePassword: async () => {
    if (h.fail) throw new (await import('../src/lib/auth')).HttpError(400, 'That’s your current password. Choose a new one.', 'same_password');
  },
}));
vi.mock('@/lib/db', () => import('../src/lib/db'));
vi.mock('@/lib/http', () => import('../src/lib/http'));
vi.mock('@/lib/devices', () => import('../src/lib/devices'));
vi.stubGlobal('fetch', async () => new Response('{}'));

describe.skipIf(!local)('a new password for an account that began without one (database)', () => {
  let sql: postgres.Sql;
  let POST: (req: Request) => Promise<Response>;
  const made: string[] = [];

  beforeAll(async () => {
    process.env.DATABASE_URL = URL;
    sql = postgres(URL, { onnotice: () => {} });
    ({ POST } = (await import('../src/app/api/account/password/route')) as unknown as { POST: typeof POST });
  });
  afterAll(async () => {
    if (!sql) return;
    await sql`delete from auth.users where id = any(${made})`;
    await sql.end();
    await (await import('../src/lib/db')).db().end();
  });

  const person = async (guest: boolean) => {
    const id = randomUUID();
    made.push(id);
    const email = `p-${id.slice(0, 8)}@example.test`;
    await sql`insert into auth.users (id, email, aud, role, is_anonymous) values (${id}, ${guest ? null : email}, 'authenticated', 'authenticated', ${guest})`;
    const [d] = await sql`insert into public.devices (user_id, name, platform, last_seen_at) values (${id}, 'Mac', 'darwin', now()) returning id`;
    await sql`insert into public.device_secrets (device_id, token_hash, channel_key) values (${d.id}, ${randomUUID()}, ${randomUUID()})`;
    const [a] = await sql`insert into public.agents (user_id, name, instructions, model, runtime, autonomy, tools) values (${id}, 'Pip', '', '{}', 'desktop', 'balanced', '{}') returning id`;
    await sql`insert into public.start_links (user_id, agent_id, name) values (${id}, ${a.id}, 'Link')`;
    if (guest) await sql`update auth.users set email = ${email}, is_anonymous = false where id = ${id}`;
    return id;
  };
  const choose = async (id: string, ...methods: string[]) => {
    h.user.id = id;
    h.user.amr = methods.map((method) => ({ method, timestamp: 1 }));
    return (await POST(new Request('http://x', { method: 'POST', body: JSON.stringify({ password: 'a new password' }) }))).json();
  };
  const left = async (id: string) => (await sql`select (select count(*)::int from public.devices d join public.device_secrets s on s.device_id = d.id where d.user_id = ${id} and d.revoked_at is null) as computers, (select count(*)::int from public.start_links where user_id = ${id} and not paused) as links`)[0];
  beforeEach(() => {
    h.user.amr = [];
  });

  it('through a link in the address’s mail ends the computers and start links it had, once', async () => {
    const id = await person(true);
    // Whoever began it, from the session they still have or with the password they chose: nothing changes, and it doesn't use it up.
    for (const how of ['anonymous', 'password', 'email_change']) expect(await choose(id, how)).toEqual({ ok: true, unlinked: 0, paused: 0 });
    expect(await left(id)).toEqual({ computers: 1, links: 1 });
    // One more was allowed, and would fetch its sign-in only afterwards.
    const [waiting] = await sql`insert into public.device_pairings (user_code, poll_secret_hash, device_name, platform, user_id, approved_at, expires_at) values (${id.slice(0, 9)}, ${id}, 'PC', 'win32', ${id}, now(), now() + interval '15 minutes') returning id`;
    // The password went through, but what follows failed: trying again says so, and still ends it all.
    h.fail = true;
    expect(await choose(id, 'recovery')).toMatchObject({ code: 'same_password' });
    h.fail = false;
    expect(await left(id)).toEqual({ computers: 0, links: 0 });
    expect((await sql`select expires_at <= now() as over from public.device_pairings where id = ${waiting.id}`)[0].over).toBe(true);
    // What its owner links from here on stays through another forgotten password.
    await sql`update public.start_links set paused = false where user_id = ${id}`;
    expect(await choose(id, 'recovery')).toEqual({ ok: true, unlinked: 0, paused: 0 });
  });

  it('says what it ended', async () => {
    expect(await choose(await person(true), 'recovery')).toEqual({ ok: true, unlinked: 1, paused: 1 });
  });

  it('leaves an ordinary account’s computers alone', async () => {
    const id = await person(false);
    expect(await choose(id, 'recovery')).toEqual({ ok: true, unlinked: 0, paused: 0 });
    expect(await left(id)).toEqual({ computers: 1, links: 1 });
  });
});
