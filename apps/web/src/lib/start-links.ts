import type { TransactionSql } from 'postgres';
import { stripTags } from '@wren/core';
import type { StartTaskInput } from './runs';
import { HttpError } from './auth';
import { guessMime, INLINE_UPLOAD_BYTES } from './blob';
import { randomToken, sha256 } from './crypto';
import { db } from './db';
import { env } from './env';

// Start links: a private address that starts a task for one agent (POST /api/start/<token>), for an iPhone shortcut,
// a script or a web form. Whoever has the address can start tasks, and nothing else: they see no answer, and the task
// asks the user before anything sensitive (runs.ts). The address is shown once; only its hash is stored.

/** Links an account can have. */
export const MAX_START_LINKS = 10;
/** Tasks one link may start in an hour. */
export const STARTS_PER_HOUR = 30;
/** What one request may carry (under the platform's 4.5 MB), and how many files. */
export const START_BYTES = INLINE_UPLOAD_BYTES;
export const START_FILES = 5;
/** Longer text than this arrives as an attached file, so the task stays readable. */
const TEXT_INLINE = 6000;

export const linkAddress = (token: string) => `${env.appUrl}/api/start/${token}`;

/** A new address for a link, replacing its last one (which stops working). */
export async function newAddress(linkId: string, sql: ReturnType<typeof db> | TransactionSql = db()): Promise<string> {
  const token = randomToken();
  await sql`
    insert into public.start_link_secrets (link_id, token_hash) values (${linkId}, ${sha256(token)})
    on conflict (link_id) do update set token_hash = excluded.token_hash, hour_start = now(), hour_count = 0`;
  return linkAddress(token);
}

export interface OpenLink {
  id: string;
  userId: string;
  agentId: string;
  agentName: string;
  name: string;
  instructions: string;
}

/** The link behind an address, counted against its hourly limit. Says nothing about an address that isn't one. */
export async function openLink(token: string): Promise<OpenLink> {
  const gone = () => new HttpError(404, 'This link doesn’t work. It may have been deleted or replaced; copy the new one from Wren.', 'not_found');
  if (!/^[\w-]{40,64}$/.test(token)) throw gone();
  const sql = db();
  const [l] = await sql`
    select l.id, l.user_id, l.agent_id, l.name, l.instructions, l.paused, a.name as agent_name
    from public.start_link_secrets s join public.start_links l on l.id = s.link_id join public.agents a on a.id = l.agent_id and a.archived_at is null
    where s.token_hash = ${sha256(token)}`;
  if (!l) throw gone();
  if (l.paused) throw new HttpError(403, `“${l.name}” is paused. Turn it on in Wren to use it.`, 'paused');
  const [c] = await sql`
    update public.start_link_secrets set
      hour_count = case when hour_start < now() - interval '1 hour' then 1 else hour_count + 1 end,
      hour_start = case when hour_start < now() - interval '1 hour' then now() else hour_start end
    where link_id = ${l.id} and (hour_start < now() - interval '1 hour' or hour_count < ${STARTS_PER_HOUR}) returning hour_count`;
  if (!c) throw new HttpError(429, `“${l.name}” has started ${STARTS_PER_HOUR} tasks in the last hour, the most one link may. Try again later.`, 'too_many');
  return { id: l.id, userId: l.user_id, agentId: l.agent_id, agentName: l.agent_name, name: l.name, instructions: l.instructions };
}

export interface Sent {
  title: string;
  text: string;
  files: { name: string; mime: string; data: Buffer }[];
}

/** What a request sent: JSON, a form, plain text, or a file as it is. Nothing is fetched, a web address stays text. */
export async function readSent(req: Request): Promise<Sent> {
  const tooBig = () => new HttpError(413, `That’s too large: a link takes up to ${START_BYTES / (1024 * 1024)} MB at a time.`, 'too_large');
  if (Number(req.headers.get('content-length') ?? 0) > START_BYTES + 64 * 1024) throw tooBig();
  const raw = await readUpTo(req, START_BYTES + 64 * 1024);
  if (!raw) throw tooBig();
  const contentType = req.headers.get('content-type') ?? '';
  const type = contentType.split(';')[0].trim().toLowerCase();
  if (type === 'multipart/form-data' || type === 'application/x-www-form-urlencoded') {
    const form = await new Response(new Uint8Array(raw), { headers: { 'content-type': contentType } }).formData().catch(() => null);
    if (!form) throw new HttpError(400, 'Wren couldn’t read that form.', 'invalid');
    const fields: Record<string, unknown> = {};
    const files: Sent['files'] = [];
    for (const [key, value] of form.entries()) {
      if (typeof value === 'string') fields[key] = key in fields ? `${fields[key]}\n${value}` : value;
      else if (value.size) files.push({ name: value.name || 'file', mime: mimeOf(value.type, value.name), data: Buffer.from(await value.arrayBuffer()) });
    }
    if (files.length > START_FILES) throw new HttpError(400, `Send up to ${START_FILES} files at a time.`, 'invalid');
    return { ...fromFields(fields), files };
  }
  const text = !type || type.startsWith('text/') || type === 'application/json' || type.endsWith('+json') ? utf8(raw) : null;
  if (text !== null) {
    if (type === 'application/json' || type.endsWith('+json') || (!type && /^\s*[{[]/.test(text))) {
      try {
        const v = JSON.parse(text) as unknown;
        if (typeof v === 'string') return { title: '', text: v.trim(), files: [] };
        if (v && typeof v === 'object' && !Array.isArray(v)) return { ...fromFields(v as Record<string, unknown>), files: [] };
        return { title: '', text: JSON.stringify(v, null, 2), files: [] };
      } catch {
        if (type) throw new HttpError(400, 'That isn’t valid JSON.', 'invalid');
      }
    }
    return { title: '', text: text.trim(), files: [] };
  }
  // A file as the request's whole body (Shortcuts' "File" body, curl --data-binary).
  if (!raw.length) return { title: '', text: '', files: [] };
  const name = fileNameFrom(req) ?? `Shared file${EXT[type] ?? ''}`;
  return { title: '', text: '', files: [{ name, mime: mimeOf(type, name), data: raw }] };
}

const EXT: Record<string, string> = { 'application/pdf': '.pdf', 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/heic': '.heic', 'application/zip': '.zip', 'audio/mpeg': '.mp3', 'video/mp4': '.mp4' };
const mimeOf = (type: string, name: string) => {
  const t = type.split(';')[0].trim().toLowerCase();
  return t && t !== 'application/octet-stream' && /^[\w.+-]+\/[\w.+-]+$/.test(t) ? t : guessMime(name);
};
const utf8 = (b: Uint8Array) => {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    return null;
  }
};

function fileNameFrom(req: Request): string | null {
  const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(req.headers.get('content-disposition') ?? '');
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]).trim() || null;
  } catch {
    return m[1].trim() || null;
  }
}

/** The body, or null once it is larger than `max` (whatever its content-length says). */
async function readUpTo(req: Request, max: number): Promise<Buffer | null> {
  if (!req.body) return Buffer.alloc(0);
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = req.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts);
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
}

/** `title`, `text` and `url` by name; anything else a form or a webhook sends is passed on as "name: value". */
function fromFields(f: Record<string, unknown>): { title: string; text: string } {
  const say = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'string' ? v.trim() : JSON.stringify(v, null, 2));
  const rest = Object.entries(f)
    .filter(([k, v]) => !['title', 'text', 'url'].includes(k) && say(v))
    .map(([k, v]) => `${k}: ${say(v)}`);
  return { title: say(f.title).replace(/\s+/g, ' ').slice(0, 200), text: [say(f.text), say(f.url), ...rest].filter(Boolean).join('\n') };
}

/** The task a link starts from what was sent. Long text becomes an attached file (`asFile`). */
export function linkTask(link: Pick<OpenLink, 'name' | 'instructions'>, sent: Sent): Pick<StartTaskInput, 'text' | 'title' | 'link'> & { asFile?: string } {
  const asFile = sent.text.length > TEXT_INLINE ? sent.text : undefined;
  const words = [sent.title, asFile ? '(The text that was sent is attached as a file.)' : sent.text].filter(Boolean).map(stripTags).join('\n');
  const instructions = link.instructions.trim();
  if (!instructions && !words && !sent.files.length) throw new HttpError(400, 'Send some text, a web address or a file.', 'invalid');
  const text = instructions ? (words ? `${instructions}\n\nSent through the link:\n${words}` : instructions) : words;
  const about = sent.title || sent.text.split('\n')[0]?.trim() || sent.files[0]?.name || '';
  return { text, title: about ? `${link.name}: ${about}`.slice(0, 80) : link.name, link: { name: link.name, instructed: !!instructions }, asFile };
}
