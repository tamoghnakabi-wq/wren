import type { TransactionSql } from 'postgres';
import type { MessageData } from '@wren/core';
import { db } from './db';

// What a task's next message carries besides the user's words: the files its agent always has, and what the user put
// back since the agent last worked. Read by startTask and editSessionMessage (lib/runs.ts).

type Sql = ReturnType<typeof db> | TransactionSql;
export type TaskAttachment = NonNullable<MessageData['attachments']>[number];

/** How many files an agent can always have. */
export const MAX_AGENT_FILES = 10;

/**
 * The files this agent always has, as attachments: all of them for a new task, and for one already going only those
 * the conversation doesn't hold yet (pinned since, or the task was another way in before).
 */
export async function pinnedAttachments(sql: Sql, userId: string, agentId: string, sessionId?: string): Promise<TaskAttachment[]> {
  const rows = await sql`
    select a.id, a.name, a.mime, a.size from public.agent_files f join public.artifacts a on a.id = f.artifact_id
    where f.agent_id = ${agentId} and f.user_id = ${userId} and a.user_id = ${userId}
      ${
        sessionId
          ? sql`and not exists (select 1 from public.events e where e.session_id = ${sessionId} and e.type = 'message' and e.data->>'role' = 'user'
              and e.data->'attachments' @> jsonb_build_array(jsonb_build_object('artifactId', a.id::text)))`
          : sql``
      }
    order by f.created_at limit ${MAX_AGENT_FILES}`;
  return rows.map((a) => ({ artifactId: String(a.id), name: String(a.name), mime: String(a.mime), size: Number(a.size), pinned: true }));
}

/** The message's own files first, then the ones the agent always has that aren't among them. */
export const withPinned = (own: TaskAttachment[], pinned: TaskAttachment[]): TaskAttachment[] => [...own, ...pinned.filter((p) => !own.some((a) => a.artifactId === p.artifactId))];

/** Files the user put back to how they were (on the computer that changed them) since this task last worked. */
export async function putBackSince(sql: Sql, sessionId: string): Promise<string[]> {
  const rows = await sql`
    select c.files from public.run_changes c
    where c.session_id = ${sessionId} and c.undone_at > coalesce((select max(created_at) from public.runs where session_id = ${sessionId}), '-infinity'::timestamptz)
    order by c.created_at`;
  return [...new Set(rows.flatMap((r) => (r.files as { path: string; undone?: boolean }[]).filter((f) => f.undone).map((f) => f.path)))];
}

/**
 * A comparison applies to the opening answer. The first separate follow-up releases it. Count only the
 * runs still represented in this conversation, since editing removes messages but keeps run history.
 */
export async function comparisonContext(sql: Sql, sessionId: string): Promise<{ compare?: { withAgent: string }; compared?: string }> {
  const [r] = await sql`
    select coalesce((select a.name from public.sessions o join public.agents a on a.id = o.agent_id where o.compare_id = s.compare_id and o.id <> s.id limit 1), 'another agent') as name,
      (select count(distinct e.run_id)::int from public.events e where e.session_id = s.id and e.type = 'message' and e.data->>'role' = 'user') as turns
    from public.sessions s where s.id = ${sessionId} and s.compare_id is not null`;
  if (!r) return {};
  if (!r.turns) return { compare: { withAgent: r.name } };
  return r.turns === 1 ? { compared: r.name } : {};
}
