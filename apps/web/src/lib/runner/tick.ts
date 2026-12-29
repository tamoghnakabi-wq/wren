import { randomUUID } from 'node:crypto';
import { runLoop, systemPrompt, toolCatalog, DEFAULT_TOOLS, type AgentTools, type ImageRef, type LoopOutcome, type ModelRef, type StatusData, type ToolSpec } from '@wren/core';
import { attachmentLoader } from '../attachments';
import { readArtifactBytes } from '../blob';
import { db } from '../db';
import { CLOUD_NEEDS_ACCOUNT } from '../guest';
import { resolveCloudModel, connectionSecret } from '../models';
import { goalForSession } from '../goals';
import { askableAgents, finishRun, kickTick, stricter, taskTx } from '../runs';
import { loadTaskSecrets } from '../task-secrets';
import { DbRunStore, LeaseLostError } from './store';
import { mcpNamespace, mcpToolSpecs, type McpToolInfo } from '../mcp';
import { SandboxHost, WORKSPACE } from './sandbox-host';

// One "tick" of a cloud run: claim the lease, run the agent loop for up to
// ~4 minutes (Vercel Functions cap at 5), persist the outcome and, if work
// remains, invoke the next tick. A pg_cron watchdog re-kicks runs whose lease
// expired (crashed or timed-out ticks).

const LEASE_SECONDS = 320;
const BUDGET_MS = 235_000;
const MODEL_BUDGET_MS = 185_000;
const MAX_CRASHES = 3;
/** A "computers stopping" mark older than this is from a stop that crashed: ignore it. */
const STOP_MARK_TTL_SECONDS = 180;
/** How often a tick looks for a Stop or a lost lease while the loop runs. */
const WATCH_MS = 3_000;

/** Claim work and mark its task running in the same transaction, locking in finishRun's order.
 * A delayed tick must never set the task back to running after another worker has ended it. */
export async function claimCloudRun(runId: string, lease: string) {
  return taskTx(async (tx) => {
    const [session] = await tx`select s.id, r.agent_id from public.sessions s join public.runs r on r.session_id = s.id
      where r.id = ${runId} and r.runtime = 'cloud' and r.status in ('queued', 'running') for no key update of s`;
    if (!session) return null;
    // Don't take a lease while a previous run is stopping these computers. Otherwise
    // the stopper can miss its chance to wake this run between the claim and release.
    await tx`select 1 from public.agents where id = ${session.agent_id} for share`;
    const [stopping] = await tx`select 1 from public.agent_computers
      where agent_id = ${session.agent_id} and stopping is not null and stopping_since > now() - make_interval(secs => ${STOP_MARK_TTL_SECONDS})`;
    if (stopping) return null;
    // An expired lease means the previous tick was killed without cleaning up. Count it as a crash.
    const [run] = await tx`
      update public.runs set lease_id = ${lease}, lease_until = now() + make_interval(secs => ${LEASE_SECONDS}),
        status = case when status = 'queued' then 'running' else status end,
        crash_count = crash_count + case when lease_id is not null then 1 else 0 end,
        started_at = coalesce(started_at, now()), wake_at = null
      where id = ${runId} and runtime = 'cloud' and status in ('queued', 'running')
        and (lease_until is null or lease_until < now()) and (wake_at is null or wake_at <= now())
      returning *`;
    if (!run) return null;
    await tx`update public.sessions set status = 'running' where id = ${session.id} and status <> 'running'`;
    return run;
  });
}

/** Hand a tick off only while we still own it and no one has pressed Stop or Pause.
 * On a late request we keep the lease and finish it now, before a potentially long retry. */
export async function deferCloudRun(runId: string, lease: string, next: { steps: number; crashes: number; retries: number; wakeMs: number }, again = false): Promise<'yield' | 'cancelled' | 'paused' | 'lease-lost'> {
  const sql = db();
  const [handed] = await sql`update public.runs
    set step = greatest(step, ${next.steps}), lease_id = null, lease_until = null,
      crash_count = ${next.crashes}, retry_count = ${next.retries}, wake_at = ${next.wakeMs ? new Date(Date.now() + next.wakeMs) : null}
    where id = ${runId} and lease_id = ${lease} and not cancel_requested and not pause_requested returning id`;
  if (handed) return 'yield';
  const [pending] = await sql`select cancel_requested, pause_requested from public.runs where id = ${runId} and lease_id = ${lease}`;
  if (pending?.cancel_requested) return 'cancelled';
  if (pending?.pause_requested) return 'paused';
  // Still this worker's: the Pause that refused the hand-over was taken back in between, so hand it over now.
  return pending && !again ? deferCloudRun(runId, lease, next, true) : 'lease-lost';
}

export async function runTick(runId: string): Promise<string> {
  const sql = db();
  const lease = randomUUID();
  const run = await claimCloudRun(runId, lease);
  if (!run) return 'not-claimed';
  const started = Date.now();
  if (Number(run.crash_count) >= MAX_CRASHES) {
    await finishRun(runId, { kind: 'failed', error: 'The run kept stopping before it could finish a step (each attempt ran out of time). Try a smaller task or a faster model.', steps: run.step }, lease);
    return 'failed';
  }

  const [agent] = await sql`select * from public.agents where id = ${run.agent_id}`;
  const [profile] = await sql`select email from public.profiles where id = ${run.user_id}`;
  if (!agent || agent.archived_at) {
    await finishRun(runId, { kind: 'failed', error: 'The agent was removed.', steps: run.step }, lease);
    return 'failed';
  }
  // Refused before a task exists (runs.ts); here too, so nobody's computer starts without an account behind it.
  if (!profile?.email) {
    await finishRun(runId, { kind: 'failed', error: CLOUD_NEEDS_ACCOUNT, steps: run.step }, lease);
    return 'failed';
  }
  const modelRef = run.model as ModelRef;
  const refs = { agentId: agent.id, userId: run.user_id, sessionId: run.session_id, runId, leaseId: lease };
  const store = new DbRunStore({ ...refs, agentName: agent.name, source: modelRef.source });
  const tools = { ...DEFAULT_TOOLS, ...(agent.tools as Partial<AgentTools>) };
  let host: SandboxHost | undefined;
  let outcome: LoopOutcome;
  let crashRetry: number | undefined;
  const watch = watchRun(store, runId, lease);
  try {
    const github = tools.github ? await connectionSecret(run.user_id, 'github') : null;
    const mcp = new Map<string, { url: string; token?: string; tools: McpToolInfo[] }>();
    const mcpSpecs: ToolSpec[] = [];
    if (tools.mcp?.length) {
      const conns = await sql`select id, label, config from public.connections where user_id = ${run.user_id} and provider = 'mcp' and status <> 'disabled' and id = any(${tools.mcp}::uuid[])`;
      for (const c of conns) {
        const secret = await connectionSecret(run.user_id, 'mcp', c.id);
        const list = (c.config.tools ?? []) as McpToolInfo[];
        mcp.set(mcpNamespace(c.id), { url: c.config.url, token: secret?.secret, tools: list });
        mcpSpecs.push(...mcpToolSpecs(c.id, c.label, list));
      }
    }

    host = new SandboxHost({
      ...refs,
      githubToken: github?.secret,
      mcp,
      onLiveView: (p) => store.live({ image: p.data, url: p.url, title: p.title }),
    });

    const loadImage = async (ref: ImageRef) => {
      if (ref.data) return { mime: ref.mime, data: ref.data };
      if (!ref.artifactId) return null;
      const cached = host?.imageCache.get(ref.artifactId);
      if (cached) return cached;
      const [a] = await sql`select blob_path, mime from public.artifacts where id = ${ref.artifactId} and user_id = ${run.user_id}`;
      if (!a) return null;
      const bytes = await readArtifactBytes(a.blob_path);
      if (!bytes) return null;
      const v = { mime: a.mime, data: bytes.toString('base64') };
      host?.imageCache.set(ref.artifactId, v);
      return v;
    };

    const access = await resolveCloudModel({ id: run.user_id, email: profile?.email ?? '' }, modelRef, loadImage);
    if (access.note && run.step === 0) await store.append<StatusData>('status', { text: access.note, level: 'info' }, 'done');
    const askable = await askableAgents(run as unknown as { user_id: string; agent_id: string; session_id: string; trigger: string }, tools);
    const instructions = systemPrompt({ name: agent.name, instructions: agent.instructions }, 'cloud').replace('/workspace', WORKSPACE);
    outcome = await runLoop({
      model: access.client,
      modelName: access.model,
      source: access.source,
      effort: modelRef.effort,
      instructions,
      tools: toolCatalog({ runtime: 'cloud', tools, githubConnected: !!github, extra: mcpSpecs, askable, goal: !!(await goalForSession(run.user_id, run.session_id)) }),
      // An agent answering another's question may ask none itself, also not one named in a message meanwhile.
      askable: run.trigger === 'agent' ? undefined : askable,
      hosted: tools.web && access.webSearch ? [{ type: 'web_search' }] : [],
      runId,
      // A task another agent asked works with no more freedom than that agent.
      autonomy: stricter(agent.autonomy, run.autonomy_cap),
      store,
      host,
      deadline: started + BUDGET_MS,
      modelDeadline: started + MODEL_BUDGET_MS,
      step: run.step,
      maxSteps: run.max_steps,
      modelRetries: Number(run.retry_count) || 0,
      signal: watch.signal,
      loadAttachment: attachmentLoader(run.user_id),
      // The secrets the user saved for this task (task.request_secret), for its commands.
      secrets: await loadTaskSecrets(run.session_id, run.user_id),
      log: (m, e) => console.log(`[run ${runId.slice(0, 8)}] ${m}`, e ?? ''),
    });
  } catch (e) {
    const err = e as Error & { status?: number; code?: string };
    if (e instanceof LeaseLostError || watch.reason() === 'lease_lost') return 'lease-lost';
    if (err.status && err.status < 500) {
      outcome = { kind: 'failed', error: err.message, code: err.code, steps: run.step };
    } else {
      console.error(`[run ${runId}] tick crashed`, e);
      const crashes = Number(run.crash_count) + 1;
      if (crashes >= MAX_CRASHES) {
        outcome = { kind: 'failed', error: `The run kept failing: ${err.message}`, steps: run.step };
      } else {
        crashRetry = crashes;
        outcome = { kind: 'yield', steps: run.step, wakeInMs: 20_000 };
      }
    }
  } finally {
    watch.stop();
  }

  // Another worker holds the run now (or it was ended): this tick reports nothing, whatever the loop made of
  // the abort. Its writes are fenced by the lease anyway, so it can't have closed that worker's calls.
  if (watch.reason() === 'lease_lost') return 'lease-lost';
  // The Stop ended what was under way through the signal: a model call it cut short comes back as a failure,
  // a retry as a hand-off. The run ends cancelled (finishRun closes whatever is still open).
  if (watch.reason() === 'stopped' && outcome.kind !== 'completed' && outcome.kind !== 'cancelled') outcome = { kind: 'cancelled', steps: outcome.steps };

  if (outcome.kind === 'yield') {
    // A clean hand-off proves ticks finish in time, so earlier timeouts no longer count, unless
    // the tick only failed to reach the model: then the loop's retry count (which fails the run
    // once it runs out) carries over and the crash count stays. A completed step resets both.
    const wakeMs = outcome.wakeInMs ?? 0;
    const progressed = outcome.steps > Number(run.step);
    const retries = outcome.retries ?? (progressed ? 0 : Number(run.retry_count) || 0);
    const crashes = crashRetry ?? (outcome.retries !== undefined && !progressed ? Number(run.crash_count) : 0);
    const next = await deferCloudRun(runId, lease, { steps: outcome.steps, crashes, retries, wakeMs });
    if (next === 'lease-lost') return next;
    if (next === 'yield') {
      if (!wakeMs) await kickTick(runId);
      return crashRetry ? 'crashed' : 'yield';
    }
    outcome = { kind: next, steps: outcome.steps };
  }
  // The computers stop only when this run really ended (not when finishing queued it again for a
  // late message, or another worker owns it now) and no run of this agent, this one included,
  // is still active as recorded now.
  // A usage limit's pause counts as an end here: the task waits for the reset, maybe hours.
  const finished = await finishRun(runId, outcome, lease);
  if (finished === 'ended' || (finished === 'paused' && outcome.kind === 'paused' && outcome.limit)) await stopComputersIfIdle(agent.id, host ?? new SandboxHost(refs));
  return outcome.kind;
}

/**
 * The loop's signal for a cloud tick (W-191): it aborts once the run's Stop is recorded, or once this tick
 * no longer holds the run's lease, so what is waiting on it (a file read, an MCP call, a model call) ends
 * within a few seconds instead of at its own time limit. `reason()` says which. Only a lease another worker
 * took over, or that was cleared, counts as lost: while the run still carries this tick's lease (even past
 * its time) the store's writes go through, and an abort would have the loop close the calls as cancelled.
 * A look that fails is tried again at the next one.
 */
function watchRun(store: DbRunStore, runId: string, lease: string) {
  const abort = new AbortController();
  let why: 'stopped' | 'lease_lost' | undefined;
  let looking = false;
  const timer = setInterval(async () => {
    if (looking || why) return;
    looking = true;
    try {
      const held = await db()`select 1 from public.runs where id = ${runId} and lease_id = ${lease}`;
      if (!held.length) why = 'lease_lost';
      else if ((await store.control()).cancel) why = 'stopped';
      if (why) {
        clearInterval(timer);
        abort.abort();
      }
    } catch {
      // the next look tries again
    } finally {
      looking = false;
    }
  }, WATCH_MS);
  return { signal: abort.signal, reason: () => why, stop: () => clearInterval(timer) };
}

/**
 * Stop the agent's computers if no cloud run of the agent is active. Deciding that and marking
 * the computers as stopping happen under a lock on the agent's row; a tick that starts meanwhile
 * checks the mark under the same lock, so either the decision sees that run as active or the run
 * sees the mark and waits. The mark is removed (by its token) when the stop is done.
 */
export async function stopComputersIfIdle(agentId: string, host: Pick<SandboxHost, 'stop'>) {
  const sql = db();
  const token = randomUUID();
  const marked = await sql.begin(async (tx) => {
    const [agent] = await tx`select archived_at from public.agents where id = ${agentId} for no key update`;
    if (!agent || agent.archived_at) return false;
    const active = await tx`select 1 from public.runs where agent_id = ${agentId} and runtime = 'cloud' and status in ('queued', 'running') limit 1`;
    if (active.length) return false;
    const claimed = await tx`insert into public.agent_computers (agent_id, stopping, stopping_since) values (${agentId}, ${token}, now())
      on conflict (agent_id) do update set stopping = excluded.stopping, stopping_since = excluded.stopping_since
        where agent_computers.stopping is null or agent_computers.stopping_since is null
          or agent_computers.stopping_since <= now() - make_interval(secs => ${STOP_MARK_TTL_SECONDS})
      returning agent_id`;
    return claimed.length > 0;
  });
  if (!marked) return;
  try {
    await host.stop();
  } finally {
    await sql`update public.agent_computers set stopping = null, stopping_since = null where agent_id = ${agentId} and stopping = ${token}`;
    const waiting = await sql`select id from public.runs where agent_id = ${agentId} and runtime = 'cloud' and status in ('queued', 'running') and (lease_until is null or lease_until < now()) and (wake_at is null or wake_at <= now())`;
    for (const r of waiting) await kickTick(r.id).catch(() => {});
  }
}
