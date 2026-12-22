import { chmodSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// A "claude" an agent could have written (in the temp folder, which agent commands may write).
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wren-caps-')));
const planted = join(dir, 'claude');
writeFileSync(planted, `#!/bin/sh\ntouch ${join(dir, 'ran')}\necho 9.9.9\n`);
chmodSync(planted, 0o755);
const ran: string[] = [];

vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0' }, safeStorage: {} }));
vi.mock('node:child_process', async (orig) => {
  const real = await orig<typeof import('node:child_process')>();
  return {
    ...real,
    spawnSync: (cmd: string, ...rest: unknown[]) => (ran.push(cmd), (real.spawnSync as (...a: unknown[]) => unknown)(cmd, ...rest)),
    spawn: (cmd: string, ...rest: unknown[]) => (ran.push(cmd), (real.spawn as (...a: unknown[]) => unknown)(cmd, ...rest)),
  };
});
vi.mock('../src/engines/common', () => ({ findClis: () => [planted], engineEnv: () => ({}), claudeSupportsRestricted: () => true, cliHasFlag: () => true }));
vi.mock('../src/main/shellenv', async (orig) => ({ ...(await orig<typeof import('../src/main/shellenv')>()), toolEnv: async () => ({}) }));
vi.mock('../src/main/chatgpt', () => ({ status: () => ({ signedIn: false }) }));
process.env.WREN_DATA_DIR = join(dir, 'data');
const { detect, openCodeAsk, parseClaudeModels, parseClaudeProbe, parseCodexProbe, parseGrokModels, parseOpenCodeModels, parseOpenCodeProbe, probeLocalServer } = await import('../src/main/capabilities');

describe("reporting this computer's engines (W-183)", () => {
  it("never runs an engine program agents could have changed, even just to ask its version", async () => {
    const caps = await detect({ folders: [join(dir, 'project')], localModelUrl: 'http://127.0.0.1:9/v1' } as never);
    expect(caps.claudeCode).toMatchObject({ installed: true });
    expect(caps.claudeCode.untrusted).toMatch(/isn't where Claude Code's own installer puts it/);
    expect(caps.claudeCode.version).toBeUndefined();
    expect(caps.claudeCode.models).toBeUndefined(); // nor to list its models
    expect(ran).not.toContain(planted);
  });
});

describe("the engines' model lists", () => {
  it("reads Claude Code's models from its initialize answer, and nothing else from it", () => {
    const answer = {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'wren-models',
        response: {
          account: { email: 'someone@example.com' },
          models: [
            { value: 'default', displayName: 'Default (recommended)', description: 'Opus 5.5 · Best for everyday, complex tasks' },
            { value: 'opus', displayName: 'Opus 5.5', description: 'Best for everyday, complex tasks' },
            { value: 'claude-fable-5-2', displayName: 'Fable 5.2' },
            { value: 'claude-opus-4-6[1m]', displayName: 'Opus 4.6 (1M context)' },
            { value: 'opus', displayName: 'Opus again' },
            { value: '--dangerously-skip-permissions', displayName: 'Not a model' },
            { value: 42 },
          ],
        },
      },
    };
    const out = `{"type":"system","subtype":"hook"}\n${JSON.stringify(answer)}\n`;
    expect(parseClaudeModels(out)).toEqual([
      { id: 'default', name: 'Default (recommended)', description: 'Opus 5.5 · Best for everyday, complex tasks' },
      { id: 'opus', name: 'Opus 5.5', description: 'Best for everyday, complex tasks' },
      { id: 'claude-fable-5-2', name: 'Fable 5.2' },
      { id: 'claude-opus-4-6[1m]', name: 'Opus 4.6 (1M context)' },
    ]);
    expect(JSON.stringify(parseClaudeModels(out))).not.toContain('example.com');
    expect(parseClaudeModels('not json\n')).toEqual([]);
  });

  it('keeps the effort levels Claude Code lists for each model, and none for a model it gives none', () => {
    const levels = ['low', 'medium', 'high', 'xhigh', 'max'];
    const answer = {
      type: 'control_response',
      response: {
        response: {
          models: [
            { value: 'opus', displayName: 'Opus 5.5', supportsEffort: true, supportedEffortLevels: levels, supportsFastMode: true },
            { value: 'claude-opus-4-6', displayName: 'Opus 4.6', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'max', '--flag'] },
            { value: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', supportsThinkingOff: true },
          ],
        },
      },
    };
    expect(parseClaudeModels(JSON.stringify(answer) + '\n')).toEqual([
      { id: 'opus', name: 'Opus 5.5', efforts: levels },
      { id: 'claude-opus-4-6', name: 'Opus 4.6', efforts: ['low', 'medium', 'high', 'max'] },
      { id: 'claude-haiku-4-5-20251001', name: 'Haiku 4.5', efforts: [] },
    ]);
  });

  it('reads Grok Build\'s models from `grok models`', () => {
    const out = 'You are logged in with grok.com.\n\nDefault model: grok-4.7\n\nAvailable models:\n  * grok-4.7 (default)\n    grok-code-fast-2\n\nTip: use -m\n';
    expect(parseGrokModels(out)).toEqual([
      { id: 'grok-4.7', name: 'grok-4.7', description: 'Grok Build’s default' },
      { id: 'grok-code-fast-2', name: 'grok-code-fast-2' },
    ]);
    expect(parseGrokModels('Not logged in. Run grok login.\n')).toEqual([]);
  });

  it('extracts logged-in status and plan from Claude Code without leaking email or org', () => {
    const out =
      JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'wren-models',
          response: {
            account: { email: 'alice@example.com', organization: 'Acme', subscriptionType: 'Claude Pro' },
            models: [{ value: 'default', displayName: 'Default' }],
          },
        },
      }) + '\n';
    const res = parseClaudeProbe(out);
    expect(res).toEqual({ loggedIn: true, plan: 'Claude Pro', models: [{ id: 'default', name: 'Default' }] });
    expect(JSON.stringify(res)).not.toContain('alice@example.com');
    expect(JSON.stringify(res)).not.toContain('Acme');
  });

  it('extracts Codex account status, plan, default-first models, and efforts without leaking email', () => {
    const out = [
      JSON.stringify({ id: 2, result: { account: { type: 'chatgpt', email: 'bob@example.com', planType: 'plus' } } }),
      JSON.stringify({
        id: 3,
        result: {
          data: [
            { id: 'gpt-5.3', displayName: 'GPT-5.3', isDefault: false, hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] },
            { id: 'gpt-5.4', displayName: 'GPT-5.4', description: 'Flagship', isDefault: true, hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'xhigh' }] },
            { id: 'secret-hidden', displayName: 'Hidden', hidden: true },
          ],
        },
      }),
    ].join('\n');
    const res = parseCodexProbe(out);
    expect(res).toEqual({
      loggedIn: true,
      plan: 'Plus',
      models: [
        { id: 'gpt-5.4', name: 'GPT-5.4', description: 'Flagship', efforts: ['medium', 'xhigh'] },
        { id: 'gpt-5.3', name: 'GPT-5.3', efforts: ['low', 'high'] },
      ],
    });
    expect(JSON.stringify(res)).not.toContain('bob@example.com');
    expect(parseCodexProbe(JSON.stringify({ id: 2, result: { account: null } }) + '\n')).toEqual({ loggedIn: false, models: [] });
    expect(parseCodexProbe(JSON.stringify({ id: 2, result: { account: { type: 'apiKey' } } }) + '\n')).toEqual({ loggedIn: true, plan: 'API key', models: [] });
  });

  it('extracts OpenCode models and logged-in state from ACP session/new and plain `opencode models`', () => {
    const out =
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        result: {
          sessionId: 'ses_1',
          configOptions: [
            {
              id: 'model',
              category: 'model',
              currentValue: 'opencode/big-pickle',
              options: [
                { value: 'opencode/big-pickle', name: 'Big Pickle' },
                { value: 'openai/gpt-5.4', name: 'GPT-5.4' },
              ],
            },
          ],
        },
      }) + '\n';
    expect(parseOpenCodeProbe(out)).toEqual({
      loggedIn: true,
      plan: 'OpenAI',
      models: [
        { id: 'openai/gpt-5.4', name: 'GPT-5.4' },
        { id: 'opencode/big-pickle', name: 'Big Pickle' },
      ],
    });
    expect(parseOpenCodeModels('opencode/big-pickle\nopenai/gpt-5.4\nnot-a-model\n')).toEqual([
      { id: 'openai/gpt-5.4', name: 'openai/gpt-5.4' },
      { id: 'opencode/big-pickle', name: 'opencode/big-pickle' },
    ]);
    expect(parseOpenCodeProbe(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { sessionId: 'ses_1', configOptions: [] } }) + '\n')).toEqual({ loggedIn: false, models: [] });
  });

  it('leaves no session behind in OpenCode when it asks for the models', () => {
    const probe = '/data/Wren/probe';
    const sent: { id: number; method: string; params: Record<string, unknown> }[] = [];
    const send = (m: unknown) => void sent.push(m as (typeof sent)[number]);
    const ask = openCodeAsk([probe]);
    let out = '';
    const say = (id: number, result: unknown) => ask.done((out += JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n'), send);
    expect(JSON.parse(ask.input)).toMatchObject({ id: 1, method: 'initialize' });
    expect(say(1, { agentCapabilities: { sessionCapabilities: { delete: {}, list: {} } } })).toBe(false);
    expect(say(2, { sessionId: 'ses_new', configOptions: [] })).toBe(false);
    // Earlier versions of Wren left theirs; a session from anywhere else is the user's own.
    expect(say(3, { sessions: [{ sessionId: 'ses_new', cwd: probe }, { sessionId: 'ses_old', cwd: probe }, { sessionId: 'ses_mine', cwd: '/Users/me/code' }, { sessionId: 'ses_odd' }] })).toBe(false);
    expect(sent.map((m) => [m.method, m.params.sessionId ?? m.params.cwd])).toEqual([
      ['session/new', probe],
      ['session/list', probe],
      ['session/delete', 'ses_new'],
      ['session/delete', 'ses_old'],
    ]);
    expect(say(10, {})).toBe(false);
    expect(say(11, {})).toBe(true);
    // One that can't delete a session isn't asked for one: `opencode models` answers instead.
    const old: unknown[] = [];
    expect(openCodeAsk([probe]).done(JSON.stringify({ id: 1, result: { agentCapabilities: { loadSession: true } } }) + '\n', (m) => old.push(m))).toBe(true);
    expect(old).toEqual([]);
  });

  it('auto-detects Ollama on 11434 when the default LM Studio URL is unreachable, and respects custom URLs', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('http://127.0.0.1:11434/v1/models')) {
        return { ok: true, json: async () => ({ data: [{ id: 'llama3.3:latest' }] }) } as Response;
      }
      throw new Error('ECONNREFUSED');
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      const detected = await probeLocalServer('http://127.0.0.1:1234/v1');
      expect(detected).toEqual({ baseUrl: 'http://127.0.0.1:11434/v1', reachable: true, name: 'Ollama', models: [{ id: 'llama3.3:latest', name: 'llama3.3:latest' }] });
      const custom = await probeLocalServer('http://127.0.0.1:9999/v1');
      expect(custom).toEqual({ baseUrl: 'http://127.0.0.1:9999/v1', reachable: false, models: [] });
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
