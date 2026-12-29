import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import readline from 'node:readline';
import type { LoopOutcome } from '@wren/core';
import { dataDir } from '../main/config';
import { hasSeatbelt } from '../main/sandbox';
import { cliHasFlag, decide, effortFlag, finishEngine, spawnEngine, startApprovalBridge, stopEngine, TimelineWriter, type EngineRun } from './common';
import { engineProgram } from './program';
import { mapWrenMcpTool, startWrenMcpTools, WREN_MCP_TOOL_NAMES, wrenEngineNotes, type WrenMcpTools } from './wren-mcp';

// Grok Build engine: drives xAI's official `grok` CLI through its documented
// Agent Client Protocol mode (`grok agent stdio`), authenticated with the
// user's own cached login (`grok login`). Permission requests become Wren
// approvals; tool calls and messages stream into the task timeline.

interface RpcMsg {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message?: string; code?: number };
}

const KIND_TO_TOOL: Record<string, string> = { execute: 'computer.shell', edit: 'computer.edit_file', delete: 'computer.shell', move: 'computer.shell', read: 'computer.read_file', search: 'computer.list_files', fetch: 'web.fetch', think: 'task.update_plan', other: 'grok.tool' };

function toolFor(call: { kind?: string; title?: string; rawInput?: Record<string, unknown>; locations?: { path: string }[] }) {
  const kind = call.kind ?? 'other';
  // Grok reports some tools (its "write") with kind "other": name them as its hook does, so the step and the
  // permission request for the same call agree.
  if (!KIND_TO_TOOL[kind] || kind === 'other') {
    const m = mapGrokTool(String(call.title ?? ''), call.rawInput ?? {});
    if (!m.name.startsWith('grok.')) return { name: m.name, args: m.args, paths: (call.locations ?? []).map((l) => l.path).filter(Boolean).concat(m.paths).filter((p, i, a) => a.indexOf(p) === i) };
  }
  const input = call.rawInput ?? {};
  const name = KIND_TO_TOOL[kind] ?? 'grok.tool';
  const command = typeof input.command === 'string' ? input.command : Array.isArray(input.command) ? (input.command as string[]).join(' ') : undefined;
  const args: Record<string, unknown> =
    name === 'computer.shell'
      ? { command: command ?? (kind === 'delete' ? `rm ${call.locations?.map((l) => l.path).join(' ') ?? ''}` : call.title ?? '') }
      : name === 'web.fetch'
        ? { url: String(input.url ?? call.title ?? '') }
        : { path: call.locations?.[0]?.path ?? String(input.path ?? input.file_path ?? '') };
  return { name, args, paths: (call.locations ?? []).map((l) => l.path).filter(Boolean) };
}

/**
 * The connected tool behind a step. Grok calls those through its own `use_tool`, with the tool's name and input
 * inside. For the timeline only: what may run is decided in the hook, which gets the tool under its own name.
 */
export function connectedCall(u: Record<string, unknown>): { name: string; input: Record<string, unknown> } | null {
  const raw = (u.rawInput ?? {}) as { tool_name?: unknown; tool_input?: unknown };
  if (typeof raw.tool_name !== 'string' || !/^[\w.-]+__[\w.-]+$/.test(raw.tool_name)) return null;
  return { name: raw.tool_name, input: raw.tool_input && typeof raw.tool_input === 'object' && !Array.isArray(raw.tool_input) ? (raw.tool_input as Record<string, unknown>) : {} };
}

/** Grok looking through the names of the connected tools (`search_tool`), which reads no file. */
function lookup(u: Record<string, unknown>) {
  return /^search_tool\b/i.test(String(u.title ?? '')) ? { name: 'grok.search_tool', args: (u.rawInput as Record<string, unknown>) ?? {}, title: 'Look for a connected tool' } : null;
}

/** What a finished tool call printed, from a `tool_call` or `tool_call_update`. */
export function toolOutput(u: Record<string, unknown>): string {
  const content = (u.content as { type: string; content?: { text?: string }; text?: string }[] | undefined) ?? [];
  const text = content.map((c) => c.content?.text ?? c.text ?? '').join('\n') || (typeof u.rawOutput === 'string' ? u.rawOutput : '');
  // A connected tool's answer comes wrapped: {"type":"MCP","output":{"OkayOutput":"…"}}.
  const wrapped = (() => {
    try {
      return (text ? JSON.parse(text) : u.rawOutput) as { type?: unknown; output?: Record<string, unknown> } | null;
    } catch {
      return null;
    }
  })();
  if (wrapped?.type === 'MCP' && wrapped.output && typeof wrapped.output === 'object') {
    const [only, ...more] = Object.values(wrapped.output);
    if (typeof only === 'string' && !more.length) return only;
  }
  return text || JSON.stringify(u.rawOutput ?? '');
}

/**
 * Grok's own tools by the exact names its hooks get (built-in names pass verbatim; the Claude-style aliases
 * Grok accepts are here too), and what each one is to Wren. MCP tools arrive as `server__tool`, anything else
 * is unknown (A-D3, 0.1.50: matching fragments of the name made `mcp__db__execute_sql` a shell call with no
 * command, rated low, and let any name with "ls" or "read" in it run unasked).
 */
const GROK_TOOLS: Record<string, 'shell' | 'write' | 'read' | 'list' | 'fetch' | 'internal'> = {
  run_terminal_cmd: 'shell', run_terminal_command: 'shell', run_terminal_cmd_concise: 'shell', bash: 'shell',
  search_replace: 'write', search_replace_concise: 'write', write: 'write', hashline_edit: 'write', apply_patch: 'write', edit: 'write', multiedit: 'write', notebookedit: 'write',
  read_file: 'read', read_file_concise: 'read', hashline_read: 'read', codex_read_file: 'read', view_image: 'read', read: 'read',
  list_dir: 'list', codex_list_dir: 'list', grep: 'list', hashline_grep: 'list', codex_grep_files: 'list', glob: 'list', ls: 'list',
  web_fetch: 'fetch', web_search: 'fetch', webfetch: 'fetch', websearch: 'fetch',
  // Grok's own bookkeeping: its plan, goal and mode, questions to the user, and its own subagents and
  // background commands, whose tool calls come through this hook like any other.
  todo_write: 'internal', todowrite: 'internal', update_goal: 'internal', enter_plan_mode: 'internal', exit_plan_mode: 'internal', ask_user_question: 'internal', task: 'internal', send_subagent_message: 'internal',
  // Looks through the names of the connected tools (Wren's too, since Grok 1.0.9x keeps them out of its own list);
  // calling one, `use_tool`, comes through this hook under that tool's own name.
  search_tool: 'internal',
  get_task_output: 'internal', task_output: 'internal', wait_tasks: 'internal', kill_task: 'internal', get_terminal_command_output: 'internal', kill_terminal_command: 'internal', bashoutput: 'internal', killshell: 'internal',
};

/** All path-like inputs a Grok file tool may name, under any of the keys its tools use. */
const grokPaths = (input: Record<string, unknown>): string[] => {
  const out: string[] = [];
  for (const k of ['path', 'file_path', 'absolute_path', 'target_file', 'target_directory', 'dir_path', 'directory', 'cwd', 'root', 'search_path']) {
    if (typeof input[k] === 'string' && input[k]) out.push(input[k] as string);
  }
  if (Array.isArray(input.paths)) {
    for (const p of input.paths) if (typeof p === 'string' && p) out.push(p);
  }
  return [...new Set(out)];
};
const grokPath = (input: Record<string, unknown>) => grokPaths(input)[0] ?? '';

/**
 * What a Grok tool call is to Wren's policy, for the PreToolUse hook: exact names only. A shell call without a
 * command, a write or read without a path, and every tool Wren doesn't know become `grok.<name>`, which
 * Wren can't check and so rates high; `internal` and pathless listings need no decision.
 */
export function grokHookTool(name: string, input: Record<string, unknown>): { name: string; args: Record<string, unknown>; paths: string[]; title: string; internal?: boolean } {
  const unknown = { name: `grok.${name}`, args: input, paths: [] as string[], title: name };
  if (name.includes('__')) return { name: `mcp_${name}`, args: input, paths: [], title: name };
  const kind = GROK_TOOLS[name.toLowerCase()];
  const paths = grokPaths(input);
  const path = paths[0] ?? '';
  const command = typeof input.command === 'string' ? input.command : Array.isArray(input.command) && input.command.every((w) => typeof w === 'string') ? (input.command as string[]).join(' ') : '';
  switch (kind) {
    case 'shell':
      return command.trim() ? { name: 'computer.shell', args: { command }, paths: [], title: `Run \`${command.slice(0, 120)}\`` } : unknown;
    case 'write':
      return path ? { name: 'computer.write_file', args: { path }, paths, title: `Edit ${path}` } : unknown;
    case 'read':
      return path ? { name: 'computer.read_file', args: { path }, paths, title: `${name} ${path}` } : unknown;
    case 'list':
      return { name: 'computer.list_files', args: { path }, paths, title: `${name} ${path}`.trim() };
    case 'fetch': {
      const url = String(input.url ?? input.query ?? '');
      return { name: 'web.fetch', args: { url }, paths: [], title: `${name} ${url}`.trim() };
    }
    case 'internal':
      return { name: `grok.${name}`, args: input, paths: [], title: name, internal: true };
    default:
      return unknown;
  }
}

/**
 * Grok tool names -> Wren names for the timeline only (a stream step of kind "other" gets the name its hook
 * call will most likely have, so the approval lands on it). Never used to decide anything: see grokHookTool.
 */
function mapGrokTool(name: string, input: Record<string, unknown>) {
  const n = name.toLowerCase();
  const path = grokPath(input);
  const command = typeof input.command === 'string' ? input.command : Array.isArray(input.command) ? (input.command as string[]).join(' ') : '';
  if (/bash|terminal|shell|command|exec|run_/.test(n)) return { name: 'computer.shell', args: { command }, paths: [] as string[], title: `Run \`${command.slice(0, 120)}\`` };
  if (/delete|remove/.test(n)) return { name: 'computer.shell', args: { command: `rm ${path}` }, paths: path ? [path] : [], title: `Delete ${path}` };
  if (/edit|write|replace|create|move|rename|patch/.test(n)) return { name: 'computer.write_file', args: { path }, paths: path ? [path] : [], title: `Edit ${path}` };
  if (/read|view|cat|grep|glob|list|search|find|ls/.test(n)) return { name: 'computer.read_file', args: { path }, paths: path ? [path] : [], title: `${name} ${path}`.trim() };
  if (/fetch|web|browse|url|x_/.test(n)) return { name: 'web.fetch', args: { url: String(input.url ?? input.query ?? '') }, paths: [], title: `${name} ${String(input.url ?? input.query ?? '')}`.trim() };
  if (/mcp/.test(n)) return { name: `mcp_${name}`, args: input, paths: [], title: name };
  return { name: `grok.${name}`, args: input, paths: [], title: name };
}

/** Updates that mean a prompt has started doing something. */
const WORK = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan']);

/** How long Grok gets to answer each setup step (start, sign-in, new session) and to replay a resumed session. */
/** The levels `grok agent --reasoning-effort` takes (grok-4.7 itself lists low to xhigh). Any other keeps Grok's default. */
const GROK_EFFORTS: string[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const SETUP_MS = 60_000;
const LOAD_MS = 180_000;

export async function runGrokBuild(run: EngineRun, inFolders: (p: string) => boolean, hookScript: string, approveScript?: string): Promise<LoopOutcome> {
  const found = await engineProgram('grok-build', run.folders);
  if (!found) return { kind: 'failed', error: 'Grok Build isn’t installed on this computer. Install it (docs.x.ai/build), run `grok login` with your xAI account, then try again.', code: 'engine_missing', steps: 0 };
  if ('untrusted' in found) return { kind: 'failed', error: `Wren won't start Grok Build: ${found.untrusted}. Wren starts only the program its own installer put in place (docs.x.ai/build), where no agent can change it.`, code: 'engine_untrusted', steps: 0 };
  const cli = found.program; // the file just checked, never the name looked up again

  if (run.signal.aborted) return { kind: 'cancelled', steps: 0 }; // stopped before it started (W-122)
  const writer = new TimelineWriter(run.store, 'grok-build', run.model === 'default' ? 'Grok Build' : run.model);
  run.store.usageSource = 'grok-build';

  // Wren enforces its own approvals with a per-run plugin whose PreToolUse
  // hook asks Wren; Grok's own prompts are turned off for this process so a
  // personal "always-approve" setting can't bypass Wren's policy.
  let wrenMcp: WrenMcpTools | null = null;
  const bridge = await startApprovalBridge(async ({ tool_name, input, tool_use_id, signal }) => {
    promptWork++; // a tool is about to run
    const rawName = String(tool_name);
    // Wren's own MCP tools: open/schedule enforce decide() inside wren-mcp.ts, and the others are Wren-managed.
    const wrenMatch = wrenMcp ? /^(?:mcp__)?wren__([a-z_]+)$/.exec(rawName) : null;
    if (wrenMatch && WREN_MCP_TOOL_NAMES.has(wrenMatch[1]!)) {
      if (run.signal.aborted || signal.aborted) return { allow: false, message: 'Stopped by the user.' };
      if ((wrenMatch[1] === 'ask_agent' || wrenMatch[1] === 'agent_answers') && !run.askable?.length) return { allow: false, message: 'Asking other agents isn’t available here.' };
      if (wrenMatch[1] === 'update_goal' && !run.goal) return { allow: false, message: 'This task isn’t for one of the user’s goals.' };
      return { allow: true };
    }
    const m = grokHookTool(rawName, input && typeof input === 'object' ? input : {});
    // Grok's own bookkeeping, and a sandboxed listing with no path (its working folder), need no decision,
    // but a stopped run still gets none (W-122). Without a sandbox, pathless listings still go through decide().
    if (m.internal || (m.name === 'computer.list_files' && !m.paths.length && hasSeatbelt())) return run.signal.aborted || signal.aborted ? { allow: false, message: 'Stopped by the user.' } : { allow: true };
    return decide(run, writer, { callId: tool_use_id ?? `hook-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, name: m.name, args: m.args, title: m.title, paths: m.paths }, inFolders, signal);
  });
  // In Wren's data folder, which no agent can write (W-128): in a temp folder another task's command could
  // change the hook (or remove it) before Grok loads it. Grok's profile may read this folder only.
  let pluginDir = '';
  let proc: Awaited<ReturnType<typeof spawnEngine>>;
  try {
    if (approveScript) wrenMcp = await startWrenMcpTools(run, writer, inFolders);
    pluginDir = join(dataDir(), 'engines', `grok-${run.runId}`);
    mkdirSync(join(pluginDir, '.claude-plugin'), { recursive: true, mode: 0o700 });
    mkdirSync(join(pluginDir, 'hooks'), { recursive: true, mode: 0o700 });
    writeFileSync(join(pluginDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'wren-approvals', version: '0.1.0', description: 'Routes Grok tool calls through Wren approvals.' }));
    const hookCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(hookScript)}`;
    writeFileSync(join(pluginDir, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: hookCmd, timeout: 3600 }] }] } }));
    const args = ['--no-auto-update', 'agent'];
    if (run.model && run.model !== 'default') args.push('-m', run.model);
    const effort = run.effort && GROK_EFFORTS.includes(run.effort) && effortFlag('grok-build', cli);
    if (effort) args.push(effort, run.effort!);
    // A new agent of Wren's own, even when the user's Grok settings share one between windows: that one runs outside
    // Wren's sandbox and without its approval hook (2026-12-22 audit).
    if (cliHasFlag('grok-build', cli, '--no-leader')) args.push('--no-leader');
    args.push('--always-approve', '--plugin-dir', pluginDir, 'stdio');
    proc = await spawnEngine('grok-build', cli, args, run, hookScript, { ELECTRON_RUN_AS_NODE: '1', WREN_APPROVAL_URL: bridge.url, WREN_APPROVAL_TOKEN: bridge.token }, wrenMcp ? [pluginDir, wrenMcp.privateDir] : [pluginDir]);
  } catch (e) {
    // Setup failed (a folder, a file, starting Grok): nothing is left behind (W-137).
    attempt(() => bridge.close());
    wrenMcp?.close();
    if (pluginDir) attempt(() => rmSync(pluginDir, { recursive: true, force: true }));
    throw e;
  }
  let stderr = '';
  proc.stderr.on('data', (c) => (stderr = (stderr + c).slice(-4000)));
  const rl = readline.createInterface({ input: proc.stdout });
  const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  let nextId = 1;
  let steps = 0;
  // Resuming a session (`session/load`) makes Grok replay the whole conversation as session/update
  // notifications before it answers (ACP). That history is already in the timeline: writing it again repeated
  // every earlier reply at the start of each new one and left the old tool calls "running". Nothing is written
  // until the load has answered.
  let replayingUntil: number | null = null;
  let promptWork = 0; // what the current prompt has done so far (replies, tool calls, plans, permission requests)
  let lastAgentText = '';
  // Every request ends (W-116): with Grok's answer, or when Grok exits or can't be written to, when the
  // user stops the run, or when a setup step gets no answer in time. Otherwise a run would wait forever,
  // holding its lease and one of the computer's three run slots.
  let gone: Error | null = null;
  const failAll = (e: Error) => {
    gone ??= e;
    for (const [id, p] of pending) {
      pending.delete(id);
      p.reject(gone);
    }
  };
  proc.on('close', (code) => failAll(new Error(stderr.trim() || `grok exited (${code})`)));
  proc.on('error', (e) => failAll(e));
  proc.stdin.on('error', (e) => failAll(new Error(`Couldn't talk to grok: ${e.message}`)));
  const exited = new Promise<void>((r) => proc.once('close', () => r()));
  const send = (m: RpcMsg) => {
    if (!gone) proc.stdin.write(JSON.stringify(m) + '\n');
  };
  const request = (method: string, params: Record<string, unknown>, timeoutMs?: number) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      if (gone) return reject(gone);
      const id = nextId++;
      if (method === 'session/load') replayingUntil = id;
      const timer = timeoutMs ? setTimeout(() => failAll(new Error(`Grok Build didn’t answer (${method}).`)), timeoutMs) : undefined;
      const settle = () => clearTimeout(timer);
      pending.set(id, { resolve: (v) => (settle(), resolve(v)), reject: (e) => (settle(), reject(e)) });
      send({ jsonrpc: '2.0', id, method, params });
    });

  let chain = Promise.resolve();
  rl.on('line', (line) => {
    let msg: RpcMsg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== undefined && !msg.method) {
      if (Number(msg.id) === replayingUntil) replayingUntil = null; // what follows is this turn
      const p = pending.get(Number(msg.id));
      if (!p) return;
      pending.delete(Number(msg.id));
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message ?? 'ACP error'), { code: msg.error.code }));
      else p.resolve(msg.result ?? {});
      return;
    }
    if (replayingUntil !== null && msg.method === 'session/update') return; // history, replayed by session/load
    const kind = (msg.params?.update as { sessionUpdate?: string } | undefined)?.sessionUpdate;
    if (msg.method === 'session/request_permission' || (msg.method === 'session/update' && kind && WORK.has(kind))) promptWork++;
    chain = chain
      .then(async () => {
        if (msg.method === 'session/update') {
          const u = (msg.params?.update ?? {}) as Record<string, unknown>;
          const kind = u.sessionUpdate as string;
          if (kind === 'agent_message_chunk') {
            const c = u.content as { type?: string; text?: string };
            if (c?.type === 'text') {
              await writer.textDelta(c.text ?? '');
              if (writer.currentText) lastAgentText = writer.currentText;
            }
          } else if (kind === 'tool_call') {
            steps++;
            const own = connectedCall(u);
            const rawInput = own?.input ?? (u.rawInput as Record<string, unknown>) ?? {};
            const wrenMatch = wrenMcp ? /(?:mcp__)?wren__([a-z_]+)/.exec(own?.name ?? String(u.title ?? '')) : null;
            const mapped = wrenMatch ? mapWrenMcpTool(wrenMatch[1]!, rawInput) : null;
            const t = mapped ? { name: mapped.name, args: mapped.args, title: mapped.title } : own ? { name: `mcp_${own.name}`, args: rawInput, title: own.name } : lookup(u) ?? { ...toolFor(u as never), title: '' };
            await writer.toolStart(String(u.toolCallId), t.name, mapped || own ? t.args : (u.rawInput as Record<string, unknown>) ?? t.args, t.title || String(u.title ?? t.name));
            // A call can arrive already finished; without an update to follow, it would spin forever.
            if (u.status === 'completed' || u.status === 'failed') {
              const out = toolOutput(u);
              const page = u.status !== 'failed' && t.name === 'task.show_page' ? /\(page ([0-9a-f-]{36})\)/.exec(out)?.[1] : undefined;
              await writer.toolEnd(String(u.toolCallId), out, u.status === 'failed', page && wrenMcp?.shownPages.has(page) ? { page } : undefined);
            }
          } else if (kind === 'tool_call_update') {
            const status = u.status as string;
            if (status === 'completed' || status === 'failed') {
              const out = toolOutput(u);
              const id = String(u.toolCallId);
              const page = status !== 'failed' && writer.tools?.get(id)?.data.name === 'task.show_page' ? /\(page ([0-9a-f-]{36})\)/.exec(out)?.[1] : undefined;
              await writer.toolEnd(id, out, status === 'failed', page && wrenMcp?.shownPages.has(page) ? { page } : undefined);
            }
          } else if (kind === 'plan') {
            const entries = (u.entries as { content: string; status: string }[]) ?? [];
            await run.store.append('plan', { items: entries.map((e) => ({ text: e.content, status: e.status === 'completed' ? 'done' : e.status === 'in_progress' ? 'in_progress' : 'pending' })) }, 'done');
          }
        } else if (msg.method === 'session/request_permission' && msg.id !== undefined) {
          const p = msg.params ?? {};
          const call = (p.toolCall ?? {}) as { toolCallId?: string; title?: string; kind?: string; rawInput?: Record<string, unknown>; locations?: { path: string }[] };
          const options = (p.options ?? []) as { optionId: string; kind: string }[];
          // The ACP kind and locations are Grok's own report; for kind "other" only the title is known, which
          // isn't a tool name, so that call is one Wren can't check (A-D3).
          const t = call.kind && call.kind !== 'other' && KIND_TO_TOOL[call.kind] ? toolFor(call) : { name: 'grok.tool', args: call.rawInput ?? {}, paths: (call.locations ?? []).map((l) => l.path).filter(Boolean) };
          const d = await decide(run, writer, { callId: String(call.toolCallId ?? `perm-${Date.now()}`), name: t.name, args: t.args, title: String(call.title ?? t.name), paths: t.paths }, inFolders);
          const opt = options.find((o) => o.kind === (d.allow ? 'allow_once' : 'reject_once')) ?? options.find((o) => (d.allow ? o.kind.startsWith('allow') : o.kind.startsWith('reject')));
          send({ jsonrpc: '2.0', id: msg.id, result: opt ? { outcome: { outcome: 'selected', optionId: opt.optionId } } : { outcome: { outcome: 'cancelled' } } });
        } else if (msg.id !== undefined && msg.method) {
          // We don't offer client filesystem/terminal capabilities.
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Not supported by Wren' } } as RpcMsg);
        }
      })
      .catch(() => {});
  });

  let sessionId = '';
  let abortTimer: NodeJS.Timeout | undefined;
  const onAbort = () => {
    if (sessionId) send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    // Grok normally ends the turn itself; if it doesn't (or it's still starting), stop it, and whatever
    // it was asked ends with it.
    abortTimer = setTimeout(() => void stopEngine(proc).finally(() => failAll(new Error('Stopped by the user.'))), 3000);
  };
  run.signal.addEventListener('abort', onAbort, { once: true });
  if (run.signal.aborted) {
    // Stopped before Grok even started: nothing is sent to it (W-122).
    failAll(new Error('Stopped by the user.'));
    void stopEngine(proc);
  }

  try {
    const init = await request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'wren', title: 'Wren', version: '0.1.0' } }, SETUP_MS);
    const methods = new Set(((init.authMethods ?? []) as { id: string }[]).map((m) => m.id));
    if (!methods.has('cached_token')) throw new Error('Grok Build is not signed in. Run `grok login` in a terminal.');
    await request('authenticate', { methodId: 'cached_token', _meta: { headless: true } }, SETUP_MS);
    const mcpServers =
      wrenMcp && approveScript
        ? [{ name: 'wren', command: process.execPath, args: [approveScript], env: Object.entries(wrenMcp.serverEnv).map(([name, value]) => ({ name, value })) }]
        : [];
    if (run.resumeId) {
      try {
        // Replaying a long conversation takes longer than the other steps.
        await request('session/load', { sessionId: run.resumeId, cwd: run.cwd, mcpServers }, LOAD_MS);
        sessionId = run.resumeId;
      } catch (e) {
        if (gone) throw e; // Grok itself stopped or hung, rather than not knowing that session
        sessionId = '';
      }
    }
    if (!sessionId) {
      const s = await request('session/new', { cwd: run.cwd, mcpServers }, SETUP_MS);
      sessionId = String(s.sessionId);
      await run.saveResumeId(sessionId);
    }
    const extraNotes = [...(!run.allow.shell ? ['Terminal access is turned off on this computer.'] : []), ...wrenEngineNotes(run, !!wrenMcp)];
    const header = [run.instructions ? `Instructions from the user for you as the agent "${run.agentName}": ${run.instructions}` : '', ...extraNotes].filter(Boolean).join('\n');
    const prompt = `${header ? `${header}\n\n` : ''}${run.prompt}`;
    // Attached images as ACP image blocks. Grok 1.0.46 reads them though it reports promptCapabilities.image
    // false (checked); a version that refuses them gets the prompt again without them, and is told why.
    const images = (run.images ?? []).map((i) => ({ type: 'image', mimeType: i.mime, data: i.data }));
    let res: Record<string, unknown>;
    promptWork = 0;
    try {
      res = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }, ...images] });
    } catch (e) {
      // Only a prompt refused as invalid input before anything happened is asked again: once Grok has
      // replied, planned or called a tool, repeating the prompt could repeat its effects (W-123).
      if (!images.length || gone || run.signal.aborted || (e as { code?: number }).code !== -32602 || promptWork > 0) throw e;
      const note = `\n\n[The user attached ${images.length === 1 ? 'an image' : `${images.length} images`}, but this version of Grok Build couldn’t receive ${images.length === 1 ? 'it' : 'them'}.]`;
      res = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt + note }] });
    }
    await new Promise((r) => setTimeout(r, 300));
    await chain;
    const finalText = writer.currentText || lastAgentText;
    await writer.endMessage();
    if (run.signal.aborted || res.stopReason === 'cancelled') return { kind: 'cancelled', steps, midTurn: promptWork > 0 };
    if (res.stopReason === 'refusal') return { kind: 'completed', result: 'Grok declined to continue this task.', steps };
    return { kind: 'completed', result: finalText || 'Done.', steps: steps || 1 };
  } catch (e) {
    await chain;
    await writer.endMessage();
    if (run.signal.aborted) return { kind: 'cancelled', steps, midTurn: promptWork > 0 };
    const msg = (e as Error).message;
    // The plan's usage limit ("You hit your weekly limit.", "out of credits"): the task waits instead of failing.
    // Grok Build doesn't say when the limit resets, so the user resumes it.
    if (/hit your (?:\w+ )*limit|usage limit|out of credits/i.test(msg)) {
      return { kind: 'paused', steps, limit: { error: `Grok Build: ${msg}`.slice(0, 1500), code: 'grok_usage_limit', midTurn: promptWork > 0 } };
    }
    const hint = /login|auth|token|401/i.test(msg + stderr) ? ' Open a terminal and run `grok login` with your xAI account.' : '';
    return { kind: 'failed', error: `Grok Build: ${msg}${hint}`.slice(0, 1500), code: 'engine_error', steps };
  } finally {
    if (abortTimer) clearTimeout(abortTimer);
    // Each step on its own, so one failing can't skip the others (W-137).
    attempt(() => bridge.close());
    wrenMcp?.close();
    attempt(() => rmSync(pluginDir, { recursive: true, force: true }));
    run.signal.removeEventListener('abort', onAbort);
    attempt(() => rl.close());
    attempt(() => proc.stdin.end());
    // Grok exits once its input ends; what's left of it is stopped before the run reports how it ended.
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
    await finishEngine(proc, writer).catch(() => {});
  }
}

/** Run one clean-up step; a failure doesn't stop the next. */
function attempt(f: () => void) {
  try {
    f();
  } catch {
    /* the others still run */
  }
}
