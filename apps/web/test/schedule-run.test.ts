import { beforeEach, describe, expect, it, vi } from 'vitest';

// 2026-12-22 audit: "Run now" on a one-off schedule whose task couldn't start left it switched off and "already
// started", so it never ran. The database stand-in keeps one schedule row and applies the route's own updates.

const ID = '11111111-1111-4111-8111-111111111111';
const AT = new Date('2027-01-05T09:00:00Z');
type Row = { id: string; agent_id: string; name: string; prompt: string; cron: string | null; run_at: Date | null; enabled: boolean; next_run_at: Date | null; last_run_at: Date | null };
const h = vi.hoisted(() => ({ row: null as unknown, start: (async () => ({})) as () => Promise<unknown> }));
const row = () => h.row as Row | null;

vi.mock('@/lib/http', () => import('../src/lib/http'));
vi.mock('../src/lib/auth', () => ({
  HttpError: class HttpError extends Error {
    constructor(
      public status: number,
      message: string,
      public code?: string,
    ) {
      super(message);
    }
  },
  requireUser: async () => ({ id: 'user-1' }),
}));
vi.mock('@/lib/auth', () => import('../src/lib/auth'));
vi.mock('@/lib/runs', () => ({ startTask: () => h.start() }));
vi.mock('@/lib/db', () => {
  const sql = Object.assign(
    async (strings: TemplateStringsArray, ...v: unknown[]) => {
      const text = strings.join('?').replace(/\s+/g, ' ').trim();
      const r = h.row as Row | null;
      if (text.startsWith('select * from public.schedules')) return r ? [{ ...r }] : [];
      if (!r) return [];
      if (text.startsWith('update public.schedules set enabled = false')) Object.assign(r, { enabled: false, next_run_at: null, last_run_at: new Date() });
      else if (text.startsWith('update public.schedules set enabled = ?')) {
        if (!r.enabled && r.run_at) Object.assign(r, { enabled: v[0], next_run_at: v[1], last_run_at: v[2] });
      } else if (text.startsWith('update public.schedules set last_run_at')) Object.assign(r, { last_run_at: new Date() });
      else if (text.startsWith('delete from public.schedules')) h.row = null;
      else throw new Error(`unexpected statement: ${text}`);
      return [];
    },
    { begin: async (fn: (tx: unknown) => unknown): Promise<unknown> => fn(sql) },
  );
  return { db: () => sql };
});

const { HttpError } = await import('../src/lib/auth');
const { POST } = await import('../src/app/api/schedules/[id]/run/route');
const runNow = () => POST(new Request(`http://localhost/api/schedules/${ID}/run`, { method: 'POST' }), { params: Promise.resolve({ id: ID }) });

describe('Run now', () => {
  beforeEach(() => {
    h.row = { id: ID, agent_id: 'a', name: 'n', prompt: 'p', cron: null, run_at: AT, enabled: true, next_run_at: AT, last_run_at: null } satisfies Row;
  });

  it('leaves a one-off schedule as it was when its task can’t start, so it can be started again', async () => {
    h.start = async () => {
      throw new HttpError(400, 'The computer this agent uses isn’t linked any more.', 'no_device');
    };
    for (let i = 0; i < 2; i++) {
      const res = await runNow();
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/isn’t linked any more/);
      expect(row()).toMatchObject({ enabled: true, next_run_at: AT, last_run_at: null });
    }
    h.start = async () => ({ sessionId: 's', runId: 'r', continued: false });
    expect((await runNow()).status).toBe(201);
    expect(row()).toBeNull();
  });

  it('starts a one-off schedule once, however often it is pressed', async () => {
    let started = 0;
    let go = () => {};
    const wait = new Promise<void>((r) => (go = r));
    h.start = async () => {
      started++;
      await wait;
      return { sessionId: 's', runId: 'r', continued: false };
    };
    const first = runNow();
    await new Promise((r) => setTimeout(r, 10));
    expect((await runNow()).status).toBe(409);
    go();
    expect((await first).status).toBe(201);
    expect(started).toBe(1);
  });
});
