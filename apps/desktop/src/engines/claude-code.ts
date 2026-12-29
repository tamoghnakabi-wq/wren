import type { ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LoopOutcome } from '@wren/core';
import { randomBytes } from 'node:crypto';
import { dataDir } from '../main/config';
import { performOpen, planOpen } from '../main/open';
import { allowedRoots } from '../main/paths';
import { toolEnv } from '../main/shellenv';
import { approvalServerProfile, autorunPaths, enginePrivatePaths, hasSeatbelt } from '../main/sandbox';
import { checkPage, cleanLesson, describeCall, goalProgress, goalUpdate } from '@wren/core';
import { answersThroughWren, appPaths, askThroughWren, claudeSupportsRestricted, cliHelpKnown, decide, effortFlag, finishEngine, removeRunSecrets, secretThroughWren, spawnClaude, startApprovalBridge, stopEngine, TimelineWriter, type EngineRun } from './common';
import { engineProgram } from './program';
import { askArgs } from './wren-mcp';

// Claude Code engine: runs Anthropic's own, unmodified `claude` CLI on this
// computer, signed in by the user through Anthropic's login. Wren never sees
// Claude credentials; it streams the CLI's events into the task timeline and
// answers its permission prompts through a local MCP tool (mcp__wren__approve).

/** Wren's ask_agent tool as Claude Code names it. */
export const ASK_TOOL = 'mcp__wren__ask_agent';
/** Wren's agent_answers tool (what the agents it asked in the background said). */
export const ANSWERS_TOOL = 'mcp__wren__agent_answers';
/** Wren's show_page tool as Claude Code names it. */
export const PAGE_TOOL = 'mcp__wren__show_page';
/** Wren's open tool (computer.open) as Claude Code names it. */
export const OPEN_TOOL = 'mcp__wren__open';
/** Wren's schedule tool (task.schedule) as Claude Code names it. */
export const SCHEDULE_TOOL = 'mcp__wren__schedule';
/** Wren's request_secret tool (task.request_secret) as Claude Code names it. */
export const SECRET_TOOL = 'mcp__wren__request_secret';
/** Wren's add_lesson tool (memory.add_lesson) as Claude Code names it. */
export const LESSON_TOOL = 'mcp__wren__add_lesson';
/** Wren's update_goal tool (task.update_goal) as Claude Code names it. */
export const GOAL_TOOL = 'mcp__wren__update_goal';
/** A target that names a URL scheme (not a Windows drive such as C:\). */
const isLink = (t: string) => /^[a-z][a-z0-9+.-]+:/i.test(t) && !/^[a-z]:[\\/]/i.test(t);

const TOOL_MAP: Record<string, (input: Record<string, unknown>) => { name: string; args: Record<string, unknown>; paths: string[] }> = {
  Bash: (i) => ({ name: 'computer.shell', args: { command: String(i.command ?? '') }, paths: [] }),
  Write: (i) => ({ name: 'computer.write_file', args: { path: String(i.file_path ?? '') }, paths: [String(i.file_path ?? '')] }),
  Edit: (i) => ({ name: 'computer.edit_file', args: { path: String(i.file_path ?? '') }, paths: [String(i.file_path ?? '')] }),
  MultiEdit: (i) => ({ name: 'computer.edit_file', args: { path: String(i.file_path ?? '') }, paths: [String(i.file_path ?? '')] }),
  NotebookEdit: (i) => ({ name: 'computer.edit_file', args: { path: String(i.notebook_path ?? '') }, paths: [String(i.notebook_path ?? '')] }),
  Read: (i) => ({ name: 'computer.read_file', args: { path: String(i.file_path ?? '') }, paths: [String(i.file_path ?? '')] }),
  Glob: (i) => ({ name: 'computer.list_files', args: { path: String(i.path ?? '.') }, paths: i.path ? [String(i.path)] : [] }),
  Grep: (i) => ({ name: 'computer.list_files', args: { path: String(i.path ?? '.') }, paths: i.path ? [String(i.path)] : [] }),
  WebFetch: (i) => ({ name: 'web.fetch', args: { url: String(i.url ?? '') }, paths: [] }),
  WebSearch: (i) => ({ name: 'web.fetch', args: { url: `search: ${String(i.query ?? '')}` }, paths: [] }),
  // Wren's own tool (its MCP helper): asking another of the user's agents, shown like the agent loop's.
  [ASK_TOOL]: (i) => ({ name: 'task.ask_agent', args: askArgs(i), paths: [] }),
  [ANSWERS_TOOL]: (i) => ({ name: 'task.agent_answers', args: i.wait === false ? { wait: false } : {}, paths: [] }),
  // Showing a page: the step keeps the title and the page's size; the page itself is kept as a file.
  [PAGE_TOOL]: (i) => ({ name: 'task.show_page', args: { title: String(i.title ?? '').slice(0, 120), html: `[${Math.ceil(String(i.html ?? '').length / 1024)} KB of HTML]` }, paths: [] }),
  // A task for later: approved every time, like the agent loop's.
  [SCHEDULE_TOOL]: (i) => ({ name: 'task.schedule', args: { when: String(i.when ?? ''), task: String(i.task ?? ''), ...(i.title ? { title: String(i.title) } : {}) }, paths: [] }),
  // Asking for a secret: the card in the task; the value never goes to the CLI's answer.
  [SECRET_TOOL]: (i) => ({ name: 'task.request_secret', args: { name: String(i.name ?? ''), why: String(i.why ?? '') }, paths: [] }),
  // The agent's own notes and the user's goal: kept by Wren, nothing of the computer's.
  [LESSON_TOOL]: (i) => ({ name: 'memory.add_lesson', args: { lesson: String(i.lesson ?? '').slice(0, 300) }, paths: [] }),
  [GOAL_TOOL]: (i) => ({ name: 'task.update_goal', args: { steps: Array.isArray(i.steps) ? i.steps.slice(0, 30) : [], ...(typeof i.status === 'string' ? { status: i.status } : {}) }, paths: [] }),
  // Showing the user a file or link: rated and approved like Wren's own computer.open; a file is checked as a path.
  [OPEN_TOOL]: (i) => {
    const target = String(i.target ?? '');
    return { name: 'computer.open', args: { target, reveal: i.reveal === true }, paths: isLink(target) ? [] : [target] };
  },
};

/**
 * Built-in tools a Wren agent gets in Claude Code (restricted mode removes Bash and WebFetch unless named).
 * Its to-do list was TodoWrite; newer versions (2.1.2xx) replaced it with TaskCreate/TaskUpdate/TaskList/TaskGet.
 * Names a version doesn't have are ignored, so both are listed.
 */
const CLAUDE_TOOLS = 'Bash,Read,Write,Edit,Glob,Grep,NotebookEdit,WebFetch,WebSearch,TodoWrite,TaskCreate,TaskUpdate,TaskList,TaskGet,Task';
/**
 * The built-in tools for a run: no Bash at all when terminal access is off. Claude Code runs commands it counts
 * as read-only (`ls`) without asking, so refusing at Wren's prompt alone let them through (A-D6, 0.1.50).
 */
export const claudeTools = (shell: boolean) => (shell ? CLAUDE_TOOLS : CLAUDE_TOOLS.split(',').filter((t) => t !== 'Bash').join(','));
/** Claude Code's own to-do list: shown as the task's plan, not as steps. */
const PLAN_TOOLS = new Set(['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']);
/** The levels `claude --effort` takes. Any other (an agent that came from another brain) keeps Claude Code's own default. */
const CLAUDE_EFFORTS: string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * A path as Claude Code's permission rules write it: "//" + the absolute path (gitignore syntax, so its
 * special characters escaped); on Windows Claude Code matches C:\\Users\\me as /c/Users/me.
 */
export function claudeRulePath(p: string): string {
  const posix = process.platform === 'win32' ? p.replace(/^([A-Za-z]):/, (_, d: string) => '/' + d.toLowerCase()).replace(/\\/g, '/') : p;
  return '/' + posix.replace(/([*?[\]\\!#])/g, '\\$1');
}

/**
 * Deny rules for Claude Code's own file tools, which run in its unsandboxed process and read the working
 * folders without asking (W-177): Wren's data and app, credential stores, other engines' state. Its
 * permission prompts reach Wren's check too, but reads don't prompt. Checked with Claude Code 2.1.300:
 * Read, Grep and Write are refused there, also through a link.
 */
export function claudeDenyRules(paths: string[], writeOnly: string[] = []): string[] {
  const rules = (p: string, kinds: string[]) => {
    const r = claudeRulePath(p);
    return kinds.flatMap((k) => [`${k}(${r})`, `${k}(${r}/**)`]);
  };
  return [...paths.flatMap((p) => rules(p, ['Read', 'Edit'])), ...writeOnly.flatMap((p) => rules(p, ['Edit']))];
}

/** What the run's setup means for the agent, so it doesn't try what can't work here (0.1.50 review). */
function engineNotes(run: EngineRun): string[] {
  const notes: string[] = [];
  if (!run.allow.shell) notes.push('Terminal access is turned off on this computer, so you have no Bash tool.');
  else if (hasSeatbelt()) notes.push("Your commands run in Wren's sandbox: they can't open apps, files or web pages (`open`), script other apps (AppleScript) or reach other apps' services, so don't retry those. Keep temporary files and sockets in $TMPDIR. Docker works through Wren (DOCKER_HOST is set): containers may mount the allowed folders, but not other folders of this Mac or the Docker socket, and can't be privileged.");
  notes.push("To show the user a file or web page on their screen, use Wren's open tool (mcp__wren__open).");
  notes.push("When you need an API key, password or other secret, ask for it with Wren's request_secret tool (mcp__wren__request_secret), never in a message. To do something later on your own (a reminder the user asks for), use Wren's schedule tool (mcp__wren__schedule); the user approves it.");
  notes.push("When you work out something about how to work here that a later task should know (a convention, a quirk of a tool or site, a mistake not to repeat), write it in your playbook with Wren's add_lesson tool (mcp__wren__add_lesson). If your context names a goal this task is for, keep its steps current with Wren's update_goal tool (mcp__wren__update_goal).");
  return notes;
}

/**
 * Credentials files in a project (.env and the like): Claude Code's own Read opens files in the working folders
 * without asking, so these go to its permission prompt, which is Wren's check (`decide`: critical, as for
 * read_file; a .env.example is low and goes through). Checked with Claude Code 2.1.322 in restricted mode: a
 * .env read without the rule, refused at the prompt with it (A-P4 follow-up, 0.1.50 review).
 */
export const CREDENTIAL_ASK_RULES = ['.env', '.env.*', '.envrc', '.npmrc', '.netrc', '.pypirc', '.git-credentials', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', '*credentials*.json', '*credentials*.yaml', '*credentials*.yml', '*credentials*.toml', 'credentials', '*.keychain', '*.keychain-db'].map((n) => `Read(**/${n})`);

function mapTool(name: string, input: Record<string, unknown>) {
  const m = TOOL_MAP[name];
  if (m) return m(input);
  return { name: name.startsWith('mcp__') ? `mcp_${name.slice(5)}` : `claude.${name}`, args: input, paths: [] as string[] };
}

function titleFor(name: string, input: Record<string, unknown>): string {
  switch (name) {
    case 'Bash':
      return `Run \`${String(input.command ?? '').slice(0, 120)}\``;
    case 'Read':
      return `Read ${input.file_path}`;
    case 'Write':
      return `Write ${input.file_path}`;
    case 'Edit':
    case 'MultiEdit':
      return `Edit ${input.file_path}`;
    case 'Glob':
      return `Find ${input.pattern}`;
    case 'Grep':
      return `Search for ${String(input.pattern ?? '').slice(0, 60)}`;
    case 'WebFetch':
      return `Fetch ${input.url}`;
    case 'WebSearch':
      return `Search the web: ${String(input.query ?? '').slice(0, 80)}`;
    case 'TodoWrite':
      return 'Update plan';
    case 'Task':
    case 'Agent':
      return `Delegate: ${String(input.description ?? '').slice(0, 80)}`;
    case ANSWERS_TOOL:
      return describeCall('task.agent_answers', {});
    case ASK_TOOL:
      return describeCall('task.ask_agent', { agent: String(input.agent ?? ''), question: String(input.question ?? '') });
    case PAGE_TOOL:
      return describeCall('task.show_page', { title: String(input.title ?? '') });
    case OPEN_TOOL:
      return describeCall('computer.open', { target: String(input.target ?? ''), reveal: input.reveal === true });
    case SCHEDULE_TOOL:
      return describeCall('task.schedule', { when: String(input.when ?? ''), task: String(input.task ?? ''), title: String(input.title ?? '') });
    case SECRET_TOOL:
      return describeCall('task.request_secret', { name: String(input.name ?? '').trim() });
    case LESSON_TOOL:
      return describeCall('memory.add_lesson', { lesson: String(input.lesson ?? '') });
    case GOAL_TOOL:
      return describeCall('task.update_goal', {});
    default:
      return name;
  }
}

type PlanResult = {
  success?: boolean;
  task?: { id?: unknown; subject?: unknown; status?: unknown };
  tasks?: { id?: unknown; subject?: unknown; status?: unknown }[];
};

/**
 * Apply a finished task-list call to the plan; true when it changed. TaskCreate adds what it made; TaskUpdate
 * applies only when Claude Code says it succeeded (a missing task answers success: false, not an error);
 * TaskList replaces the plan with Claude Code's own list, TaskGet refreshes one item (shapes from 2.1.294).
 */
export function applyPlanResult(todo: Map<string, { text: string; status: string }>, call: { name: string; input: Record<string, unknown> }, out: PlanResult | undefined, text: string): boolean {
  const str = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : undefined);
  const put = (t: { id?: unknown; subject?: unknown; status?: unknown }) => {
    const id = str(t.id);
    if (!id) return false;
    const prev = todo.get(id);
    todo.set(id, { text: str(t.subject) ?? prev?.text ?? `Task ${id}`, status: str(t.status) ?? prev?.status ?? 'pending' });
    return true;
  };
  switch (call.name) {
    case 'TaskCreate': {
      const id = str(out?.task?.id) ?? /Task #(\w+) created/.exec(text)?.[1];
      return id ? put({ id, subject: call.input.subject ?? call.input.description, status: 'pending' }) : false;
    }
    case 'TaskUpdate': {
      const id = str(call.input.taskId);
      if (out?.success !== true || !id) return false;
      if (call.input.status === 'deleted') return todo.delete(id);
      return put({ id, subject: call.input.subject, status: call.input.status });
    }
    case 'TaskList': {
      if (!Array.isArray(out?.tasks)) return false;
      todo.clear();
      for (const t of out.tasks) put(t);
      return true;
    }
    case 'TaskGet':
      return out?.task ? put(out.task) : false;
  }
  return false;
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : '')).join('\n');
  return JSON.stringify(content ?? '');
}

export async function runClaudeCode(run: EngineRun, inFolders: (p: string) => boolean, approveScript: string): Promise<LoopOutcome> {
  const found = await engineProgram('claude-code', run.folders);
  if (!found) return { kind: 'failed', error: 'Claude Code isn’t installed on this computer. Install it (code.claude.com), run `claude` once and sign in with your Claude account, then try again.', code: 'engine_missing', steps: 0 };
  if ('untrusted' in found) return { kind: 'failed', error: `Wren won't start Claude Code: ${found.untrusted}. Claude Code runs outside the sandbox, so Wren starts only the program its own installer put in place (code.claude.com), where no agent can change it.`, code: 'engine_untrusted', steps: 0 };
  const cli = found.program; // the file just checked, never the name looked up again
  if (!claudeSupportsRestricted(cli)) {
    // A probe that failed says nothing about the version (a busy moment, a slow first start after an update).
    if (!cliHelpKnown(cli)) return { kind: 'failed', error: 'Wren couldn’t read which options this Claude Code has (`claude --help` failed or took over 20 seconds). Try again in a minute; if it keeps happening, run `claude --help` in Terminal to see what’s wrong.', code: 'engine_unreadable', steps: 0 };
    return { kind: 'failed', error: 'This version of Claude Code is too old for Wren. Update it (run `claude update` in Terminal), then try again.', code: 'engine_outdated', steps: 0 };
  }

  const writer = new TimelineWriter(run.store, 'claude-code', run.model === 'default' ? 'Claude Code' : run.model);
  run.store.usageSource = 'claude-code';

  // Local endpoint the MCP approval tool (and ask_agent and show_page) calls back into.
  const asked = new Map<string, number>();
  // Pages kept in this run: a show_page result names one, and only these are shown as pages in the timeline.
  const shownPages = new Set<string>();
  // Opens Claude Code's own permission prompt already approved (each used once by the open that follows it), so
  // an open is asked about once; an open that comes without a prompt is decided when it arrives.
  const allowedOpens: string[] = [];
  const openKey = (a: Record<string, unknown>) => JSON.stringify([String(a.target ?? ''), a.reveal === true]);
  // The same for tasks for later: approved at the permission prompt, used once by the schedule call that follows.
  const allowedSchedules: string[] = [];
  const scheduleKey = (a: Record<string, unknown>) => JSON.stringify([String(a.when ?? ''), String(a.task ?? ''), String(a.title ?? '')]);
  const bridge = await startApprovalBridge(
    async ({ tool_name, input, tool_use_id, signal }) => {
      // Wren's own ask_agent needs no approval: the server decides which agents this one may ask.
      if (tool_name === ASK_TOOL || tool_name === ANSWERS_TOOL) return run.askable?.length ? { allow: true } : { allow: false, message: 'Asking other agents isn’t available here.' };
      // Showing a page needs none either: it runs sandboxed in Wren, with nothing of the user's.
      if (tool_name === PAGE_TOOL) return { allow: true };
      // Asking for a secret is the user's own card: they answer it there.
      if (tool_name === SECRET_TOOL) return { allow: true };
      // The agent's playbook and the user's goal are Wren's own records: nothing on the computer changes.
      if (tool_name === LESSON_TOOL) return { allow: true };
      if (tool_name === GOAL_TOOL) return run.goal ? { allow: true } : { allow: false, message: 'This task isn’t for one of the user’s goals.' };
      const m = mapTool(tool_name, input);
      const d = await decide(run, writer, { callId: tool_use_id ?? `perm-${Date.now()}`, name: m.name, args: m.args, title: titleFor(tool_name, input), paths: m.paths.filter(Boolean) }, inFolders, signal);
      if (d.allow && tool_name === OPEN_TOOL) allowedOpens.push(openKey(m.args));
      if (d.allow && tool_name === SCHEDULE_TOOL) allowedSchedules.push(scheduleKey(m.args));
      return d;
    },
    undefined,
    run.askable?.length ? (req) => askThroughWren(run, writer, req, asked) : undefined,
    async ({ title, html, signal }) => {
      if (run.signal.aborted || signal.aborted) return { text: 'Stopped by the user.', isError: true };
      const page = checkPage({ title, html });
      if ('error' in page) return { text: page.error, isError: true };
      try {
        const a = await run.store.savePage(page);
        shownPages.add(a.id);
        return { text: `Shown to the user as the page "${page.title}" (page ${a.id}).` };
      } catch (e) {
        return { text: `The page couldn’t be kept: ${(e as Error).message}`, isError: true };
      }
    },
    async ({ target, reveal, signal }) => {
      const m = mapTool(OPEN_TOOL, { target, reveal });
      const at = allowedOpens.indexOf(openKey(m.args));
      if (at >= 0) allowedOpens.splice(at, 1);
      else {
        const d = await decide(run, writer, { callId: `perm-${randomBytes(6).toString('hex')}`, name: m.name, args: m.args, title: titleFor(OPEN_TOOL, m.args), paths: m.paths.filter(Boolean) }, inFolders, signal);
        if (!d.allow) return { text: d.message ?? 'Not allowed.', isError: true };
      }
      if (run.signal.aborted || signal.aborted) return { text: 'Stopped by the user.', isError: true };
      // The folders allowed now (the profile's are fixed for the run, these may have been narrowed since).
      const plan = planOpen(target, reveal, allowedRoots(run.folders), dataDir());
      if ('error' in plan) return { text: plan.error, isError: true };
      if (plan.kind !== 'url' && !inFolders(plan.path)) return { text: `${plan.path} is outside the folders allowed on this computer.`, isError: true };
      const r = await performOpen(plan);
      return { text: r.output, isError: !!r.isError };
    },
    {
      onAnswers: run.askable?.length ? (req) => answersThroughWren(run, writer, req) : undefined,
      onSchedule: async ({ when, task, title, signal }) => {
        const m = mapTool(SCHEDULE_TOOL, { when, task, title });
        const at = allowedSchedules.indexOf(scheduleKey(m.args));
        if (at >= 0) allowedSchedules.splice(at, 1);
        else {
          const d = await decide(run, writer, { callId: `perm-${randomBytes(6).toString('hex')}`, name: m.name, args: m.args, title: titleFor(SCHEDULE_TOOL, m.args), paths: [] }, inFolders, signal);
          if (!d.allow) return { text: d.message ?? 'Not allowed.', isError: true };
        }
        if (run.signal.aborted || signal.aborted) return { text: 'Stopped by the user.', isError: true };
        try {
          const r = await run.store.schedule({ when, task, ...(title ? { title } : {}) });
          return 'error' in r ? { text: r.error, isError: true } : { text: `Set: “${r.name}” starts on its own at ${r.at}, as a new task for you with that message. The user can see and change it in Schedules.` };
        } catch (e) {
          return { text: `It couldn’t be set: ${(e as Error).message}`, isError: true };
        }
      },
      onSecret: (req) => secretThroughWren(run, writer, req),
      onLesson: async ({ lesson, signal }) => {
        if (run.signal.aborted || signal.aborted) return { text: 'Stopped by the user.', isError: true };
        const line = cleanLesson(lesson);
        if (!line) return { text: 'No lesson given.', isError: true };
        try {
          const r = await run.store.addLesson(line);
          return r === 'added' ? { text: 'Added to your playbook.' } : r === 'duplicate' ? { text: 'That’s already in your playbook.' } : { text: 'Your playbook is full (8,000 characters). Ask the user to tidy it on your page in Wren before adding more.', isError: true };
        } catch (e) {
          return { text: `It couldn’t be written: ${(e as Error).message}`, isError: true };
        }
      },
      onGoal: async ({ args, signal }) => {
        if (run.signal.aborted || signal.aborted) return { text: 'Stopped by the user.', isError: true };
        if (!run.goal) return { text: 'This task isn’t for one of the user’s goals.', isError: true };
        const u = goalUpdate(args);
        try {
          const r = await run.store.updateGoal(u);
          return 'error' in r ? { text: r.error, isError: true } : { text: `Goal updated: ${goalProgress(u.steps)}${u.status === 'done' ? ', marked done' : ''}.` };
        } catch (e) {
          return { text: `It couldn’t be updated: ${(e as Error).message}`, isError: true };
        }
      },
    },
  );

  // Everything acquired from here on (the bridge, the private folder, the CLI and its Stop handler) is
  // released in the finally, each step on its own, so one failing can't skip the others (W-131).
  let privateDir = '';
  let spawned: ChildProcess | undefined;
  let abortHandler: (() => void) | undefined;
  try {
    privateDir = join(dataDir(), 'approvals', run.runId);
    // The bridge's address and token stay in a private folder of Wren's data folder, which commands can't
    // read: not on Claude Code's command line or in any environment, which other processes can read (W-121).
    // The approval server gets a sandbox profile that can read that folder (see SHELL_PREFIX).
    mkdirSync(privateDir, { recursive: true, mode: 0o700 });
    const approvalFile = join(privateDir, 'approval.json');
    writeFileSync(approvalFile, JSON.stringify({ url: bridge.url, token: bridge.token, askable: run.askable ?? [], goal: !!run.goal }), { mode: 0o600 });
    const serverEnv: Record<string, string> = { ELECTRON_RUN_AS_NODE: '1', WREN_APPROVAL_FILE: approvalFile };
    if (hasSeatbelt()) serverEnv.WREN_APPROVAL_SB = approvalServerProfile(allowedRoots(run.folders), dataDir(), appPaths(approveScript), privateDir, undefined, run.runId);
    const mcpFile = join(privateDir, 'mcp.json');
    writeFileSync(mcpFile, JSON.stringify({ mcpServers: { wren: { command: process.execPath, args: [approveScript], env: serverEnv } } }), { mode: 0o600 });
    // --settings still applies in restricted mode (the user's own settings files don't). The user's PATH
    // folders are among what it may not change, so they are read first.
    await toolEnv();
    const settingsFile = join(privateDir, 'settings.json');
    // Plus no edits to what runs programs later outside the sandbox (shell startup files, its own settings and hooks).
    // With terminal access off, Bash is also denied outright, in case a version or a subagent offers it anyway.
    const deny = [...claudeDenyRules(enginePrivatePaths('claude-code', dataDir()), autorunPaths(undefined, allowedRoots(run.folders))), ...(run.allow.shell ? [] : ['Bash'])];
    writeFileSync(settingsFile, JSON.stringify({ permissions: { deny, ask: CREDENTIAL_ASK_RULES } }), { mode: 0o600 });
    const args = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-prompt-tool',
      'mcp__wren__approve',
      // Restricted: the user's own settings files (allow rules, hooks) don't apply and the file tools
      // stay inside the working folders; only Wren's MCP server is loaded.
      '--restricted',
      '--tools',
      claudeTools(run.allow.shell),
      '--strict-mcp-config',
      '--mcp-config',
      mcpFile,
      '--settings',
      settingsFile,
      '--append-system-prompt',
      [`You are working for the user through Wren as the agent "${run.agentName}".`, ...engineNotes(run), run.instructions].join(' ').slice(0, 20000),
    ];
    if (run.model && run.model !== 'default') args.push('--model', run.model);
    const effort = run.effort && CLAUDE_EFFORTS.includes(run.effort) && effortFlag('claude-code', cli);
    if (effort) args.push(effort, run.effort!);
    for (const f of run.folders.slice(1)) args.push('--add-dir', f);
    if (run.resumeId) args.push('--resume', run.resumeId);

    if (run.signal.aborted) {
      return { kind: 'cancelled', steps: 0 };
    }
    const proc = await spawnClaude(cli, args, run, approveScript);
    spawned = proc;
    proc.stdin.on('error', () => {});
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    // Watch for Stop before Claude Code gets the prompt; a Stop that came meanwhile stops it at once (W-122).
    const onAbort = () => void stopEngine(proc);
    abortHandler = onAbort;
    run.signal.addEventListener('abort', onAbort, { once: true });
    if (run.signal.aborted) onAbort();
    // Attached images go in the same message, as Anthropic image blocks (stream-json input, checked with 2.1.294).
    const content = run.images?.length
      ? [{ type: 'text', text: run.prompt }, ...run.images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mime, data: i.data } }))]
      : run.prompt;
    if (!run.signal.aborted) proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');

    let stderr = '';
    proc.stderr.on('data', (c: string) => (stderr = (stderr + c).slice(-4000)));
    // The to-do list from TaskCreate/TaskUpdate, in creation order, becomes the plan panel.
    // A follow-up continues the session's list: start from the plan the last turn left.
    const todo = new Map<string, { text: string; status: string }>(
      (run.plan ?? []).filter((p) => p.id).map((p) => [p.id!, { text: p.text, status: p.status === 'done' ? 'completed' : p.status }]),
    );
    // Task-list calls waiting for their result: the plan changes only on what Claude Code reports done (W-127).
    const planCalls = new Map<string, { name: string; input: Record<string, unknown> }>();
    const showPlan = () =>
      run.store.append('plan', { items: [...todo].map(([id, t]) => ({ id, text: t.text, status: t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'in_progress' : 'pending' })) }, 'done');
    let result: { subtype?: string; result?: string; is_error?: boolean; num_turns?: number; usage?: Record<string, number> } | null = null;
    // A background sub-agent makes the CLI answer twice in one run (a result, then another turn and
    // result when the sub-agent reports back): count every turn's usage, keep the last answer.
    const usage: Record<string, number> = {};
    let turns = 0;
    let savedSession = run.resumeId;
    let turnText = false; // this turn's answer has been written (streamed)
    // The plan's usage limit: Claude Code reports it as a rejected rate_limit_event (with when it resets) and
    // an assistant message marked `error: 'rate_limit'` whose text is the CLI's notice, not an answer.
    let limitHit = false;
    let limitText = '';
    let limitReset: number | undefined;
    let progressed = false; // a tool ran or an answer was written in this run, so the session holds the prompt
    let buf = '';
    let chain = Promise.resolve();
    const handle = async (line: string) => {
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      const type = ev.type as string;
      if (type === 'system' && ev.subtype === 'init' && typeof ev.session_id === 'string') {
        // Each turn starts with one; the session is the same.
        if (ev.session_id !== savedSession) {
          savedSession = ev.session_id;
          await run.saveResumeId(ev.session_id);
        }
      } else if (type === 'rate_limit_event') {
        const info = ev.rate_limit_info as { status?: string; resetsAt?: unknown } | undefined;
        if (info?.status === 'rejected') {
          const at = Number(info.resetsAt);
          if (Number.isFinite(at) && at > 0) limitReset = at < 1e12 ? at * 1000 : at; // seconds (as sent) or ms
        }
      } else if (type === 'stream_event') {
        const e = ev.event as { type?: string; delta?: { type?: string; text?: string } };
        if (e?.type === 'content_block_delta' && e.delta?.type === 'text_delta' && !ev.parent_tool_use_id && e.delta.text) {
          turnText = true;
          progressed = true;
          await writer.textDelta(e.delta.text);
        }
      } else if (type === 'assistant' && !ev.parent_tool_use_id && ev.error === 'rate_limit') {
        limitHit = true;
        const content = ((ev.message as { content?: unknown[] })?.content ?? []) as { type: string; text?: string }[];
        limitText = content.filter((b) => b.type === 'text' && b.text).map((b) => b.text).join(' ').trim().slice(0, 300);
      } else if (type === 'assistant' && !ev.parent_tool_use_id) {
        const content = ((ev.message as { content?: unknown[] })?.content ?? []) as { type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }[];
        for (const b of content) {
          if (b.type === 'tool_use' || (b.type === 'text' && b.text)) progressed = true;
          if (b.type === 'text' && b.text && !writer.currentText) {
            turnText = true;
            await writer.textDelta(b.text);
          }
          if (b.type === 'tool_use' && b.id && b.name && PLAN_TOOLS.has(b.name)) {
            await writer.endMessage(); // text before and after it stays two messages, as with any tool
            planCalls.set(b.id, { name: b.name, input: b.input ?? {} });
            continue;
          }
          if (b.type === 'tool_use' && b.id && b.name) {
            if (writer.tools.has(b.id)) {
            await writer.endMessage(); // its permission prompt made the step first; the message still ends here (W-132)
            continue;
          }
            if (b.name === 'TodoWrite' && Array.isArray(b.input?.todos)) {
              const items = (b.input!.todos as { content: string; status: string }[]).map((t) => ({ text: t.content, status: t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'in_progress' : 'pending' }));
              await run.store.append('plan', { items }, 'done');
            }
            const m = mapTool(b.name, b.input ?? {});
            // A page's step names its size only: the page itself is kept as a file, never in the timeline.
            await writer.toolStart(b.id, m.name, b.name === PAGE_TOOL ? m.args : (b.input ?? {}), titleFor(b.name, b.input ?? {}));
          }
        }
      } else if (type === 'user') {
        // Sub-agents' results too (parent_tool_use_id set): their calls that needed approval have a step
        // (from the permission prompt) that ends here. The writer ignores ids it has no step for.
        const content = ((ev.message as { content?: unknown[] })?.content ?? []) as { type: string; tool_use_id?: string; content?: unknown; is_error?: boolean }[];
        for (const b of content) {
          if (b.type !== 'tool_result' || !b.tool_use_id) continue;
          const call = planCalls.get(b.tool_use_id);
          if (call) {
            planCalls.delete(b.tool_use_id);
            if (!b.is_error && applyPlanResult(todo, call, ev.tool_use_result as PlanResult | undefined, resultText(b.content))) await showPlan();
            continue;
          }
          const text = resultText(b.content);
          const page = !b.is_error && writer.tools.get(b.tool_use_id)?.data.name === 'task.show_page' ? /\(page ([0-9a-f-]{36})\)/.exec(text)?.[1] : undefined;
          await writer.toolEnd(b.tool_use_id, text, !!b.is_error, page && shownPages.has(page) ? { page } : undefined);
        }
      } else if (type === 'result') {
        result = ev as typeof result;
        for (const [k, v] of Object.entries(result?.usage ?? {})) if (typeof v === 'number') usage[k] = (usage[k] ?? 0) + v;
        turns += result?.num_turns ?? 0;
        // Each turn's answer is its own message (a sub-agent reporting back starts another turn); one
        // that wasn't streamed comes from the result.
        const answer = result && !result.is_error && result.subtype === 'success' && !turnText && !limitHit ? (result.result ?? '') : undefined;
        await writer.endMessage(answer);
        turnText = false;
        proc.stdin.end();
      }
    };
    proc.stdout.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) chain = chain.then(() => handle(line)).catch(() => {});
      }
    });

    const code = await new Promise<number>((resolve) => {
      proc.once('error', (e) => {
        stderr = (stderr + '\n' + e.message).slice(-4000);
        resolve(1);
      });
      proc.once('close', (c) => resolve(c ?? 1));
    });
    await chain;
    const r = result as { subtype?: string; result?: string; is_error?: boolean; num_turns?: number; usage?: Record<string, number> } | null;
    if (r) {
      await run.store
        .recordUsage({ inputTokens: (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0), outputTokens: usage.output_tokens ?? 0, cachedTokens: usage.cache_read_input_tokens ?? 0 }, run.model === 'default' ? 'claude-code' : run.model)
        .catch(() => {});
    }
    if (run.signal.aborted) {
      await writer.endMessage();
      return { kind: 'cancelled', steps: turns, midTurn: progressed };
    }
    // A rejected limit with a turn that still succeeded was carried by extra usage: only an unfinished turn pauses.
    if (limitHit || (limitReset && !(r && !r.is_error && r.subtype === 'success'))) {
      await writer.endMessage();
      const error = `Claude Code: ${limitText || 'your Claude plan’s usage limit was reached.'}`.slice(0, 1500);
      return { kind: 'paused', steps: turns, limit: { error, code: 'claude_usage_limit', ...(limitReset ? { resetAt: limitReset } : {}), midTurn: progressed } };
    }
    if (r && !r.is_error && r.subtype === 'success') {
      await writer.endMessage();
      return { kind: 'completed', result: r.result || 'Done.', steps: turns || 1 };
    }
    await writer.endMessage();
    const err = r?.result || stderr.trim().split('\n').slice(-3).join(' ') || `Claude Code exited with code ${code}.`;
    const hint = /log ?in|authenticat|credential|401|not logged/i.test(err) ? ' Open a terminal, run `claude`, and sign in with your Claude account.' : '';
    return { kind: 'failed', error: `Claude Code: ${err}${hint}`.slice(0, 1500), code: 'engine_error', steps: turns };
  } finally {
    const attempt = (f: () => void) => {
      try {
        f();
      } catch {
        /* the others still run */
      }
    };
    attempt(() => bridge.close());
    if (privateDir) attempt(() => rmSync(privateDir, { recursive: true, force: true }));
    attempt(() => removeRunSecrets(run.runId));
    if (abortHandler) run.signal.removeEventListener('abort', abortHandler);
    // Claude Code has exited (or never started): anything it left running ends with the turn.
    if (spawned) await finishEngine(spawned, writer).catch(() => {});
  }
}

export const APPROVE_SCRIPT_NAME = 'mcp-approve.mjs';
// Unpacked from app.asar so Claude Code can launch it with Electron's Node.
export const approveScriptPath = (distDir: string) => join(distDir.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1').replace(/app\.asar$/, 'app.asar.unpacked'), APPROVE_SCRIPT_NAME);
