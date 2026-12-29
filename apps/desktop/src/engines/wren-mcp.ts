import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkPage, cleanLesson, describeCall, goalProgress, goalUpdate } from '@wren/core';
import { dataDir } from '../main/config';
import { performOpen, planOpen } from '../main/open';
import { allowedRoots } from '../main/paths';
import { answersThroughWren, askThroughWren, decide, secretThroughWren, startApprovalBridge, type EngineRun, type TimelineWriter } from './common';

const isLink = (t: string) => /^[a-z][a-z0-9+.-]+:/i.test(t) && !/^[a-z]:[\\/]/i.test(t);

/**
 * Shared tools-only Wren MCP bridge for engines that route approvals through their own protocol
 * (Codex, Grok Build, OpenCode). Exposes ask_agent, agent_answers, show_page, open, schedule, request_secret,
 * add_lesson, and update_goal — never `approve` (so nothing inside the engine sandbox can
 * self-approve a tool call, W-121).
 */
export interface WrenMcpTools {
  serverEnv: Record<string, string>;
  privateDir: string;
  shownPages: Set<string>;
  close: () => void;
}

export async function startWrenMcpTools(run: EngineRun, writer: TimelineWriter, inFolders: (p: string) => boolean): Promise<WrenMcpTools> {
  const asked = new Map<string, number>();
  const shownPages = new Set<string>();
  const bridge = await startApprovalBridge(
    async () => ({ allow: false, message: 'Approval tool is not supported on this bridge.' }),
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
      const paths = isLink(target) ? [] : [target];
      const args = { target, reveal };
      const d = await decide(run, writer, { callId: `perm-${randomBytes(6).toString('hex')}`, name: 'computer.open', args, title: describeCall('computer.open', args), paths: paths.filter(Boolean) }, inFolders, signal);
      if (!d.allow) return { text: d.message ?? 'Not allowed.', isError: true };
      if (run.signal.aborted || signal.aborted) return { text: 'Stopped by the user.', isError: true };
      const plan = planOpen(target, reveal, allowedRoots(run.folders), dataDir());
      if ('error' in plan) return { text: plan.error, isError: true };
      if (plan.kind !== 'url' && !inFolders(plan.path)) return { text: `${plan.path} is outside the folders allowed on this computer.`, isError: true };
      const r = await performOpen(plan);
      return { text: r.output, isError: !!r.isError };
    },
    {
      onAnswers: run.askable?.length ? (req) => answersThroughWren(run, writer, req) : undefined,
      onSchedule: async ({ when, task, title, signal }) => {
        const args = { when, task, ...(title ? { title } : {}) };
        const d = await decide(run, writer, { callId: `perm-${randomBytes(6).toString('hex')}`, name: 'task.schedule', args, title: describeCall('task.schedule', args), paths: [] }, inFolders, signal);
        if (!d.allow) return { text: d.message ?? 'Not allowed.', isError: true };
        if (run.signal.aborted || signal.aborted) return { text: 'Stopped by the user.', isError: true };
        try {
          const r = await run.store.schedule(args);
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

  const privateDir = join(dataDir(), 'approvals', `${run.runId}-mcp`);
  try {
    mkdirSync(privateDir, { recursive: true, mode: 0o700 });
    const approvalFile = join(privateDir, 'approval.json');
    writeFileSync(approvalFile, JSON.stringify({ url: bridge.url, token: bridge.token, askable: run.askable ?? [], goal: !!run.goal, toolsOnly: true }), { mode: 0o600 });
    return {
      serverEnv: { ELECTRON_RUN_AS_NODE: '1', WREN_APPROVAL_FILE: approvalFile },
      privateDir,
      shownPages,
      close: () => {
        try {
          bridge.close();
        } catch {
          /* best effort */
        }
        try {
          rmSync(privateDir, { recursive: true, force: true });
        } catch {
          /* best effort */
        }
      },
    };
  } catch (e) {
    try {
      bridge.close();
    } catch {
      /* best effort */
    }
    try {
      rmSync(privateDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
    throw e;
  }
}

/** An ask_agent call's arguments as the timeline keeps them. */
export function askArgs(input: Record<string, unknown>): Record<string, unknown> {
  return { agent: String(input.agent ?? ''), question: String(input.question ?? ''), ...(input.follow_up === true ? { follow_up: true } : {}), ...(input.background === true ? { background: true } : {}) };
}

/** Map a Wren MCP tool call (from Codex, Grok Build, or OpenCode) into Wren's standard timeline name/args/title. */
export function mapWrenMcpTool(tool: string, input: Record<string, unknown>): { name: string; args: Record<string, unknown>; title: string } | null {
  switch (tool) {
    case 'ask_agent': {
      const args = askArgs(input);
      return { name: 'task.ask_agent', args, title: describeCall('task.ask_agent', args) };
    }
    case 'agent_answers':
      return { name: 'task.agent_answers', args: input.wait === false ? { wait: false } : {}, title: describeCall('task.agent_answers', {}) };
    case 'show_page': {
      const args = { title: String(input.title ?? '').slice(0, 120), html: `[${Math.ceil(String(input.html ?? '').length / 1024)} KB of HTML]` };
      return { name: 'task.show_page', args, title: describeCall('task.show_page', { title: args.title }) };
    }
    case 'open': {
      const args = { target: String(input.target ?? ''), reveal: input.reveal === true };
      return { name: 'computer.open', args, title: describeCall('computer.open', args) };
    }
    case 'schedule': {
      const args = { when: String(input.when ?? ''), task: String(input.task ?? ''), ...(input.title ? { title: String(input.title) } : {}) };
      return { name: 'task.schedule', args, title: describeCall('task.schedule', args) };
    }
    case 'request_secret': {
      const args = { name: String(input.name ?? '').trim(), why: String(input.why ?? '') };
      return { name: 'task.request_secret', args, title: describeCall('task.request_secret', args) };
    }
    case 'add_lesson': {
      const args = { lesson: String(input.lesson ?? '').slice(0, 300) };
      return { name: 'memory.add_lesson', args, title: describeCall('memory.add_lesson', args) };
    }
    case 'update_goal': {
      const args = { steps: Array.isArray(input.steps) ? input.steps.slice(0, 30) : [], ...(typeof input.status === 'string' ? { status: input.status } : {}) };
      return { name: 'task.update_goal', args, title: describeCall('task.update_goal', {}) };
    }
    default:
      return null;
  }
}

/** Concise notes telling an engine about Wren's MCP tools and any extra allowed folders. */
export function wrenEngineNotes(run: EngineRun, hasMcp: boolean): string[] {
  const notes: string[] = [];
  if (run.folders.length > 1) notes.push(`You may also work in these allowed folders: ${run.folders.slice(1).join(', ')}.`);
  if (hasMcp) {
    notes.push("You have Wren's MCP tools on the `wren` server: `open` (show a file or web page on the user's screen), `show_page` (render a self-contained HTML chart/table/dashboard in the task), `request_secret` (ask the user for an API key/password in a private card — never ask in chat), `schedule` (set a one-off task for later, after approval), and `add_lesson` (save a durable playbook note).");
    if (run.askable?.length) notes.push('You can also work with other Wren agents: `ask_agent` (set `follow_up` to write back to one you asked before, `background` to carry on meanwhile) and `agent_answers`.');
    if (run.goal) notes.push("Keep the user's goal steps current with `update_goal`.");
  }
  return notes;
}

export const WREN_MCP_TOOL_NAMES = new Set(['ask_agent', 'agent_answers', 'show_page', 'open', 'schedule', 'request_secret', 'add_lesson', 'update_goal']);
