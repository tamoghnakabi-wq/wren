import { app, dialog, Notification } from 'electron';
import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js';
import {
  messageForAgent,
  approvalNotice,
  approvalText,
  cachedLoader,
  createModelClient,
  ENGINE_SOURCES,
  resolveOpenAIRoute,
  withAttachedText,
  runLoop,
  waitForRetry,
  ScriptedModel,
  toolCatalog,
  visible,
  type AgentTools,
  type ApprovalRequest,
  type AskableAgent,
  type ImageRef,
  type LoadAttachment,
  type LoopOutcome,
  type MessageData,
  type ModelClient,
  type ModelRef,
  type PlanItem,
  type SessionEvent,
  type ToolSpec,
} from '@wren/core';
import { removeRunSecrets } from '../engines/common';
import { planLimits } from './plan-limits';
import { runClaudeCode } from '../engines/claude-code';
import { runCodex } from '../engines/codex';
import { runGrokBuild } from '../engines/grok-build';
import { runOpenCode } from '../engines/opencode';
import { removeRunTemp, removeRunTempSecrets, type Engine } from './sandbox';
import { stopContainersOutside, stopRunDocker } from './docker-broker';
import { deviceJson } from './api';
import { beginChanges, dropChanges, endChanges } from './changes';
import { engineImages, withSkipped } from '../engines/images';
import { detect, type Capabilities } from './capabilities';
import * as chatgpt from './chatgpt';
import { loadDevice, loadPolicy, saveDevice, type Policy } from './config';
import { pendingTurn } from './asks';
import { closeRunTab, killRunJobs, LocalHost } from './host';
import { allowedRoots, isConfined } from './paths';
import { ProxyModelClient, RemoteStore } from './remote';

// Executes the user's runs that target this computer. Work arrives as a
// Realtime "wake" broadcast on this device's own channel plus a heartbeat every
// minute as a fallback. The channel is a public broadcast one whose name is a random
// key only this device and the server know: the wake carries nothing but a reason
// and a time, and only makes the device ask (signed in) for its work.

interface Claim {
  claimed: boolean;
  leaseId: string;
  run: { id: string; sessionId: string; step: number; maxSteps: number; model: ModelRef; trigger: string };
  agent: { id: string; name: string; autonomy: 'careful' | 'balanced' | 'autonomous'; tools: AgentTools; instructions: string };
  mcpTools: ToolSpec[];
  githubConnected: boolean;
  /** The user's other agents this one may ask (servers before 0.1.44 don't send it). */
  askable?: AskableAgent[];
  /** The task is for one of the user's goals (servers before 0.1.56 don't say). */
  goal?: boolean;
}

interface Heartbeat {
  account?: { email?: string; name?: string };
  device: { id: string; name: string };
  settings: { openaiAccess: 'chatgpt' | 'api'; openaiAllowFallback: boolean; openaiKey?: boolean; notifyOnApproval?: boolean };
  /** The user has "plan limits" on for their morning summary, and Wren's copy is hours old. */
  wants?: { planLimits?: boolean };
  /** `asked`: another agent asked this task and waits for its answer. */
  work: { id: string; status: string; cancel: boolean; pause: boolean; leased: boolean; asked?: boolean }[];
}

export interface DesktopNotification {
  title: string;
  body?: string;
  url?: string;
  urgency?: 'normal' | 'critical' | 'low';
  tag?: string;
  approval?: NotifiedApproval;
}

/** An approval that can be answered from its notification. */
export interface NotifiedApproval {
  id: string;
  /** The run on this computer that asks; without it, the page answers (a task that runs elsewhere). */
  runId?: string;
  /** The notification says everything it would do, so Approve is a button on it. */
  whole: boolean;
}

export interface RunnerState {
  connected: boolean;
  running: number;
  lastError?: string;
  account?: { email?: string; name?: string };
  deviceName?: string;
  capabilities?: Capabilities;
}

/** The prompt that carries on a CLI engine's turn a usage limit cut short (its session has the request). */
const CONTINUE_AFTER_LIMIT = 'Your plan’s usage limit stopped you before you finished. It has reset now: carry on with the task where you left off.';
/** The same, when the user wrote meanwhile: their message follows it. */
const CONTINUE_WITH_MESSAGE = 'Your plan’s usage limit stopped you before you finished. It has reset now. The user wrote this since; take it into account as you carry on:';
/** The user paused or stopped the turn after the engine had started on it. Resume carries it on… */
const CONTINUE_AFTER_STOP = 'You were interrupted before you finished. Carry on with the task where you left off.';
/** …and a message says what they want now: the request they stopped isn't sent again as if it were new. */
const FOLLOW_AFTER_STOP = 'The user interrupted you before you finished, then wrote this. Go by it, and return to what you were doing only where it still fits:';

/** Attached text files for this run's messages, through the server (only this run's account's files). */
function attachments(runId: string, lease: string, signal: AbortSignal): LoadAttachment {
  return cachedLoader(async (id) => {
    const r = await deviceJson<{ found: boolean; data?: string }>(`/api/device/runs/${runId}/artifact`, { id }, { lease, signal });
    return r?.found && typeof r.data === 'string' ? new Uint8Array(Buffer.from(r.data, 'base64')) : null;
  });
}

export class DeviceRunner {
  private sb: SupabaseClient | null = null;
  private channel: RealtimeChannel | null = null;
  private timer: NodeJS.Timeout | null = null;
  private active = new Map<string, AbortController>();
  /** Runs driven by a CLI engine (Claude Code, Grok Build). */
  private engineRuns = new Set<string>();
  /** Why a run was stopped by this app (not by the user), reported as its outcome. */
  private stopReasons = new Map<string, string>();
  /** Tasks that worked at the same time as another one. */
  private overlapped = new Set<string>();
  /** Each running task's look at Stop and its lease (its keepalive's), by run id, so a wake can run them at once. */
  private checks = new Map<string, () => void>();
  /** Runs the heartbeat found stopped by the user, so they end cancelled whatever the cut-short call reports. */
  private userStops = new Set<string>();
  /** Engine runs the heartbeat or control check found paused by the user. */
  private userPauses = new Set<string>();
  /** This computer's open approval dialogs (remote approvals off), closed when the notification was answered instead. */
  private prompts = new Map<string, AbortController>();
  /** When this computer last looked up the plan limits for the morning summary. */
  private limitsAt = 0;
  /** Incremented on stop so responses and channel callbacks cannot outlive their link. */
  private generation = 0;
  private ticking = false;
  private again = false;
  /** Set while an update is being installed: no new work is picked up. */
  private suspended = false;
  state: RunnerState = { connected: false, running: 0 };

  constructor(
    private readonly onChange: () => void,
    private readonly onOpenTask: (sessionId: string) => void,
    private readonly onNotify?: (n: DesktopNotification) => void,
  ) {}

  /** Re-detect installed CLIs and local model servers (works even before linking). */
  async refreshCapabilities(): Promise<Capabilities> {
    const caps = await detect(loadPolicy());
    this.state.capabilities = caps;
    this.onChange();
    if (loadDevice() && !this.suspended) void this.tick();
    return caps;
  }

  start() {
    const d = loadDevice();
    if (!d) return;
    this.stop();
    const generation = this.generation;
    this.sb = createClient(d.supabase.url, d.supabase.key, { auth: { persistSession: false, autoRefreshToken: false } });
    this.channel = this.sb
      .channel(d.channel, { config: { broadcast: { self: false } } })
      .on('broadcast', { event: 'wake' }, () => {
        if (generation !== this.generation) return;
        log('wake');
        this.checkRuns();
        void this.tick();
      })
      .subscribe((status, err) => {
        if (generation !== this.generation) return;
        log(`realtime ${status}${err ? ` ${err.message}` : ''}`);
        this.state.connected = status === 'SUBSCRIBED';
        this.onChange();
        if (status === 'SUBSCRIBED') void this.tick();
      });
    this.timer = setInterval(() => void this.tick(), 60_000);
    void this.tick();
  }

  stop() {
    this.generation++;
    this.again = false;
    this.limitsAt = 0;
    this.state.account = undefined;
    this.state.deviceName = undefined;
    this.state.lastError = undefined;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.channel && this.sb) void this.sb.removeChannel(this.channel);
    this.channel = null;
    this.sb = null;
    this.state.connected = false;
  }

  /** Whether this run is at work here right now (watched folders wait for theirs). */
  isWorking(runId: string): boolean {
    return this.active.has(runId);
  }

  abortAll() {
    for (const c of this.active.values()) c.abort();
  }

  /**
   * A wake may be a Stop (the server sends one with it): every running task looks now, rather than at its
   * next keepalive up to 45 s later, so a long command or model call is cut short at once.
   */
  checkRuns() {
    for (const check of this.checks.values()) check();
  }

  /**
   * The server says this computer was removed (from the web): its tasks stop here too, not just its
   * polling, and the dead sign-in is dropped so it can be linked again (W-149).
   */
  private removed() {
    this.stop();
    this.abortAll();
    saveDevice(null);
    const body = 'This computer was removed from your Wren account, so Wren is stopping its tasks here. Link it again to use it.';
    if (this.onNotify) this.onNotify({ title: 'Wren', body, url: '/app/settings' });
    else if (Notification.isSupported()) new Notification({ title: 'Wren', body }).show();
  }

  /**
   * Stop taking work and stop every run, resolving once all of them have finished (their
   * outcomes reported) or false if that takes longer than `timeoutMs`. resume() undoes it.
   */
  async suspend(timeoutMs = 20_000): Promise<boolean> {
    this.suspended = true;
    this.stop();
    this.abortAll();
    const end = Date.now() + timeoutMs;
    while (this.active.size && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    return this.active.size === 0;
  }

  resume() {
    if (!this.suspended) return;
    this.suspended = false;
    this.start();
  }

  async tick(): Promise<void> {
    if (this.suspended) return;
    if (this.ticking) {
      this.again = true;
      return;
    }
    const signIn = loadDevice()?.token;
    if (!signIn) return;
    const generation = this.generation;
    const current = () => generation === this.generation && loadDevice()?.token === signIn;
    this.ticking = true;
    try {
      const policy = loadPolicy();
      const caps = await detect(policy);
      if (!current()) return;
      this.state.capabilities = caps;
      const hb = await deviceJson<Heartbeat>('/api/device/heartbeat', {
        appVersion: app.getVersion(),
        capabilities: caps,
        policy: { folders: policy.folders, shell: policy.shell, browser: policy.browser, screen: policy.screen, remoteApprovals: policy.remoteApprovals },
      }, { signal: AbortSignal.timeout(30_000) });
      if (!current()) return;
      this.state.account = hb.account;
      this.state.deviceName = hb.device.name;
      this.state.lastError = undefined;
      // With remote approvals off, approvals already waiting for this computer's runs become
      // approvable here only (each heartbeat, so it also happens after a failed attempt).
      if (!policy.remoteApprovals) {
        await deviceJson('/api/device/approvals/local-only', {}, { signal: AbortSignal.timeout(30_000) }).catch((e) => log(`local-only approvals: ${(e as Error).message}`));
        if (!current()) return;
      }
      if (hb.wants?.planLimits) void this.sendLimits(current);
      if (hb.work.length) log(`work: ${hb.work.map((w) => `${w.id.slice(0, 8)}:${w.status}${w.leased ? ':leased' : ''}`).join(', ')}`);
      for (const w of hb.work) {
        const running = this.active.get(w.id);
        if (running && w.cancel) {
          this.userStops.add(w.id);
          running.abort();
        } else if (running && w.pause && this.engineRuns.has(w.id)) {
          this.userPauses.add(w.id);
          running.abort();
        }
        // A task another agent asked gets a place even when three tasks are running: its asker may be one of
        // them, waiting for it (the server lets only three such tasks run at once).
        const room = this.active.size < 3 || (w.asked && this.active.size < 6);
        if (!running && !w.cancel && !this.suspended && room && (w.status === 'queued' || !w.leased)) void this.execute(w.id, hb.settings);
      }
    } catch (e) {
      if (!current()) return;
      this.state.lastError = (e as Error).message;
      log(`heartbeat failed: ${(e as Error).message}`);
      // Only Wren's own answer (401 device_revoked), for the sign-in this request used: a link made
      // meanwhile is left alone.
      const err = e as { status?: number; code?: string };
      if (err.status === 401 && err.code === 'device_revoked') this.removed();
    } finally {
      this.ticking = false;
      this.onChange();
      if (this.again && !this.suspended) {
        this.again = false;
        void this.tick();
      }
    }
  }

  /**
   * Tell Wren how much of the plans is used, for the morning summary: only the windows' names, percentages and reset
   * times, and only when the server asks (the user has that switch on). At most every half hour, also when it failed.
   */
  private async sendLimits(current: () => boolean) {
    if (Date.now() - this.limitsAt < 30 * 60_000) return;
    this.limitsAt = Date.now();
    try {
      const r = await planLimits(loadPolicy().folders);
      if (!current()) return;
      const apps = r.apps.filter((a) => a.state === 'ok' && a.windows.length).map((a) => ({ app: a.app, plan: a.plan, windows: a.windows.slice(0, 12).map((w) => ({ id: w.id, label: w.label, minutes: w.minutes === null ? null : Math.round(w.minutes), used: w.used, resetsAt: w.resetsAt === null ? null : Math.round(w.resetsAt) })) }));
      await deviceJson('/api/device/plan-limits', { apps }, { signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      log(`plan limits: ${(e as Error).message}`);
    }
  }

  private async execute(runId: string, settings: Heartbeat['settings']) {
    const signIn = loadDevice()?.token;
    if (!signIn) return;
    const abort = new AbortController();
    this.active.set(runId, abort);
    this.state.running = this.active.size;
    this.onChange();
    let outcome: LoopOutcome = { kind: 'failed', error: 'The run could not start on this computer.', steps: 0 };
    let lease = '';
    let keepalive: ReturnType<typeof setInterval> | undefined;
    // The user pressed Stop or Pause (seen by the keepalive), as opposed to a lost lease or an unlink.
    let userStopped = false;
    let userPaused = false;
    // Tasks working at the same time share the folders, so either's list of changed files may hold the other's.
    if (this.active.size > 1) for (const id of this.active.keys()) this.overlapped.add(id);
    // Noted while the server is asked for the task, and before the agent does anything.
    const noted = beginChanges(runId, loadPolicy().folders).catch((e) => log(`noting files: ${(e as Error).message}`));
    try {
      const c = await deviceJson<Claim>(`/api/device/runs/${runId}/claim`, {}, { signal: AbortSignal.timeout(45_000) });
      if (!c.claimed) return;
      lease = c.leaseId;
      const store = new RemoteStore(runId, lease);
      // Keep the lease while long actions run (shell commands, model calls) and
      // notice Stop/Pause/lease loss promptly; the loop also checks between actions.
      // A wake runs the same check at once (checkRuns); the keepalive is the fallback.
      const check = () => {
        store
          .control()
          .then((ctl) => {
            if (ctl.cancel) {
              userStopped = true;
              abort.abort();
            } else if (ctl.pause && this.engineRuns.has(runId)) {
              userPaused = true;
              abort.abort();
            }
          })
          .catch((e: { status?: number; code?: string }) => (e?.status === 409 || (e?.status === 401 && e.code === 'device_revoked')) && abort.abort());
      };
      this.checks.set(runId, check);
      keepalive = setInterval(check, 45_000);
      // Multiple scans can queue behind one another for longer than a lease.
      // Keep it alive and notice Stop while waiting. Start with the latest policy.
      const engine = ENGINE_SOURCES.includes(c.run.model.source);
      if (engine) this.engineRuns.add(runId);
      await noted;
      if (abort.signal.aborted || loadDevice()?.token !== signIn) {
        outcome = { kind: 'cancelled', steps: c.run.step ?? 0 };
        return;
      }
      const policy = loadPolicy();
      store.localOnlyApprovals = () => !loadPolicy().remoteApprovals;
      store.onApproval = (id, req) => this.approvalPrompt(id, req, c, abort.signal, settings.notifyOnApproval !== false);
      if (engine) {
        outcome = await this.runEngine(c, store, policy, abort.signal);
      } else {
        outcome = await this.runAgentLoop(c, store, policy, settings, abort.signal);
      }
    } catch (e) {
      log(`run ${runId.slice(0, 8)} crashed: ${(e as Error).stack ?? e}`);
      outcome = { kind: 'failed', error: (e as Error).message, steps: 0 };
    } finally {
      if (keepalive) clearInterval(keepalive);
      this.checks.delete(runId);
      const stopped = this.stopReasons.get(runId);
      if (stopped) outcome = { kind: 'failed', error: stopped, code: 'permissions_changed', steps: outcome.steps };
      // Stop ends what was under way through the signal, and a model call cut short comes back as a failure (or
      // a retry as a hand-off): the run ends cancelled, as the user asked, like a cloud run (round 29).
      else if ((userStopped || this.userStops.has(runId)) && outcome.kind !== 'completed' && outcome.kind !== 'cancelled') outcome = { kind: 'cancelled', steps: outcome.steps };
      else if ((userPaused || this.userPauses.has(runId)) && outcome.kind !== 'completed' && outcome.kind !== 'paused') outcome = { kind: 'paused', steps: outcome.steps };
      this.stopReasons.delete(runId);
      this.userStops.delete(runId);
      this.userPauses.delete(runId);
      this.engineRuns.delete(runId);
      // A finished run's commands (background ones included) end with it; a paused run also drops its broker and secrets.
      if (outcome.kind === 'completed' || outcome.kind === 'failed' || outcome.kind === 'cancelled') {
        killRunJobs(runId);
        void closeRunTab(runId);
        removeRunSecrets(runId);
        removeRunTempSecrets(runId);
        // Its Docker broker, and its temp folder (TMPDIR) once what it left running has had time to go.
        stopRunDocker(runId);
        setTimeout(() => removeRunTemp(runId), 10_000).unref();
      } else if (outcome.kind === 'paused') {
        removeRunSecrets(runId);
        removeRunTempSecrets(runId);
        stopRunDocker(runId);
      }
      log(`run ${runId.slice(0, 8)} -> ${outcome.kind}`);
      const final = outcome.kind === 'completed' || outcome.kind === 'failed' || outcome.kind === 'cancelled';
      if (!lease) void noted.then(() => dropChanges(runId));
      else if (final || outcome.kind === 'waiting_input' || outcome.kind === 'paused') {
        // What it changed is there when the task shows as done, unless the folders take long to read.
        const listed = noted.then(() => endChanges(runId, { final, shared: this.overlapped.has(runId) })).catch((e) => log(`changed files: ${(e as Error).message}`));
        await Promise.race([listed, new Promise((r) => setTimeout(r, 2500))]);
      }
      if (final) this.overlapped.delete(runId);
      if (lease && loadDevice()?.token === signIn) {
        await deviceJson(`/api/device/runs/${runId}/finish`, outcome, { lease, signal: AbortSignal.timeout(45_000) }).catch((e) => log(`finish: ${(e as Error).message}`));
      }
      this.active.delete(runId);
      this.state.running = this.active.size;
      this.onChange();
    }
  }

  /** Checked against the folders allowed right now, not when the run started. */
  private inFolders() {
    return (p: string) => isConfined(p, allowedRoots(loadPolicy().folders));
  }

  /**
   * Settings took a permission away. Commands started under the old rules stop; a CLI engine
   * was sandboxed with the old folders when it started, so its run ends (the user can continue
   * it with a message). Agent-loop runs carry on: every action re-reads the new policy.
   */
  permissionsReduced() {
    for (const id of this.active.keys()) killRunJobs(id);
    // Containers agents started with a folder that is no longer allowed stop too (macOS: Docker goes through Wren).
    if (process.platform === 'darwin') {
      void stopContainersOutside(allowedRoots(loadPolicy().folders))
        .then((n) => n && log(`stopped ${n} container(s) using a folder no longer allowed`))
        .catch((e) => log(`couldn't check agents' containers: ${(e as Error).message}`));
    }
    for (const id of this.engineRuns) {
      this.stopReasons.set(id, 'Stopped because this computer’s permissions changed while it was running. Send a message to continue with the new settings.');
      this.active.get(id)?.abort();
    }
  }

  private async runEngine(c: Claim, store: RemoteStore, policy: Policy, signal: AbortSignal): Promise<LoopOutcome> {
    const engine = c.run.model.source;
    const all = await store.events();
    const seenSeq = all.reduce((m, e) => Math.max(m, e.seq ?? 0), 0);
    // A turn cut short in another engine is new to this one, whose session never held the request.
    const events = all.filter((e) => !(e.type === 'reasoning' && (e.data as { interrupted?: boolean }).interrupted === true && (e.data as { engine?: string }).engine !== engine));
    const { asks, cut } = pendingTurn(events);
    const firstAsk = (asks[0]?.data ?? {}) as MessageData & { context?: string };
    // A usage limit, or the user's Pause or Stop, cut the last turn short after the engine had started on it: its
    // session holds the request, so carrying on asks it to finish rather than giving it the request again.
    const interrupted = cut?.interrupted === true;
    // Attached text files go in the prompt (images go with it as images).
    const given = await withAttachedText(asks, attachments(c.run.id, store.lease, signal), signal);
    if (signal.aborted) return { kind: 'cancelled', steps: 0 };
    const said = given.map((e) => messageForAgent(e.data as MessageData)).filter(Boolean).join('\n\n');
    const text = !interrupted ? said : said ? `${cut?.stopped ? FOLLOW_AFTER_STOP : CONTINUE_WITH_MESSAGE}\n\n${said}` : cut?.stopped ? CONTINUE_AFTER_STOP : CONTINUE_AFTER_LIMIT;
    // Attached images go with the prompt; the server only hands out this run's account's images.
    // Stop or a lost lease ends the loading too, and no engine starts for a run that has ended (W-122).
    const { images, skipped } = await engineImages(asks, (id) => deviceJson(`/api/device/runs/${c.run.id}/artifact`, { id }, { lease: store.lease, signal }), signal);
    if (signal.aborted) return { kind: 'cancelled', steps: 0 };
    const prompt = withSkipped(`${firstAsk.context ? `${firstAsk.context}\n\n` : ''}${text}`, skipped);
    // The engine's own session to continue (reasoning events also carry the follow-up cursor).
    const resume = [...events].reverse().find((e) => e.type === 'reasoning' && (e.data as { engine?: string }).engine === engine && typeof (e.data as { resumeId?: unknown }).resumeId === 'string') as SessionEvent<{ resumeId?: string }> | undefined;
    const run = {
      runId: c.run.id,
      store,
      agentName: c.agent.name,
      autonomy: c.agent.autonomy,
      instructions: c.agent.instructions.split('## Your instructions from the user\n')[1] ?? '',
      model: c.run.model.model,
      effort: c.run.model.effort,
      prompt,
      images,
      cwd: policy.folders[0],
      engine: engine as Engine,
      folders: policy.folders,
      // Getters: the switches are checked as they are now on every permission request.
      allow: {
        get shell() {
          return loadPolicy().shell;
        },
        get browser() {
          return loadPolicy().browser;
        },
        get screen() {
          return loadPolicy().screen;
        },
      },
      resumeId: resume?.data.resumeId,
      // All CLI engines can use Wren's MCP helper tools (ask_agent, show_page, schedule, request_secret, etc.).
      askable: c.askable,
      goal: c.goal === true,
      // The secrets the user saved for this task (task.request_secret), passed as environment variables.
      secrets: await Promise.resolve().then(() => store.secrets()).catch(() => []),
      // The first message of this turn: the same when a crash makes it run again, new for a follow-up.
      // A turn carried on after a usage limit keeps its number, so a question it asks again is the same ask.
      turn: asks[0]?.seq ?? (interrupted && typeof cut?.turn === 'number' ? cut.turn : 0),
      plan: ([...events].reverse().find((e) => e.type === 'plan')?.data as { items?: PlanItem[] } | undefined)?.items,
      signal,
      saveResumeId: async (id: string) => {
        if (id !== resume?.data.resumeId) await store.append('reasoning', { engine, resumeId: id }, 'done');
      },
    };
    if (!policy.folders.length) return { kind: 'failed', error: 'No folders are allowed on this computer. Add one in Wren → Settings → This computer.', code: 'no_folders', steps: 0 };
    const inFolders = this.inFolders();
    const out =
      engine === 'claude-code'
        ? await runClaudeCode(run, inFolders, approveScript())
        : engine === 'codex'
          ? await runCodex(run, inFolders, approveScript())
          : engine === 'opencode'
            ? await runOpenCode(run, inFolders, approveScript())
            : await runGrokBuild(run, inFolders, approveScript().replace(/mcp-approve\.mjs$/, 'grok-hook.mjs'), approveScript());
    if (out.kind === 'paused' && out.limit?.midTurn) await store.append('reasoning', { engine, consumedSeq: seenSeq, interrupted: true, turn: run.turn }, 'done');
    if (out.kind === 'cancelled') {
      // Best effort: a run that lost its lease can't write any more, and its next run starts the turn again.
      if (out.midTurn) await store.append('reasoning', { engine, consumedSeq: seenSeq, interrupted: true, stopped: true, turn: run.turn }, 'done').catch(() => {});
      return { kind: 'cancelled', steps: out.steps };
    }
    if (out.kind !== 'completed') return out;
    // Everything up to seenSeq was given to the engine and answered: the next turn starts after it
    // (a follow-up sent while the engine worked comes before this answer, and must not be skipped).
    await store.append('reasoning', { engine, consumedSeq: seenSeq }, 'done');
    return { ...out, seenSeq };
  }

  private async runAgentLoop(c: Claim, store: RemoteStore, policy: Policy, settings: Heartbeat['settings'], signal: AbortSignal): Promise<LoopOutcome> {
    const ref = c.run.model;
    let model: ModelClient;
    let source = ref.source as string;
    const host = new LocalHost(loadPolicy, c.run.id, store.lease);
    // Models called directly from here need image bytes: screenshots from this run are cached,
    // anything else (uploads, earlier turns) comes from the server for this run's account.
    const loadImage = async (img: ImageRef) => {
      if (img.data) return { mime: img.mime, data: img.data };
      if (!img.artifactId) return null;
      const cached = host.imageCache.get(img.artifactId);
      if (cached) return cached;
      const r = await deviceJson<{ found: boolean; mime?: string; data?: string }>(`/api/device/runs/${c.run.id}/artifact`, { id: img.artifactId }, { lease: store.lease }).catch(() => null);
      if (!r?.found || !r.mime || !r.data) return null;
      const v = { mime: r.mime, data: r.data };
      host.imageCache.set(img.artifactId, v);
      return v;
    };
    if (source === 'openai' || source === 'chatgpt') {
      const st = chatgpt.status();
      const route = resolveOpenAIRoute({
        preference: source === 'chatgpt' ? 'chatgpt' : settings.openaiAccess,
        allowFallback: settings.openaiAllowFallback,
        runtime: 'desktop',
        chatgptAvailable: st.signedIn && !!st.planUsage,
        apiKeyAvailable: settings.openaiKey !== false,
      });
      if ('error' in route) return { kind: 'failed', error: route.error, code: 'no_credentials', steps: c.run.step };
      if (route.via === 'chatgpt') {
        model = createModelClient({ source: 'chatgpt', credential: () => chatgpt.accessToken(), loadImage });
        source = 'chatgpt';
      } else {
        model = new ProxyModelClient(c.run.id, store.lease, 'openai', ref.connectionId);
        source = 'openai';
      }
      if (route.note) await store.append('status', { text: route.note, level: 'info' }, 'done');
    } else if (source === 'local') {
      const localBase = this.state.capabilities?.local.reachable && this.state.capabilities.local.baseUrl ? this.state.capabilities.local.baseUrl : policy.localModelUrl;
      model = createModelClient({ source: 'local', baseUrl: localBase, loadImage });
    } else if (source === 'test') {
      model = new ScriptedModel();
    } else {
      model = new ProxyModelClient(c.run.id, store.lease, source, ref.connectionId);
    }
    store.usageSource = source;

    const tools = toolCatalog({ runtime: 'desktop', tools: c.agent.tools, githubConnected: c.githubConnected, extra: c.mcpTools, askable: c.askable, goal: c.goal === true }).filter((t) => {
      if (t.namespace === 'browser') return policy.browser;
      if (t.namespace === 'screen') return policy.screen;
      if (t.namespace === 'computer' && (t.name === 'shell' || t.name === 'shell_status' || t.name === 'shell_stop')) return policy.shell;
      return true;
    });
    let step = c.run.step;
    let modelRetries = 0;
    for (;;) {
      const outcome = await runLoop({
        model,
        modelName: ref.model,
        source,
        effort: ref.effort,
        instructions: c.agent.instructions,
        tools,
        // An agent answering another's question may ask none itself, also not one named in a message meanwhile.
        askable: c.run.trigger === 'agent' ? undefined : (c.askable ?? []),
        hosted: c.agent.tools.web && source !== 'local' && source !== 'test' ? [{ type: 'web_search' }] : [],
        runId: c.run.id,
        autonomy: c.agent.autonomy,
        store,
        host,
        deadline: Date.now() + 20 * 60_000,
        step,
        maxSteps: c.run.maxSteps,
        modelRetries,
        signal,
        // A model behind Wren's proxy gets attached text on the server, which reads the transcript itself.
        loadAttachment: model instanceof ProxyModelClient ? undefined : attachments(c.run.id, store.lease, signal),
        // The secrets the user saved for this task (task.request_secret), for its commands here; asked again
        // each time the loop starts, so one saved while it waited is there when it carries on.
        secrets: await Promise.resolve().then(() => store.secrets()).catch(() => []),
        log: (m, e) => console.log(`[run ${c.run.id.slice(0, 8)}] ${m}`, e ?? ''),
      });
      if (outcome.kind !== 'yield') return outcome;
      // The loop fails the run once the model provider has failed too many times in a row.
      modelRetries = outcome.retries ?? (outcome.steps > step ? 0 : modelRetries);
      step = outcome.steps;
      if (outcome.wakeInMs) await waitForRetry(Math.min(outcome.wakeInMs, 120_000), signal);
      if (signal.aborted) return { kind: 'cancelled', steps: step };
    }
  }

  /** Show approvals on this computer too; with remote approvals off, only a local answer counts. */
  private approvalPrompt(id: string, req: ApprovalRequest, c: Claim, signal: AbortSignal, notifyBanner = true) {
    if (notifyBanner) {
      const title = `${c.agent.name} needs your approval`;
      const { body, whole } = approvalNotice(req);
      if (this.onNotify) {
        this.onNotify({ title, body, url: `/app/s/${c.run.sessionId}?approval=${id}`, urgency: 'critical', tag: `approval-${id}`, approval: { id, runId: c.run.id, whole } });
      } else if (Notification.isSupported()) {
        const n = new Notification({ title, body, urgency: 'critical' });
        n.on('click', () => this.onOpenTask(c.run.sessionId));
        n.show();
      }
    }
    if (loadPolicy().remoteApprovals) return;
    const answered = new AbortController();
    this.prompts.set(id, answered);
    void dialog
      .showMessageBox({
        type: 'warning',
        title: 'Wren approval',
        message: `${c.agent.name} wants to: ${visible(req.title)}`,
        detail: `${req.reason ? `This ${visible(req.reason)}.\n\n` : ''}${approvalText(req.args, 800)}`,
        buttons: ['Deny', 'Approve'],
        defaultId: 0,
        cancelId: 0,
        signal: AbortSignal.any([signal, answered.signal]),
      })
      .then((r) => (answered.signal.aborted ? undefined : deviceJson(`/api/device/runs/${c.run.id}/decide`, { id, approve: r.response === 1 })))
      .catch(() => {})
      .finally(() => this.prompts.delete(id));
  }

  /** Answer one of this computer's approvals from its notification. Throws when it couldn't be, with the reason. */
  async decide(runId: string, approvalId: string, approve: boolean): Promise<void> {
    const r = await deviceJson<{ status: string }>(`/api/device/runs/${runId}/decide`, { id: approvalId, approve });
    this.prompts.get(approvalId)?.abort();
    if (r.status !== (approve ? 'approved' : 'denied')) throw new Error('It was already answered, or it ran out.');
  }
}

function log(msg: string) {
  console.log(`[wren ${new Date().toISOString().slice(11, 19)}] ${msg}`);
}

let approvePath = '';
export function setApproveScript(p: string) {
  approvePath = p;
}
function approveScript() {
  return approvePath;
}
