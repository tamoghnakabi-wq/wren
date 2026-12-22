import readline from 'node:readline';
import type { LoopOutcome } from '@wren/core';
import { hasSeatbelt } from '../main/sandbox';
import { decide, finishEngine, spawnEngine, stopEngine, TimelineWriter, type EngineRun } from './common';
import { engineProgram } from './program';
import { mapWrenMcpTool, startWrenMcpTools, WREN_MCP_TOOL_NAMES, wrenEngineNotes, type WrenMcpTools } from './wren-mcp';

// OpenCode engine: drives OpenCode's official `opencode acp` Agent Client
// Protocol mode, using whichever providers/accounts the user has already
// signed into in OpenCode (`opencode auth login`, OpenCode Zen, etc.).
// OPENCODE_CONFIG_CONTENT makes OpenCode ask before every tool (and refuse shell
// commands when terminal access is off), whatever the user's own OpenCode settings
// allow, and project configs aren't loaded at all; every permission prompt becomes
// a Wren approval, and on macOS the whole process tree runs inside Wren's
// Seatbelt sandbox.

interface RpcMsg {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message?: string; code?: number };
}

const KIND_TO_TOOL: Record<string, string> = {
  execute: 'computer.shell',
  edit: 'computer.edit_file',
  delete: 'computer.shell',
  move: 'computer.shell',
  read: 'computer.read_file',
  search: 'computer.list_files',
  fetch: 'web.fetch',
  think: 'task.update_plan',
  other: 'opencode.tool',
};

const WORK = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan']);
const SETUP_MS = 60_000;
const LOAD_MS = 180_000;

/** All path-like values in an OpenCode tool input plus ACP locations. */
function openCodePaths(input: Record<string, unknown>, locations?: { path?: string }[]): string[] {
  const out: string[] = [];
  for (const loc of locations ?? []) if (typeof loc?.path === 'string' && loc.path) out.push(loc.path);
  for (const k of ['path', 'filePath', 'file_path', 'absolute_path', 'target_file', 'target_directory', 'dir_path', 'directory', 'cwd', 'root', 'search_path']) {
    if (typeof input[k] === 'string' && input[k]) out.push(input[k] as string);
  }
  if (Array.isArray(input.paths)) {
    for (const p of input.paths) if (typeof p === 'string' && p) out.push(p);
  }
  return [...new Set(out)];
}

/**
 * Map an ACP tool call to Wren's policy vocabulary.
 * For `forDecision = true`, missing required fields (command on execute, path on edit/read) or `kind: 'other'`
 * become `opencode.tool` (rated high -> always asks the user), while preserving all extracted paths so Wren
 * blocks private, autorun, or out-of-folder targets.
 */
export function openCodeToolFor(
  call: { kind?: string; title?: string; rawInput?: Record<string, unknown>; locations?: { path?: string }[] },
  forDecision = false,
  allowShell = true,
): { name: string; args: Record<string, unknown>; paths: string[] } {
  const kind = call.kind ?? 'other';
  const input = call.rawInput ?? {};
  const paths = openCodePaths(input, call.locations);
  const command =
    typeof input.command === 'string'
      ? input.command
      : Array.isArray(input.command) && input.command.every((w) => typeof w === 'string')
        ? (input.command as string[]).join(' ')
        : undefined;

  if (!KIND_TO_TOOL[kind] || kind === 'other') {
    return { name: 'opencode.tool', args: input, paths };
  }
  const name = KIND_TO_TOOL[kind]!;
  if (name === 'computer.shell') {
    const cmd = command?.trim() || (kind === 'delete' && paths.length ? `rm ${paths.join(' ')}` : '');
    if (forDecision && !cmd && allowShell) return { name: 'opencode.tool', args: input, paths };
    return { name: 'computer.shell', args: { command: cmd || String(call.title ?? '') }, paths };
  }
  if (name === 'computer.edit_file' || name === 'computer.read_file') {
    if (forDecision && !paths.length) return { name: 'opencode.tool', args: input, paths };
    return { name, args: { path: paths[0] ?? '' }, paths };
  }
  if (name === 'computer.list_files') {
    return { name, args: { path: paths[0] ?? '' }, paths };
  }
  if (name === 'web.fetch') {
    return { name, args: { url: String(input.url ?? input.query ?? call.title ?? '') }, paths };
  }
  return { name, args: input, paths };
}

function toolOutput(u: Record<string, unknown>): string {
  const content = (u.content as { type: string; content?: { text?: string }; text?: string }[] | undefined) ?? [];
  return content.map((c) => c.content?.text ?? c.text ?? '').join('\n') || (typeof u.rawOutput === 'string' ? u.rawOutput : JSON.stringify(u.rawOutput ?? ''));
}

/** What OpenCode must ask about in a Wren run: everything. */
export function openCodePermissions(allowShell: boolean, multiFolder = false): Record<string, 'ask' | 'deny'> {
  return {
    '*': 'ask',
    bash: allowShell ? 'ask' : 'deny',
    edit: 'ask',
    write: 'ask',
    patch: 'ask',
    multiedit: 'ask',
    webfetch: 'ask',
    websearch: 'ask',
    // When multiple folders are allowed in Wren Settings, route external_directory through Wren's decide() + Seatbelt
    // instead of blocking everything outside folders[0].
    external_directory: multiFolder ? 'ask' : 'deny',
    doom_loop: 'ask',
  };
}

/**
 * The inline OpenCode config enforced for a Wren run. `permission` alone isn't enough: rules the user gave one
 * of their agents ("build may run anything") come after it and win, and so did earlier "always allow" answers,
 * so commands ran with no approval, even with terminal access off (2026-12-22 audit). `policies` (OpenCode 2)
 * outranks both for every agent; OpenCode 1 ignores that key, so its built-in agents get the rules by name.
 */
export function openCodeConfigContent(allowShell: boolean, multiFolder = false): string {
  const permission = openCodePermissions(allowShell, multiFolder);
  return JSON.stringify({
    permission,
    agent: { build: { permission }, general: { permission } },
    policies: [
      { action: 'experimental.tool.auto', resource: '*', effect: 'deny' }, // never without asking
      ...(allowShell ? [] : [{ action: 'tool.use', resource: 'shell:*', effect: 'deny' }]),
    ],
  });
}

export async function runOpenCode(run: EngineRun, inFolders: (p: string) => boolean, approveScript?: string): Promise<LoopOutcome> {
  const found = await engineProgram('opencode', run.folders);
  if (!found) return { kind: 'failed', error: 'OpenCode isn’t installed on this computer. Install it (opencode.ai) and sign in to a provider (`opencode auth login`), then try again.', code: 'engine_missing', steps: 0 };
  if ('untrusted' in found) return { kind: 'failed', error: `Wren won't start OpenCode: ${found.untrusted}. Wren starts only the program its own installer put in place (opencode.ai), where no agent can change it.`, code: 'engine_untrusted', steps: 0 };
  const cli = found.program; // the file just checked, never the name looked up again

  if (run.signal.aborted) return { kind: 'cancelled', steps: 0 };
  const writer = new TimelineWriter(run.store, 'opencode', run.model === 'default' ? 'OpenCode' : run.model);
  run.store.usageSource = 'opencode';

  let wrenMcp: WrenMcpTools | null = null;
  let proc: Awaited<ReturnType<typeof spawnEngine>>;
  try {
    if (approveScript) wrenMcp = await startWrenMcpTools(run, writer, inFolders);
    const extraEnv: NodeJS.ProcessEnv = {
      OPENCODE_CONFIG_CONTENT: openCodeConfigContent(run.allow.shell, run.folders.length > 1),
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      // A project's own OpenCode config can name programs to start. The first name is v2's; v1 knows only the second.
      OPENCODE_CONFIG_PROJECT_DISABLE: '1',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      // OpenCode 1 lays this over every config: the user's own must not loosen Wren's.
      OPENCODE_PERMISSION: JSON.stringify(openCodePermissions(run.allow.shell, run.folders.length > 1)),
    };
    proc = await spawnEngine('opencode', cli, ['acp'], run, approveScript ?? '', extraEnv, wrenMcp ? [wrenMcp.privateDir] : []);
  } catch (e) {
    wrenMcp?.close();
    throw e;
  }

  let stderr = '';
  proc.stderr.on('data', (c) => (stderr = (stderr + c).slice(-4000)));
  const rl = readline.createInterface({ input: proc.stdout });
  const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  const openRequests = new Map<string, AbortController>();
  let nextId = 1;
  let steps = 0;
  let replayingUntil: number | null = null;
  let promptWork = 0;
  let lastAgentText = '';
  let lastUsage: { inputTokens: number; outputTokens: number; cachedTokens: number } | null = null;
  let gone: Error | null = null;

  const failAll = (e: Error) => {
    gone ??= e;
    for (const ac of openRequests.values()) ac.abort();
    openRequests.clear();
    for (const [id, p] of pending) {
      pending.delete(id);
      p.reject(gone);
    }
  };
  proc.on('close', (code) => failAll(new Error(stderr.trim() || `opencode exited (${code})`)));
  proc.on('error', (e) => failAll(e));
  proc.stdin.on('error', (e) => failAll(new Error(`Couldn't talk to opencode: ${e.message}`)));
  const exited = new Promise<void>((r) => proc.once('close', () => r()));

  const send = (m: RpcMsg) => {
    if (!gone) proc.stdin.write(JSON.stringify(m) + '\n');
  };
  const request = (method: string, params: Record<string, unknown>, timeoutMs?: number) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      if (gone) return reject(gone);
      const id = nextId++;
      if (method === 'session/load') replayingUntil = id;
      const timer = timeoutMs ? setTimeout(() => failAll(new Error(`OpenCode didn’t answer (${method}).`)), timeoutMs) : undefined;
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
      if (Number(msg.id) === replayingUntil) replayingUntil = null;
      const p = pending.get(Number(msg.id));
      if (!p) return;
      pending.delete(Number(msg.id));
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message ?? 'ACP error'), { code: msg.error.code }));
      else p.resolve(msg.result ?? {});
      return;
    }
    if (replayingUntil !== null && msg.method === 'session/update') return;
    const kind = (msg.params?.update as { sessionUpdate?: string } | undefined)?.sessionUpdate;
    if (msg.method === 'session/request_permission' || (msg.method === 'session/update' && kind && WORK.has(kind))) promptWork++;
    chain = chain
      .then(async () => {
        if (msg.method === 'session/update') {
          const u = (msg.params?.update ?? {}) as Record<string, unknown>;
          const updateKind = u.sessionUpdate as string;
          if (updateKind === 'agent_message_chunk') {
            const c = u.content as { type?: string; text?: string };
            if (c?.type === 'text') {
              await writer.textDelta(c.text ?? '');
              if (writer.currentText) lastAgentText = writer.currentText;
            }
          } else if (updateKind === 'tool_call') {
            steps++;
            const rawInput = (u.rawInput as Record<string, unknown>) ?? {};
            const wrenMatch = wrenMcp ? /(?:^|[\s:])(?:mcp__)?wren[_:]+([a-z_]+)/i.exec(String(u.title ?? '')) : null;
            const mapped = wrenMatch && WREN_MCP_TOOL_NAMES.has(wrenMatch[1]!) ? mapWrenMcpTool(wrenMatch[1]!, rawInput) : null;
            const t = mapped ? { name: mapped.name, args: mapped.args } : openCodeToolFor(u as never, false, run.allow.shell);
            await writer.toolStart(String(u.toolCallId), t.name, mapped ? mapped.args : (u.rawInput as Record<string, unknown>) ?? t.args, mapped ? mapped.title : String(u.title ?? t.name));
            if (u.status === 'completed' || u.status === 'failed') {
              const out = toolOutput(u);
              const page = u.status !== 'failed' && t.name === 'task.show_page' ? /\(page ([0-9a-f-]{36})\)/.exec(out)?.[1] : undefined;
              await writer.toolEnd(String(u.toolCallId), out, u.status === 'failed', page && wrenMcp?.shownPages.has(page) ? { page } : undefined);
            }
          } else if (updateKind === 'tool_call_update') {
            const status = u.status as string;
            if (status === 'completed' || status === 'failed') {
              const out = toolOutput(u);
              const id = String(u.toolCallId);
              const page = status !== 'failed' && writer.tools?.get(id)?.data.name === 'task.show_page' ? /\(page ([0-9a-f-]{36})\)/.exec(out)?.[1] : undefined;
              await writer.toolEnd(id, out, status === 'failed', page && wrenMcp?.shownPages.has(page) ? { page } : undefined);
            }
          } else if (updateKind === 'usage_update') {
            const usage = (u.usage && typeof u.usage === 'object' ? u.usage : u) as Record<string, unknown>;
            const inputTokens = Number(usage.inputTokens ?? usage.input_tokens ?? 0);
            const outputTokens = Number(usage.outputTokens ?? usage.output_tokens ?? 0);
            const cachedTokens = Number(usage.cachedInputTokens ?? usage.cached_tokens ?? usage.cacheRead ?? 0);
            if (inputTokens > 0 || outputTokens > 0) lastUsage = { inputTokens, outputTokens, cachedTokens };
          } else if (updateKind === 'plan') {
            const entries = (u.entries as { content: string; status: string }[]) ?? [];
            await run.store.append('plan', { items: entries.map((e) => ({ text: e.content, status: e.status === 'completed' ? 'done' : e.status === 'in_progress' ? 'in_progress' : 'pending' })) }, 'done');
          }
        } else if (msg.method === 'session/request_permission' && msg.id !== undefined) {
          const reqKey = String(msg.id);
          const asker = new AbortController();
          openRequests.set(reqKey, asker);
          try {
            const p = msg.params ?? {};
            const call = (p.toolCall ?? {}) as { toolCallId?: string; title?: string; kind?: string; rawInput?: Record<string, unknown>; locations?: { path?: string }[] };
            const options = (p.options ?? []) as { optionId: string; kind: string }[];
            const t = openCodeToolFor(call, true, run.allow.shell);
            const d = await decide(run, writer, { callId: String(call.toolCallId ?? `perm-${Date.now()}`), name: t.name, args: t.args, title: String(call.title ?? t.name), paths: t.paths }, inFolders, asker.signal);
            // Always prefer single-use options (`allow_once`/`reject_once`), never `allow_always`.
            const opt = d.allow
              ? options.find((o) => o.kind === 'allow_once') ?? options.find((o) => o.kind.startsWith('allow') && o.kind !== 'allow_always')
              : options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind.startsWith('reject'));
            send({ jsonrpc: '2.0', id: msg.id, result: opt ? { outcome: { outcome: 'selected', optionId: opt.optionId } } : { outcome: { outcome: 'cancelled' } } });
          } finally {
            openRequests.delete(reqKey);
          }
        } else if (msg.id !== undefined && msg.method) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Not supported by Wren' } });
        }
      })
      .catch(() => {});
  });

  let sessionId = '';
  let abortTimer: NodeJS.Timeout | undefined;
  const onAbort = () => {
    for (const ac of openRequests.values()) ac.abort();
    if (sessionId) send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    abortTimer = setTimeout(() => void stopEngine(proc).finally(() => failAll(new Error('Stopped by the user.'))), 3000);
  };
  run.signal.addEventListener('abort', onAbort, { once: true });
  if (run.signal.aborted) {
    failAll(new Error('Stopped by the user.'));
    void stopEngine(proc);
  }

  try {
    await request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'wren', title: 'Wren', version: '0.1.0' } }, SETUP_MS);
    const mcpServers =
      wrenMcp && approveScript
        ? [{ name: 'wren', command: process.execPath, args: [approveScript], env: Object.entries(wrenMcp.serverEnv).map(([name, value]) => ({ name, value })) }]
        : [];
    if (run.resumeId) {
      try {
        await request('session/load', { sessionId: run.resumeId, cwd: run.cwd, mcpServers }, LOAD_MS);
        sessionId = run.resumeId;
      } catch (e) {
        if (gone) throw e;
        sessionId = '';
      }
    }
    if (!sessionId) {
      const s = await request('session/new', { cwd: run.cwd, mcpServers }, SETUP_MS);
      sessionId = String(s.sessionId);
      await run.saveResumeId(sessionId);
    }
    if (run.model && run.model !== 'default') {
      try {
        await request('session/set_config_option', { sessionId, configId: 'model', value: run.model }, SETUP_MS);
      } catch (e) {
        if (gone) throw e;
        if ((e as { code?: number }).code === -32601) {
          await request('session/set_model', { sessionId, modelId: run.model }, SETUP_MS);
        } else {
          throw e;
        }
      }
    }
    const notes: string[] = [];
    if (!run.allow.shell) notes.push('Terminal access is turned off on this computer.');
    else if (hasSeatbelt()) notes.push("Your commands run in Wren's sandbox: they can't open apps, files or web pages (`open`), script other apps (AppleScript) or reach other apps' services.");
    notes.push(...wrenEngineNotes(run, !!wrenMcp));
    const header = [run.instructions ? `Instructions from the user for you as the agent "${run.agentName}": ${run.instructions}` : `You are working for the user through Wren as the agent "${run.agentName}".`, ...notes].join('\n');
    const prompt = `${header}\n\n${run.prompt}`;
    const images = (run.images ?? []).map((i) => ({ type: 'image', mimeType: i.mime, data: i.data }));
    let res: Record<string, unknown>;
    promptWork = 0;
    try {
      res = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }, ...images] });
    } catch (e) {
      if (!images.length || gone || run.signal.aborted || (e as { code?: number }).code !== -32602 || promptWork > 0) throw e;
      const note = `\n\n[The user attached ${images.length === 1 ? 'an image' : `${images.length} images`}, but this version of OpenCode couldn’t receive ${images.length === 1 ? 'it' : 'them'}.]`;
      res = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt + note }] });
    }
    await new Promise((r) => setTimeout(r, 300));
    await chain;
    const finalText = writer.currentText || lastAgentText;
    await writer.endMessage();
    if (lastUsage) {
      await run.store.recordUsage(lastUsage, run.model === 'default' ? 'opencode' : run.model).catch(() => {});
    }
    if (run.signal.aborted || res.stopReason === 'cancelled') return { kind: 'cancelled', steps, midTurn: promptWork > 0 };
    if (res.stopReason === 'refusal') return { kind: 'completed', result: 'OpenCode declined to continue this task.', steps };
    return { kind: 'completed', result: finalText || 'Done.', steps: steps || 1 };
  } catch (e) {
    await chain;
    await writer.endMessage();
    if (run.signal.aborted) return { kind: 'cancelled', steps, midTurn: promptWork > 0 };
    const msg = (e as Error).message;
    if (/hit your (?:\w+ )*limit|usage limit|rate limit|out of credits|quota exceeded/i.test(msg)) {
      return { kind: 'paused', steps, limit: { error: `OpenCode: ${msg}`.slice(0, 1500), code: 'opencode_usage_limit', midTurn: promptWork > 0 } };
    }
    const hint = /login|auth|token|api.?key|401|unauthorized/i.test(msg + stderr) ? ' Open a terminal and run `opencode auth login` to sign in to a provider.' : '';
    return { kind: 'failed', error: `OpenCode: ${msg}${hint}`.slice(0, 1500), code: 'engine_error', steps };
  } finally {
    if (abortTimer) clearTimeout(abortTimer);
    for (const ac of openRequests.values()) attempt(() => ac.abort());
    openRequests.clear();
    run.signal.removeEventListener('abort', onAbort);
    attempt(() => rl.close());
    attempt(() => proc.stdin.end());
    wrenMcp?.close();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
    await finishEngine(proc, writer).catch(() => {});
  }
}

function attempt(f: () => void) {
  try {
    f();
  } catch {
    /* the others still run */
  }
}
