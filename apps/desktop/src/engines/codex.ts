import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import readline from 'node:readline';
import type { LoopOutcome } from '@wren/core';
import { hasSeatbelt, makeRunTemp } from '../main/sandbox';
import { decide, finishEngine, spawnEngine, stopEngine, TimelineWriter, type EngineRun } from './common';
import { engineProgram } from './program';
import { mapWrenMcpTool, startWrenMcpTools, wrenEngineNotes, type WrenMcpTools } from './wren-mcp';

// Codex engine: drives OpenAI's official `codex` CLI through its documented
// JSON-RPC 2.0 `codex app-server` protocol, authenticated with the user's own
// cached login (`codex login`, ChatGPT plan or OpenAI API key). Wren never
// reads Codex credentials; approval requests come over stdio and become Wren
// approvals, and on macOS the whole process tree runs inside Wren's Seatbelt
// sandbox.

interface RpcMsg {
  jsonrpc?: '2.0';
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message?: string; code?: number };
}

interface TurnOutcome {
  id?: string;
  status?: string;
  error?: { message?: string; codexErrorInfo?: unknown; additionalDetails?: string | null } | null;
}

const CODEX_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);
const SETUP_MS = 60_000;

const IMAGE_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function filePathsFromChanges(changes: unknown): string[] {
  if (!Array.isArray(changes)) return [];
  const out: string[] = [];
  for (const c of changes) {
    const p = asRecord(c).path;
    if (typeof p === 'string' && p) out.push(p);
  }
  return [...new Set(out)];
}

function formatMcpResult(result: unknown): string {
  if (!result || typeof result !== 'object') return '';
  const content = (result as { content?: unknown[] }).content;
  if (Array.isArray(content)) {
    const text = content
      .map((c) => {
        const r = asRecord(c);
        return typeof r.text === 'string' ? r.text : '';
      })
      .filter(Boolean)
      .join('\n');
    if (text) return text;
  }
  return JSON.stringify(result);
}

function codexErrorCode(info: unknown): string {
  if (typeof info === 'string') return info;
  if (info && typeof info === 'object') return Object.keys(info)[0] ?? '';
  return '';
}

function isUsageLimitError(code: string, message: string): boolean {
  if (code === 'usageLimitExceeded' || code === 'rateLimitExceeded' || code === 'sessionBudgetExceeded') return true;
  return /hit your (?:\w+ )*limit|usage limit|rate limit|out of credits|quota exceeded/i.test(message);
}

function permissionPaths(params: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (typeof params.cwd === 'string' && params.cwd) out.push(params.cwd);
  const fs = asRecord(asRecord(params.permissions).fileSystem);
  for (const key of ['read', 'write']) {
    const list = fs[key];
    if (Array.isArray(list)) {
      for (const p of list) if (typeof p === 'string' && p) out.push(p);
    }
  }
  return [...new Set(out)];
}

/** Build the developer instructions passed to Codex for this run. */
function codexInstructions(run: EngineRun, hasMcp = false): string {
  const notes: string[] = [`You are working for the user through Wren as the agent "${run.agentName}".`];
  if (!run.allow.shell) notes.push('Terminal access is turned off on this computer.');
  else if (hasSeatbelt()) notes.push("Your commands run in Wren's sandbox: they can't open apps, files or web pages (`open`), script other apps (AppleScript) or reach other apps' services, so don't retry those. Keep temporary files and sockets in $TMPDIR.");
  notes.push(...wrenEngineNotes(run, hasMcp));
  if (run.instructions) notes.push(run.instructions);
  return notes.join(' ').slice(0, 20_000);
}

/** Extract a reset timestamp (ms) from Codex's additionalDetails if it carries one. */
function codexResetAt(details?: string | null): number | undefined {
  if (!details) return undefined;
  const iso = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/.exec(details)?.[0];
  if (iso) {
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms > Date.now()) return ms;
  }
  const epoch = /(?:resets?_?at|retry_?after_?at|reset_?timestamp)["':=\s]+(\d{10,13})/i.exec(details)?.[1];
  if (epoch) {
    const n = Number(epoch);
    const ms = n < 1e12 ? n * 1000 : n;
    if (Number.isFinite(ms) && ms > Date.now()) return ms;
  }
  return undefined;
}

export async function runCodex(run: EngineRun, inFolders: (p: string) => boolean, approveScript?: string): Promise<LoopOutcome> {
  const found = await engineProgram('codex', run.folders);
  if (!found) return { kind: 'failed', error: 'Codex isn’t installed on this computer. Install it (`npm install -g @openai/codex` or the Codex app), run `codex login` with your ChatGPT or OpenAI account, then try again.', code: 'engine_missing', steps: 0 };
  if ('untrusted' in found) return { kind: 'failed', error: `Wren won't start Codex: ${found.untrusted}. Wren starts only the program its own installer put in place, where no agent can change it.`, code: 'engine_untrusted', steps: 0 };
  const cli = found.program; // the file just checked, never the name looked up again

  if (run.signal.aborted) return { kind: 'cancelled', steps: 0 };
  const writer = new TimelineWriter(run.store, 'codex', run.model === 'default' ? 'Codex' : run.model);
  run.store.usageSource = 'codex';

  let imageDir = '';
  let wrenMcp: WrenMcpTools | null = null;
  const imageInputs: { type: 'localImage'; path: string }[] = [];
  let proc: Awaited<ReturnType<typeof spawnEngine>>;
  try {
    if (run.images?.length) {
      imageDir = mkdtempSync(join(makeRunTemp(run.runId), 'img-'));
      for (let i = 0; i < run.images.length; i++) {
        const img = run.images[i]!;
        const ext = IMAGE_EXT[img.mime.toLowerCase()] ?? '.img';
        const file = join(imageDir, `image-${i + 1}${ext}`);
        writeFileSync(file, Buffer.from(img.data, 'base64'), { mode: 0o600, flag: 'wx' });
        imageInputs.push({ type: 'localImage', path: file });
      }
    }
    if (approveScript) wrenMcp = await startWrenMcpTools(run, writer, inFolders);
    proc = await spawnEngine('codex', cli, ['app-server'], run, approveScript ?? '', { CODEX_DISABLE_AUTOUPDATE: '1' }, wrenMcp ? [wrenMcp.privateDir] : []);
  } catch (e) {
    wrenMcp?.close();
    if (imageDir) attempt(() => rmSync(imageDir, { recursive: true, force: true }));
    throw e;
  }

  let stderr = '';
  proc.stderr.on('data', (c) => (stderr = (stderr + c).slice(-4000)));
  const rl = readline.createInterface({ input: proc.stdout });
  const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  const openRequests = new Map<string, AbortController>();
  const itemFiles = new Map<string, string[]>();
  let nextId = 1;
  let steps = 0;
  let progressed = false;
  let turnText = false;
  let lastAgentText = '';
  let lastUsage: { inputTokens: number; outputTokens: number; cachedTokens: number } | null = null;
  let threadId = '';
  let turnId = '';

  let resolveTurn!: (t: TurnOutcome) => void;
  let rejectTurn!: (e: Error) => void;
  const turnDone = new Promise<TurnOutcome>((res, rej) => {
    resolveTurn = res;
    rejectTurn = rej;
  });
  let turnSettled = false;

  let gone: Error | null = null;
  const failAll = (e: Error) => {
    gone ??= e;
    for (const ac of openRequests.values()) ac.abort();
    openRequests.clear();
    for (const [id, p] of pending) {
      pending.delete(id);
      p.reject(gone);
    }
    if (!turnSettled) {
      turnSettled = true;
      rejectTurn(gone);
    }
  };
  proc.on('close', (code) => failAll(new Error(stderr.trim() || `codex exited (${code})`)));
  proc.on('error', (e) => failAll(e));
  proc.stdin.on('error', (e) => failAll(new Error(`Couldn't talk to codex: ${e.message}`)));
  const exited = new Promise<void>((r) => proc.once('close', () => r()));

  const send = (m: RpcMsg) => {
    if (!gone) proc.stdin.write(JSON.stringify(m) + '\n');
  };
  const request = (method: string, params: Record<string, unknown>, timeoutMs?: number) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      if (gone) return reject(gone);
      const id = nextId++;
      const timer = timeoutMs ? setTimeout(() => failAll(new Error(`Codex didn’t answer (${method}).`)), timeoutMs) : undefined;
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
    // Response to one of our requests
    if (msg.id !== undefined && !msg.method) {
      const p = pending.get(Number(msg.id));
      if (!p) return;
      pending.delete(Number(msg.id));
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message ?? 'Codex RPC error'), { code: msg.error.code }));
      else p.resolve(msg.result ?? {});
      return;
    }
    // If Codex itself cancelled/resolved a server request, wake its decide() immediately (outside chain!).
    if (msg.method === 'serverRequest/resolved') {
      const rid = msg.params?.requestId;
      if (rid !== undefined && rid !== null) {
        const ac = openRequests.get(String(rid));
        if (ac) {
          openRequests.delete(String(rid));
          ac.abort();
        }
      }
      return;
    }

    chain = chain
      .then(async () => {
        const p = asRecord(msg.params);

        // Server-initiated requests (approvals)
        if (msg.id !== undefined && msg.method) {
          const reqKey = String(msg.id);
          const asker = new AbortController();
          openRequests.set(reqKey, asker);
          try {
            if (msg.method === 'item/commandExecution/requestApproval' || msg.method === 'execCommandApproval') {
              progressed = true;
              const legacy = msg.method === 'execCommandApproval';
              const command = Array.isArray(p.command) ? p.command.map(String).join(' ') : String(p.command ?? '');
              const cwd = typeof p.cwd === 'string' && p.cwd ? p.cwd : undefined;
              const callId = String(p.itemId ?? p.callId ?? `perm-${reqKey}`);
              // Never allow an empty command to look like a low-risk shell call, unless shell is off (always blocked).
              const toolName = !run.allow.shell || command.trim() ? 'computer.shell' : 'codex.command';
              const args: Record<string, unknown> = toolName === 'computer.shell' ? { command, ...(cwd ? { cwd } : {}) } : p;
              const title = command.trim() ? `Run \`${command.slice(0, 120)}\`` : String(p.reason ?? 'Codex command approval');
              const d = await decide(run, writer, { callId, name: toolName, args, title, paths: cwd ? [cwd] : [] }, inFolders, asker.signal);
              if (legacy) {
                send({ jsonrpc: '2.0', id: msg.id, result: { decision: d.allow ? 'approved' : { denied: { rejection: d.message ?? 'Denied by the user.' } } } });
              } else {
                send({ jsonrpc: '2.0', id: msg.id, result: { decision: d.allow ? 'accept' : 'decline' } });
              }
            } else if (msg.method === 'item/fileChange/requestApproval' || msg.method === 'applyPatchApproval') {
              progressed = true;
              const legacy = msg.method === 'applyPatchApproval';
              const callId = String(p.itemId ?? p.callId ?? `perm-${reqKey}`);
              const tracked = legacy ? Object.keys(asRecord(p.fileChanges)) : (itemFiles.get(callId) ?? []);
              const grantRoot = typeof p.grantRoot === 'string' && p.grantRoot ? [p.grantRoot] : [];
              const paths = [...new Set([...tracked, ...grantRoot])];
              // Unknown target paths rate high (`codex.file_change`) so Wren never auto-approves them blind.
              const toolName = paths.length ? 'computer.edit_file' : 'codex.file_change';
              const args: Record<string, unknown> = paths.length ? { path: paths[0], ...(paths.length > 1 ? { paths } : {}) } : p;
              const title = paths.length ? `Edit ${paths.join(', ').slice(0, 120)}` : String(p.reason ?? 'Edit files');
              const d = await decide(run, writer, { callId, name: toolName, args, title, paths }, inFolders, asker.signal);
              if (legacy) {
                send({ jsonrpc: '2.0', id: msg.id, result: { decision: d.allow ? 'approved' : { denied: { rejection: d.message ?? 'Denied by the user.' } } } });
              } else {
                send({ jsonrpc: '2.0', id: msg.id, result: { decision: d.allow ? 'accept' : 'decline' } });
              }
            } else if (msg.method === 'item/permissions/requestApproval') {
              progressed = true;
              const callId = String(p.itemId ?? `perm-${reqKey}`);
              const paths = permissionPaths(p);
              const title = String(p.reason ?? 'Grant additional permissions');
              const d = await decide(run, writer, { callId, name: 'codex.permissions', args: asRecord(p.permissions), title, paths }, inFolders, asker.signal);
              send({ jsonrpc: '2.0', id: msg.id, result: { permissions: d.allow ? asRecord(p.permissions) : {}, scope: 'turn' } });
            } else if (msg.method === 'mcpServer/elicitation/request') {
              // Fail closed: Wren cannot safely fill arbitrary MCP server forms on the user's behalf.
              send({ jsonrpc: '2.0', id: msg.id, result: { action: 'decline', content: null, _meta: null } });
            } else if (msg.method === 'item/tool/requestUserInput') {
              send({ jsonrpc: '2.0', id: msg.id, result: { answers: {} } });
            } else {
              send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Not supported by Wren' } });
            }
          } finally {
            openRequests.delete(reqKey);
          }
          return;
        }

        // Notifications
        switch (msg.method) {
          case 'item/agentMessage/delta': {
            const delta = typeof p.delta === 'string' ? p.delta : '';
            if (delta) {
              turnText = true;
              progressed = true;
              await writer.textDelta(delta);
            }
            break;
          }
          case 'item/fileChange/patchUpdated': {
            const id = String(p.itemId ?? '');
            const paths = filePathsFromChanges(p.changes);
            if (id && paths.length) itemFiles.set(id, [...new Set([...(itemFiles.get(id) ?? []), ...paths])]);
            break;
          }
          case 'item/started': {
            const item = asRecord(p.item);
            const id = String(item.id ?? '');
            const type = String(item.type ?? '');
            if (!id) break;
            if (type === 'commandExecution') {
              steps++;
              progressed = true;
              const command = String(item.command ?? '');
              const cwd = typeof item.cwd === 'string' && item.cwd ? item.cwd : undefined;
              await writer.toolStart(id, 'computer.shell', { command, ...(cwd ? { cwd } : {}) }, `Run \`${command.slice(0, 120)}\``);
            } else if (type === 'fileChange') {
              steps++;
              progressed = true;
              const paths = filePathsFromChanges(item.changes);
              if (paths.length) itemFiles.set(id, paths);
              await writer.toolStart(id, 'computer.edit_file', { path: paths[0] ?? '', ...(paths.length > 1 ? { paths } : {}) }, paths.length ? `Edit ${paths.join(', ').slice(0, 120)}` : 'Edit files');
            } else if (type === 'mcpToolCall') {
              steps++;
              progressed = true;
              const server = String(item.server ?? 'mcp');
              const tool = String(item.tool ?? 'tool');
              const rawArgs = asRecord(item.arguments);
              const mapped = server === 'wren' ? mapWrenMcpTool(tool, rawArgs) : null;
              if (mapped) {
                await writer.toolStart(id, mapped.name, mapped.args, mapped.title);
              } else {
                await writer.toolStart(id, `mcp_${server}__${tool}`, rawArgs, `${server}: ${tool}`);
              }
            } else if (type === 'webSearch') {
              steps++;
              progressed = true;
              const q = String(item.query ?? '');
              await writer.toolStart(id, 'web.fetch', { url: q ? `search: ${q}` : '' }, q ? `Search the web: ${q.slice(0, 80)}` : 'Search the web');
            } else if (type === 'imageView') {
              steps++;
              progressed = true;
              const path = String(item.path ?? '');
              await writer.toolStart(id, 'computer.read_file', { path }, `View ${path || 'image'}`);
            }
            break;
          }
          case 'item/completed': {
            const item = asRecord(p.item);
            const id = String(item.id ?? '');
            const type = String(item.type ?? '');
            if (type === 'agentMessage') {
              const text = typeof item.text === 'string' ? item.text : '';
              if (text) {
                lastAgentText = text;
                progressed = true;
                if (!turnText) await writer.textDelta(text);
              }
              await writer.endMessage();
              turnText = false;
            } else if (id && type === 'commandExecution') {
              const status = String(item.status ?? '');
              const exitCode = typeof item.exitCode === 'number' ? item.exitCode : null;
              const failed = status === 'failed' || status === 'declined' || (exitCode !== null && exitCode !== 0);
              const out = typeof item.aggregatedOutput === 'string' && item.aggregatedOutput ? item.aggregatedOutput : exitCode !== null ? `Exit code ${exitCode}` : status;
              await writer.toolEnd(id, out, failed);
            } else if (id && type === 'fileChange') {
              const status = String(item.status ?? '');
              const failed = status === 'failed' || status === 'declined';
              const changes = Array.isArray(item.changes) ? item.changes : [];
              const summary = changes
                .map((c) => {
                  const r = asRecord(c);
                  const kind = asRecord(r.kind).type ?? 'update';
                  return `${String(kind)} ${String(r.path ?? '')}`.trim();
                })
                .filter(Boolean)
                .join('\n');
              await writer.toolEnd(id, summary || status, failed);
              itemFiles.delete(id);
            } else if (id && type === 'mcpToolCall') {
              const status = String(item.status ?? '');
              const err = asRecord(item.error);
              const failed = status === 'failed' || Object.keys(err).length > 0;
              const out = failed ? String(err.message ?? JSON.stringify(err)) : formatMcpResult(item.result);
              const page = !failed && String(item.server ?? '') === 'wren' && String(item.tool ?? '') === 'show_page' ? /\(page ([0-9a-f-]{36})\)/.exec(out)?.[1] : undefined;
              await writer.toolEnd(id, out, failed, page && wrenMcp?.shownPages.has(page) ? { page } : undefined);
            } else if (id && type === 'webSearch') {
              await writer.toolEnd(id, String(item.query ?? 'Done'), false);
            } else if (id && type === 'imageView') {
              await writer.toolEnd(id, String(item.path ?? 'Viewed'), false);
            }
            break;
          }
          case 'turn/plan/updated': {
            const plan = Array.isArray(p.plan) ? p.plan : [];
            const items = plan.map((s) => {
              const r = asRecord(s);
              const st = String(r.status ?? 'pending');
              return { text: String(r.step ?? ''), status: st === 'completed' ? 'done' : st === 'inProgress' ? 'in_progress' : 'pending' };
            });
            if (items.length) await run.store.append('plan', { items }, 'done');
            break;
          }
          case 'thread/tokenUsage/updated': {
            const u = asRecord(asRecord(p.tokenUsage).last);
            const inputTokens = Number(u.inputTokens ?? 0);
            const outputTokens = Number(u.outputTokens ?? 0);
            const cachedTokens = Number(u.cachedInputTokens ?? 0);
            if (inputTokens > 0 || outputTokens > 0) lastUsage = { inputTokens, outputTokens, cachedTokens };
            break;
          }
          case 'turn/completed': {
            const turn = asRecord(p.turn) as TurnOutcome;
            if (!turnSettled && (!turnId || !turn.id || turn.id === turnId)) {
              turnSettled = true;
              resolveTurn(turn);
            }
            break;
          }
        }
      })
      .catch(() => {});
  });

  let abortTimer: NodeJS.Timeout | undefined;
  const onAbort = () => {
    for (const ac of openRequests.values()) ac.abort();
    if (threadId && turnId) send({ jsonrpc: '2.0', id: nextId++, method: 'turn/interrupt', params: { threadId, turnId } });
    abortTimer = setTimeout(() => void stopEngine(proc).finally(() => failAll(new Error('Stopped by the user.'))), 3000);
  };
  run.signal.addEventListener('abort', onAbort, { once: true });
  if (run.signal.aborted) {
    failAll(new Error('Stopped by the user.'));
    void stopEngine(proc);
  }

  try {
    await request('initialize', { clientInfo: { name: 'wren', title: 'Wren', version: '0.1.0' }, capabilities: {} }, SETUP_MS);
    send({ jsonrpc: '2.0', method: 'initialized', params: {} });

    const modelOpt = run.model && run.model !== 'default' ? run.model : undefined;
    const developerInstructions = codexInstructions(run, !!wrenMcp);
    // On macOS Wren's outer Seatbelt sandbox confines the whole process tree (nested sandbox-exec fails);
    // elsewhere Codex's own sandbox reinforces Wren's approval checks.
    const sandboxMode = hasSeatbelt() ? 'danger-full-access' : run.allow.shell ? 'workspace-write' : 'read-only';
    const sandboxPolicy = hasSeatbelt()
      ? { type: 'externalSandbox', networkAccess: 'enabled' }
      : run.allow.shell
        ? { type: 'workspaceWrite', writableRoots: run.folders, networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
        : { type: 'readOnly', networkAccess: false };
    const threadConfig: Record<string, unknown> = {
      'features.daemon_updates': false,
      ...(!run.allow.shell ? { 'features.shell_tool': false, 'features.unified_exec': false } : {}),
      ...(!run.allow.browser ? { 'features.browser_use': false, 'features.browser_use_external': false } : {}),
      ...(!run.allow.screen ? { 'features.computer_use': false } : {}),
      ...(wrenMcp && approveScript
        ? {
            'mcp_servers.wren.command': process.execPath,
            'mcp_servers.wren.args': [approveScript],
            'mcp_servers.wren.env': wrenMcp.serverEnv,
            'mcp_servers.wren.tool_timeout_sec': 3900,
          }
        : {}),
    };

    if (run.resumeId) {
      try {
        const resumed = await request(
          'thread/resume',
          {
            threadId: run.resumeId,
            cwd: run.cwd,
            ...(modelOpt ? { model: modelOpt } : {}),
            approvalPolicy: 'untrusted',
            approvalsReviewer: 'user',
            sandbox: sandboxMode,
            config: threadConfig,
            developerInstructions,
            excludeTurns: true,
          },
          SETUP_MS,
        );
        threadId = String(asRecord(resumed.thread).id ?? run.resumeId);
      } catch (e) {
        if (gone) throw e;
        threadId = '';
      }
    }
    if (!threadId) {
      const started = await request(
        'thread/start',
        {
          cwd: run.cwd,
          ...(modelOpt ? { model: modelOpt } : {}),
          approvalPolicy: 'untrusted',
          approvalsReviewer: 'user',
          sandbox: sandboxMode,
          config: threadConfig,
          developerInstructions,
        },
        SETUP_MS,
      );
      threadId = String(asRecord(started.thread).id ?? '');
      if (!threadId) throw new Error('Codex didn’t return a thread id.');
      await run.saveResumeId(threadId);
    }

    const effort = run.effort && CODEX_EFFORTS.has(run.effort) ? run.effort : undefined;
    const turnStart = await request(
      'turn/start',
      {
        threadId,
        input: [{ type: 'text', text: run.prompt, text_elements: [] }, ...imageInputs],
        cwd: run.cwd,
        approvalPolicy: 'untrusted',
        approvalsReviewer: 'user',
        sandboxPolicy,
        ...(modelOpt ? { model: modelOpt } : {}),
        ...(effort ? { effort } : {}),
      },
      SETUP_MS,
    );
    turnId = String(asRecord(turnStart.turn).id ?? '');

    const turn = await turnDone;
    await chain;
    const finalText = writer.currentText || lastAgentText;
    await writer.endMessage();
    if (lastUsage) {
      await run.store.recordUsage(lastUsage, run.model === 'default' ? 'codex' : run.model).catch(() => {});
    }
    if (run.signal.aborted || turn.status === 'interrupted') return { kind: 'cancelled', steps };
    if (turn.status === 'failed') {
      const errMsg = turn.error?.message || stderr.trim().split('\n').slice(-3).join(' ') || 'The turn failed.';
      const errCode = codexErrorCode(turn.error?.codexErrorInfo);
      if (isUsageLimitError(errCode, errMsg)) {
        const resetAt = codexResetAt(turn.error?.additionalDetails);
        return { kind: 'paused', steps, limit: { error: `Codex: ${errMsg}`.slice(0, 1500), code: 'codex_usage_limit', ...(resetAt ? { resetAt } : {}), midTurn: progressed } };
      }
      const hint = errCode === 'unauthorized' || /login|auth|token|401|not logged|sign in/i.test(errMsg + stderr) ? ' Open a terminal and run `codex login` with your ChatGPT or OpenAI account.' : '';
      return { kind: 'failed', error: `Codex: ${errMsg}${hint}`.slice(0, 1500), code: 'engine_error', steps };
    }
    return { kind: 'completed', result: finalText || 'Done.', steps: steps || 1 };
  } catch (e) {
    await chain;
    await writer.endMessage();
    if (lastUsage) {
      await run.store.recordUsage(lastUsage, run.model === 'default' ? 'codex' : run.model).catch(() => {});
    }
    if (run.signal.aborted) return { kind: 'cancelled', steps };
    const msg = (e as Error).message;
    if (isUsageLimitError('', msg)) {
      return { kind: 'paused', steps, limit: { error: `Codex: ${msg}`.slice(0, 1500), code: 'codex_usage_limit', midTurn: progressed } };
    }
    const hint = /login|auth|token|401|not logged|sign in/i.test(msg + stderr) ? ' Open a terminal and run `codex login` with your ChatGPT or OpenAI account.' : '';
    return { kind: 'failed', error: `Codex: ${msg}${hint}`.slice(0, 1500), code: 'engine_error', steps };
  } finally {
    if (abortTimer) clearTimeout(abortTimer);
    for (const ac of openRequests.values()) attempt(() => ac.abort());
    openRequests.clear();
    run.signal.removeEventListener('abort', onAbort);
    attempt(() => rl.close());
    attempt(() => proc.stdin.end());
    wrenMcp?.close();
    if (imageDir) attempt(() => rmSync(imageDir, { recursive: true, force: true }));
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
