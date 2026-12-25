import { deleteArtifactBlob, saveArtifact } from '@/lib/blob';
import { db } from '@/lib/db';
import { env } from '@/lib/env';
import { json, route } from '@/lib/http';
import { startTask } from '@/lib/runs';
import { linkTask, openLink, readSent } from '@/lib/start-links';

// A start link: POST text, JSON, a form or a file here and its agent gets to work (lib/start-links.ts). The address
// itself is the secret, so there is no sign-in, and the answer says only that the task started.
export const maxDuration = 60;

type Ctx = { params: Promise<{ token: string }> };

const HEADERS = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex' };

export const POST = route<Ctx>(async (req, ctx) => {
  const link = await openLink((await ctx.params).token);
  const sent = await readSent(req);
  const task = linkTask(link, sent);
  const files = task.asFile ? [...sent.files, { name: 'Sent text.txt', mime: 'text/plain', data: Buffer.from(task.asFile) }] : sent.files;
  const saved: { id: string; name: string; mime: string; size: number }[] = [];
  let started: { sessionId: string };
  try {
    for (const f of files) saved.push(await saveArtifact({ userId: link.userId, agentId: link.agentId, name: f.name, mime: f.mime, data: f.data, kind: 'upload', source: 'user' }));
    started = await startTask({ userId: link.userId, agentId: link.agentId, trigger: 'link', text: task.text, title: task.title, link: task.link, attachments: saved.map((a) => ({ artifactId: a.id, name: a.name, mime: a.mime, size: a.size })) });
  } catch (e) {
    // Nothing started, so what was sent isn't left behind among the user's files.
    for (const a of saved) {
      const [row] = await db()`delete from public.artifacts where id = ${a.id} and user_id = ${link.userId} returning blob_path`.catch(() => []);
      if (row) await deleteArtifactBlob(row.blob_path).catch(() => {});
    }
    throw e;
  }
  await db()`update public.start_links set uses = uses + 1, last_used_at = now(), last_session_id = ${started.sessionId} where id = ${link.id}`.catch(() => {});
  return json({ ok: true, message: `${link.agentName} is on it.`, task: `${env.appUrl}/app/s/${started.sessionId}` }, { status: 201, headers: HEADERS });
});

// A preview of the address (a chat app's, a browser's) must not start anything.
export const GET = async () => json({ error: 'This is a Wren start link. Send something to it with POST; opening it does nothing.', code: 'post_only' }, { status: 405, headers: { ...HEADERS, allow: 'POST' } });
