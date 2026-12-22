import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const AGENT = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const update = (sessionId, u) => out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });
const text = (sessionId, t) => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });
let selectedModel = 'default';
let pendingPerm = new Map();
let nextSrvId = 200;

rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id !== undefined && !m.method) {
    const fn = pendingPerm.get(m.id);
    if (fn) {
      pendingPerm.delete(m.id);
      fn(m.result);
    }
    return;
  }
  if (m.method === 'initialize') return out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
  if (m.method === 'session/new') return out({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'oc-new' } });
  if (m.method === 'session/set_config_option') {
    selectedModel = m.params.value;
    return out({ jsonrpc: '2.0', id: m.id, result: {} });
  }
  if (m.method === 'session/load') {
    const s = m.params.sessionId;
    if (s === 'gone') return out({ jsonrpc: '2.0', id: m.id, error: { code: -32002, message: 'Session not found' } });
    text(s, 'Replayed history.');
    return out({ jsonrpc: '2.0', id: m.id, result: {} });
  }
  if (m.method === 'session/cancel') return;
  if (m.method === 'session/prompt') {
    const s = m.params.sessionId;
    const ptext = m.params.prompt[0].text;
    if (ptext.includes('hang')) return;
    if (ptext.includes('limit-now')) {
      return out({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'Rate limit exceeded' } });
    }
    if (ptext.includes('perm-flow')) {
      const pid = nextSrvId++;
      pendingPerm.set(pid, (res) => {
        text(s, 'perm=' + (res.outcome && res.outcome.optionId ? res.outcome.optionId : 'cancelled'));
        out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      });
      out({
        jsonrpc: '2.0',
        id: pid,
        method: 'session/request_permission',
        params: {
          sessionId: s,
          toolCall: { toolCallId: 'tc-1', title: 'Run ls', kind: 'execute', rawInput: { command: 'ls' } },
          options: [
            { optionId: 'always', kind: 'allow_always' },
            { optionId: 'once', kind: 'allow_once' },
            { optionId: 'deny', kind: 'reject_once' },
          ],
        },
      });
      return;
    }
    const imgs = m.params.prompt.filter((b) => b.type === 'image');
    if (ptext.includes('picky') && imgs.length) {
      return out({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Image unsupported' } });
    }
    text(s, 'model=' + selectedModel + (imgs.length ? ':img' : '') + (ptext.includes('[The user attached') ? ':fallback' : ''));
    return out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
  }
});
`;

const dir = mkdtempSync(join(tmpdir(), 'wren-opencode-test-'));
const agentPath = join(dir, 'fake-opencode.cjs');
writeFileSync(agentPath, AGENT);

const h = vi.hoisted(() => ({
  log: [] as string[],
  decisions: [] as { name: string; paths?: string[]; args: Record<string, unknown> }[],
  allowDecision: true,
  extraEnv: {} as NodeJS.ProcessEnv,
  spawnArgs: [] as string[],
  spawned: 0,
}));

vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0' }, safeStorage: {} }));
vi.mock('../src/engines/program', () => ({ engineProgram: async () => ({ program: '/fake/opencode-cli' }) }));
process.env.WREN_DATA_DIR = mkdtempSync(join(tmpdir(), 'wren-opencode-data-'));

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
    async status() {}
    get currentText() {
      return this.text;
    }
  }
  return {
    TimelineWriter,
    decide: async (_run: unknown, _writer: unknown, call: { name: string; paths?: string[]; args: Record<string, unknown> }) => {
      h.decisions.push({ name: call.name, paths: call.paths, args: call.args });
      return { allow: h.allowDecision };
    },
    spawnEngine: async (_engine: string, _cli: string, args: string[], _run: unknown, _helper: string, extraEnv: NodeJS.ProcessEnv) => {
      h.spawned++;
      h.spawnArgs = args;
      h.extraEnv = extraEnv;
      return spawn(process.execPath, [agentPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    },
    stopEngine: async (p: { kill: () => void }) => (p.kill(), true),
    finishEngine: async (p: { kill: () => void }) => (p.kill(), true),
  };
});

const { openCodeConfigContent, openCodeToolFor, runOpenCode } = await import('../src/engines/opencode');

function makeRun(opts: { resumeId?: string; prompt?: string; model?: string; allowShell?: boolean; images?: { mime: string; data: string }[] } = {}) {
  const saved: string[] = [];
  const abort = new AbortController();
  return {
    saved,
    abort,
    run: {
      runId: `r-${Math.random().toString(36).slice(2)}`,
      store: { usageSource: '', append: async () => ({ id: 'e' }), update: async () => {} } as never,
      engine: 'opencode' as const,
      agentName: 'scout',
      autonomy: 'balanced' as const,
      instructions: '',
      model: opts.model ?? 'default',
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
  h.allowDecision = true;
  h.extraEnv = {};
  h.spawnArgs = [];
});

describe('OpenCode engine', () => {
  it('spawns `acp` with strict OPENCODE_CONFIG_CONTENT and project config disabled', async () => {
    const { run, saved } = makeRun({ model: 'opencode/big-pickle', allowShell: false });
    const outcome = await runOpenCode(run, () => true);
    expect(outcome).toEqual({ kind: 'completed', result: 'model=opencode/big-pickle', steps: 1 });
    expect(saved).toEqual(['oc-new']);
    expect(h.spawnArgs).toEqual(['acp']);
    expect(h.extraEnv.OPENCODE_CONFIG_PROJECT_DISABLE).toBe('1');
    expect(h.extraEnv.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1'); // the only name OpenCode 1 knows
    expect(h.extraEnv.OPENCODE_DISABLE_AUTOUPDATE).toBe('1');
    expect(JSON.parse(h.extraEnv.OPENCODE_PERMISSION!)).toMatchObject({ '*': 'ask', bash: 'deny' });
    expect(JSON.parse(h.extraEnv.OPENCODE_CONFIG_CONTENT!)).toEqual(JSON.parse(openCodeConfigContent(false)));
    expect(JSON.parse(h.extraEnv.OPENCODE_CONFIG_CONTENT!).permission).toMatchObject({ '*': 'ask', bash: 'deny', external_directory: 'deny' });
    expect(JSON.parse(openCodeConfigContent(true, true)).permission).toMatchObject({ bash: 'ask', external_directory: 'ask' });
  });

  // 2026-12-22 audit: rules the user gave one of their agents, and past "always allow" answers, won over `permission`.
  it("asks about everything whatever the user's own OpenCode agents may do", () => {
    const on = JSON.parse(openCodeConfigContent(true));
    expect(on.policies).toEqual([{ action: 'experimental.tool.auto', resource: '*', effect: 'deny' }]);
    expect(on.agent.build.permission).toEqual(on.permission);
    const off = JSON.parse(openCodeConfigContent(false));
    expect(off.policies).toContainEqual({ action: 'tool.use', resource: 'shell:*', effect: 'deny' });
    expect(off.agent.build.permission.bash).toBe('deny');
  });

  it('ignores replayed session history on session/load and falls back to session/new when missing', async () => {
    const resumed = await runOpenCode(makeRun({ resumeId: 'oc-old' }).run, () => true);
    expect(resumed).toMatchObject({ kind: 'completed', result: 'model=default' });
    expect(h.log.join('\n')).not.toContain('Replayed history');

    const { run, saved } = makeRun({ resumeId: 'gone' });
    await runOpenCode(run, () => true);
    expect(saved).toEqual(['oc-new']);
  });

  it('picks allow_once (never allow_always) when approved and reject_once when denied', async () => {
    h.allowDecision = true;
    expect(await runOpenCode(makeRun({ prompt: 'perm-flow' }).run, () => true)).toMatchObject({ kind: 'completed', result: 'perm=once' });
    expect(h.decisions).toEqual([{ name: 'computer.shell', paths: [], args: { command: 'ls' } }]);

    h.allowDecision = false;
    expect(await runOpenCode(makeRun({ prompt: 'perm-flow' }).run, () => true)).toMatchObject({ kind: 'completed', result: 'perm=deny' });
  });

  it('rates unknown, other, or incomplete tool calls high as opencode.tool while keeping paths', async () => {
    const { assessCall } = await import('@wren/core');
    expect(openCodeToolFor({ kind: 'other', title: 'custom', rawInput: { path: '/a/b' } }, true)).toEqual({ name: 'opencode.tool', args: { path: '/a/b' }, paths: ['/a/b'] });
    expect(assessCall('opencode.tool', {}, 'desktop').risk).toBe('high');
    // Execute with empty command rates high when shell is allowed, and stays computer.shell when shell is off (always blocked)
    expect(openCodeToolFor({ kind: 'execute', rawInput: {} }, true, true).name).toBe('opencode.tool');
    expect(openCodeToolFor({ kind: 'execute', rawInput: {} }, true, false).name).toBe('computer.shell');
    // Edit with no path rates high
    expect(openCodeToolFor({ kind: 'edit', rawInput: {} }, true).name).toBe('opencode.tool');
  });

  it('retries without images on -32602 before work starts, pauses on rate limit, and cancels on abort', async () => {
    const imgFallback = await runOpenCode(makeRun({ prompt: 'picky', images: [{ mime: 'image/png', data: 'abc' }] }).run, () => true);
    expect(imgFallback).toMatchObject({ kind: 'completed', result: 'model=default:fallback' });

    const limit = await runOpenCode(makeRun({ prompt: 'limit-now' }).run, () => true);
    expect(limit).toMatchObject({ kind: 'paused', limit: { code: 'opencode_usage_limit', midTurn: false } });

    const { run, abort } = makeRun({ prompt: 'hang' });
    setTimeout(() => abort.abort(), 200);
    expect(await runOpenCode(run, () => true)).toMatchObject({ kind: 'cancelled' });
  }, 15_000);
});
