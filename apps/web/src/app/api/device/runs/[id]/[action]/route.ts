import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { cleanLesson, createModelClient, DEFAULT_TOOLS, goalUpdate, LESSON_MAX_CHARS, EFFORTS, friendlyModelError, isDocumentAttachment, isTextAttachment, promptHistory, systemPrompt, withAttachedText, type AgentTools, type ImageRef, type LoopOutcome, type ModelRef, type ModelStreamEvent } from '@wren/core';
import { HttpError, requireDevice, type AuthDevice } from '@/lib/auth';
import { artifactText, attachmentLoader } from '@/lib/attachments';
import { readArtifactBytes } from '@/lib/blob';
import { db } from '@/lib/db';
import { body, json, route, uuid } from '@/lib/http';
import { callMcp, mcpNamespace, mcpToolSpecs, type McpToolInfo } from '@/lib/mcp';
import { connectionSecret } from '@/lib/models';
import { assertPlatformAllowed, operatorGatewayToken } from '@/lib/platform-credits';
import { agentAnswer, askableAgents, askAgent, cancelAsk, decideApproval, finishRun, stricter, taskTx } from '@/lib/runs';
import { DbRunStore } from '@/lib/runner/store';
import { createReminder } from '@/lib/schedules';
import { loadTaskSecrets } from '@/lib/task-secrets';

// Everything a desktop device needs to execute a run it owns. The device runs
// the agent loop locally; this API is its persistence, approvals, notification
// and (for API-key providers) model proxy, so keys never leave the server.

export const maxDuration = 300;
const LEASE_SECONDS = 150;
type Ctx = { params: Promise<{ id: string; action: string }> };

async function loadRun(device: AuthDevice, runId: string) {
  const [run] = await db()`select r.*, a.name as agent_name, a.tools as agent_tools, exists (select 1 from public.guest_usage g where g.user_id = r.user_id) as guest from public.runs r join public.agents a on a.id = r.agent_id where r.id = ${runId} and r.device_id = ${device.id} and r.user_id = ${device.userId}`;
  if (!run) throw new HttpError(404, 'Run not found for this device.', 'not_found');
  return run;
}

const OutcomeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('completed'), result: z.string().max(100_000), steps: z.number().int().min(0).max(10_000), seenSeq: z.number().int().min(0).optional() }),
  z.object({ kind: z.literal('waiting_approval'), approvalId: z.string().uuid(), steps: z.number().int().min(0).max(10_000) }),
  z.object({ kind: z.literal('waiting_input'), question: z.string().max(4000), steps: z.number().int().min(0).max(10_000) }),
  z.object({ kind: z.literal('waiting_agent'), steps: z.number().int().min(0).max(10_000) }),
  z.object({ kind: z.literal('yield'), steps: z.number().int().min(0).max(10_000), wakeInMs: z.number().int().min(0).max(86_400_000).optional(), retries: z.number().int().min(0).max(100).optional() }),
  z.object({ kind: z.literal('cancelled'), steps: z.number().int().min(0).max(10_000) }),
  z.object({ kind: z.literal('paused'), steps: z.number().int().min(0).max(10_000), limit: z.unknown().optional() }),
  z.object({ kind: z.literal('failed'), error: z.string().max(10_000), code: z.string().max(100).optional(), steps: z.number().int().min(0).max(10_000) }),
]);

/** The most one step of someone without an account may be. What tools say is cut long before this (30,000 characters). */
const GUEST_STEP_CHARS = 1024 * 1024;
/** What a computer may still say when its guest has no room left: how the task stands, and that it ended. */
const NEEDS_NO_ROOM = ['events', 'control', 'approval-info', 'approval-state', 'decide', 'agent-answer', 'ask-cancel', 'secrets', 'secret-answer', 'finish'];

async function readStep(req: Request, guest: { id: string; action: string } | null): Promise<unknown> {
  const text = await req.text().catch(() => '');
  if (guest && !NEEDS_NO_ROOM.includes(guest.action)) {
    if (text.length > GUEST_STEP_CHARS) throw new HttpError(413, 'That step is too big to keep without an account.', 'too_large');
    const [r] = await db()`select public.wren_guest_refusal(${guest.id}, ${text.length}) as why`;
    if (r.why) throw new HttpError(403, r.why, 'account_needed');
  }
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/** Reads at most `limit` bytes of a fetch response so a huge payload can't OOM the function. */
async function readResponseCapped(res: Response, limit: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
      if (total >= limit) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(Math.min(total, limit));
  let off = 0;
  for (const c of chunks) {
    const take = Math.min(c.byteLength, out.byteLength - off);
    out.set(c.subarray(0, take), off);
    off += take;
    if (off >= out.byteLength) break;
  }
  return new TextDecoder().decode(out);
}

/**
 * Everything except claiming and deciding needs the lease this device got when it
 * claimed the run; once someone else holds it (or the run was finished), writes stop.
 */
function requireLease(run: Record<string, unknown>, lease: string | null) {
  if (!lease || !uuid.safeParse(lease).success || run.lease_id !== lease) {
    throw new HttpError(409, 'This computer no longer holds this run.', 'lease_lost');
  }
}

/** Store for this run; with the lease, every write re-checks it in the same statement. */
function storeFor(run: Record<string, unknown>, lease: string | null, source?: string) {
  return new DbRunStore({ runId: run.id as string, sessionId: run.session_id as string, agentId: run.agent_id as string, userId: run.user_id as string, agentName: run.agent_name as string, source: source ?? (run.model as ModelRef).source, leaseId: lease ?? undefined });
}

async function renew(runId: string, leaseId: string | null) {
  if (!leaseId) return;
  await db()`update public.runs set lease_until = now() + make_interval(secs => ${LEASE_SECONDS}) where id = ${runId} and lease_id = ${leaseId}`;
}

export const POST = route<Ctx>(async (req, ctx) => {
  const device = await requireDevice(req);
  const p = await ctx.params;
  const runId = uuid.parse(p.id);
  const run = await loadRun(device, runId);
  const sql = db();
  const lease = req.headers.get('x-wren-lease');
  if (p.action !== 'claim' && p.action !== 'decide' && p.action !== 'approval-info') requireLease(run, lease);
  const raw = p.action === 'model' || p.action === 'claim' ? undefined : await readStep(req, run.guest ? { id: run.user_id, action: p.action } : null);

  switch (p.action) {
    case 'claim': {
      if (run.guest) {
        // No room left to write down what it does: it ends here saying so, rather than working on the person's own plan for nothing.
        const [r] = await sql`select public.wren_guest_refusal(${run.user_id}) as why`;
        if (r.why) {
          await finishRun(runId, { kind: 'failed', error: r.why, code: 'account_needed', steps: 0 }, undefined, { idle: true });
          return json({ claimed: false });
        }
      }
      const leaseId = randomUUID();
      const prevLease = lease && uuid.safeParse(lease).success ? lease : leaseId;
      // One transaction, the session locked first as finishRun does: an unlinked device can't claim (its
      // row is share-locked, so an unlink waits or wins, W-147), and an unlink that ends the run can't be
      // followed by this claim marking the session running again (W-152).
      const claimed = await taskTx(async (tx) => {
        await tx`select id from public.sessions where id = ${run.session_id} for no key update`;
        const [linked] = await tx`select id from public.devices where id = ${device.id} and revoked_at is null for share`;
        if (!linked) return [];
        const [agentLive] = await tx`select id from public.agents where id = ${run.agent_id} and archived_at is null for share`;
        if (!agentLive) return []; // removed: its runs are being stopped, not started (W-158)
        const rows = await tx`
          update public.runs set lease_id = ${leaseId}, lease_until = now() + make_interval(secs => ${LEASE_SECONDS}),
            status = case when status = 'queued' then 'running' else status end, started_at = coalesce(started_at, now())
          where id = ${runId} and status in ('queued', 'running') and (lease_until is null or lease_until < now() or lease_id = ${prevLease})
          returning *`;
        if (rows.length) await tx`update public.sessions set status = 'running' where id = ${run.session_id}`;
        return rows;
      });
      if (!claimed.length) return json({ claimed: false });
      const [agent] = await sql`select id, name, instructions, model, tools, autonomy, memory_enabled from public.agents where id = ${run.agent_id}`;
      const tools = { ...DEFAULT_TOOLS, ...(agent.tools as Partial<AgentTools>) };
      const mcpTools = [];
      if (tools.mcp?.length) {
        const conns = await sql`select id, label, config from public.connections where user_id = ${run.user_id} and provider = 'mcp' and status <> 'disabled' and id = any(${tools.mcp}::uuid[])`;
        for (const c of conns) mcpTools.push(...mcpToolSpecs(c.id, c.label, (c.config.tools ?? []) as McpToolInfo[]));
      }
      const github = tools.github ? !!(await connectionSecret(run.user_id, 'github')) : false;
      return json({
        claimed: true,
        leaseId,
        run: { id: run.id, sessionId: run.session_id, step: claimed[0].step, maxSteps: claimed[0].max_steps, model: run.model, trigger: run.trigger },
        // A task another agent asked works with no more freedom than that agent.
        agent: { id: agent.id, name: agent.name, autonomy: stricter(agent.autonomy, claimed[0].autonomy_cap), tools, instructions: systemPrompt({ name: agent.name, instructions: agent.instructions }, 'desktop', device.platform) },
        mcpTools,
        githubConnected: github,
        askable: await askableAgents(claimed[0] as { user_id: string; agent_id: string; session_id: string; trigger: string }, tools),
        // The task is for one of the user's goals: the agent gets task.update_goal (desktop 0.1.56+).
        goal: !!(await sql`select 1 from public.goals where session_id = ${run.session_id} and user_id = ${run.user_id}`).length,
      });
    }
    case 'events': {
      await renew(runId, lease);
      return json({ events: await storeFor(run, lease).events() });
    }
    case 'append': {
      const b = z.object({ type: z.enum(['message', 'tool', 'status', 'plan', 'reasoning']), data: z.unknown(), status: z.string().max(30).optional() }).parse(raw);
      await renew(runId, lease);
      return json(await storeFor(run, lease).append(b.type, b.data, b.status));
    }
    case 'update': {
      const b = z.object({ id: z.string().uuid(), data: z.unknown().optional(), status: z.string().max(30).optional() }).parse(raw);
      await storeFor(run, lease).update(b.id, { data: b.data, status: b.status });
      await renew(runId, lease);
      return json({ ok: true });
    }
    case 'control': {
      await renew(runId, lease);
      return json(await storeFor(run, lease).control());
    }
    case 'approval': {
      const b = z.object({ eventId: z.string().uuid(), tool: z.string(), title: z.string(), risk: z.enum(['low', 'medium', 'high', 'critical']), reason: z.string().optional(), args: z.record(z.string(), z.unknown()), localOnly: z.boolean().optional() }).parse(raw);
      const created = await storeFor(run, lease).createApprovalRecord(b, { localOnly: b.localOnly });
      return json(created);
    }
    case 'decide': {
      const b = z.object({ id: z.string().uuid(), approve: z.boolean() }).parse(raw);
      const [a] = await sql`select id from public.approvals where id = ${b.id} and run_id = ${runId}`;
      if (!a) throw new HttpError(404, 'Approval not found for this run.', 'not_found');
      return json(await decideApproval(run.user_id as string, b.id, b.approve, 'desktop'));
    }
    case 'approval-info': {
      // For the desktop's native prompt: what one of this run's approvals asks for.
      const b = z.object({ id: z.string().uuid() }).parse(raw);
      const [a] = await sql`select id, title, risk, status, detail from public.approvals where id = ${b.id} and run_id = ${runId}`;
      if (!a) throw new HttpError(404, 'Approval not found for this run.', 'not_found');
      return json({ id: a.id, title: a.title, risk: a.risk, status: a.status, reason: a.detail?.reason ?? null, args: a.detail?.args ?? {}, agentName: run.agent_name });
    }
    case 'approval-state': {
      const b = z.object({ id: z.string().uuid() }).parse(raw);
      const s = storeFor(run, lease);
      const state = await s.approvalState(b.id);
      // What the user said when denying goes with the answer (desktop 0.1.49 and later read it).
      return json({ state, note: state === 'denied' ? await s.approvalNote(b.id) : undefined });
    }
    case 'usage': {
      const tok = z.number().int().min(0).max(1_000_000_000_000);
      const b = z.object({ model: z.string().max(200), inputTokens: tok, outputTokens: tok, cachedTokens: tok, source: z.string().max(30).optional() }).parse(raw);
      const s = storeFor(run, lease, b.source);
      await s.recordUsage(b, b.model);
      return json({ ok: true });
    }
    case 'notify': {
      const b = z.object({ title: z.string().max(200), body: z.string().max(2000), kind: z.string().max(30) }).parse(raw);
      await storeFor(run, lease).notify(b.title, b.body, b.kind);
      return json({ ok: true });
    }
    case 'ask-agent': {
      // Who may be asked is decided from the database (the agent's settings, the user's messages), not from this request.
      const b = z.object({ key: z.string().min(1).max(100), agent: z.string().trim().min(1).max(100), question: z.string().trim().min(1).max(8000), followUp: z.boolean().optional() }).parse(raw);
      await renew(runId, lease);
      return json(await askAgent({ userId: run.user_id as string, runId, lease: lease!, ...b }));
    }
    case 'secrets': {
      // The secrets the user saved for this run's task (task.request_secret), for its commands on this computer.
      await renew(runId, lease);
      return json({ secrets: await loadTaskSecrets(run.session_id as string, run.user_id as string) });
    }
    case 'secret-answer': {
      // The answer to a secret card on one of this run's own steps (an engine waiting in its request_secret call).
      const b = z.object({ eventId: z.string().uuid() }).parse(raw);
      await renew(runId, lease);
      const [ev] = await sql`select data->>'secretAnswer' as answer from public.events where id = ${b.eventId} and run_id = ${runId} and type = 'tool'`;
      return json({ answer: ev?.answer === 'saved' || ev?.answer === 'declined' ? ev.answer : null });
    }
    case 'schedule': {
      // task.schedule, which the user approved: for this run's own agent and task, never one the request names.
      const b = z.object({ when: z.string().trim().min(1).max(64), task: z.string().trim().min(1).max(8000), title: z.string().trim().max(80).optional() }).parse(raw);
      await renew(runId, lease);
      return json(await createReminder({ userId: run.user_id as string, agentId: run.agent_id as string, sessionId: run.session_id as string, lease: { runId, leaseId: lease! }, ...b }));
    }
    case 'lesson': {
      // memory.add_lesson: a line in this run's own agent's playbook.
      const b = z.object({ lesson: z.string().trim().min(1).max(LESSON_MAX_CHARS) }).parse(raw);
      await renew(runId, lease);
      return json({ result: await storeFor(run, lease).addLesson(cleanLesson(b.lesson)) });
    }
    case 'goal': {
      // task.update_goal: the goal this run's own task is for, never one the request names.
      const b = z.object({ steps: z.array(z.unknown()).max(60), status: z.enum(['active', 'done']).optional(), note: z.string().max(4000).optional() }).parse(raw);
      await renew(runId, lease);
      return json(await storeFor(run, lease).updateGoal(goalUpdate(b)));
    }
    case 'agent-answer': {
      const b = z.object({ key: z.string().min(1).max(100) }).parse(raw);
      await renew(runId, lease);
      return json(await agentAnswer(run.user_id as string, runId, b.key));
    }
    case 'ask-cancel': {
      const b = z.object({ key: z.string().min(1).max(100) }).parse(raw);
      await cancelAsk(run.user_id as string, runId, b.key);
      return json({ ok: true });
    }
    case 'memory': {
      const b = z.object({ op: z.enum(['add', 'remove']), value: z.string().max(600) }).parse(raw);
      const s = storeFor(run, lease);
      return json(b.op === 'add' ? { id: await s.memory.add(b.value) } : { ok: await s.memory.remove(b.value) });
    }
    case 'artifact': {
      // Bytes for model input, scoped to this run's user: images (an uploaded screenshot) and attached text files.
      const b = z.object({ id: z.string().uuid() }).parse(raw);
      const [a] = await sql`select blob_path, name, mime, size from public.artifacts where id = ${b.id} and user_id = ${run.user_id}`;
      if (a && isDocumentAttachment({ name: a.name, mime: a.mime, size: Number(a.size) })) {
        // A PDF or Word file goes as the words in it.
        const text = await artifactText(b.id, a.blob_path);
        return json(text === null ? { found: false } : { found: true, mime: 'text/plain', data: Buffer.from(text).toString('base64') });
      }
      const usable = a && (String(a.mime).startsWith('image/') ? Number(a.size) <= 20 * 1024 * 1024 : isTextAttachment({ name: a.name, mime: a.mime, size: Number(a.size) }));
      if (!usable) return json({ found: false });
      const bytes = await readArtifactBytes(a.blob_path);
      return json(bytes ? { found: true, mime: a.mime, data: bytes.toString('base64') } : { found: false });
    }
    case 'live': {
      const b = z.object({ image: z.string().max(400_000), url: z.string().max(2000).optional(), title: z.string().max(300).optional() }).parse(raw);
      await storeFor(run, lease).live({ image: b.image, url: b.url, title: b.title });
      return json({ ok: true });
    }
    case 'mcp': {
      const b = z.object({ name: z.string(), args: z.record(z.string(), z.unknown()) }).parse(raw);
      const allowedMcp = ((run.agent_tools as Partial<AgentTools> | undefined)?.mcp ?? []).filter((id): id is string => typeof id === 'string');
      if (!allowedMcp.length) return json({ output: 'That connected tool is not enabled for this agent.', isError: true });
      const ns = b.name.slice(0, b.name.indexOf('.'));
      const conns = await sql`select id, config from public.connections where user_id = ${run.user_id} and provider = 'mcp' and status <> 'disabled' and id = any(${allowedMcp}::uuid[])`;
      const c = conns.find((x) => mcpNamespace(x.id) === ns);
      const tool = (c?.config.tools as McpToolInfo[] | undefined)?.find((t) => t.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) === b.name.slice(ns.length + 1));
      if (!c || !tool) return json({ output: 'That connected tool is no longer available.', isError: true });
      const secret = await connectionSecret(run.user_id, 'mcp', c.id);
      // The device's Stop aborts this request. Before the tool is called the run is read again (W-190): it must
      // still be active, not stopped and this lease's (a lost lease answers 409, as above), so a Stop that came
      // while connecting means no call.
      const stillWanted = async () => {
        const now = await loadRun(device, runId);
        requireLease(now, lease);
        return (now.status === 'queued' || now.status === 'running') && !now.cancel_requested;
      };
      // Bounded inside the function's 300 s, so a stalled server or check ends with an answer (W-193).
      return json(await callMcp(c.config.url, secret?.secret, tool.name, b.args, { signal: req.signal, stillWanted, timeoutMs: 240_000 }));
    }
    case 'github': {
      const b = z.object({ method: z.enum(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']), path: z.string().max(500), body: z.unknown().optional() }).parse(raw);
      const tools = { ...DEFAULT_TOOLS, ...(run.agent_tools as Partial<AgentTools> | undefined) };
      if (!tools.github) return json({ output: 'GitHub is not enabled for this agent.', isError: true });
      const gh = await connectionSecret(run.user_id, 'github');
      if (!gh) return json({ output: 'GitHub is not connected. Ask the user to connect it in Connections.', isError: true });
      if (!b.path.startsWith('/') || b.path.includes('://')) return json({ output: 'Path must start with /', isError: true });
      // Read the run again right before sending, as for MCP (W-194): it must still be this lease's (a lost
      // lease answers 409), active and not stopped. The device's Stop aborts the request, and the call with it.
      const now = await loadRun(device, runId);
      requireLease(now, lease);
      if ((now.status !== 'queued' && now.status !== 'running') || now.cancel_requested || req.signal.aborted) {
        return json({ output: 'The GitHub request was not sent because the task was stopped.', isError: true });
      }
      const res = await fetch(`https://api.github.com${b.path}`, {
        method: b.method,
        headers: { authorization: `Bearer ${gh.secret}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'wren-agent' },
        body: b.method === 'GET' || b.body === undefined ? undefined : JSON.stringify(b.body),
        signal: req.signal,
      });
      const text = await readResponseCapped(res, 512 * 1024);
      return json({ output: `HTTP ${res.status}\n${text.slice(0, 40000)}`, isError: res.status >= 400 });
    }
    case 'finish': {
      const outcome = OutcomeSchema.parse(raw) as LoopOutcome;
      if (outcome.kind === 'yield') {
        await sql`update public.runs set lease_id = null, lease_until = null, step = greatest(step, ${outcome.steps}) where id = ${runId} and lease_id = ${lease}`;
      } else {
        await finishRun(runId, outcome, lease!);
      }
      return json({ ok: true });
    }
    case 'model':
      return modelProxy(req, run);
  }
  throw new HttpError(404, 'Unknown action.', 'not_found');
});

// Streams NDJSON: {"type":"text","delta":...}... then {"type":"final","turn":...}
// or {"type":"error",...}. The transcript is read from the database.
async function modelProxy(req: Request, run: Record<string, unknown>): Promise<Response> {
  const b = await body(
    req,
    z.object({
      source: z.enum(['openai', 'anthropic', 'xai', 'gateway', 'platform']),
      model: z.string().max(200),
      connectionId: z.string().uuid().optional(),
      throughSeq: z.number().int().nonnegative().optional(),
      effort: z.enum(EFFORTS).optional(),
      instructions: z.string().max(100_000),
      tools: z.array(z.object({ namespace: z.string(), name: z.string(), description: z.string(), parameters: z.record(z.string(), z.unknown()) })).max(200),
      hosted: z.array(z.object({ type: z.literal('web_search') })).max(2),
    }),
  );
  const userId = run.user_id as string;
  let credential: string | (() => Promise<string>);
  if (b.source === 'platform') {
    const [p] = await db()`select email from public.profiles where id = ${userId}`;
    assertPlatformAllowed({ email: p?.email ?? '' });
    credential = operatorGatewayToken;
  } else {
    const key = await connectionSecret(userId, b.source, b.connectionId);
    if (!key) throw new HttpError(400, `Connect your ${b.source} API key in Connections first.`, 'no_credentials');
    credential = key.secret;
  }
  const loadImage = async (ref: ImageRef) => {
    if (!ref.artifactId) return null;
    const [a] = await db()`select blob_path, mime from public.artifacts where id = ${ref.artifactId} and user_id = ${userId}`;
    const bytes = a ? await readArtifactBytes(a.blob_path) : null;
    return bytes ? { mime: a.mime, data: bytes.toString('base64') } : null;
  };
  const client = createModelClient({ source: b.source, credential, loadImage });
  // The desktop's loop runs without the files: attached text goes to the model from here.
  const history = promptHistory(await storeFor(run, null).events(), b.throughSeq);
  const events = await withAttachedText(history, attachmentLoader(userId), req.signal);
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (o: unknown) => controller.enqueue(enc.encode(JSON.stringify(o) + '\n'));
      try {
        const turn = await client.stream(
          { model: b.model, instructions: b.instructions, events, tools: b.tools, hosted: b.hosted, effort: b.effort, signal: req.signal },
          (e: ModelStreamEvent) => send(e),
        );
        send({ type: 'final', turn });
      } catch (e) {
        const err = e as { message: string; status?: number; code?: string; retryable?: boolean };
        send({ type: 'error', message: friendlyModelError(err), raw: err.message, status: err.status, code: err.code, retryable: !!err.retryable });
      }
      controller.close();
    },
  });
  return new Response(stream, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' } });
}

