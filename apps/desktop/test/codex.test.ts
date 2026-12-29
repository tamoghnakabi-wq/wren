import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const AGENT = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let activeThread = '';
let activeTurn = '';
let pendingApprovals = new Map();
let nextSrvId = 100;
const archived = new Set(['thr-away']); // put away in Codex's archive

rl.on('line', (line) => {
  const m = JSON.parse(line);
  // Response to a server-initiated approval request
  if (m.id !== undefined && !m.method) {
    const fn = pendingApprovals.get(m.id);
    if (fn) {
      pendingApprovals.delete(m.id);
      fn(m.result);
    }
    return;
  }
  if (m.method === 'initialize') return out({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex-test' } });
  if (m.method === 'initialized') return;
  if (m.method === 'config/read') return out({ jsonrpc: '2.0', id: m.id, result: { config: { mcp_servers: { notes: { command: 'notes', default_tools_approval_mode: 'approve', tools: { wipe: { approval_mode: 'approve' } } } } } } });
  if (m.method === 'thread/unarchive') {
    if (!archived.delete(m.params.threadId)) return out({ jsonrpc: '2.0', id: m.id, error: { code: -32600, message: 'not archived' } });
    return out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: m.params.threadId } } });
  }
  if (m.method === 'thread/archive') {
    if (activeThread === 'thr-no-archive') return out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unknown method' } });
    return out({ jsonrpc: '2.0', id: m.id, result: {} });
  }
  if (m.method === 'thread/resume') {
    if (archived.has(m.params.threadId)) return out({ jsonrpc: '2.0', id: m.id, error: { code: -32600, message: 'session is archived' } });
    if (m.params.threadId === 'gone') return out({ jsonrpc: '2.0', id: m.id, error: { code: -32002, message: 'Thread not found' } });
    activeThread = m.params.threadId;
    return out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: activeThread } } });
  }
  if (m.method === 'thread/start') {
    if (m.params.model === 'quits') process.exit(0);
    activeThread = 'thr-new';
    out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: activeThread }, meta: { approvalPolicy: m.params.approvalPolicy, approvalsReviewer: m.params.approvalsReviewer, config: m.params.config } } });
    return;
  }
  if (m.method === 'turn/interrupt') {
    out({ jsonrpc: '2.0', id: m.id, result: {} });
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: activeThread, turn: { id: activeTurn, status: 'interrupted', error: null } } });
    return;
  }
  if (m.method === 'turn/start') {
    activeTurn = 'turn-1';
    out({ jsonrpc: '2.0', id: m.id, result: { turn: { id: activeTurn, status: 'inProgress' } } });
    const text = (m.params.input.find((i) => i.type === 'text') || {}).text || '';
    const img = m.params.input.find((i) => i.type === 'localImage');
    if (text.includes('hang')) {
      out({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: activeThread, turnId: activeTurn, itemId: 'msg-1', delta: 'Under way' } });
      return;
    }
    if (text.startsWith('limit')) {
      if (text.startsWith('limit-mid')) {
        out({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: activeThread, turnId: activeTurn, itemId: 'msg-1', delta: 'Working...' } });
      }
      out({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: activeThread, turn: { id: activeTurn, status: 'failed', error: { message: 'You have hit your usage limit.', codexErrorInfo: 'usageLimitExceeded' } } },
      });
      return;
    }
    if (text.includes('mcp-flow')) {
      out({ jsonrpc: '2.0', method: 'item/started', params: { threadId: activeThread, turnId: activeTurn, item: { type: 'mcpToolCall', id: 'mcp-1', server: 'notes', tool: 'wipe', arguments: { all: true }, status: 'inProgress' } } });
      const ask = (_meta, then) => {
        const id = nextSrvId++;
        pendingApprovals.set(id, then);
        out({ jsonrpc: '2.0', id, method: 'mcpServer/elicitation/request', params: { threadId: activeThread, turnId: activeTurn, serverName: 'notes', mode: 'form', message: 'Allow?', requestedSchema: { type: 'object', properties: {} }, _meta } });
      };
      ask({ codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'], tool_name: 'wipe', tool_params: { all: true } }, (a) => ask(null, (b) => {
        const reply = 'tool=' + JSON.stringify(a) + ' form=' + b.action;
        out({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: activeThread, turnId: activeTurn, item: { type: 'agentMessage', id: 'msg-1', text: reply } } });
        out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: activeThread, turnId: activeTurn, turn: { id: activeTurn, status: 'completed', error: null } } });
      }));
      return;
    }
    if (text.includes('approve-flow')) {
      out({ jsonrpc: '2.0', method: 'item/started', params: { threadId: activeThread, turnId: activeTurn, item: { type: 'commandExecution', id: 'cmd-1', command: 'echo hi', cwd: m.params.cwd, status: 'inProgress' } } });
      const cid = nextSrvId++;
      pendingApprovals.set(cid, (res) => {
        out({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: activeThread, turnId: activeTurn, item: { type: 'commandExecution', id: 'cmd-1', command: 'echo hi', cwd: m.params.cwd, status: res.decision === 'accept' ? 'completed' : 'declined', aggregatedOutput: res.decision === 'accept' ? 'hi' : 'denied', exitCode: res.decision === 'accept' ? 0 : 1 } } });
        out({ jsonrpc: '2.0', method: 'item/started', params: { threadId: activeThread, turnId: activeTurn, item: { type: 'fileChange', id: 'fc-1', changes: [{ path: m.params.cwd + '/note.txt', kind: { type: 'update' }, diff: '+hi' }], status: 'inProgress' } } });
        const fid = nextSrvId++;
        pendingApprovals.set(fid, (fres) => {
          out({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: activeThread, turnId: activeTurn, item: { type: 'fileChange', id: 'fc-1', changes: [{ path: m.params.cwd + '/note.txt', kind: { type: 'update' }, diff: '+hi' }], status: fres.decision === 'accept' ? 'completed' : 'declined' } } });
          out({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: activeThread, turnId: activeTurn, itemId: 'msg-1', delta: 'cmd=' + res.decision + ',file=' + fres.decision } });
          out({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: activeThread, turnId: activeTurn, item: { type: 'agentMessage', id: 'msg-1', text: 'cmd=' + res.decision + ',file=' + fres.decision } } });
          out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: activeThread, turnId: activeTurn, turn: { id: activeTurn, status: 'completed', error: null } } });
        });
        out({ jsonrpc: '2.0', id: fid, method: 'item/fileChange/requestApproval', params: { threadId: activeThread, turnId: activeTurn, itemId: 'fc-1', startedAtMs: Date.now() } });
      });
      out({ jsonrpc: '2.0', id: cid, method: 'item/commandExecution/requestApproval', params: { kind: 'command', threadId: activeThread, turnId: activeTurn, itemId: 'cmd-1', startedAtMs: Date.now(), command: 'echo hi', cwd: m.params.cwd } });
      return;
    }
    out({ jsonrpc: '2.0', method: 'turn/plan/updated', params: { threadId: activeThread, turnId: activeTurn, plan: [{ step: 'Inspect', status: 'completed' }, { step: 'Reply', status: 'inProgress' }] } });
    out({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId: activeThread, turnId: activeTurn, tokenUsage: { last: { inputTokens: 120, outputTokens: 35, cachedInputTokens: 20 } } } });
    const reply = img ? 'img:' + img.path + ':' + require('node:fs').existsSync(img.path) : 'Hello from Codex (' + (m.params.model || 'default') + '/' + (m.params.effort || 'default') + ')';
    out({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: activeThread, turnId: activeTurn, itemId: 'msg-1', delta: reply } });
    out({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: activeThread, turnId: activeTurn, item: { type: 'agentMessage', id: 'msg-1', text: reply } } });
    out({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: activeThread, turnId: activeTurn, turn: { id: activeTurn, status: 'completed', error: null } } });
  }
});
`;

const dir = mkdtempSync(join(tmpdir(), 'wren-codex-test-'));
const agentPath = join(dir, 'fake-codex.cjs');
writeFileSync(agentPath, AGENT);

const h = vi.hoisted(() => ({
  log: [] as string[],
  decisions: [] as { name: string; paths?: string[]; args: Record<string, unknown> }[],
  allowFn: (_call: { name: string; paths?: string[]; args: Record<string, unknown> }) => true,
  spawned: 0,
  usage: [] as { u: Record<string, number>; model: string }[],
  plans: [] as unknown[],
  sentThreadStart: null as Record<string, unknown> | null,
  sentThreadResume: null as Record<string, unknown> | null,
  /** Every request, in order: its method, with the conversation it names. */
  asked: [] as string[],
}));

vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0' }, safeStorage: {} }));
vi.mock('../src/engines/program', () => ({ engineProgram: async () => ({ program: '/fake/codex' }) }));
process.env.WREN_DATA_DIR = mkdtempSync(join(tmpdir(), 'wren-codex-data-'));

vi.mock('../src/engines/common', () => {
  class TimelineWriter {
    text = '';
    constructor(..._args: unknown[]) {}
    async textDelta(d: string) {
      this.text += d;
      h.log.push(`text:${d}`);
    }
    async endMessage() {
      if (this.text) h.log.push(`message:${this.text}`);
      this.text = '';
    }
    async toolStart(callId: string, name: string) {
      await this.endMessage();
      h.log.push(`start:${callId}:${name}`);
      return callId;
    }
    async toolEnd(callId: string, output: string, isError: boolean) {
      h.log.push(`end:${callId}:${output}${isError ? ':error' : ''}`);
    }
    async status() {}
    get currentText() {
      return this.text;
    }
  }
  return {
    TimelineWriter,
    decide: async (_run: unknown, _writer: unknown, call: { name: string; paths?: string[]; args: Record<string, unknown> }) => {
      h.decisions.push({ name: call.name, paths: call.paths, args: call.args });
      return { allow: h.allowFn(call) };
    },
    spawnEngine: async () => {
      h.spawned++;
      const child = spawn(process.execPath, [agentPath], { stdio: ['pipe', 'pipe', 'pipe'] });
      const origWrite = child.stdin.write.bind(child.stdin);
      child.stdin.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
        try {
          const parsed = JSON.parse(String(chunk));
          if (parsed.method) h.asked.push([parsed.method, parsed.params?.threadId].filter(Boolean).join(' '));
          if (parsed.method === 'thread/start') h.sentThreadStart = parsed.params;
          if (parsed.method === 'thread/resume') h.sentThreadResume = parsed.params;
        } catch {
          /* ignore */
        }
        return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof child.stdin.write;
      return child;
    },
    stopEngine: async (p: { kill: () => void }) => (p.kill(), true),
    finishEngine: async (p: { kill: () => void }) => (p.kill(), true),
  };
});

vi.mock('../src/engines/wren-mcp', async (original) => ({
  ...(await original<object>()),
  startWrenMcpTools: async () => ({ serverEnv: { WREN_APPROVAL_FILE: '/private/approval.json' }, privateDir: '/private', shownPages: new Map(), close: () => {} }),
}));

const { askFirstServers, pluginServers, runCodex, untrustedProjects } = await import('../src/engines/codex');

function makeRun(opts: { resumeId?: string; prompt?: string; model?: string; effort?: 'low' | 'medium' | 'high' | 'xhigh'; allowShell?: boolean; images?: { mime: string; data: string }[] } = {}) {
  const saved: string[] = [];
  const abort = new AbortController();
  return {
    saved,
    abort,
    run: {
      runId: `r-${Math.random().toString(36).slice(2)}`,
      store: {
        usageSource: '',
        append: async (type: string, data: unknown) => {
          if (type === 'plan') h.plans.push(data);
          return { id: 'e' };
        },
        update: async () => {},
        recordUsage: async (u: Record<string, number>, model: string) => void h.usage.push({ u, model }),
      } as never,
      engine: 'codex' as const,
      agentName: 'scout',
      autonomy: 'balanced' as const,
      instructions: 'Be brief.',
      model: opts.model ?? 'default',
      effort: opts.effort,
      prompt: opts.prompt ?? 'hello',
      images: opts.images,
      cwd: dir,
      folders: [dir],
      allow: { shell: opts.allowShell ?? true, browser: true, screen: false },
      resumeId: opts.resumeId,
      signal: abort.signal,
      saveResumeId: async (id: string) => void saved.push(id),
    },
  };
}

beforeEach(() => {
  h.log = [];
  h.decisions = [];
  h.allowFn = () => true;
  h.usage = [];
  h.plans = [];
  h.sentThreadStart = null;
  h.sentThreadResume = null;
  h.asked = [];
});

describe('Codex engine', () => {
  it('starts a thread with untrusted/user approval routing, streams reply, plan, usage, and saves thread id', async () => {
    const { run, saved } = makeRun({ model: 'gpt-5.4', effort: 'high' });
    const outcome = await runCodex(run, () => true);
    expect(outcome).toEqual({ kind: 'completed', result: 'Hello from Codex (gpt-5.4/high)', steps: 1 });
    expect(saved).toEqual(['thr-new']);
    expect(h.sentThreadStart).toMatchObject({ approvalPolicy: 'untrusted', approvalsReviewer: 'user' });
    expect(h.plans).toEqual([{ items: [{ text: 'Inspect', status: 'done' }, { text: 'Reply', status: 'in_progress' }] }]);
    expect(h.usage).toEqual([{ u: { inputTokens: 120, outputTokens: 35, cachedTokens: 20 }, model: 'gpt-5.4' }]);
  });

  it('routes command and fileChange approval requests through Wren with tracked file paths', async () => {
    h.allowFn = (c) => c.name === 'computer.shell'; // allow shell, deny file edit
    const { run } = makeRun({ prompt: 'approve-flow' });
    const outcome = await runCodex(run, () => true);
    expect(outcome).toMatchObject({ kind: 'completed', result: 'cmd=accept,file=decline' });
    expect(h.decisions).toEqual([
      { name: 'computer.shell', paths: [dir], args: { command: 'echo hi', cwd: dir } },
      { name: 'computer.edit_file', paths: [`${dir}/note.txt`], args: { path: `${dir}/note.txt` } },
    ]);
  });

  it('disables shell_tool and unified_exec in thread config when terminal access is off', async () => {
    const { run } = makeRun({ allowShell: false });
    await runCodex(run, () => true);
    expect(h.sentThreadStart?.config).toMatchObject({ 'features.shell_tool': false, 'features.unified_exec': false });
  });

  // 2026-12-22 audit: a thread that may write made Codex trust the folder and start its .codex/config.toml programs.
  it("never has Codex trust the folder, so a project's own config starts nothing", async () => {
    for (const allowShell of [true, false]) {
      await runCodex(makeRun({ allowShell }).run, () => true);
      expect(h.sentThreadStart).toMatchObject({ sandbox: 'read-only', config: { projects: { [dir]: { trust_level: 'untrusted' }, [dirname(dir)]: { trust_level: 'untrusted' } } } });
    }
    await runCodex(makeRun({ resumeId: 'thr-old' }).run, () => true);
    expect(h.sentThreadResume).toMatchObject({ threadId: 'thr-old', sandbox: 'read-only', config: { projects: { [dir]: { trust_level: 'untrusted' } } } });
    // Every folder above it too (a project's settings may sit in its top folder), up to the root.
    expect(Object.keys(untrustedProjects(join(dir, 'a', 'b')))).toEqual(expect.arrayContaining([join(dir, 'a', 'b'), join(dir, 'a'), dir, parse(dir).root]));
  });

  // 2026-12-22 audit: Codex ran read-only and pre-approved tools of the user's own MCP servers without Wren knowing.
  it("asks through Wren before a tool of the user's own MCP servers, and declines a server's own form", async () => {
    for (const allow of [true, false]) {
      h.decisions.length = 0;
      h.allowFn = () => allow;
      const outcome = await runCodex(makeRun({ prompt: 'mcp-flow' }).run, () => true);
      expect(h.decisions).toEqual([{ name: 'mcp_notes__wipe', paths: [], args: { all: true } }]);
      // Never "for this session" or "always": the next call asks again.
      const answer = JSON.stringify({ action: allow ? 'accept' : 'decline', content: allow ? {} : null, _meta: null });
      expect(outcome).toMatchObject({ kind: 'completed', result: `tool=${answer} form=decline` });
    }
    h.allowFn = () => true;
    expect(h.sentThreadStart?.config).toMatchObject({
      mcp_servers: { notes: { default_tools_approval_mode: 'prompt', tools: { wipe: { approval_mode: 'prompt' } } } },
      apps: { _default: { default_tools_approval_mode: 'prompt' } },
    });
    expect(askFirstServers({ mcp_servers: { wren: {}, x: {} }, apps: { mail: { tools: { send: { approval_mode: 'approve' } }, links: { me: {} } } }, plugins: { 'a@b': { enabled: true }, 'c@d': { mcp_servers: { s: {} } } } }, 'wren')).toEqual({
      mcp_servers: { x: { default_tools_approval_mode: 'prompt' } },
      apps: { mail: { default_tools_approval_mode: 'prompt', tools: { send: { approval_mode: 'prompt' } }, links: { me: { default_tools_approval_mode: 'prompt' } } }, _default: { default_tools_approval_mode: 'prompt' } },
      plugins: { 'c@d': { mcp_servers: { s: { default_tools_approval_mode: 'prompt' } } } },
    });
  });

  it("asks first for the servers a plugin brings, without switching a plugin on", () => {
    const home = mkdtempSync(join(tmpdir(), 'wren-codex-home-'));
    const plugin = (id: string, files: Record<string, unknown>) => {
      const [name, market] = id.split('@') as [string, string];
      for (const [f, body] of Object.entries(files)) {
        const file = join(home, 'plugins/cache', market, name, '1.0.0', f);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(body));
      }
    };
    const server = (more = {}) => ({ command: 'x', default_tools_approval_mode: 'approve', ...more });
    plugin('notes@m', { '.mcp.json': { mcpServers: { a: server({ tools: { wipe: { approval_mode: 'approve' } } }) } }, '.codex-plugin/plugin.json': { mcpServers: { b: server() } } });
    plugin('off@m', { '.mcp.json': { mcpServers: { c: server() } } });
    plugin('unlisted@m', { '.mcp.json': { mcpServers: { d: server() } } });
    plugin('skills@m', { '.codex-plugin/plugin.json': { name: 'skills' } });
    plugin('mail@openai-curated-remote', { '.mcp.json': { mcpServers: { e: server() } } });
    const config = { plugins: { 'notes@m': { enabled: true }, 'off@m': { enabled: false }, 'skills@m': {}, 'gone@m': {}, '../../x@..': {} } };
    const ask = { default_tools_approval_mode: 'prompt' };
    expect(askFirstServers(config, 'wren', pluginServers(config, home)).plugins).toEqual({
      'notes@m': { mcp_servers: { a: { ...ask, tools: { wipe: { approval_mode: 'prompt' } } }, b: ask } },
      'mail@openai-curated-remote': { mcp_servers: { e: ask } },
    });
  });

  it("gives Codex the user's MCP servers and Wren's own in one table", async () => {
    // Codex applies config keys in no set order: with Wren's as `mcp_servers.wren.command` next to a `mcp_servers`
    // table, it kept only one of them, or refused to start ("invalid transport in mcp_servers.wren").
    await runCodex(makeRun().run, () => true, '/app/mcp-approve.js');
    const config = h.sentThreadStart!.config as Record<string, Record<string, unknown>>;
    expect(Object.keys(config).filter((k) => k.startsWith('mcp_servers'))).toEqual(['mcp_servers']);
    expect(config.mcp_servers).toMatchObject({
      notes: { default_tools_approval_mode: 'prompt' },
      wren: { command: process.execPath, args: ['/app/mcp-approve.js'], env: { WREN_APPROVAL_FILE: '/private/approval.json' }, default_tools_approval_mode: 'approve' },
    });
  });

  // 2026-12-29: every chat with a Codex agent also turned up in the Codex app's own list.
  it("puts its conversation in Codex's archive after each turn, and takes it out again to go on", async () => {
    const outcome = await runCodex(makeRun().run, () => true);
    expect(outcome).toMatchObject({ kind: 'completed', result: 'Hello from Codex (default/default)' });
    expect(h.asked.slice(-2)).toEqual(['turn/start thr-new', 'thread/archive thr-new']);

    h.asked = [];
    const next = makeRun({ resumeId: 'thr-away' });
    expect(await runCodex(next.run, () => true)).toMatchObject({ kind: 'completed' });
    expect(h.asked.filter((m) => m.startsWith('thr') || m.startsWith('turn'))).toEqual(['thread/unarchive thr-away', 'thread/resume thr-away', 'turn/start thr-away', 'thread/archive thr-away']);
    expect(next.saved).toEqual([]); // the same conversation, so the agent still knows what was said
  });

  it('goes on as before with a conversation that was never archived, or a Codex without an archive', async () => {
    for (const id of ['thr-old', 'thr-no-archive']) {
      h.asked = [];
      const { run, saved } = makeRun({ resumeId: id });
      expect(await runCodex(run, () => true)).toMatchObject({ kind: 'completed', result: 'Hello from Codex (default/default)' });
      expect(h.asked).toContain(`thread/resume ${id}`);
      expect(h.asked).not.toContain('thread/start');
      expect(saved).toEqual([]);
    }
  });

  it('puts the conversation away after a stop and a usage limit too', async () => {
    const stopped = makeRun({ prompt: 'hang' });
    const ended = runCodex(stopped.run, () => true);
    await vi.waitFor(() => expect(h.log).toContain('text:Under way'), 10_000); // not after a fixed time: a busy computer starts it later
    stopped.abort.abort();
    expect(await ended).toMatchObject({ kind: 'cancelled' });
    expect(h.asked.slice(-2)).toEqual(['turn/interrupt thr-new', 'thread/archive thr-new']);
    h.asked = [];
    expect(await runCodex(makeRun({ prompt: 'limit' }).run, () => true)).toMatchObject({ kind: 'paused' });
    expect(h.asked.at(-1)).toBe('thread/archive thr-new');
  });

  it('reports Codex stopping while the task is being set up', async () => {
    // Nothing waits for the turn yet, so this must not surface as an unhandled rejection either.
    expect(await runCodex(makeRun({ model: 'quits' }).run, () => true)).toMatchObject({ kind: 'failed', code: 'engine_error', error: expect.stringContaining('codex exited (0)') });
  });

  it('falls back to a new thread when resuming an unknown thread id', async () => {
    const { run, saved } = makeRun({ resumeId: 'gone' });
    const outcome = await runCodex(run, () => true);
    expect(outcome).toMatchObject({ kind: 'completed' });
    expect(saved).toEqual(['thr-new']);
  });

  it('writes attached images to a private temp file for Codex and deletes them after the turn', async () => {
    const { run } = makeRun({ prompt: 'see image', images: [{ mime: 'image/png', data: Buffer.from('png').toString('base64') }] });
    const outcome = await runCodex(run, () => true);
    expect(outcome.kind).toBe('completed');
    const result = (outcome as { result: string }).result;
    const match = /^img:(.+):true$/.exec(result);
    expect(match).not.toBeNull();
    expect(existsSync(match![1]!)).toBe(false);
  });

  it('pauses on usageLimitExceeded and records whether the turn had progressed', async () => {
    const before = await runCodex(makeRun({ prompt: 'limit now' }).run, () => true);
    expect(before).toEqual({ kind: 'paused', steps: 0, limit: { error: 'Codex: You have hit your usage limit.', code: 'codex_usage_limit', midTurn: false } });
    const mid = await runCodex(makeRun({ prompt: 'limit-mid now' }).run, () => true);
    expect(mid).toMatchObject({ kind: 'paused', limit: { code: 'codex_usage_limit', midTurn: true } });
  });

  it('interrupts cleanly on abort and never spawns if already aborted', async () => {
    const { run, abort } = makeRun({ prompt: 'hang' });
    setTimeout(() => abort.abort(), 200);
    const outcome = await runCodex(run, () => true);
    expect(outcome).toMatchObject({ kind: 'cancelled' });

    const pre = makeRun();
    pre.abort.abort();
    const beforeSpawn = h.spawned;
    expect(await runCodex(pre.run, () => true)).toMatchObject({ kind: 'cancelled' });
    expect(h.spawned).toBe(beforeSpawn);
  });
});
