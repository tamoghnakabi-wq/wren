import { z } from 'zod';
import { HttpError, requireDevice } from '@/lib/auth';
import { db, type Json } from '@/lib/db';
import { body, json, route } from '@/lib/http';

// What a task changed on this computer (desktop main/changes): names, kinds of change and line counts, never the
// files' contents. Sent when the task ends, and again after the user puts something back there.

const count = z.number().int().min(0).max(1_000_000_000);
const FileChange = z.object({
  n: count,
  kind: z.enum(['added', 'edited', 'deleted', 'moved']),
  path: z.string().min(1).max(4096),
  from: z.string().max(4096).optional(),
  add: count,
  del: count,
  binary: z.boolean().optional(),
  size: z.number().min(0).max(Number.MAX_SAFE_INTEGER),
  undoable: z.boolean(),
  undone: z.boolean(),
});
const Schema = z.object({
  runId: z.string().uuid(),
  total: count,
  partial: z.boolean().default(false),
  /** Left out when something was put back: whether another task worked there at the time doesn't change. */
  shared: z.boolean().optional(),
  files: z.array(FileChange).max(300),
});

export const POST = route(async (req) => {
  const device = await requireDevice(req);
  const b = await body(req, Schema);
  await db().begin(async (tx) => {
    // Only a run of this very computer; its lock keeps two reports of one run in order.
    const [run] = await tx`select id, session_id from public.runs where id = ${b.runId} and user_id = ${device.userId} and device_id = ${device.id} for no key update`;
    if (!run) throw new HttpError(404, 'That task isn’t this computer’s.', 'not_found');
    const [had] = await tx`select files from public.run_changes where run_id = ${b.runId}`;
    if (!had && !b.total) return; // nothing changed: nothing to show
    const before = new Set(((had?.files ?? []) as { path: string; undone?: boolean }[]).filter((f) => f.undone).map((f) => f.path));
    const putBack = b.files.some((f) => f.undone && !before.has(f.path));
    await tx`
      insert into public.run_changes (run_id, user_id, session_id, device_id, files, total, partial, shared, undone_at)
      values (${b.runId}, ${device.userId}, ${run.session_id}, ${device.id}, ${tx.json(b.files as unknown as Json)}, ${b.total}, ${b.partial}, ${b.shared ?? false}, ${putBack ? tx`now()` : null})
      on conflict (run_id) do update set files = excluded.files, total = excluded.total, partial = excluded.partial,
        shared = ${b.shared === undefined ? tx`run_changes.shared` : b.shared}, undone_at = coalesce(excluded.undone_at, run_changes.undone_at)`;
  });
  return json({ ok: true });
});
