import { z } from 'zod';
import { requireDevice } from '@/lib/auth';
import { db, type Json } from '@/lib/db';
import { body, json, route } from '@/lib/http';

// How much of the AI apps' plans is used, for the morning summary: percentages, window names and reset times, sent
// by the computer when the heartbeat asks (`wants.planLimits`), and kept only while the user has that switch on.
const when = z.number().int().min(0).max(8_640_000_000_000_000).nullable();
const Schema = z.object({
  apps: z
    .array(
      z.object({
        app: z.enum(['claude-code', 'codex', 'grok-build']),
        plan: z.string().max(60).optional(),
        windows: z.array(z.object({ id: z.string().max(80), label: z.string().max(80), minutes: z.number().int().min(0).max(1_000_000).nullable(), used: z.number().min(0).max(100), resetsAt: when })).max(12),
      }),
    )
    .max(3),
});

export const POST = route(async (req) => {
  const device = await requireDevice(req);
  const b = await body(req, Schema);
  const sql = db();
  const [row] = await sql`
    with enabled as (
      select id from public.profiles where id = ${device.userId}
        and settings @> '{"morningSummary": true, "morningLimits": true}'::jsonb for share
    )
    update public.devices d set plan_limits = ${sql.json(b.apps as unknown as Json)}, plan_limits_at = now()
    from enabled p
    where d.id = ${device.id} and p.id = d.user_id and d.revoked_at is null
    returning d.id`;
  return json({ saved: !!row });
});
