import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// A resumed Grok session replays the conversation (ACP session/load) before answering; that history must not be
// written into the timeline again. The engine runs here against a fake `grok agent stdio`.

const AGENT = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const update = (sessionId, u) => out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });
const text = (sessionId, t) => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, authMethods: [{ id: 'cached_token' }] } });
  if (m.method === 'authenticate') return out({ jsonrpc: '2.0', id: m.id, result: {} });
  if (m.method === 'session/new') return out({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's-new' } });
  if (m.method === 'session/load') {
    const s = m.params.sessionId;
    if (s === 'gone') return out({ jsonrpc: '2.0', id: m.id, error: { code: -32002, message: 'Session not found' } });
    if (s === 'crash') process.exit(3); // the CLI dies mid-request
    if (s === 'hang') return; // never answers
    // the whole earlier conversation, as ACP requires, then the answer
    update(s, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hi' } });
    text(s, 'Old reply.');
    update(s, { sessionUpdate: 'tool_call', toolCallId: 'old-1', title: 'Execute old', kind: 'execute', status: 'completed', rawInput: { command: 'echo old' }, content: [{ type: 'content', content: { type: 'text', text: 'old' } }] });
    text(s, 'Old answer.');
    return out({ jsonrpc: '2.0', id: m.id, result: {} });
  }
  if (m.method === 'session/prompt') {
    const s = m.params.sessionId;
    if (m.params.prompt[0].text.includes('hang')) return; // never answers, ignores session/cancel too
    if (m.params.prompt[0].text.startsWith('limit')) {
      // The plan's limit, as Grok reports it (no reset time), after some work or before any.
      if (m.params.prompt[0].text.startsWith('limit-mid')) update(s, { sessionUpdate: 'tool_call', toolCallId: 'lim-1', title: 'Read notes', kind: 'read', status: 'completed', rawInput: { path: 'notes.md' }, content: [{ type: 'content', content: { type: 'text', text: 'notes' } }] });
      return out({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'You hit your weekly limit. Upgrade or wait for it to reset.' } });
    }
    const parts = m.params.prompt.map((b) => (b.type === 'text' ? b.text : b.type + ':' + b.mimeType + ':' + b.data));
    if (parts.length > 1 || m.params.prompt[0].text.includes('[The user attached')) {
      if (m.params.prompt[0].text.includes('picky') && parts.length > 1) return out({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Invalid params: image content is not supported' } });
      if (m.params.prompt[0].text.includes('late') && parts.length > 1) {
        // Work first, then an error that looks like an image refusal: asking again could repeat the work.
        update(s, { sessionUpdate: 'tool_call', toolCallId: 'late-1', title: 'Write file', kind: 'edit', status: 'completed', rawInput: { path: 'a.txt' } });
        return out({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Invalid params: image too large' } });
      }
      text(s, parts.join(' | '));
      return out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    }
    text(s, 'New reply.');
    update(s, { sessionUpdate: 'tool_call', toolCallId: 'new-1', title: 'Execute new', kind: 'execute', status: 'pending', rawInput: { command: 'echo new' } });
    update(s, { sessionUpdate: 'tool_call_update', toolCallId: 'new-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'new' } }] });
    update(s, { sessionUpdate: 'tool_call', toolCallId: 'new-2', title: 'Read notes', kind: 'read', status: 'completed', rawInput: { path: 'notes.md' }, content: [{ type: 'content', content: { type: 'text', text: 'notes' } }] });
    text(s, 'Done.');
    return out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
  }
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} });
});
`;
const dir = mkdtempSync(join(tmpdir(), 'wren-grok-test-'));
const agentPath = join(dir, 'fake-grok.cjs');
writeFileSync(agentPath, AGENT);

const h = vi.hoisted(() => ({ log: [] as string[], spawned: 0, bridgesOpen: 0, spawnFails: false, args: [] as string[], effortFlag: '--reasoning-effort' as string | null }));
vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0' }, safeStorage: {} }));
// The CLI here is a stand-in script, not an installed program: which program Wren may start is tested on its own.
vi.mock('../src/engines/program', () => ({ engineProgram: async () => ({ program: '/fake/grok' }) }));
process.env.WREN_DATA_DIR = mkdtempSync(join(tmpdir(), 'wren-grok-data-'));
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
    async toolStart(callId: string) {
      await this.endMessage();
      h.log.push(`start:${callId}`);
      return callId;
    }
    async toolEnd(callId: string, output: string, isError: boolean) {
      h.log.push(`end:${callId}:${output}${isError ? ':error' : ''}`);
    }
    get currentText() {
      return this.text;
    }
  }
  return {
    TimelineWriter,
    decide: async () => ({ allow: true }),
    startApprovalBridge: async () => (h.bridgesOpen++, { url: 'http://127.0.0.1:9', token: 't', close: () => void h.bridgesOpen-- }),
    effortFlag: () => h.effortFlag,
    cliHasFlag: (_e: string, _cli: string, flag: string) => flag !== '--no-leader' || h.effortFlag !== null,
    spawnEngine: async (_engine: string, _cli: string, args: string[]) => {
      if (h.spawnFails) throw new Error('spawn failed');
      h.spawned++;
      h.args = args;
      return spawn(process.execPath, [agentPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    },
    stopEngine: async (p: { kill: () => void }) => p.kill(),
    finishEngine: async (p: { kill: () => void }) => (p.kill(), true),
  };
});
const { connectedCall, grokHookTool, runGrokBuild, toolOutput } = await import('../src/engines/grok-build');

const run = (resumeId?: string, prompt = 'how are you', images?: { mime: string; data: string }[]) => {
  const saved: string[] = [];
  const abort = new AbortController();
  return {
    saved,
    abort,
    run: {
      runId: `r-${Math.random().toString(36).slice(2)}`,
      store: { usageSource: '', append: async () => ({ id: 'e' }), update: async () => {} } as never,
      engine: 'grok-build' as const,
      agentName: 'chitti',
      autonomy: 'balanced' as const,
      instructions: '',
      model: 'default',
      prompt,
      images,
      cwd: dir,
      folders: [dir],
      allow: { shell: true, browser: true, screen: true },
      resumeId,
      signal: abort.signal,
      saveResumeId: async (id: string) => void saved.push(id),
    },
  };
};

beforeEach(() => {
  h.log = [];
});

describe('Grok Build follow-ups', () => {
  it('writes only the new turn when a session is resumed, not the history it replays', async () => {
    const { run: r } = run('s-old');
    const outcome = await runGrokBuild(r, () => true, '/dev/null');
    expect(outcome).toMatchObject({ kind: 'completed', result: 'Done.' });
    expect(h.log.join('\n')).not.toMatch(/Old|old-1/);
    expect(h.log).toEqual(['text:New reply.', 'message:New reply.', 'start:new-1', 'end:new-1:new', 'start:new-2', 'end:new-2:notes', 'text:Done.', 'message:Done.']);
  });

  it('closes a tool call that arrives already finished', async () => {
    const { run: r } = run();
    await runGrokBuild(r, () => true, '/dev/null');
    expect(h.log).toContain('end:new-2:notes');
  });

  it('ends the run when grok exits in the middle of a request (W-116)', async () => {
    const { run: r } = run('crash');
    const outcome = await runGrokBuild(r, () => true, '/dev/null');
    expect(outcome).toMatchObject({ kind: 'failed', code: 'engine_error' });
    expect(h.log).toEqual([]);
  });

  it('ends the run when the user stops it while grok gives no answer (W-116)', async () => {
    for (const [resumeId, prompt] of [['hang', 'how are you'], [undefined, 'hang please']] as const) {
      const { run: r, abort } = run(resumeId, prompt);
      const started = Date.now();
      setTimeout(() => abort.abort(), 300);
      const outcome = await runGrokBuild(r, () => true, '/dev/null');
      expect(outcome, String(resumeId)).toMatchObject({ kind: 'cancelled' });
      expect(Date.now() - started).toBeLessThan(8000);
    }
  }, 20_000);

  it('sends attached images as ACP image blocks', async () => {
    const { run: r } = run(undefined, 'What is this?', [{ mime: 'image/png', data: 'iVBORw0' }]);
    expect(await runGrokBuild(r, () => true, '/dev/null')).toMatchObject({ kind: 'completed', result: 'What is this? | image:image/png:iVBORw0' });
  });

  it('asks again without them, saying so, when Grok refuses images', async () => {
    const { run: r } = run(undefined, 'picky: what is this?', [{ mime: 'image/png', data: 'iVBORw0' }]);
    const outcome = await runGrokBuild(r, () => true, '/dev/null');
    expect(outcome).toMatchObject({ kind: 'completed' });
    expect((outcome as { result: string }).result).toMatch(/^picky: what is this\?\n\n\[The user attached an image, but this version of Grok Build couldn’t receive it\.\]$/);
  });

  it('pauses at the plan’s usage limit instead of failing, and says whether the turn was cut short', async () => {
    const before = await runGrokBuild(run(undefined, 'limit now').run, () => true, '/dev/null');
    expect(before).toEqual({ kind: 'paused', steps: 0, limit: { error: 'Grok Build: You hit your weekly limit. Upgrade or wait for it to reset.', code: 'grok_usage_limit', midTurn: false } });
    const mid = await runGrokBuild(run(undefined, 'limit-mid please').run, () => true, '/dev/null');
    expect(mid).toMatchObject({ kind: 'paused', limit: { code: 'grok_usage_limit', midTurn: true } });
    expect((mid as { limit: { resetAt?: number } }).limit.resetAt).toBeUndefined(); // Grok doesn't say when
  });

  it('does not ask again once the prompt has done something (W-123)', async () => {
    const { run: r } = run(undefined, 'late: what is this?', [{ mime: 'image/png', data: 'iVBORw0' }]);
    const outcome = await runGrokBuild(r, () => true, '/dev/null');
    expect(outcome).toMatchObject({ kind: 'failed', code: 'engine_error' });
    expect(h.log.filter((l) => l.startsWith('start:'))).toEqual(['start:late-1']); // the prompt ran once
  });

  it('leaves nothing behind when Grok fails to start: bridge closed, plugin folder removed (W-137)', async () => {
    const { existsSync } = await import('node:fs');
    const { run: r } = run();
    h.bridgesOpen = 0;
    h.spawnFails = true;
    try {
      await expect(runGrokBuild(r, () => true, '/dev/null')).rejects.toThrow('spawn failed');
    } finally {
      h.spawnFails = false;
    }
    expect(h.bridgesOpen).toBe(0);
    expect(existsSync(join(process.env.WREN_DATA_DIR!, 'engines', `grok-${r.runId}`))).toBe(false);
  });

  it('never starts Grok for a run stopped before it began (W-122)', async () => {
    const { run: r, abort } = run();
    abort.abort();
    h.spawned = 0;
    expect(await runGrokBuild(r, () => true, '/dev/null')).toMatchObject({ kind: 'cancelled' });
    expect(h.spawned).toBe(0);
  });

  it('starts a new session when the old one is gone, and remembers it', async () => {
    const { run: r, saved } = run('gone');
    const outcome = await runGrokBuild(r, () => true, '/dev/null');
    expect(outcome).toMatchObject({ kind: 'completed' });
    expect(saved).toEqual(['s-new']);
    expect(h.log[0]).toBe('text:New reply.');
  });
});

describe('Grok Build model and effort', () => {
  it("passes the agent's model and effort to grok agent", async () => {
    const { run: r } = run();
    await runGrokBuild({ ...r, model: 'grok-4.7', effort: 'low' }, () => true, '/dev/null');
    expect(h.args.slice(0, 6)).toEqual(['--no-auto-update', 'agent', '-m', 'grok-4.7', '--reasoning-effort', 'low']);
    expect(h.args.at(-1)).toBe('stdio');
    expect(h.args).toContain('--no-leader'); // never the agent shared by the user's own Grok windows
  });

  it('passes Extra high, and leaves a level Grok does not take to its own default', async () => {
    await runGrokBuild({ ...run().run, effort: 'xhigh' }, () => true, '/dev/null');
    expect(h.args.slice(2, 4)).toEqual(['--reasoning-effort', 'xhigh']);
    await runGrokBuild({ ...run().run, effort: 'ultra' }, () => true, '/dev/null');
    expect(h.args).not.toContain('--reasoning-effort');
    expect(h.args).not.toContain('ultra');
  });

  it("leaves both to Grok when they aren't set, or when this version has no effort flag", async () => {
    const { run: r } = run();
    await runGrokBuild(r, () => true, '/dev/null');
    expect(h.args).not.toContain('-m');
    expect(h.args).not.toContain('--reasoning-effort');
    h.effortFlag = null;
    try {
      await runGrokBuild({ ...run().run, effort: 'high' }, () => true, '/dev/null');
      expect(h.args).not.toContain('high');
    } finally {
      h.effortFlag = '--reasoning-effort';
    }
  });
});

// A-D3 (0.1.50): the hook decides by Grok's exact tool names. Matching fragments made an MCP tool a shell call
// with no command (rated low) and let any name containing "read", "list" or "ls" run without a decision.
describe('Grok Build hook tool names', () => {
  it('maps built-in tools exactly and sends everything else to a decision Wren rates high', async () => {
    const { assessCall } = await import('@wren/core');
    const rate = (name: string, input: Record<string, unknown>) => {
      const m = grokHookTool(name, input);
      return { name: m.name, internal: !!m.internal, risk: assessCall(m.name, m.args, 'desktop').risk };
    };
    expect(rate('run_terminal_cmd', { command: 'ls' })).toEqual({ name: 'computer.shell', internal: false, risk: 'low' });
    expect(rate('search_replace', { file_path: '/p/a.ts' }).name).toBe('computer.write_file');
    expect(rate('read_file', { target_file: '/p/a.ts' }).name).toBe('computer.read_file');
    expect(grokHookTool('read_file', { target_file: '/p/a.ts' }).paths).toEqual(['/p/a.ts']);
    expect(rate('list_dir', {})).toEqual({ name: 'computer.list_files', internal: false, risk: 'low' });
    expect(rate('todo_write', { todos: [] }).internal).toBe(true);
    // Looking for a connected tool needs no approval; calling one through Grok's `use_tool` does if its own name is missing.
    expect(rate('search_tool', { query: 'wren ask_agent' }).internal).toBe(true);
    expect(rate('use_tool', { tool_name: 'db__drop', tool_input: {} })).toEqual({ name: 'grok.use_tool', internal: false, risk: 'high' });
    // MCP tools (server__tool), a shell call without a command, file tools without a path, and unknown tools.
    for (const [name, input] of [['postgres__execute_sql', { sql: 'drop table x' }], ['mcp__db__execute_sql', {}]] as const) expect(rate(name, input).risk, name).toBe('high');
    for (const [name, input] of [['run_terminal_cmd', {}], ['run_terminal_cmd', { command: ['rm', 1] }], ['write', {}], ['read_file', {}], ['list_tools', {}], ['scheduler_create', { cron: '* * * * *' }], ['image_gen', {}]] as const) {
      const r = rate(name, input as Record<string, unknown>);
      expect(r, name).toEqual({ name: `grok.${name}`, internal: false, risk: 'high' });
    }
  });
});

describe('connected tools, which Grok calls through its own use_tool', () => {
  it('are shown as the tool behind it', () => {
    expect(connectedCall({ title: 'use_tool', rawInput: { tool_name: 'wren__ask_agent', tool_input: { agent: 'Rhea' } } })).toEqual({ name: 'wren__ask_agent', input: { agent: 'Rhea' } });
    expect(connectedCall({ title: 'use_tool', rawInput: { tool_name: 'db__query', tool_input: 'select 1' } })).toEqual({ name: 'db__query', input: {} });
    expect(connectedCall({ title: 'read_file', rawInput: { target_file: '/p/a' } })).toBeNull();
    expect(connectedCall({ title: 'use_tool', rawInput: { tool_name: 'rm -rf wren__x' } })).toBeNull();
  });
  it('and answer with their own text, not the wrapping', () => {
    const wrapped = { type: 'MCP', tool_name: 'ask_agent', server_name: 'wren', output: { OkayOutput: 'Rhea answered:\n\n51' } };
    expect(toolOutput({ rawOutput: wrapped })).toBe('Rhea answered:\n\n51');
    expect(toolOutput({ content: [{ type: 'content', content: { text: JSON.stringify(wrapped) } }] })).toBe('Rhea answered:\n\n51');
    expect(toolOutput({ rawOutput: { type: 'File', output: { a: 'x' } } })).toBe('{"type":"File","output":{"a":"x"}}');
    expect(toolOutput({ content: [{ type: 'text', text: '{"type":"MCP"} in a file' }] })).toBe('{"type":"MCP"} in a file');
  });
});
