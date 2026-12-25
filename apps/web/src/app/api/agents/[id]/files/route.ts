import { z } from 'zod';
import { HttpError, requireUser } from '@/lib/auth';
import { db } from '@/lib/db';
import { body, json, notFound, route, uuid } from '@/lib/http';
import { MAX_AGENT_FILES } from '@/lib/task-context';

// The files an agent always has (lib/task-context.ts): POST adds some of the user's files, DELETE ?file= takes one
// off again. The files themselves stay in Files.
type Ctx = { params: Promise<{ id: string }> };

export const POST = route<Ctx>(async (req, ctx) => {
  const user = await requireUser(req);
  const id = uuid.parse((await ctx.params).id);
  const { files } = await body(req, z.object({ files: z.array(z.string().uuid()).min(1).max(MAX_AGENT_FILES) }));
  await db().begin(async (tx) => {
    // The agent's row is locked, so two at once can't both fit the last place.
    const [agent] = await tx`select id from public.agents where id = ${id} and user_id = ${user.id} and archived_at is null for no key update`;
    if (!agent) notFound('Agent not found.');
    const mine = await tx`select id from public.artifacts where user_id = ${user.id} and id in ${tx(files)}`;
    if (mine.length !== new Set(files).size) notFound('File not found.');
    for (const f of new Set(files)) await tx`insert into public.agent_files (agent_id, artifact_id, user_id) values (${id}, ${f}, ${user.id}) on conflict do nothing`;
    const [{ n }] = await tx`select count(*)::int as n from public.agent_files where agent_id = ${id}`;
    if (n > MAX_AGENT_FILES) throw new HttpError(400, `An agent can always have up to ${MAX_AGENT_FILES} files.`, 'too_many');
  });
  return json({ ok: true }, 201);
});

export const DELETE = route<Ctx>(async (req, ctx) => {
  const user = await requireUser(req);
  const id = uuid.parse((await ctx.params).id);
  const file = uuid.parse(new URL(req.url).searchParams.get('file'));
  await db()`delete from public.agent_files where agent_id = ${id} and artifact_id = ${file} and user_id = ${user.id}`;
  return json({ ok: true });
});
