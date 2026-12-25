import { stripTags } from '@wren/core';
import { z } from 'zod';
import { HttpError, requireDevice } from '@/lib/auth';
import { db } from '@/lib/db';
import { body, json, route } from '@/lib/http';
import { startTask } from '@/lib/runs';

// Files arrived in a folder this computer watches (desktop main/watch.ts): start the task the user set for that, on
// this very computer. The files stay there; only their names come here.
export const maxDuration = 60;

/** Tasks watched folders may start in an hour, over all of an account's computers. */
const STARTS_PER_HOUR = 30;

const Schema = z.object({ agentId: z.string().uuid(), folder: z.string().min(1).max(2000), files: z.array(z.string().min(1).max(500)).min(1).max(20), more: z.number().int().min(0).max(100_000).default(0), instructions: z.string().trim().min(1).max(4000) });

/** Names come from whoever made the file: on one line, without anything that could end the list or the quote. */
const name = (s: string) => stripTags(s).replace(/[\p{Cc}\p{Zl}\p{Zp}`]+/gu, ' ').trim();

export const POST = route(async (req) => {
  const device = await requireDevice(req);
  const b = await body(req, Schema);
  const [{ n }] = await db()`select count(*)::int as n from public.runs where user_id = ${device.userId} and trigger = 'folder' and created_at > now() - interval '1 hour'`;
  if (n >= STARTS_PER_HOUR) throw new HttpError(429, `Watched folders have started ${STARTS_PER_HOUR} tasks in the last hour, the most they may.`, 'too_many');
  const files = b.files.map(name);
  const folder = name(b.folder);
  const list = files.map((f) => `- \`${f}\``).join('\n') + (b.more ? `\n- and ${b.more} more` : '');
  const r = await startTask({
    userId: device.userId,
    agentId: b.agentId,
    trigger: 'folder',
    runtime: 'desktop',
    deviceId: device.id,
    watched: { folder },
    title: files.length + b.more > 1 ? `${files.length + b.more} new files in ${folder.split(/[\\/]/).pop() || folder}` : files[0],
    text: `${b.instructions}\n\n${files.length + b.more > 1 ? 'New files' : 'New file'} in \`${folder}\`:\n${list}`,
  });
  return json({ sessionId: r.sessionId, runId: r.runId }, 201);
});
