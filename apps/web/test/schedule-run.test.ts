import { beforeEach, describe, expect, it, vi } from 'vitest';

// The route delegates the atomic claim to startTask. The real transaction, concurrent starts and
// concurrent edits are tested in reminders-secrets.db.test.ts.

const ID = '11111111-1111-4111-8111-111111111111';
const AT = new Date('2027-01-05T09:00:00Z');
type Row = { revision: string; id: string; agent_id: string; name: string; prompt: string; cron: string | null; run_at: Date | null; enabled: boolean; next_run_at: Date | null; last_run_at: Date | null };
const h = vi.hoisted(() => ({ row: null as unknown, start: vi.fn() }));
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
vi.mock('@/lib/runs', () => ({ startTask: (i: unknown) => h.start(i) }));
vi.mock('@/lib/db', () => ({
  db: () => async (strings: TemplateStringsArray) => {
    if (strings.join('?').includes('updated_at::text as revision from public.schedules')) return row() ? [row()] : [];
    throw new Error('The route must not change a one-off outside the task transaction');
  },
}));

const { HttpError } = await import('../src/lib/auth');
const { POST } = await import('../src/app/api/schedules/[id]/run/route');
const runNow = () => POST(new Request(`http://localhost/api/schedules/${ID}/run`, { method: 'POST' }), { params: Promise.resolve({ id: ID }) });

describe('Run now', () => {
  beforeEach(() => {
    h.start.mockReset();
    h.row = { id: ID, revision: '2026-12-28 01:02:03.123456+00', agent_id: 'a', name: 'n', prompt: 'p', cron: null, run_at: AT, enabled: true, next_run_at: AT, last_run_at: null } satisfies Row;
  });

  it('leaves a one-off schedule as it was when its task can’t start, so it can be started again', async () => {
    h.start.mockRejectedValue(new HttpError(400, 'The computer this agent uses isn’t linked any more.', 'no_device'));
    for (let i = 0; i < 2; i++) {
      const res = await runNow();
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/isn’t linked any more/);
      expect(row()).toMatchObject({ enabled: true, next_run_at: AT, last_run_at: null });
    }
    h.start.mockResolvedValue({ sessionId: 's', runId: 'r', continued: false });
    expect((await runNow()).status).toBe(201);
    expect(h.start).toHaveBeenLastCalledWith(expect.objectContaining({ scheduleId: ID, scheduleOnce: true, scheduleRevision: row()!.revision }));
  });

  it('reports losing a race with another start or an edit', async () => {
    h.start.mockRejectedValue(new HttpError(409, 'Already started', 'schedule_changed'));
    const result = await runNow();
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({ code: 'schedule_changed' });
  });
});
