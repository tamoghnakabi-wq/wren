import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const AGENT = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let activeThread = '';
let activeTurn = '';
let pendingApprovals = new Map();
let nextSrvId = 100;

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
  if (m.method === 'thread/resume') {
    if (m.params.threadId === 'gone') return out({ jsonrpc: '2.0', id: m.id, error: { code: -32002, message: 'Thread not found' } });
    activeThread = m.params.threadId;
    return out({ jsonrpc: '2.0', id: m.id, result: { thread: { id: activeThread } } });
  }
  if (m.method === 'thread/start') {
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
    if (text.includes('hang')) return;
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
          if (parsed.method === 'thread/start') h.sentThreadStart = parsed.params;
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

const { runCodex } = await import('../src/engines/codex');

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
