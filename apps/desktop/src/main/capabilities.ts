import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { claudeSupportsRestricted, cliHasFlag, engineEnv } from '../engines/common';
import { engineProgram } from '../engines/program';
import { effortLevels, type Effort } from '@wren/core';
import * as chatgpt from './chatgpt';
import { dataDir, type Policy } from './config';
import { killTree, tracked } from './proctree';
import { realpathOr, type Engine } from './sandbox';

function probeCwd(): string {
  const dir = join(dataDir(), 'probe');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// What this computer can offer agents, reported to the server with each
// heartbeat (shown in Connections and used by the model picker).

export interface ModelChoice {
  id: string;
  name: string;
  description?: string;
  /** The effort levels the CLI lists for this model ([] when it takes none); absent when the CLI doesn't say. */
  efforts?: Effort[];
}

export interface EngineCaps {
  installed: boolean;
  version?: string;
  /** True when the installed CLI already has an active sign-in / usable models on this computer. */
  loggedIn?: boolean;
  /** Short plan label (e.g. "Claude Pro", "Plus", "API key") — never an email or account id. */
  plan?: string;
  untrusted?: string;
  /** The models this CLI offers the signed-in account, as the CLI itself lists them. */
  models?: ModelChoice[];
}

export interface Capabilities {
  chatgpt: { signedIn: boolean; email?: string; planUsage?: boolean; models?: ModelChoice[] };
  claudeCode: EngineCaps;
  codex: EngineCaps;
  grokBuild: EngineCaps;
  opencode: EngineCaps;
  local: { baseUrl: string; reachable: boolean; name?: string; models: { id: string; name: string }[] };
  browser: { available: boolean; name?: string };
}

interface ProbeResult {
  loggedIn?: boolean;
  plan?: string;
  models: ModelChoice[];
}

const versionCache = new Map<string, { at: number; v?: string }>();

function versionArgs(engine: Engine): string[] {
  return engine === 'grok-build' ? ['version'] : ['--version'];
}

function parseVersion(engine: Engine, stdout: string): string {
  const parts = stdout.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'installed';
  if (engine === 'claude-code') return parts[0];
  return (parts[1] ?? parts[0]).replace(/^v/, '');
}

/**
 * Whether the CLI is installed, its version, whether it's already signed in, and its models. Asking runs it
 * outside any sandbox, so only the program a run would start, checked first (W-183, W-187): one Wren won't
 * start is reported, never run.
 */
async function engineCaps(engine: Engine, folders: string[]): Promise<EngineCaps> {
  const found = await engineProgram(engine, folders);
  if (!found) return { installed: false };
  if ('untrusted' in found) return { installed: true, untrusted: found.untrusted };
  const cached = versionCache.get(found.program);
  let version = cached?.v;
  if (!cached || Date.now() - cached.at >= 10 * 60_000) {
    const r = spawnSync(found.program, versionArgs(engine), { cwd: probeCwd(), encoding: 'utf8', timeout: 8000, env: engineEnv(engine) });
    version = parseVersion(engine, r.stdout || '');
    versionCache.set(found.program, { at: Date.now(), v: version });
  }
  const probe = await engineProbe(engine, found.program, version);
  return {
    installed: true,
    version,
    ...(probe.loggedIn !== undefined ? { loggedIn: probe.loggedIn } : {}),
    ...(probe.plan ? { plan: probe.plan } : {}),
    ...(probe.models.length ? { models: probe.models } : {}),
  };
}

/** A model id that is safe to hand back to the CLI as one argument (never read as a flag). */
const MODEL_ID = /^[A-Za-z0-9][\w.:/[\]-]{0,99}$/;
const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);

const PLAN_LABELS: Record<string, string> = Object.assign(Object.create(null), {
  free: 'Free',
  go: 'Go',
  plus: 'Plus',
  pro: 'Pro',
  max: 'Max',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
  edu: 'Edu',
});

function formatPlan(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const t = raw.trim();
  if (!t || t.length > 40 || !/^[A-Za-z0-9 _-]+$/.test(t)) return undefined;
  const k = t.toLowerCase();
  if (Object.hasOwn(PLAN_LABELS, k)) return PLAN_LABELS[k];
  return t;
}

/**
 * Claude Code's models, from the answer to its `initialize` control request in stream-json mode (what the
 * Agent SDK's supportedModels() reads), with the effort levels each takes. Only the model list is kept: the
 * same answer names the account.
 */
export function parseClaudeModels(out: string): ModelChoice[] {
  return parseClaudeProbe(out).models;
}

/** Claude Code's models + signed-in status/plan from its `initialize` response (never keeps email or org). */
export function parseClaudeProbe(out: string): ProbeResult {
  for (const line of out.split('\n')) {
    if (!line.includes('"control_response"')) continue;
    try {
      const m = JSON.parse(line) as { response?: { response?: { models?: unknown; account?: Record<string, unknown> }; models?: unknown; account?: Record<string, unknown> } };
      const body = m.response?.response ?? m.response;
      const list = body?.models;
      const models: ModelChoice[] = [];
      if (Array.isArray(list)) {
        const seen = new Set<string>();
        // A CLI that says which models take an effort: one that doesn't say so for a model (Haiku 4.5) takes none.
        const saysEffort = (list as Record<string, unknown>[]).some((x) => typeof x?.supportsEffort === 'boolean');
        for (const x of list as Record<string, unknown>[]) {
          const id = typeof x?.value === 'string' ? x.value : '';
          if (!MODEL_ID.test(id) || seen.has(id)) continue;
          seen.add(id);
          const description = text(x.description, 160);
          const efforts = x.supportsEffort === true ? effortLevels(x.supportedEffortLevels) : saysEffort ? [] : undefined;
          models.push({ id, name: text(x.displayName, 80) ?? id, ...(description ? { description } : {}), ...(efforts ? { efforts } : {}) });
        }
      }
      const acct = body?.account && typeof body.account === 'object' ? (body.account as Record<string, unknown>) : null;
      const hasAcct = !!(acct && (typeof acct.email === 'string' || typeof acct.subscriptionType === 'string' || typeof acct.apiProvider === 'string'));
      const plan = formatPlan(acct?.subscriptionType) ?? (acct?.apiProvider && acct.apiProvider !== 'firstParty' ? formatPlan(acct.apiProvider) : undefined);
      return { loggedIn: hasAcct || models.length > 0, ...(plan ? { plan } : {}), models: models.slice(0, 40) };
    } catch {
      return { models: [] };
    }
  }
  return { models: [] };
}

/** Codex's sign-in status, plan and models from `codex app-server` (`account/read` id=2, `model/list` id=3). */
export function parseCodexProbe(out: string): ProbeResult {
  let loggedIn: boolean | undefined;
  let plan: string | undefined;
  const models: ModelChoice[] = [];
  const defaults: ModelChoice[] = [];
  const seen = new Set<string>();
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    let m: { id?: unknown; result?: Record<string, unknown>; error?: unknown };
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (m.id === 2 && m.result && !m.error) {
      const acct = m.result.account as Record<string, unknown> | null | undefined;
      if (acct && typeof acct === 'object') {
        loggedIn = true;
        if (acct.type === 'chatgpt') plan = formatPlan(acct.planType) ?? 'ChatGPT';
        else if (acct.type === 'apiKey') plan = 'API key';
      } else {
        loggedIn = false;
      }
    } else if (m.id === 3 && m.result && !m.error && Array.isArray(m.result.data)) {
      for (const x of m.result.data as Record<string, unknown>[]) {
        if (x?.hidden === true) continue;
        const id = typeof x?.id === 'string' ? x.id : typeof x?.model === 'string' ? x.model : '';
        if (!MODEL_ID.test(id) || seen.has(id)) continue;
        seen.add(id);
        const description = text(x.description, 160);
        const efforts = effortLevels(x.supportedReasoningEfforts);
        const choice: ModelChoice = {
          id,
          name: text(x.displayName, 80) ?? id,
          ...(description ? { description } : {}),
          ...(efforts ? { efforts } : {}),
        };
        if (x.isDefault === true) defaults.push(choice);
        else models.push(choice);
      }
    }
  }
  const combined = [...defaults, ...models].slice(0, 40);
  if (loggedIn === undefined && combined.length > 0) loggedIn = true;
  return { ...(loggedIn !== undefined ? { loggedIn } : {}), ...(plan ? { plan } : {}), models: combined };
}

/** Grok Build's models, from `grok models` ("Available models:" then one id per line, the default marked). */
export function parseGrokModels(out: string): ModelChoice[] {
  const lines = out.split('\n');
  const start = lines.findIndex((l) => /^\s*available models:/i.test(l));
  if (start < 0) return [];
  const models: ModelChoice[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) {
      if (models.length) break;
      continue;
    }
    const m = /^\s*\*?\s*(\S+)\s*(\(default\))?\s*$/i.exec(line);
    if (!m || !MODEL_ID.test(m[1])) break;
    if (!models.some((x) => x.id === m[1])) models.push({ id: m[1], name: m[1], ...(m[2] ? { description: 'Grok Build’s default' } : {}) });
  }
  return models.slice(0, 40);
}

const PROVIDER_NAMES: Record<string, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  xai: 'xAI',
  openrouter: 'OpenRouter',
  groq: 'Groq',
  deepseek: 'DeepSeek',
  mistral: 'Mistral',
  'github-copilot': 'GitHub Copilot',
  bedrock: 'Bedrock',
  vertex: 'Vertex',
};

function openCodePlanLabel(models: ModelChoice[]): string | undefined {
  if (!models.length) return undefined;
  const external = [...new Set(models.map((m) => m.id.split('/')[0]?.toLowerCase() ?? '').filter((p) => p && p !== 'opencode'))];
  if (!external.length) return 'Built-in models';
  const pretty = external.slice(0, 3).map((p) => PROVIDER_NAMES[p] ?? p.replace(/^./, (c) => c.toUpperCase()));
  return external.length > 3 ? `${pretty.join(', ')} +${external.length - 3}` : pretty.join(', ');
}

function sortOpenCodeModels(models: ModelChoice[]): ModelChoice[] {
  // Put connected external provider models first so they are never truncated behind built-in opencode/* entries.
  const ext = models.filter((m) => !m.id.startsWith('opencode/'));
  const builtin = models.filter((m) => m.id.startsWith('opencode/'));
  return [...ext, ...builtin].slice(0, 40);
}

/** OpenCode's models from `opencode acp` `session/new` (id=2 `configOptions`) with plain `opencode models` fallback. */
export function parseOpenCodeProbe(out: string): ProbeResult {
  const models: ModelChoice[] = [];
  const seen = new Set<string>();
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    let m: { id?: unknown; result?: { configOptions?: unknown } };
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (m.id !== 2 || !Array.isArray(m.result?.configOptions)) continue;
    for (const opt of m.result.configOptions as Record<string, unknown>[]) {
      if (opt?.id !== 'model' || !Array.isArray(opt.options)) continue;
      for (const item of opt.options as Record<string, unknown>[]) {
        const id = typeof item?.value === 'string' ? item.value : '';
        if (!MODEL_ID.test(id) || seen.has(id)) continue;
        seen.add(id);
        models.push({ id, name: text(item.name, 80) ?? id });
      }
    }
  }
  const plan = openCodePlanLabel(models);
  return { loggedIn: models.length > 0, ...(plan ? { plan } : {}), models: sortOpenCodeModels(models) };
}

/** Plain `opencode models` fallback (one `provider/model` id per line). */
export function parseOpenCodeModels(out: string): ModelChoice[] {
  const seen = new Set<string>();
  const models: ModelChoice[] = [];
  for (const raw of out.split('\n')) {
    const id = raw.trim();
    if (!id.includes('/') || !MODEL_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, name: id });
  }
  return sortOpenCodeModels(models);
}

/**
 * Runs the CLI (never in a shell) and gives back what it printed, stopping it once `done` says so or time is up.
 * `done` can answer what the CLI said with another JSON message.
 */
export function cliOutput(engine: Engine, program: string, args: string[], opts: { input?: string; done?: (out: string, send: (message: unknown) => void) => boolean; timeoutMs: number; extraEnv?: NodeJS.ProcessEnv }): Promise<string> {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const child = tracked(spawn(program, args, { cwd: probeCwd(), env: { ...engineEnv(engine), ...opts.extraEnv }, stdio: ['pipe', 'pipe', 'ignore'], detached: process.platform !== 'win32' }));
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) void killTree(child, 500).catch(() => {});
      resolve(out);
    };
    timer = setTimeout(finish, opts.timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c: string) => {
      out += c;
      if (settled) return;
      if (out.length > 1_000_000 || opts.done?.(out, (m) => void child.stdin.write(JSON.stringify(m) + '\n'))) finish();
    });
    child.on('error', finish);
    child.on('close', finish);
    child.stdin.on('error', () => {});
    if (opts.input) child.stdin.write(opts.input);
    // Stream-based CLIs answer on an open input; one-shot commands need none.
    if (!opts.done) child.stdin.end();
  });
}

/**
 * Asks OpenCode for its models with their display names, which it lists only for a session. The session is
 * deleted again before the CLI stops: OpenCode saves each one in the user's own history, and Wren asks many times
 * a day. So are the ones earlier versions of Wren left there, told by their folder, `dirs`: Wren's own, which
 * nothing else works in. A version of OpenCode that can't delete a session isn't asked for one.
 */
export function openCodeAsk(dirs: string[]): { input: string; done: (out: string, send: (message: unknown) => void) => boolean } {
  const rpc = (id: number, method: string, params: unknown) => ({ jsonrpc: '2.0', id, method, params });
  const FIRST_DELETE = 10;
  const deleting = new Set<number>();
  let read = 0;
  let canList = false;
  let own = '';
  const remove = (ids: string[], send: (message: unknown) => void) => {
    ids.forEach((sessionId, i) => {
      deleting.add(FIRST_DELETE + i);
      send(rpc(FIRST_DELETE + i, 'session/delete', { sessionId }));
    });
  };
  return {
    input: JSON.stringify(rpc(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} })) + '\n',
    done: (out, send) => {
      for (let nl = out.indexOf('\n', read); nl >= 0; nl = out.indexOf('\n', read)) {
        const line = out.slice(read, nl);
        read = nl + 1;
        let m: { id?: unknown; result?: { agentCapabilities?: { sessionCapabilities?: Record<string, unknown> }; sessionId?: unknown; sessions?: unknown } };
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.id === 1) {
          const can = m.result?.agentCapabilities?.sessionCapabilities;
          if (!can?.delete) return true;
          canList = !!can.list;
          send(rpc(2, 'session/new', { cwd: dirs[0], mcpServers: [] }));
        } else if (m.id === 2) {
          if (typeof m.result?.sessionId !== 'string') return true;
          own = m.result.sessionId;
          if (canList) send(rpc(3, 'session/list', { cwd: dirs[0] }));
          else remove([own], send);
        } else if (m.id === 3) {
          const listed = Array.isArray(m.result?.sessions) ? (m.result.sessions as { sessionId?: unknown; cwd?: unknown }[]) : [];
          const left = listed.filter((x) => typeof x?.sessionId === 'string' && typeof x.cwd === 'string' && dirs.includes(x.cwd)).map((x) => x.sessionId as string);
          remove([...new Set([own, ...left])], send);
        } else if (typeof m.id === 'number' && deleting.delete(m.id) && !deleting.size) return true;
      }
      return false;
    },
  };
}

async function probeEngine(engine: Engine, program: string): Promise<ProbeResult> {
  if (engine === 'claude-code') {
    // Restricted, with no tools, MCP servers or saved session: only the question below is asked, and no prompt
    // is sent, so nothing reaches the model. A version without these flags is too old for Wren anyway.
    if (!claudeSupportsRestricted(program) || !cliHasFlag('claude-code', program, '--no-session-persistence')) return { models: [] };
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--restricted', '--no-session-persistence', '--strict-mcp-config', '--tools', ''];
    const input = JSON.stringify({ type: 'control_request', request_id: 'wren-models', request: { subtype: 'initialize' } }) + '\n';
    const out = await cliOutput(engine, program, args, { input, done: (o) => /"control_response"[^\n]*\n/.test(o), timeoutMs: 15_000 });
    return parseClaudeProbe(out);
  }
  if (engine === 'codex') {
    const input = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'wren', title: 'Wren', version: '1' }, capabilities: {} } },
      { jsonrpc: '2.0', method: 'initialized' },
      { jsonrpc: '2.0', id: 2, method: 'account/read', params: { refreshToken: false } },
      { jsonrpc: '2.0', id: 3, method: 'model/list', params: {} },
    ]
      .map((m) => JSON.stringify(m))
      .join('\n') + '\n';
    const done = (o: string) => {
      let sawAccount = false;
      let sawModels = false;
      for (const l of o.split('\n').slice(0, -1)) {
        if (/"id"\s*:\s*2\b/.test(l)) sawAccount = true;
        if (/"id"\s*:\s*3\b/.test(l)) sawModels = true;
      }
      return sawAccount && sawModels;
    };
    const out = await cliOutput('codex', program, ['app-server'], { input, done, timeoutMs: 15_000 });
    return parseCodexProbe(out);
  }
  if (engine === 'opencode') {
    const extraEnv = { OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_PROJECT_CONFIG: '1' };
    const parsed = parseOpenCodeProbe(await cliOutput('opencode', program, ['acp'], { ...openCodeAsk([probeCwd(), realpathOr(probeCwd())]), timeoutMs: 15_000, extraEnv }));
    if (parsed.models.length) return parsed;
    const plain = parseOpenCodeModels(await cliOutput('opencode', program, ['models'], { timeoutMs: 15_000, extraEnv }));
    const plan = openCodePlanLabel(plain);
    return { loggedIn: plain.length > 0, ...(plan ? { plan } : {}), models: sortOpenCodeModels(plain) };
  }
  const out = await cliOutput(engine, program, ['--no-auto-update', 'models'], { timeoutMs: 15_000 });
  const models = parseGrokModels(out);
  const signedOut = /not logged in|run [`'"]?grok login/i.test(out);
  return { loggedIn: models.length > 0 ? true : signedOut ? false : undefined, models };
}

const probeCache = new Map<string, { at: number; version?: string; result: ProbeResult }>();
const asking = new Map<string, Promise<ProbeResult>>();
/**
 * The CLI's login status and model list, asked again every 30 minutes, when the CLI is updated, or after 2 minutes
 * when it wasn't signed in yet. The heartbeat waits a few seconds at most; a slower answer comes next time.
 */
async function engineProbe(engine: Engine, program: string, version: string | undefined): Promise<ProbeResult> {
  const cached = probeCache.get(program);
  const ttlMin = cached?.result.loggedIn ? (cached.result.plan === 'Built-in models' ? 5 : 30) : 2;
  const fresh = cached && cached.version === version && Date.now() - cached.at < ttlMin * 60_000;
  if (fresh) return cached.result;
  let pending = asking.get(program);
  if (!pending) {
    pending = probeEngine(engine, program)
      .catch(() => ({ models: [] }) as ProbeResult)
      .then((result) => {
        probeCache.set(program, { at: Date.now(), version, result });
        asking.delete(program);
        return result;
      });
    asking.set(program, pending);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = new Promise<null>((r) => (timer = setTimeout(() => r(null), 10_000)));
  try {
    return (await Promise.race([pending, wait])) ?? cached?.result ?? { models: [] };
  } finally {
    clearTimeout(timer);
  }
}

function browserName(): string | undefined {
  const paths: [string, string][] =
    process.platform === 'darwin'
      ? [['/Applications/Google Chrome.app', 'Google Chrome'], ['/Applications/Microsoft Edge.app', 'Microsoft Edge']]
      : process.platform === 'win32'
        ? [[`${process.env['PROGRAMFILES(X86)']}\\Microsoft\\Edge\\Application\\msedge.exe`, 'Microsoft Edge'], [`${process.env.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`, 'Google Chrome'], [`${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`, 'Google Chrome']]
        : [['/usr/bin/google-chrome', 'Google Chrome'], ['/usr/bin/chromium', 'Chromium']];
  return paths.find(([p]) => existsSync(p))?.[1];
}

const DEFAULT_LOCAL_URLS = new Set(['http://127.0.0.1:1234/v1', 'http://localhost:1234/v1']);
const OLLAMA_URL = 'http://127.0.0.1:11434/v1';

function localServerName(baseUrl: string): string | undefined {
  try {
    const port = new URL(baseUrl).port;
    if (port === '1234') return 'LM Studio';
    if (port === '11434') return 'Ollama';
  } catch {
    /* ignore */
  }
  return undefined;
}

export async function probeLocalServer(configuredUrl: string): Promise<Capabilities['local']> {
  const clean = configuredUrl.replace(/\/$/, '');
  const candidates = DEFAULT_LOCAL_URLS.has(clean) ? [clean, OLLAMA_URL] : [clean];
  for (const baseUrl of candidates) {
    try {
      const res = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const j = (await res.json()) as { data?: { id: string }[] };
        const models = (j.data ?? []).filter((m) => m && typeof m.id === 'string' && !/embed/i.test(m.id)).map((m) => ({ id: m.id, name: m.id }));
        const name = localServerName(baseUrl);
        return { baseUrl, reachable: true, ...(name ? { name } : {}), models };
      }
    } catch {
      /* not running on this port */
    }
  }
  return { baseUrl: configuredUrl, reachable: false, models: [] };
}

let chatgptModels: { at: number; list: ModelChoice[] } = { at: 0, list: [] };

/** Clear cached CLI versions, login/model probes, and ChatGPT models so the next `detect()` re-probes immediately. */
export function clearCapabilitiesCache() {
  versionCache.clear();
  probeCache.clear();
  chatgptModels = { at: 0, list: [] };
}

export async function detect(policy: Policy): Promise<Capabilities> {
  const st = chatgpt.status();
  const [local, claudeCode, codex, grokBuild, opencode] = await Promise.all([
    probeLocalServer(policy.localModelUrl),
    engineCaps('claude-code', policy.folders),
    engineCaps('codex', policy.folders),
    engineCaps('grok-build', policy.folders),
    engineCaps('opencode', policy.folders),
  ]);
  const chatgptTtlMs = chatgptModels.list.length ? 30 * 60_000 : 2 * 60_000;
  if (st.signedIn && st.planUsage && Date.now() - chatgptModels.at > chatgptTtlMs) {
    chatgptModels = { at: Date.now(), list: await chatgpt.models().catch(() => chatgptModels.list) };
  }
  const browser = browserName();
  return {
    chatgpt: { ...st, models: st.signedIn ? chatgptModels.list : [] },
    claudeCode,
    codex,
    grokBuild,
    opencode,
    local,
    browser: { available: !!browser, name: browser },
  };
}
