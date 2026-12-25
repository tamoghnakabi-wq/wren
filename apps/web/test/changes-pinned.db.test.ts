import { createHash, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// 0.1.67 against a real Postgres with Wren's migrations: what a task changed on a computer (reported by it, told to
// the agent once put back) and the files an agent always has. Runs only when WREN_TEST_DB names a local database.
const URL = process.env.WREN_TEST_DB ?? '';
const local = /@(127\.0\.0\.1|localhost)[:/]/.test(URL);

vi.stubGlobal('fetch', async () => new Response('{}'));
vi.mock('@/lib/auth', () => import('../src/lib/auth'));
vi.mock('@/lib/db', () => import('../src/lib/db'));
vi.mock('@/lib/http', () => import('../src/lib/http'));
const userId = randomUUID();

describe.skipIf(!local)('file changes and pinned files (database)', () => {
  let sql: postgres.Sql;
  let runs: typeof import('../src/lib/runs');
  let POST: (req: Request, ctx: unknown) => Promise<Response>;
  let mac = '';
  let other = '';
  let agent = '';

  const device = async (name: string) => {
    const [d] = await sql`insert into public.devices (user_id, name, platform, last_seen_at) values (${userId}, ${name}, 'darwin', now()) returning id`;
    await sql`insert into public.device_secrets (device_id, token_hash, channel_key) values (${d.id}, ${createHash('sha256').update(`token-${d.id}`).digest('hex')}, ${randomUUID()})`;
    return d.id as string;
  };
  const report = (from: string, body: unknown) => POST(new Request('http://local/api/device/changes', { method: 'POST', headers: { authorization: `Device token-${from}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }), {});
  const change = (n: number, over: Record<string, unknown> = {}) => ({ n, kind: 'edited', path: `~/notes/${n}.md`, add: 2, del: 1, size: 40, undoable: true, undone: false, ...over });
  const artifact = async (name: string, mime = 'text/plain') => (await sql`insert into public.artifacts (user_id, name, mime, size, kind, blob_path, source) values (${userId}, ${name}, ${mime}, 10, 'upload', ${`u/${name}`}, 'user') returning id`)[0].id as string;
  const pin = (id: string) => sql`insert into public.agent_files (agent_id, artifact_id, user_id) values (${agent}, ${id}, ${userId})`;
  const end = (runId: string) => sql`update public.runs set status = 'completed', ended_at = now() where id = ${runId}`;
  const lastMessage = async (sessionId: string) => (await sql`select data from public.events where session_id = ${sessionId} and type = 'message' order by seq desc limit 1`)[0].data as { text: string; context: string; images: unknown[]; attachments: { artifactId: string; pinned?: boolean }[] };

  beforeAll(async () => {
    process.env.DATABASE_URL = URL;
    sql = postgres(URL, { onnotice: () => {} });
    runs = await import('../src/lib/runs');
    POST = (await import('../src/app/api/device/changes/route')).POST as typeof POST;
    await sql`insert into auth.users (id, email, aud, role) values (${userId}, ${`changes-${userId.slice(0, 8)}@example.test`}, 'authenticated', 'authenticated')`;
    mac = await device('Test Mac');
    other = await device('Other Mac');
    agent = (await sql`insert into public.agents (user_id, name, instructions, model, runtime, device_id, autonomy, tools)
      values (${userId}, 'Kit', 'I help.', ${sql.json({ source: 'claude-code', model: 'default' })}, 'desktop', ${mac}, 'balanced', '{}'::jsonb) returning id`)[0].id;
  });
  afterAll(async () => {
    if (!sql) return;
    for (const t of ['notifications', 'sessions', 'artifacts', 'agents', 'devices']) await sql`delete from ${sql(`public.${t}`)} where user_id = ${userId}`;
    await sql`delete from auth.users where id = ${userId}`;
    await sql.end();
    await (await import('../src/lib/db')).db().end();
  });
  beforeEach(async () => {
    await sql`delete from public.sessions where user_id = ${userId}`;
    await sql`delete from public.artifacts where user_id = ${userId}`;
  });

  it('takes a report only from the computer that ran the task, and keeps nothing for a task that changed nothing', async () => {
    const t = await runs.startTask({ userId, agentId: agent, text: 'Tidy my notes' });
    expect((await report(other, { runId: t.runId, total: 1, files: [change(1)] })).status).toBe(404);
    expect((await report(mac, { runId: randomUUID(), total: 1, files: [change(1)] })).status).toBe(404);
    expect((await report(mac, { runId: t.runId, total: 0, files: [] })).status).toBe(200);
    expect(await sql`select 1 from public.run_changes where run_id = ${t.runId}`).toHaveLength(0);
    expect((await report(mac, { runId: t.runId, total: 2, shared: true, files: [change(1), change(2, { kind: 'added' })] })).status).toBe(200);
    const [row] = await sql`select * from public.run_changes where run_id = ${t.runId}`;
    expect(row).toMatchObject({ user_id: userId, session_id: t.sessionId, device_id: mac, total: 2, shared: true, partial: false, undone_at: null });
    expect((await report(mac, { runId: t.runId, total: 301, files: Array.from({ length: 301 }, (_, i) => change(i)) })).status).toBe(400);
  });

  it('tells the agent, once, which files the user put back', async () => {
    const t = await runs.startTask({ userId, agentId: agent, text: 'Tidy my notes' });
    await report(mac, { runId: t.runId, total: 2, shared: true, files: [change(1), change(2)] });
    await end(t.runId);
    await report(mac, { runId: t.runId, total: 2, files: [change(1, { undone: true }), change(2)] });
    const [row] = await sql`select shared, undone_at from public.run_changes where run_id = ${t.runId}`;
    expect(row.shared).toBe(true); // not said again, so not forgotten
    expect(row.undone_at).not.toBeNull();

    const next = await runs.startTask({ userId, agentId: agent, sessionId: t.sessionId, text: 'And the headings?' });
    expect(next.continued).toBe(false);
    const m = await lastMessage(t.sessionId);
    expect(m.context).toMatch(/the user put these files back[^\n]*: ~\/notes\/1\.md\. /);
    expect(m.context).not.toContain('2.md');
    await end(next.runId);
    await runs.startTask({ userId, agentId: agent, sessionId: t.sessionId, text: 'Thanks' });
    expect((await lastMessage(t.sessionId)).context).not.toContain('put these files back');
  });

  it('forgets a put-back that was redone before the next message', async () => {
    const t = await runs.startTask({ userId, agentId: agent, text: 'Tidy my notes' });
    await end(t.runId);
    await report(mac, { runId: t.runId, total: 1, files: [change(1, { undone: true })] });
    await report(mac, { runId: t.runId, total: 1, files: [change(1)] });
    await runs.startTask({ userId, agentId: agent, sessionId: t.sessionId, text: 'More' });
    expect((await lastMessage(t.sessionId)).context).not.toContain('put these files back');
  });

  it('gives an agent’s files with a new task, a later one with the next message, and each only once', async () => {
    const cv = await artifact('CV.pdf', 'application/pdf');
    const logo = await artifact('logo.png', 'image/png');
    await pin(cv);
    await pin(logo);
    const notes = await artifact('notes.txt');
    const t = await runs.startTask({ userId, agentId: agent, text: 'Write a cover letter', attachments: [{ artifactId: notes, name: 'notes.txt', mime: 'text/plain', size: 10 }] });
    let m = await lastMessage(t.sessionId);
    expect(m.attachments.map((a) => [a.artifactId, !!a.pinned])).toEqual([[notes, false], [cv, true], [logo, true]]);
    expect(m.images).toEqual([{ artifactId: logo, mime: 'image/png' }]);
    expect(m.text).toBe('Write a cover letter\n\n[Attached files: notes.txt]');
    expect(m.context).toContain('Files the user always gives you, attached to the message: CV.pdf, logo.png.');
    await end(t.runId);

    const guide = await artifact('guide.md');
    await pin(guide);
    const r = await runs.startTask({ userId, agentId: agent, sessionId: t.sessionId, text: 'Shorter' });
    m = await lastMessage(t.sessionId);
    expect(m.attachments.map((a) => a.artifactId)).toEqual([guide]);
    await end(r.runId);
    await runs.startTask({ userId, agentId: agent, sessionId: t.sessionId, text: 'Even shorter' });
    m = await lastMessage(t.sessionId);
    expect(m.attachments).toEqual([]);
    expect(m.context).not.toContain('Files the user always gives you');
  });

  it('gives them as they are now when the first message is edited, and keeps the user’s own', async () => {
    const old = await artifact('old.md');
    await pin(old);
    const mine = await artifact('mine.md');
    const t = await runs.startTask({ userId, agentId: agent, text: 'Start', attachments: [{ artifactId: mine, name: 'mine.md', mime: 'text/plain', size: 10 }] });
    await end(t.runId);
    await sql`delete from public.agent_files where artifact_id = ${old}`;
    const fresh = await artifact('fresh.md');
    await pin(fresh);
    const [e] = await sql`select seq from public.events where session_id = ${t.sessionId} and type = 'message' order by seq limit 1`;
    await runs.editSessionMessage({ userId, sessionId: t.sessionId, seq: Number(e.seq), text: 'Start again' });
    const m = await lastMessage(t.sessionId);
    expect(m.attachments.map((a) => a.artifactId)).toEqual([mine, fresh]);
    expect(m.text).toBe('Start again\n\n[Attached files: mine.md]');
  });

  it('never hands out another account’s file, whatever the table says', async () => {
    const stranger = randomUUID();
    await sql`insert into auth.users (id, email, aud, role) values (${stranger}, ${`stranger-${stranger.slice(0, 8)}@example.test`}, 'authenticated', 'authenticated')`;
    try {
      const [a] = await sql`insert into public.artifacts (user_id, name, mime, size, kind, blob_path, source) values (${stranger}, 'secret.txt', 'text/plain', 10, 'upload', 'u/s', 'user') returning id`;
      await pin(a.id);
      const t = await runs.startTask({ userId, agentId: agent, text: 'Hello' });
      expect((await lastMessage(t.sessionId)).attachments).toEqual([]);
    } finally {
      await sql`delete from public.artifacts where user_id = ${stranger}`;
      await sql`delete from auth.users where id = ${stranger}`;
    }
  });
});
