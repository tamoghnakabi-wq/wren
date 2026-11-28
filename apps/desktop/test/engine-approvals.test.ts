import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0' }, safeStorage: {} }));
// Wren's data folder: its own folder here, apart from the folder agents may use.
process.env.WREN_DATA_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'wren-data-')));
const { decide, finishEngine, startApprovalBridge, TimelineWriter } = await import('../src/engines/common');

// What an engine's permission prompt leaves on the step: a denial stays "Denied" when the engine then
// reports the refused call as an error, and the step keeps its risk and approval either way.
function fakeStore(answer: 'approved' | 'denied') {
  const rows = new Map<string, { status?: string; data?: Record<string, unknown> }>();
  let n = 0;
  return {
    rows,
    usageSource: '',
    async append(_type: string, data: Record<string, unknown>, status?: string) {
      const id = `ev${++n}`;
      rows.set(id, { status, data });
      return { id };
    },
    async update(id: string, patch: { status?: string; data?: Record<string, unknown> }) {
      const r = rows.get(id)!;
      if (patch.status) r.status = patch.status;
      if (patch.data) r.data = patch.data;
    },
    async createApproval() {
      return 'ap1';
    },
    async approvalState() {
      return answer;
    },
  };
}

const run = (store: unknown) => ({
  runId: 'r',
  engine: 'claude-code' as const,
  store: store as never,
  agentName: 'a',
  autonomy: 'careful' as const,
  instructions: '',
  model: 'default',
  prompt: '',
  cwd: tmpdir(),
  folders: [tmpdir()],
  allow: { shell: true, browser: true, screen: true },
  signal: new AbortController().signal,
  saveResumeId: async () => {},
});
const call = { callId: 'toolu_1', name: 'computer.write_file', args: { path: `${tmpdir()}/a.txt` }, title: 'Write a.txt', paths: [`${tmpdir()}/a.txt`] };

describe("an engine's file tools (W-177)", () => {
  it("never reach Wren itself, a credential store or another engine's state, even inside an allowed folder", async () => {
    // The user allowed a folder that contains Wren's data folder (like their whole home folder).
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'wren-home-')));
    const data = process.env.WREN_DATA_DIR!;
    mkdirSync(join(home, 'project'), { recursive: true });
    writeFileSync(join(home, 'project', 'notes.txt'), 'x');
    symlinkSync(join(data, 'policy.json'), join(home, 'project', 'link.json'));
    const r = { ...run(fakeStore('approved')), autonomy: 'autonomous' as const, folders: [home, data] };
    const ask = (path: string, name = 'computer.write_file') => decide(r, new TimelineWriter(fakeStore('approved') as never, 'claude-code', 'm'), { callId: `c-${path}`, name, args: { path }, title: 'Write', paths: [path] }, () => true);
    for (const p of [join(data, 'policy.json'), join(data, 'login', 'x', 'wren.command'), join(home, 'project', 'link.json'), join(homedir(), '.ssh', 'id_ed25519'), join(homedir(), '.grok', 'auth.json')]) {
      const d = await ask(p);
      expect(d.allow, p).toBe(false);
      expect(d.message, p).toMatch(/part of Wren itself, a credential store/);
      expect((await ask(p, 'computer.read_file')).allow, p).toBe(false);
    }
    expect((await ask(join(home, 'project', 'notes.txt'))).allow).toBe(true);
    // Another engine's sign-in is off limits too (a file name and its backups).
    const g = { ...r, engine: 'grok-build' as const };
    const gd = await decide(g, new TimelineWriter(fakeStore('approved') as never, 'grok-build', 'm'), { callId: 'g1', name: 'computer.read_file', args: {}, title: 'Read', paths: [join(homedir(), '.claude.json.backup')] }, () => true);
    expect(gd.allow).toBe(false);
  });

  it('never change what runs programs later (shell startup files, git config, Claude Code settings), but may read them', async () => {
    const r = { ...run(fakeStore('approved')), autonomy: 'autonomous' as const, folders: [homedir()] };
    const ask = (path: string, name: string) => decide(r, new TimelineWriter(fakeStore('approved') as never, 'claude-code', 'm'), { callId: `a-${name}-${path}`, name, args: { path }, title: name, paths: [path] }, () => true);
    for (const f of ['.zshrc', '.gitconfig', 'Library/LaunchAgents/x.plist', '.claude/settings.json', '.claude/hooks/pre.sh', '.oh-my-zsh/custom/x.zsh']) {
      const d = await ask(join(homedir(), f), 'computer.write_file');
      expect(d.allow, f).toBe(false);
      expect(d.message, f).toMatch(/run later outside Wren's sandbox/);
    }
    expect((await ask(join(homedir(), '.zshrc'), 'computer.read_file')).allow).toBe(true);
  });

  it('go to Claude Code as deny rules for its own Read and Edit tools', async () => {
    const { claudeDenyRules } = await import('../src/engines/claude-code');
    const { enginePrivatePaths } = await import('../src/main/sandbox');
    const rules = claudeDenyRules(enginePrivatePaths('claude-code', process.env.WREN_DATA_DIR!));
    for (const p of [process.env.WREN_DATA_DIR!, join(homedir(), '.ssh'), join(homedir(), '.grok')]) {
      expect(rules).toContain(`Read(/${p}/**)`);
      expect(rules).toContain(`Edit(/${p}/**)`);
    }
    expect(rules.some((x) => x.includes('/.claude/') || x.endsWith('/.claude)'))).toBe(false); // its own state stays its own
    expect(claudeDenyRules(['/a b/[x]*'])).toContain('Read(//a b/\\[x\\]\\*/**)');
  });
});

describe('the approval bridge (W-129)', () => {
  const ask = (b: { url: string; token: string }, body: unknown, signal?: AbortSignal) =>
    fetch(b.url, { method: 'POST', headers: { authorization: `Bearer ${b.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal });

  it('holds a place until the decision ends, and calls it off when the asker leaves', async () => {
    const seen: AbortSignal[] = [];
    let finish!: () => void;
    const settled = new Promise<void>((r) => (finish = r));
    const b = await startApprovalBridge(async ({ signal }) => {
      seen.push(signal);
      await settled; // a decision that is still waiting
      return { allow: true };
    });
    try {
      const leavers = Array.from({ length: 32 }, () => new AbortController());
      const pending = leavers.map((c) => ask(b, { tool_name: 'Bash', input: {} }, c.signal).catch(() => null));
      while (seen.length < 32) await new Promise((r) => setTimeout(r, 10));
      for (const c of leavers) c.abort();
      await Promise.all(pending);
      await new Promise((r) => setTimeout(r, 50));
      expect(seen.every((s) => s.aborted)).toBe(true); // every decision was called off
      // They are still deciding, so they still count: one more is refused.
      expect((await ask(b, { tool_name: 'Bash', input: {} })).status).toBe(429);
      finish();
      await new Promise((r) => setTimeout(r, 50));
      const r = await ask(b, { tool_name: 'Read', input: {} });
      expect(await r.json()).toEqual({ behavior: 'allow', updatedInput: {} });
    } finally {
      finish();
      b.close();
    }
  });

  it('drops a request still arriving when the bridge closes: it never reaches a decision (W-135)', async () => {
    const { request } = await import('node:http');
    let decided = 0;
    const b = await startApprovalBridge(async () => (decided++, { allow: true }));
    const u = new URL(b.url);
    const req = request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { authorization: `Bearer ${b.token}`, 'content-type': 'application/json', 'content-length': '40' } });
    req.on('error', () => {});
    const answer = new Promise<number | null>((r) => {
      req.on('response', (res) => r(res.statusCode ?? null));
      req.on('error', () => r(null));
      req.on('close', () => r(null));
    });
    req.write('{"tool_name":"Bash",'); // half the body
    await new Promise((r) => setTimeout(r, 100));
    b.close();
    req.end('"input":{}}            '); // the rest, after the close
    await answer;
    await new Promise((r) => setTimeout(r, 100));
    expect(decided).toBe(0);
  });

  it('cuts off a request that is slow to arrive, but lets a decision take as long as it needs (W-135)', async () => {
    const { request } = await import('node:http');
    let decided = 0;
    const b = await startApprovalBridge(
      async () => {
        decided++;
        await new Promise((r) => setTimeout(r, 1200)); // the user takes a while: longer than the arrival limit
        return { allow: true };
      },
      { requestMs: 300, headersMs: 200, checkMs: 50 },
    );
    try {
      const slow = await new Promise<string>((resolve) => {
        const u = new URL(b.url);
        const req = request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { authorization: `Bearer ${b.token}`, 'content-length': '40' } });
        req.on('response', (res) => resolve(`status ${res.statusCode}`));
        req.on('error', () => resolve('cut off'));
        req.write('{"tool_name":'); // and never the rest
      });
      expect(slow === 'cut off' || slow === 'status 408').toBe(true);
      expect(decided).toBe(0);
      const r = await ask(b, { tool_name: 'Read', input: {} });
      expect(await r.json()).toEqual({ behavior: 'allow', updatedInput: {} });
      expect(decided).toBe(1);
    } finally {
      b.close();
    }
  }, 10_000);

  it('refuses a body over 512 KB, a wrong token, and calls everything off when closed', async () => {
    let signal: AbortSignal | undefined;
    const b = await startApprovalBridge(async (r) => {
      signal = r.signal;
      await new Promise((res) => r.signal.addEventListener('abort', res));
      return { allow: true };
    });
    const big = await ask(b, { tool_name: 'Bash', input: { command: 'x'.repeat(600 * 1024) } }).catch(() => null);
    expect(big === null || big.status === 413).toBe(true);
    expect((await ask(b, { page: { title: 'Huge', html: 'x'.repeat(1600 * 1024) } }).catch(() => null))?.status ?? 413).toBe(413);
    expect((await fetch(b.url, { method: 'POST', headers: { authorization: 'Bearer nope' }, body: '{}' })).status).toBe(403);
    const waiting = ask(b, { tool_name: 'Bash', input: {} }).catch(() => null);
    while (!signal) await new Promise((r) => setTimeout(r, 10));
    b.close();
    expect(signal.aborted).toBe(true);
    const r = await waiting;
    if (r) expect((await r.json()).behavior).toBe('deny');
  });
});

describe('after an engine turn', () => {
  it("says so when its processes can't be confirmed stopped, then only watches, never signalling again (W-126, W-130)", async () => {
    const { engines } = await import('../src/engines/common');
    vi.useFakeTimers();
    try {
      const notes: string[] = [];
      let stops = 0;
      let checks = 0;
      const p = {} as never;
      engines.add(p);
      // The first stop isn't confirmed; later, the group is gone.
      expect(await finishEngine(p, { status: async (t: string) => void notes.push(t) }, async () => (++stops, false), async () => ++checks < 3)).toBe(false);
      expect(notes[0]).toMatch(/couldn’t confirm that this engine’s processes stopped/);
      for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(15_000);
      expect(stops).toBe(1); // never signalled again
      expect(checks).toBe(3); // stopped watching once it was gone
      expect(engines.has(p)).toBe(false);

      // Someone else (quit, an update) confirmed the stop: the watch ends without checking.
      const q = {} as never;
      engines.add(q);
      checks = 0;
      await finishEngine(q, { status: async () => {} }, async () => false, async () => (++checks, true));
      engines.delete(q);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(checks).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('engine approvals on the timeline', () => {
  it('a stopped run allows nothing, even a call that needs no approval (W-122)', async () => {
    const store = fakeStore('approved');
    const writer = new TimelineWriter(store as never, 'claude-code', 'Claude Code');
    const r = { ...run(store), autonomy: 'autonomous' as const, signal: AbortSignal.abort() };
    expect(await decide(r, writer, { callId: 'toolu_r', name: 'computer.read_file', args: { path: `${tmpdir()}/a.txt` }, title: 'Read a.txt', paths: [`${tmpdir()}/a.txt`] }, () => true)).toMatchObject({ allow: false });
  });

  it('a denied step stays denied after the engine reports it as an error', async () => {
    const store = fakeStore('denied');
    const writer = new TimelineWriter(store as never, 'claude-code', 'Claude Code');
    expect(await decide(run(store), writer, call, () => true)).toMatchObject({ allow: false });
    await writer.toolEnd('toolu_1', 'The user denied this action. Do not retry it.', true);
    const step = [...store.rows.values()].find((r) => r.data?.name === 'computer.write_file')!;
    expect(step.status).toBe('denied');
    expect(step.data).toMatchObject({ risk: 'medium', approvalId: 'ap1', result: { output: 'Denied by the user.', isError: true } });
  });

  it('passes on what the user said when they denied with a reason', async () => {
    const store = { ...fakeStore('denied'), approvalNote: async (id: string) => (id === 'ap1' ? 'Write it to ~/Wren/out instead.' : undefined) };
    const writer = new TimelineWriter(store as never, 'claude-code', 'Claude Code');
    const r = await decide(run(store), writer, call, () => true);
    expect(r).toMatchObject({ allow: false, message: expect.stringContaining('The user denied this action and said:\n\nWrite it to ~/Wren/out instead.') });
    const step = [...store.rows.values()].find((x) => x.data?.name === 'computer.write_file')!;
    expect(step.status).toBe('denied');
    expect((step.data!.result as { output: string }).output).toContain('Write it to ~/Wren/out instead.');
  });

  it('withdraws (denies) the approval when the asker leaves while it waits (W-129)', async () => {
    const store = { ...fakeStore('approved'), approvalState: async () => 'pending' as const, withdrawn: [] as string[], async withdrawApproval(id: string) { this.withdrawn.push(id); } };
    const writer = new TimelineWriter(store as never, 'claude-code', 'Claude Code');
    const asker = new AbortController();
    setTimeout(() => asker.abort(), 100);
    expect(await decide(run(store), writer, call, () => true, asker.signal)).toMatchObject({ allow: false });
    expect(store.withdrawn).toEqual(['ap1']);
    expect([...store.rows.values()].find((r) => r.data?.name === 'computer.write_file')?.status).toBe('cancelled');
    await writer.toolEnd('toolu_1', 'Permission denied.', true); // the engine's report doesn't change that
    expect([...store.rows.values()].find((r) => r.data?.name === 'computer.write_file')?.status).toBe('cancelled');
  });

  it("a sub-agent's permission prompt doesn't cut the message being written", async () => {
    const store = fakeStore('approved');
    const writer = new TimelineWriter(store as never, 'claude-code', 'Claude Code');
    await writer.textDelta('The sub-agent has been laun');
    await decide(run(store), writer, { ...call, callId: 'toolu_sub' }, () => true); // unknown to the stream
    await writer.textDelta('ched in the background.');
    await writer.endMessage();
    const messages = [...store.rows.values()].filter((r) => r.data?.role === 'assistant');
    expect(messages.map((m) => m.data!.text)).toEqual(['The sub-agent has been launched in the background.']);
  });

  it("the agent's own call, prompted before the stream shows it, still ends the message there (W-132)", async () => {
    const store = fakeStore('approved');
    const writer = new TimelineWriter(store as never, 'claude-code', 'Claude Code');
    await writer.textDelta('Let me write it.');
    await decide(run(store), writer, call, () => true); // the prompt arrives first
    await writer.toolStart(call.callId, call.name, call.args, call.title); // then the stream reports the call
    await writer.textDelta('Done.');
    await writer.endMessage();
    const messages = [...store.rows.values()].filter((r) => r.data?.role === 'assistant');
    expect(messages.map((m) => m.data!.text)).toEqual(['Let me write it.', 'Done.']);
  });

  it("takes over a generic engine step for the same call (Grok's stream says only 'write')", async () => {
    const store = fakeStore('approved');
    const writer = new TimelineWriter(store as never, 'grok-build', 'Grok Build');
    await writer.toolStart('call-1', 'grok.tool', {}, 'write');
    await decide(run(store), writer, { ...call, callId: 'call-1' }, () => true);
    await writer.toolEnd('call-1', 'ok', false);
    const steps = [...store.rows.values()].filter((r) => r.data?.name);
    expect(steps.map((r) => r.status)).toEqual(['done']); // one step, finished; no copy left running
  });

  it("a request naming another call's id doesn't take over that step (W-121)", async () => {
    const store = fakeStore('denied');
    const writer = new TimelineWriter(store as never, 'claude-code', 'Claude Code');
    await writer.toolStart('toolu_read', 'computer.read_file', { path: 'a.txt' }, 'Read a.txt');
    await decide(run(store), writer, { ...call, callId: 'toolu_read' }, () => true);
    const steps = [...store.rows.values()].filter((r) => r.data?.name);
    expect(steps.map((r) => [r.data!.name, r.status])).toEqual([
      ['computer.read_file', 'running'], // untouched
      ['computer.write_file', 'denied'], // its own step
    ]);
  });

  it('an approved step keeps its risk and approval when it finishes', async () => {
    const store = fakeStore('approved');
    const writer = new TimelineWriter(store as never, 'claude-code', 'Claude Code');
    expect(await decide(run(store), writer, call, () => true)).toMatchObject({ allow: true });
    await writer.toolEnd('toolu_1', 'File created', false);
    const step = [...store.rows.values()].find((r) => r.data?.name === 'computer.write_file')!;
    expect(step.status).toBe('done');
    expect(step.data).toMatchObject({ risk: 'medium', approvalId: 'ap1', result: { output: 'File created', isError: false } });
  });
});

describe('a page through the bridge (show_page)', () => {
  const ask = (b: { url: string; token: string }, body: unknown) =>
    fetch(b.url, { method: 'POST', headers: { authorization: `Bearer ${b.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('takes a page of up to 512 KB of HTML, and Claude Code’s permission prompt for it', async () => {
    const pages: string[] = [];
    const prompts: string[] = [];
    const b = await startApprovalBridge(
      async (r) => (prompts.push(r.tool_name), { allow: true }),
      undefined,
      undefined,
      async (p) => (pages.push(String(p.title)), { text: 'Shown.' }),
    );
    try {
      const html = '<p>"' + 'x'.repeat(512 * 1024 - 10) + '"</p>';
      const shown = await ask(b, { page: { title: 'Big', html } });
      expect(shown.status).toBe(200);
      expect(await shown.json()).toEqual({ text: 'Shown.' });
      const prompt = await ask(b, { tool_name: 'mcp__wren__show_page', input: { title: 'Big', html } });
      expect((await prompt.json()).behavior).toBe('allow');
      expect(pages).toEqual(['Big']);
      expect(prompts).toEqual(['mcp__wren__show_page']);
    } finally {
      b.close();
    }
  });
});

describe('the playbook and goals through the bridge (0.1.56)', () => {
  const ask = (b: { url: string; token: string }, body: unknown) =>
    fetch(b.url, { method: 'POST', headers: { authorization: `Bearer ${b.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  it('hands a lesson and a goal update to their handlers, and says so when there are none', async () => {
    const lessons: string[] = [];
    const goals: Record<string, unknown>[] = [];
    const b = await startApprovalBridge(async () => ({ allow: false }), undefined, undefined, undefined, undefined, {
      onLesson: async ({ lesson }) => (lessons.push(lesson), { text: 'Added to your playbook.' }),
      onGoal: async ({ args }) => (goals.push(args), { text: 'Goal updated: 1 of 1 step done.' }),
    });
    const bare = await startApprovalBridge(async () => ({ allow: false }));
    try {
      expect(await (await ask(b, { lesson: 'Use pnpm, not npm' })).json()).toEqual({ text: 'Added to your playbook.' });
      expect(await (await ask(b, { goal: { steps: [{ text: 'Run 3 km', done: true }] } })).json()).toEqual({ text: 'Goal updated: 1 of 1 step done.' });
      expect(lessons).toEqual(['Use pnpm, not npm']);
      expect(goals).toEqual([{ steps: [{ text: 'Run 3 km', done: true }] }]);
      expect(await (await ask(bare, { lesson: 'x' })).json()).toEqual({ text: 'The playbook isn’t available here.', isError: true });
      expect(await (await ask(bare, { goal: { steps: [] } })).json()).toEqual({ text: 'This task isn’t for one of the user’s goals.', isError: true });
    } finally {
      b.close();
      bare.close();
    }
  });
});
