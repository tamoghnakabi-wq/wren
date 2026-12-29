import { z } from 'zod';
import { requireUser } from '@/lib/auth';
import { db, type Json } from '@/lib/db';
import { body, json, route } from '@/lib/http';
import { deleteArtifactBlob } from '@/lib/blob';
import { SandboxHost } from '@/lib/runner/sandbox-host';

export const maxDuration = 300;

const Schema = z.object({
  displayName: z.string().trim().min(1).max(60).optional(),
  timezone: z.string().max(64).optional(),
  onboarded: z.boolean().optional(),
  settings: z
    .object({
      openaiAccess: z.enum(['chatgpt', 'api']),
      openaiAllowFallback: z.boolean(),
      chatgptWelcomed: z.boolean(),
      tzChecked: z.boolean(),
      notifyOnComplete: z.boolean(),
      notifyOnApproval: z.boolean(),
      resumeAfterLimits: z.boolean(),
      morningSummary: z.boolean(),
      morningHour: z.number().int().min(0).max(23),
      morningLimits: z.boolean(),
      seenVersion: z.string().regex(/^\d+\.\d+\.\d+$/).max(32),
    })
    .partial()
    .optional(),
});

export const POST = route(async (req) => {
  const user = await requireUser(req);
  const b = await body(req, Schema);
  if (b.timezone) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: b.timezone });
    } catch {
      return json({ error: 'Unknown timezone.' }, 400);
    }
  }
  const sql = db();
  const profile = await sql.begin(async (tx) => {
    const [p] = await tx`
      update public.profiles set
        display_name = coalesce(${b.displayName ?? null}, display_name),
        timezone = coalesce(${b.timezone ?? null}, timezone),
        onboarded_at = case when ${b.onboarded ?? false} then coalesce(onboarded_at, now()) else onboarded_at end,
        settings = settings || ${tx.json((b.settings ?? {}) as Json)}
      where id = ${user.id} returning *`;
    // Plan limits are kept only while the summary shows them, in earlier summaries too.
    if (b.settings?.morningSummary === false || b.settings?.morningLimits === false) {
      await tx`update public.devices set plan_limits = null, plan_limits_at = null where user_id = ${user.id} and plan_limits_at is not null`;
      await tx`update public.digests set data = jsonb_set(data, '{limits}', '[]'::jsonb) where user_id = ${user.id} and jsonb_array_length(data->'limits') > 0`;
    }
    return p;
  });
  return json(profile);
});

/** Delete the account and everything in it (needs a recently verified second step). */
export const DELETE = route(async (req) => {
  const user = await requireUser(req, { stepUp: true });
  const { confirm } = await body(req, z.object({ confirm: z.literal('DELETE') }));
  if (confirm !== 'DELETE') return json({ error: 'Type DELETE to confirm.' }, 400);
  const sql = db();
  // Archive every agent and mark active runs to stop first so no in-flight tick creates a fresh VM
  // while we are deleting the existing ones (W-158).
  await sql`update public.agents set archived_at = coalesce(archived_at, now()) where user_id = ${user.id}`;
  await sql`update public.runs set cancel_requested = true where user_id = ${user.id} and status in ('queued', 'running', 'waiting', 'paused')`;
  await sql`update public.schedules set enabled = false where user_id = ${user.id}`;
  // Remove stored files and the agents' cloud computers before the rows go.
  const blobs = await sql`select blob_path from public.artifacts where user_id = ${user.id}`;
  for (const b of blobs) await deleteArtifactBlob(b.blob_path);
  const agents = await sql`select id from public.agents where user_id = ${user.id}`;
  for (const a of agents) await SandboxHost.deleteComputers(a.id);
  await sql`select public.wren_delete_account(${user.id})`;
  return json({ ok: true });
});
