import { db } from './db';

// "Export your data" (Settings → Your data, GET /api/account/export): everything of the account that its pages show,
// as one JSON file, gzipped and streamed so neither the function's memory nor Vercel's 4.5 MB response limit bounds
// it. Only what this signed-in session can already read in the app: no keys or tokens (connection_secrets,
// device_secrets, push subscriptions, task secrets), no secret hints, and files as their list (name, kind, size,
// task), not their contents, which Files and each task offer to download.

const PAGE = 2000;

/** The export, piece by piece: one JSON object `{ exportedAt, format, profile, agents, …, events: [...] }`. */
export async function* exportJson(userId: string): AsyncGenerator<string> {
  const sql = db();
  const field = (name: string, value: unknown) => `,${JSON.stringify(name)}:${JSON.stringify(value)}`;
  yield `{"format":"wren-export-1","exportedAt":${JSON.stringify(new Date().toISOString())}`;
  const [profile] = await sql`select id, email, display_name, timezone, settings, onboarded_at, created_at from public.profiles where id = ${userId}`;
  yield field('profile', profile ?? null);
  yield field('agents', await sql`select id, name, icon, color, instructions, playbook, model, runtime, device_id, tools, autonomy, memory_enabled, archived_at, last_active_at, created_at from public.agents where user_id = ${userId} order by created_at`);
  yield field('memories', await sql`select id, agent_id, content, created_at from public.agent_memories where user_id = ${userId} order by created_at`);
  yield field('alwaysAllowed', await sql`select id, agent_id, tool, label, uses, last_used_at, created_at from public.approval_rules where user_id = ${userId} order by created_at`);
  yield field('goals', await sql`select id, agent_id, session_id, title, details, steps, status, check_in, next_check_in, last_check_in, note, created_at, updated_at from public.goals where user_id = ${userId} order by created_at`);
  yield field('schedules', await sql`select id, agent_id, name, prompt, cron, run_at, timezone, enabled, next_run_at, last_run_at, source_session_id, created_at from public.schedules where user_id = ${userId} order by created_at`);
  yield field('startLinks', await sql`select id, agent_id, name, instructions, paused, uses, last_used_at, created_at from public.start_links where user_id = ${userId} order by created_at`);
  yield field('pinnedFiles', await sql`select agent_id, artifact_id, created_at from public.agent_files where user_id = ${userId} order by created_at`);
  yield field('morningSummaries', await sql`select day, since, data, created_at from public.digests where user_id = ${userId} order by day`);
  yield field('connections', await sql`select id, kind, provider, label, status, created_at from public.connections where user_id = ${userId} order by created_at`);
  yield field('computers', await sql`select id, name, platform, arch, app_version, last_seen_at, created_at, revoked_at from public.devices where user_id = ${userId} order by created_at`);
  yield field('tasks', await sql`select id, agent_id, title, status, runtime, archived_at, parent_session_id, handed_from, compare_id, model, created_at, last_event_at from public.sessions where user_id = ${userId} order by created_at`);
  yield field('approvals', await sql`select id, agent_id, session_id, tool, title, detail, risk, status, decided_at, decided_via, note, created_at from public.approvals where user_id = ${userId} order by created_at`);
  yield field('files', await sql`select id, agent_id, session_id, name, mime, size, kind, source, created_at from public.artifacts where user_id = ${userId} order by created_at`);
  yield field('fileChanges', await sql`select * from public.run_changes where user_id = ${userId} order by created_at`);
  yield field('usage', await sql`select agent_id, source, model, input_tokens, output_tokens, cached_tokens, created_at from public.usage_records where user_id = ${userId} order by created_at`);
  // What was said and done in every task, in pages (the largest part by far).
  yield ',"events":[';
  let after = -1n;
  let first = true;
  for (;;) {
    const rows = await sql`select id, seq, session_id, type, status, data, created_at from public.events where user_id = ${userId} and seq > ${after.toString()} order by seq limit ${PAGE}`;
    for (const r of rows) {
      yield `${first ? '' : ','}${JSON.stringify(r)}`;
      first = false;
    }
    if (rows.length < PAGE) break;
    after = BigInt(String(rows[rows.length - 1].seq));
  }
  yield ']}';
}

/** The export as a gzipped stream of bytes. */
export function exportStream(userId: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const parts = exportJson(userId);
  const text = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await parts.next();
        if (next.done) controller.close();
        else controller.enqueue(enc.encode(next.value));
      } catch (e) {
        controller.error(e);
      }
    },
    async cancel() {
      await parts.return(undefined);
    },
  });
  return text.pipeThrough(new CompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>);
}
