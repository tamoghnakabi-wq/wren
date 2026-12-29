import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The morning summary (lib/digest.ts) against a real Postgres with Wren's migrations. Runs only when WREN_TEST_DB
// names a local database.
const URL = process.env.WREN_TEST_DB ?? '';
const local = /@(127\.0\.0\.1|localhost)[:/]/.test(URL);

vi.stubGlobal('fetch', async () => new Response('{}'));
const userId = randomUUID();
const HOUR = 3_600_000;

describe.skipIf(!local)('morning summary (database)', () => {
  let sql: postgres.Sql;
  let digest: typeof import('../src/lib/digest');
  let kit = '';
  // 8:00 in the account's zone, today: rows are placed around it.
  const now = (() => {
    const d = new Date();
    d.setUTCHours(8, 0, 30, 0);
    return d.getTime();
  })();
  const task = async (title: string, status: string, o: { trigger?: string; ended?: number; took?: number; result?: string; error?: string; pauseAsked?: boolean; archived?: boolean } = {}) => {
    const [s] = await sql`insert into public.sessions (user_id, agent_id, title, status, archived_at) values (${userId}, ${kit}, ${title}, ${status}, ${o.archived ? new Date(now) : null}) returning id`;
    const ended = o.ended === undefined ? null : new Date(now - o.ended);
    const started = new Date((ended?.getTime() ?? now) - (o.took ?? 10 * 60_000));
    const [r] = await sql`insert into public.runs (user_id, agent_id, session_id, status, runtime, trigger, started_at, ended_at, result, error, pause_requested)
      values (${userId}, ${kit}, ${s.id}, ${status}, 'cloud', ${o.trigger ?? 'user'}, ${started}, ${ended}, ${o.result ?? null}, ${o.error ?? null}, ${!!o.pauseAsked}) returning id`;
    return { session: s.id as string, run: r.id as string };
  };
  const settings = (s: object) => sql`update public.profiles set timezone = 'UTC', settings = ${sql.json(s as never)} where id = ${userId}`;
  const notes = () => sql`select title, body, url from public.notifications where user_id = ${userId} and kind = 'digest'`;
  const saved = async () => (await sql`select day::text as day, since, data, created_at from public.digests where user_id = ${userId} order by day`) as unknown as { day: string; since: Date; data: import('../src/lib/digest-text').DigestData; created_at: Date }[];

  beforeAll(async () => {
    process.env.DATABASE_URL = URL;
    sql = postgres(URL, { onnotice: () => {} });
    digest = await import('../src/lib/digest');
    await sql`insert into auth.users (id, email, aud, role) values (${userId}, ${`digest-${userId.slice(0, 8)}@example.test`}, 'authenticated', 'authenticated')`;
    kit = (await sql`insert into public.agents (user_id, name, instructions, model, runtime) values (${userId}, 'Kit', 'I help.', '{}'::jsonb, 'cloud') returning id`)[0].id;
  });
  afterAll(async () => {
    if (!sql) return;
    for (const t of ['digests', 'notifications', 'sessions', 'schedules', 'agents', 'devices']) await sql`delete from ${sql(`public.${t}`)} where user_id = ${userId}`;
    await sql`delete from auth.users where id = ${userId}`;
    await sql.end();
    await (await import('../src/lib/db')).db().end();
  });
  beforeEach(async () => {
    for (const t of ['digests', 'notifications', 'sessions', 'schedules', 'devices']) await sql`delete from ${sql(`public.${t}`)} where user_id = ${userId}`;
    await settings({ morningSummary: true });
  });

  it('says what finished, what waits and what runs today, once', async () => {
    await task('Overnight report', 'completed', { trigger: 'schedule', ended: 5 * HOUR, took: 5000, result: '## Done\nThe **report** is [here](https://x.test).' });
    await task('Broken build', 'failed', { ended: 2 * HOUR, took: 5000, error: 'No access.' });
    await task('Quick chat', 'completed', { ended: HOUR, took: 5000 });
    await task('Asked by another agent', 'completed', { trigger: 'agent', ended: HOUR });
    await task('Archived', 'completed', { ended: HOUR, archived: true });
    await task('Last week', 'completed', { ended: 80 * HOUR });
    await task('A question', 'waiting');
    await task('Hit a limit', 'paused');
    await task('Paused by me', 'paused', { pauseAsked: true });
    await sql`insert into public.schedules (user_id, agent_id, name, prompt, cron, timezone, enabled, next_run_at) values (${userId}, ${kit}, 'Weekly review', 'Go', '0 10 * * *', 'UTC', true, ${new Date(now + 2 * HOUR)}), (${userId}, ${kit}, 'Tomorrow', 'Go', '0 10 * * *', 'UTC', true, ${new Date(now + 20 * HOUR)})`;
    expect(await digest.sendDigests(Infinity, now)).toBeGreaterThanOrEqual(1);
    const [d] = await saved();
    expect(d.data.finished.map((f) => [f.title, f.failed, f.text])).toEqual([['Broken build', true, 'No access.'], ['Overnight report', false, 'Done The report is here.']]);
    expect(d.data.waiting.map((w) => [w.title, w.why]).sort()).toEqual([['A question', 'question'], ['Hit a limit', 'limit']]);
    expect(d.data.today.map((t) => t.name)).toEqual(['Weekly review']);
    expect(d.data.limits).toEqual([]);
    const [n] = await notes();
    expect(n).toMatchObject({ title: 'Your morning summary', url: '/app/summary' });
    expect(n.body).toContain('1 task finished. 1 couldn’t finish. 2 wait for you. “Weekly review” runs at 10:00');
    await digest.sendDigests(Infinity, now + 60_000);
    expect(await notes()).toHaveLength(1);
  });

  it('ends today exactly at local midnight, even when a clock change happens before then', async () => {
    const schedule = (name: string, at: number) => sql`insert into public.schedules (user_id, agent_id, name, prompt, cron, timezone, enabled, next_run_at)
      values (${userId}, ${kit}, ${name}, 'Go', '0 0 * * *', 'UTC', true, ${new Date(at)})`;
    const midnight = now + 16 * HOUR - 30_000;
    await schedule('Tonight', midnight - 1);
    await schedule('Tomorrow', midnight);
    expect((await digest.makeDigest(userId, { now }))!.data.today.map((s) => s.name)).toEqual(['Tonight']);

    for (const [morning, end] of [['2026-03-08T05:30:15Z', '2026-03-09T04:00:00Z'], ['2026-11-01T04:30:15Z', '2026-11-02T05:00:00Z']]) {
      await sql`delete from public.schedules where user_id = ${userId}`;
      await sql`update public.profiles set timezone = 'America/New_York' where id = ${userId}`;
      await schedule('Last minute', Date.parse(end) - 60_000);
      await schedule('Midnight', Date.parse(end));
      const d = await digest.makeDigest(userId, { now: Date.parse(morning) });
      expect(d!.data.today.map((s) => s.name)).toEqual(['Last minute']);
    }
  });

  it('reports all failures even if they do not fit on the page', async () => {
    for (let i = 0; i < 23; i++) await task('Broken ' + i, 'failed', { ended: HOUR });
    await digest.sendDigests(Infinity, now);
    expect((await saved())[0].data.finished).toHaveLength(20);
    expect((await notes())[0].body).toBe('23 tasks couldn’t finish.');
  });

  it('distinguishes an agent waiting for another agent from a task waiting for the user', async () => {
    const asking = await task('Asked a colleague', 'waiting');
    const child = await task('Needs a reply', 'waiting', { trigger: 'agent' });
    for (const [t, status] of [[asking, 'awaiting_agent'], [child, 'awaiting_input']] as const)
      await sql`insert into public.events (user_id, session_id, run_id, type, status, data) values (${userId}, ${t.session}, ${t.run}, 'tool', ${status}, '{}'::jsonb)`;
    const d = await digest.makeDigest(userId, { now });
    expect(d!.data.waiting.map((w) => w.title)).toEqual(['Needs a reply']);
  });

  it('rejects an automatic summary queued before opt-out, but manual summaries still work', async () => {
    await settings({ morningSummary: false, morningLimits: true });
    await sql`insert into public.devices (user_id, name, platform, plan_limits, plan_limits_at)
      values (${userId}, 'Offline', 'darwin', ${sql.json([{ app: 'codex', windows: [] }])}, ${new Date(now - HOUR)})`;
    expect(await digest.makeDigest(userId, { replaceBefore: null, now })).toBeNull();
    expect((await digest.makeDigest(userId, { now }))!.data.limits).toEqual([]);
  });

  it('sends nothing when it is off or there is nothing to say', async () => {
    await digest.sendDigests(Infinity, now);
    expect(await notes()).toHaveLength(0);
    expect((await saved())[0].data.quiet).toBe(true);
    await sql`delete from public.digests where user_id = ${userId}`;
    await task('Overnight report', 'completed', { trigger: 'schedule', ended: HOUR });
    await settings({ morningSummary: false });
    await digest.sendDigests(Infinity, now);
    expect(await saved()).toHaveLength(0);
  });

  it('carries on from the last one, also one made by hand the same day', async () => {
    await task('Night one', 'completed', { trigger: 'schedule', ended: 7.5 * HOUR });
    const early = await digest.makeDigest(userId, { now: now - 6 * HOUR });
    expect(early!.data.finished.map((f) => f.title)).toEqual(['Night one']);
    await task('Night two', 'completed', { trigger: 'schedule', ended: 2 * HOUR });
    await digest.sendDigests(Infinity, now);
    const all = await saved();
    expect(all).toHaveLength(1);
    expect(all[0].data.finished.map((f) => f.title)).toEqual(['Night two', 'Night one']);
    // The next day: only what is new since.
    await digest.sendDigests(Infinity, now + 24 * HOUR);
    expect((await saved())[1].data.finishedTotal).toBe(0);
  });

  it('two calls at once make one', async () => {
    await task('Overnight report', 'completed', { trigger: 'schedule', ended: HOUR });
    await Promise.all([digest.sendDigests(Infinity, now), digest.sendDigests(Infinity, now)]);
    expect(await notes()).toHaveLength(1);
  });

  it('includes plan limits only while that is on, the newest per app', async () => {
    const w = (used: number, resetsAt: number) => ({ id: 'weekly', label: 'Weekly limit', minutes: 10080, used, resetsAt });
    await sql`insert into public.devices (user_id, name, platform, plan_limits, plan_limits_at) values
      (${userId}, 'Old', 'darwin', ${sql.json([{ app: 'claude-code', windows: [w(10, now + HOUR)] }, { app: 'codex', windows: [w(90, now - HOUR)] }] as never)}, ${new Date(now - 9 * HOUR)}),
      (${userId}, 'New', 'darwin', ${sql.json([{ app: 'claude-code', plan: 'Max', windows: [w(55, now + HOUR)] }] as never)}, ${new Date(now - HOUR)})`;
    await task('Overnight report', 'completed', { trigger: 'schedule', ended: HOUR });
    expect((await digest.makeDigest(userId, { now }))!.data.limits).toEqual([]);
    await settings({ morningSummary: true, morningLimits: true });
    const l = (await digest.makeDigest(userId, { now }))!.data.limits;
    expect(l.map((x) => [x.app, x.plan, x.windows[0].used])).toEqual([['claude-code', 'Max', 55], ['codex', undefined, 0]]);
  });
});
