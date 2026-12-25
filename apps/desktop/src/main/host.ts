import { desktopCapturer, screen } from 'electron';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, sep } from 'node:path';
import { taskSecretEnv, type ImageRef, type ToolCallData, type ToolContext, type ToolHost, type ToolResult } from '@wren/core';
import { fetchReadable } from '@wren/core/net';
import { BrowserController, registerSelectors } from '@wren/core/browser/controller';
import type { BrowserContext } from 'playwright-core';
import { deviceJson } from './api';
import { beforeWrite } from './changes';
import { uploadArtifact } from './upload';
import { dataDir, type Policy } from './config';
import { listConfined, readConfined, TooLarge, writeConfined } from './confined';
import { allowedRoots, confinePath } from './paths';
import { performOpen, planOpen } from './open';
import { bornOf, ended, external, killTree, tracked, treeAlive, windowsProcesses, type Proc } from './proctree';
import { jobs, kill, release, stop, type Job } from './jobs';
import { spawnContained } from './winjob';
import { hasSeatbelt, makeRunTemp, seatbeltProfile } from './sandbox';
import { dockerEnv } from './docker-broker';
import { agentEnv, toolEnv } from './shellenv';
import { currentProgramTrust } from './trust';

// Tool host for runs on this computer. Everything is confined to the folders
// the user allowed in this app's Settings (a policy the server can't change),
// read afresh for every action so a change in Settings applies at once.
// On macOS shell commands and file reads/writes additionally run inside a
// Seatbelt sandbox that only permits those folders (plus toolchains for
// commands) and blocks credential stores.

const MAX_OUT = 60_000;

interface AgentBrowser {
  controller: BrowserController;
  close: () => Promise<void>;
  /** Its own process, as the browser reported it at launch; null if unknown (then only Playwright's own close confirms it). */
  proc: Proc | null;
}

let browserCtl: AgentBrowser | null = null;
/** Agent browsers Playwright saw close but whose processes weren't seen gone yet; closeBrowser stops them too. */
const strayBrowsers = new Set<Proc>();

export class LocalHost implements ToolHost {
  readonly runtime = 'desktop' as const;
  readonly imageCache = new Map<string, { mime: string; data: string }>();

  constructor(
    private readonly currentPolicy: () => Policy,
    private readonly runId: string,
    private readonly lease: string,
  ) {}

  private get policy(): Policy {
    return this.currentPolicy();
  }

  // -------------------------------------------------------- paths

  private roots(): string[] {
    return allowedRoots(this.policy.folders);
  }

  /** Resolve a path and require its real target to be inside an allowed folder (symlinks included). */
  resolvePath(p: string): string {
    return confinePath(p, this.roots());
  }

  private read(p: string, max: number) {
    return readConfined(p, this.roots(), dataDir(), max);
  }

  private write(p: string, content: string) {
    beforeWrite(this.runId, p); // kept as it was, so the user can put it back
    return writeConfined(p, Buffer.from(content), this.roots(), dataDir());
  }

  async riskContext(name: string, args: Record<string, unknown>) {
    const unsandboxed = !hasSeatbelt();
    if (name === 'computer.shell') return { unsandboxed, trustedProgram: await currentProgramTrust(this.roots()) };
    if ((name === 'browser.click' || name === 'browser.type' || name === 'browser.press') && browserCtl) {
      // A key press acts on whatever has focus, so describe that element.
      const ref = name === 'browser.press' ? '@focused' : typeof args.ref === 'string' ? args.ref : '';
      const r = ref ? await browserCtl.controller.act({ action: 'describe', ref, tab: this.runId }) : null;
      if (r?.target) return { browserTarget: r.target };
    }
    if (name === 'computer.write_file' && typeof args.path === 'string') {
      try {
        return { fileExists: existsSync(this.resolvePath(args.path)) };
      } catch {
        return { fileExists: false };
      }
    }
    return {};
  }

  // -------------------------------------------------------- dispatch

  async execute(name: string, args: Record<string, unknown>, ctx: ToolContext, resume?: ToolCallData['background']): Promise<ToolResult | { yield: true }> {
    const s = (k: string) => (typeof args[k] === 'string' ? (args[k] as string) : '');
    switch (name) {
      case 'web.fetch': {
        // Stop ends it at any step, the address lookup included (W-196).
        const r = await fetchReadable(s('url'), { guard: true, maxChars: Number(args.max_chars) || 40000, signal: ctx.signal });
        return { output: r.output, isError: r.status >= 400 };
      }
      case 'github.request':
        // Stop (or a lost lease) aborts the request; the server reads the run again before it calls GitHub (W-194).
        return deviceJson<ToolResult>(`/api/device/runs/${this.runId}/github`, { method: s('method') || 'GET', path: s('path'), body: args.body }, { lease: this.lease, signal: ctx.signal });
      case 'computer.shell':
        if (!this.policy.shell) return { output: 'Terminal access is turned off on this computer (Wren → Settings → This computer).', isError: true };
        return this.shell(s('command'), s('cwd'), Number(args.timeout_sec) || 120, !!args.background, ctx, resume);
      case 'computer.shell_status':
        return this.jobStatus(s('job_id'), Math.min(Number(args.wait_sec) || 0, 600), ctx);
      case 'computer.shell_stop':
        return this.stopJob(s('job_id'));
      case 'computer.read_file': {
        const p = this.resolvePath(s('path'));
        if (!existsSync(p)) return { output: `File not found: ${p}`, isError: true };
        let buf: Buffer;
        try {
          buf = await this.read(p, 8 * 1024 * 1024);
        } catch (e) {
          if (e instanceof TooLarge) return { output: 'File is larger than 8 MB; use the terminal to inspect it.', isError: true };
          throw e;
        }
        if (buf.includes(0)) return { output: `${p} looks like a binary file (${buf.byteLength} bytes).`, isError: true };
        const lines = buf.toString('utf8').split('\n');
        const start = Math.max(1, Number(args.offset) || 1);
        const limit = Math.min(Number(args.limit) || 400, 2000);
        const slice = lines.slice(start - 1, start - 1 + limit);
        const more = start - 1 + slice.length < lines.length ? `\n[lines ${start}-${start + slice.length - 1} of ${lines.length}]` : '';
        return { output: slice.map((l, i) => `${String(start + i).padStart(5)}  ${l}`).join('\n') + more };
      }
      case 'computer.write_file': {
        const p = this.resolvePath(s('path'));
        await this.write(p, s('content'));
        return { output: `Wrote ${Buffer.byteLength(s('content'))} bytes to ${p}.` };
      }
      case 'computer.edit_file': {
        const p = this.resolvePath(s('path'));
        if (!existsSync(p)) return { output: `File not found: ${p}`, isError: true };
        const text = (await this.read(p, 16 * 1024 * 1024)).toString('utf8');
        const count = text.split(s('old_text')).length - 1;
        if (!s('old_text') || count === 0) return { output: 'old_text was not found in the file.', isError: true };
        if (count > 1) return { output: `old_text appears ${count} times; include more context so it is unique.`, isError: true };
        await this.write(p, text.replace(s('old_text'), () => s('new_text')));
        return { output: `Edited ${p}.` };
      }
      case 'computer.list_files': {
        const root = this.resolvePath(s('path') || '.');
        const depth = Math.max(1, Math.min(3, Number(args.depth) || 1));
        const out = await listConfined(root, depth, this.roots(), dataDir());
        return { output: out.join('\n') || '(empty)' };
      }
      case 'computer.share_file': {
        const p = this.resolvePath(s('path'));
        if (!existsSync(p)) return { output: `File not found: ${p}`, isError: true };
        let data: Buffer;
        try {
          // The server takes files up to 50 MB (device artifacts), so nothing larger is read in (W-191).
          data = await this.read(p, 50 * 1024 * 1024);
        } catch (e) {
          if (e instanceof TooLarge) return { output: `${p} is larger than 50 MB, the most a shared file can be. Compress it or share a smaller part.`, isError: true };
          throw e;
        }
        const a = await this.upload(data, s('name') || p.split(sep).pop() || 'file', 'file');
        return { output: `Shared "${a.name}" (${a.size} bytes) with the user.`, artifacts: [{ id: a.id, name: a.name }] };
      }
      case 'computer.open': {
        // Shown by Wren itself, never by a command (the sandbox stops `open`): see open.ts.
        const plan = planOpen(s('target'), args.reveal === true, this.roots(), dataDir());
        if ('error' in plan) return { output: plan.error, isError: true };
        return performOpen(plan);
      }
      case 'screen.capture':
        return this.captureScreen();
    }
    if (name.startsWith('browser.')) {
      if (!this.policy.browser) return { output: 'Browser use is turned off on this computer.', isError: true };
      return this.browser(name.slice(8), args, ctx.expect);
    }
    // Stop (or a lost lease) aborts the request, and with it the server's call if it isn't sent yet (W-190).
    if (name.startsWith('mcp_')) return deviceJson<ToolResult>(`/api/device/runs/${this.runId}/mcp`, { name, args }, { lease: this.lease, signal: ctx.signal });
    return { output: `Tool ${name} is not available on this computer.`, isError: true };
  }

  // -------------------------------------------------------- shell

  private sandboxProfile(): string {
    return seatbeltProfile(this.roots(), dataDir(), undefined, [], this.runId);
  }

  private async spawnShell(command: string, cwd: string, secrets?: Record<string, string>): Promise<ChildProcess> {
    // A minimal environment, never Wren's own (it may hold tokens or startup hooks): see agentEnv(). The task's
    // secrets (task.request_secret) are added by their own names without clobbering existing OS/engine vars.
    const env = agentEnv(process.env, await toolEnv());
    const existing = new Set(Object.keys(env).map((k) => (process.platform === 'win32' ? k.toLowerCase() : k)));
    for (const [k, v] of Object.entries(taskSecretEnv(secrets))) {
      const key = process.platform === 'win32' ? k.toLowerCase() : k;
      if (!existing.has(key)) env[k] = v;
    }
    if (process.platform === 'win32') {
      // The command first puts itself in a Job Object, so whatever it starts ends with it (winjob.ts).
      return spawnContained(command, cwd, env);
    }
    if (hasSeatbelt()) {
      // The run's own temp folder, the one place outside the allowed folders where its sockets work (sandbox.ts).
      const temp = makeRunTemp(this.runId);
      // Docker through Wren's broker (docker-broker.ts): the real socket is out of the sandbox's reach.
      Object.assign(env, { TMPDIR: `${temp}/`, TMUX_TMPDIR: temp }, await dockerEnv(this.runId, temp, () => this.roots(), dataDir()));
      // Not a login shell: startup files stay unread (and unreadable); PATH and toolchain
      // variables come from toolEnv() instead.
      return tracked(spawn('/usr/bin/sandbox-exec', ['-p', this.sandboxProfile(), '/bin/bash', '-c', command], { cwd, env, detached: true }));
    }
    return tracked(spawn('/bin/bash', ['-c', command], { cwd, env, detached: true }));
  }

  private async shell(command: string, cwd: string, timeoutSec: number, background: boolean, ctx: ToolContext, resume?: ToolCallData['background']): Promise<ToolResult | { yield: true }> {
    let id = resume?.kind === 'job' ? resume.handle : '';
    // Only this task's own job (W-186): another task's, even with its id, is as good as gone.
    let job = id ? jobs.get(id) : undefined;
    if (job && job.runId !== this.runId) job = undefined;
    if (id && !job) return { output: 'The command was interrupted (Wren restarted while it was running).', isError: true };
    if (!job) {
      if (!command.trim()) return { output: 'Empty command.', isError: true };
      const dir = this.resolvePath(cwd || '.');
      id = randomUUID().slice(0, 8);
      const proc = await this.spawnShell(command, dir, ctx.env);
      const j: Job = { proc, out: '', exit: null, started: Date.now(), runId: this.runId };
      const add = (b: Buffer) => {
        j.out += b.toString('utf8');
        if (j.out.length > MAX_OUT * 2) j.out = j.out.slice(-MAX_OUT);
      };
      proc.stdout?.on('data', add);
      proc.stderr?.on('data', add);
      proc.on('close', (code) => {
        j.exit = code ?? 1;
        if (j.stopping) void release(id, j);
      });
      proc.on('error', (e) => {
        j.out += `\n${e.message}`;
        j.exit = 127;
      });
      jobs.set(id, j);
      job = j;
      if (background) return { output: `Started background job ${id}. Check it with computer.shell_status.`, meta: { job: id } };
      await ctx.checkpoint({ kind: 'job', handle: id, startedAt: j.started });
    }
    const limit = Math.min(Math.max(timeoutSec, 5), 1800) * 1000;
    for (;;) {
      if (job.exit !== null) {
        void release(id, job);
        return { output: `exit code ${job.exit}\n${tail(job.out) || '(no output)'}`, isError: job.exit !== 0 };
      }
      if (Date.now() - job.started > limit) {
        void kill(job.proc);
        return { output: `Timed out after ${Math.round(limit / 1000)}s (stopped).\n${tail(job.out, 6000)}`, isError: true };
      }
      if (ctx.signal?.aborted) {
        void kill(job.proc);
        return { output: 'Stopped.', isError: true };
      }
      if (Date.now() > ctx.deadline - 3000) return { yield: true };
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  private async jobStatus(id: string, waitSec: number, ctx: ToolContext): Promise<ToolResult> {
    const job = jobs.get(id);
    // Another task's job is not this task's to read or release (W-186).
    if (!job || job.runId !== this.runId) return { output: 'Unknown or finished job id.', isError: true };
    const until = Math.min(Date.now() + waitSec * 1000, ctx.deadline - 3000);
    while (job.exit === null && Date.now() < until && !ctx.signal?.aborted) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(t);
          ctx.signal?.removeEventListener('abort', done);
          resolve();
        };
        const t = setTimeout(done, 500);
        if (ctx.signal?.aborted) done();
        else ctx.signal?.addEventListener('abort', done, { once: true });
      });
    }
    if (ctx.signal?.aborted && job.exit === null) return { output: 'Stopped.', isError: true };
    if (job.exit !== null) {
      void release(id, job);
      return { output: `Job ${id} finished with exit code ${job.exit}.\n${tail(job.out)}` };
    }
    return { output: `Job ${id} is still running.\n${tail(job.out, 6000)}` };
  }

  /** Stop one of this task's jobs and what it started (its process group, or tree on Windows); other tasks' are unknown here (W-186). */
  private async stopJob(id: string): Promise<ToolResult> {
    const job = jobs.get(id);
    if (!job || job.runId !== this.runId) return { output: 'Unknown or finished job id.', isError: true };
    const gone = await stop(id, job, 3000);
    const code = job.exit === null ? '' : ` (its command had exited with code ${job.exit})`;
    if (!gone) return { output: `Job ${id} was told to stop, but something it started is still running. Check again with computer.shell_status.\n${tail(job.out, 2000)}`, isError: true };
    return { output: `Stopped job ${id} and everything it started${code}.\n${tail(job.out, 2000)}` };
  }

  // -------------------------------------------------------- browser

  private async controller(): Promise<BrowserController> {
    if (browserCtl) return browserCtl.controller;
    const { chromium, selectors } = await import('playwright-core');
    await registerSelectors(selectors);
    const profile = browserProfile();
    // Installed browsers only: Playwright's own Chromium lives in a cache agents may write (and Wren starts
    // the browser outside any sandbox), so it is never a fallback (W-178).
    const channels = process.platform === 'win32' ? ['msedge', 'chrome'] : ['chrome', 'msedge'];
    let lastErr: unknown;
    for (const channel of channels) {
      try {
        const start = Date.now();
        const context = await chromium.launchPersistentContext(profile, { channel, headless: false, viewport: { width: 1280, height: 800 }, args: ['--no-first-run', '--no-default-browser-check'] });
        const ctl = await adoptContext(context, new BrowserController(context), () => browserProcess(context, start));
        return ctl.controller;
      } catch (e) {
        lastErr = e;
      }
    }
    throw new Error(`Could not open a browser. Install Google Chrome or Microsoft Edge. (${(lastErr as Error)?.message?.split('\n')[0]})`);
  }

  private async browser(action: string, args: Record<string, unknown>, expect?: ToolContext['expect']): Promise<ToolResult> {
    const ctl = await this.controller();
    // `expect` is the element an approval was given for; the controller refuses if the page changed.
    const r = await ctl.act({ ...(args as object), action, tab: this.runId, ...(expect ? { expect } : {}) } as Parameters<BrowserController['act']>[0]);
    if (r.preview) {
      deviceJson(`/api/device/runs/${this.runId}/live`, { image: r.preview, url: r.url, title: r.title }, { lease: this.lease }).catch(() => {});
    }
    const images: ImageRef[] = [];
    if (r.image) {
      const a = await this.upload(Buffer.from(r.image, 'base64'), `screenshot-${Date.now()}.jpg`, 'screenshot');
      this.imageCache.set(a.id, { mime: 'image/jpeg', data: r.image });
      images.push({ artifactId: a.id, mime: 'image/jpeg' });
    }
    const text = r.ok ? r.snapshot ?? (r.image ? `Screenshot of ${r.title ?? ''} (${r.url ?? ''})` : 'Done.') : `Browser error: ${r.error}\n${r.snapshot ?? ''}`;
    return { output: text, isError: !r.ok, images };
  }

  // -------------------------------------------------------- screen + files

  private async captureScreen(): Promise<ToolResult> {
    if (!this.policy.screen) return { output: 'Screen capture is turned off on this computer.', isError: true };
    const { width, height } = screen.getPrimaryDisplay().size;
    const scale = Math.min(1, 1600 / width);
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: Math.round(width * scale), height: Math.round(height * scale) } });
    const img = sources[0]?.thumbnail;
    if (!img || img.isEmpty()) return { output: 'Could not capture the screen. On macOS, allow Wren in System Settings → Privacy & Security → Screen Recording.', isError: true };
    const jpeg = img.toJPEG(70);
    const a = await this.upload(jpeg, `screen-${Date.now()}.jpg`, 'screenshot');
    const data = jpeg.toString('base64');
    this.imageCache.set(a.id, { mime: 'image/jpeg', data });
    return { output: 'Captured the screen.', images: [{ artifactId: a.id, mime: 'image/jpeg' }] };
  }

  private upload(data: Buffer, name: string, kind: 'file' | 'screenshot'): Promise<{ id: string; name: string; size: number }> {
    return uploadArtifact({ runId: this.runId, lease: this.lease, data, name, kind });
  }
}

function tail(s: string, n = 28_000) {
  return s.length > n ? '…' + s.slice(-n) : s;
}

export { killRunJobs, stopAllJobs } from './jobs';

/** The agent browser Wren now owns (what closeBrowser closes). */
export function adoptBrowser<T extends AgentBrowser>(ctl: T): T {
  browserCtl = ctl;
  return ctl;
}

/**
 * Make a launched browser the agent browser, then learn its process (`identify`), waiting for that at most
 * `waitMs`. Whenever it is learnt, even later, and even after the browser closed, it is tracked (W-143).
 */
export async function adoptContext(context: Pick<BrowserContext, 'on' | 'close'>, controller: BrowserController, identify: () => Promise<Proc | null>, waitMs = 20_000): Promise<AgentBrowser> {
  const ctl = adoptBrowser<AgentBrowser>({ controller, close: () => context.close(), proc: null });
  let closed = false;
  context.on('close', () => {
    closed = true;
    if (browserCtl === ctl) browserCtl = null;
    // Playwright saw it close; anything of it still running is stopped by the next closeBrowser.
    if (ctl.proc) keepUntilGone(ctl.proc);
  });
  const found = identify().catch(() => null);
  void found.then((proc) => {
    if (!proc) return;
    ctl.proc = proc;
    if (closed) keepUntilGone(proc);
  });
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([found, new Promise((r) => (timer = setTimeout(r, waitMs)))]);
  clearTimeout(timer);
  return ctl;
}

let closingBrowser: Promise<boolean> | null = null;

/**
 * Close the agent browser; true once it's confirmed closed (or wasn't open). It stays known until then, so
 * a later try (an update retried) checks again instead of finding nothing; callers at the same time share
 * one attempt (W-136). Closed or not by Playwright (within `waitMs`), the browser's own processes are
 * then stopped and checked gone: its process group on macOS, its process tree on Windows (W-138, W-139).
 * Nothing here blocks the main process (W-140), and it never rejects.
 */
export function closeBrowser(waitMs = 15_000): Promise<boolean> {
  if (closingBrowser) return closingBrowser;
  if (!browserCtl && !strayBrowsers.size) return Promise.resolve(true);
  closingBrowser = (async () => {
    let ok = true;
    const ctl = browserCtl;
    if (ctl) {
      const closed = await Promise.race([
        ctl.close().then(
          () => true,
          () => false,
        ),
        new Promise<boolean>((r) => setTimeout(() => r(false), waitMs).unref()),
      ]);
      const gone = ctl.proc ? await stopBrowserProcs(ctl.proc) : closed;
      if (gone) {
        if (browserCtl === ctl) browserCtl = null;
        if (ctl.proc) strayBrowsers.delete(ctl.proc);
      }
      ok = gone;
    }
    for (const p of [...strayBrowsers]) {
      if (await stopBrowserProcs(p)) strayBrowsers.delete(p);
      else ok = false;
    }
    return ok;
  })()
    .catch(() => false)
    .finally(() => {
      closingBrowser = null;
    });
  return closingBrowser;
}

const browserProfile = () => join(dataDir(), 'agent-browser');

/** Track a closed browser's processes until they're seen gone. */
function keepUntilGone(p: Proc) {
  ended(p);
  strayBrowsers.add(p);
  void treeAlive(p).then(
    (alive) => alive || strayBrowsers.delete(p),
    () => {},
  );
}

/**
 * The agent browser's own process, as the browser itself reports it (W-138). Playwright starts it
 * detached, so on macOS it leads its own process group (and session) with every helper it starts.
 */
export async function browserProcess(context: BrowserContext, start: number): Promise<Proc | null> {
  try {
    const browser = context.browser();
    if (!browser) return null;
    const cdp = await browser.newBrowserCDPSession();
    const { processInfo: list } = await cdp.send('SystemInfo.getProcessInfo');
    void cdp.detach().catch(() => {});
    const pid = list.find((p) => p.type === 'browser')?.id;
    return pid ? await ownProcess(pid, start) : null;
  } catch {
    return null;
  }
}

/**
 * Wren's own child process `pid`, known by when it was created (Windows: its creation time; macOS: ps's
 * start time), so a process given its id later is never taken for it (W-144). Null if it isn't Wren's
 * child, or that can't be told.
 */
export async function ownProcess(pid: number, start: number): Promise<Proc | null> {
  if (process.platform === 'win32') {
    const me = (await windowsProcesses())?.find((x) => x.pid === pid);
    return me && me.ppid === process.pid ? external(pid, start, me.created) : null;
  }
  const now = await processState(pid);
  return now.owner === 'wren' ? external(pid, start, now.born) : null;
}

/** Whose child process `pid` is (macOS/Linux) and when it started: Wren's, another program's, gone, or unknown. */
function processState(pid: number): Promise<{ owner: 'wren' | 'other'; born: number } | { owner: 'gone' | 'unknown' }> {
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-o', 'ppid=,lstart=', '-p', String(pid)], { timeout: 5000, env: { ...process.env, LC_ALL: 'C' } }, (err, out) => {
      const m = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(String(out ?? ''));
      const born = m ? Date.parse(m[2]) : NaN;
      if (m && Number.isFinite(born)) return resolve({ owner: Number(m[1]) === process.pid ? 'wren' : 'other', born });
      resolve({ owner: !m && err && (err as { code?: unknown }).code === 1 ? 'gone' : 'unknown' });
    });
  });
}

/** Stop what is left of an agent browser; true once nothing of it is left. */
async function stopBrowserProcs(p: Proc): Promise<boolean> {
  if (process.platform !== 'win32') {
    const now = await processState(p.pid!);
    if (now.owner === 'unknown') return false;
    // Its id now belongs to another process (another program's, or one Wren started later): Wren's browser
    // and its whole group are gone (an id isn't given out while a group of that number has members), and
    // that process isn't the browser's to stop.
    if (now.owner === 'other' || (now.owner === 'wren' && now.born !== bornOf(p))) return true;
  }
  return killTree(p, 2000, 5000).catch(() => false);
}

/** Close a finished run's browser tab (other runs keep theirs). */
export async function closeRunTab(runId: string) {
  if (browserCtl) {
    // A page the task opened that won't close (a popup included) must not keep running: close the browser.
    const r = await browserCtl.controller.act({ action: 'close', tab: runId }).catch(() => ({ ok: false }));
    if (!r.ok) await closeBrowser();
  }
}
