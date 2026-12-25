import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { beforeEach, describe, expect, it } from 'vitest';

// The service worker's approval notifications: which buttons they get, and that a button answers the approval
// with the signed-in user's session, saying so when it couldn't.

const code = readFileSync(resolve(__dirname, '../public/sw.js'), 'utf8');
const ID = '11111111-1111-4111-8111-111111111111';
type Shown = { title: string; body: string; actions?: { action: string; title: string }[]; data: { url: string; approval?: string } };

function worker(userAgent = 'Mozilla/5.0 (Macintosh) Chrome/150') {
  const on: Record<string, (e: unknown) => void> = {};
  const shown: Shown[] = [];
  const calls: { url: string; init: { method: string; body: string; credentials: string } }[] = [];
  const opened: string[] = [];
  const state = { reply: { ok: true, body: { status: 'approved' } as Record<string, unknown> } as { ok: boolean; body: Record<string, unknown> } | null };
  const self = {
    navigator: { userAgent },
    location: { origin: 'https://wren.test' },
    addEventListener: (k: string, f: (e: unknown) => void) => (on[k] = f),
    registration: { showNotification: async (title: string, o: Omit<Shown, 'title'>) => void shown.push({ title, ...o }) },
    clients: { matchAll: async () => [], openWindow: async (u: string) => void opened.push(u) },
  };
  const fetch = async (url: string, init: never) => {
    calls.push({ url, init });
    if (!state.reply) throw new Error('offline');
    const r = state.reply;
    return { ok: r.ok, json: async () => r.body };
  };
  runInNewContext(code, { self, fetch, URL, JSON, encodeURIComponent });
  const fire = async (k: string, e: Record<string, unknown>) => {
    let done: Promise<unknown> | undefined;
    on[k]({ ...e, waitUntil: (p: Promise<unknown>) => (done = p) });
    await done;
  };
  return {
    shown, calls, opened, state,
    push: (d: object) => fire('push', { data: { json: () => d } }),
    press: (action: string) => fire('notificationclick', { action, notification: { close() {}, data: shown[0].data } }),
  };
}
const ask = (whole: boolean) => ({ title: 'Kit needs your approval', body: 'Run `npm test`', url: `/app/s/x?approval=${ID}`, tag: `approval-${ID}`, approval: { id: ID, whole } });
const names = (s: Shown) => (s.actions ?? []).map((a) => a.title);

describe('approving from a browser notification', () => {
  let w: ReturnType<typeof worker>;
  beforeEach(() => {
    w = worker();
  });

  it('offers Approve only when the notification says everything, and never on Android', async () => {
    await w.push(ask(true));
    await w.push(ask(false));
    await w.push({ title: 'Kit finished', body: 'Done', url: '/app' });
    expect(w.shown.map(names)).toEqual([['Approve', 'Deny'], ['Review', 'Deny'], []]);
    const phone = worker('Mozilla/5.0 (Linux; Android 16) Chrome/150 Mobile');
    await phone.push(ask(true));
    expect(names(phone.shown[0])).toEqual(['Review', 'Deny']);
  });

  it('answers with the button pressed, without opening Wren', async () => {
    await w.push(ask(true));
    await w.press('approve');
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0].url).toBe(`/api/approvals/${ID}`);
    expect(w.calls[0].init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
    expect(JSON.parse(w.calls[0].init.body)).toEqual({ approve: true, via: 'push' });
    expect(w.opened).toEqual([]);
    expect(w.shown).toHaveLength(1);
  });

  it('opens Wren for Review and for a press on the notification itself', async () => {
    await w.push(ask(false));
    await w.press('open');
    await w.press('');
    expect(w.calls).toEqual([]);
    expect(w.opened).toEqual([`https://wren.test/app/s/x?approval=${ID}`, `https://wren.test/app/s/x?approval=${ID}`]);
  });

  it('says when it couldn’t be answered', async () => {
    await w.push(ask(true));
    w.state.reply = { ok: true, body: { status: 'expired' } };
    await w.press('approve');
    w.state.reply = { ok: false, body: { error: 'Sign in first.' } };
    await w.press('deny');
    w.state.reply = null;
    await w.press('deny');
    expect(w.shown.slice(1).map((s) => [s.title, s.body])).toEqual([
      ['Couldn’t approve it', 'It was already answered, or it ran out.'],
      ['Couldn’t deny it', 'Sign in first.'],
      ['Couldn’t deny it', 'There’s no connection. Open Wren and answer there.'],
    ]);
  });
});
