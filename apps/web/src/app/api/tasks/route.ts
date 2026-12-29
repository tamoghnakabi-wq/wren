import { z } from 'zod';
import { requireUser } from '@/lib/auth';
import { TaskModelSchema } from '@/lib/agents';
import { USER_UPLOAD_BYTES } from '@/lib/blob';
import { body, json, route } from '@/lib/http';
import { startCompare } from '@/lib/compare';
import { startTask } from '@/lib/runs';

export const maxDuration = 60;

const Schema = z.object({
  agentId: z.string().uuid(),
  sessionId: z.string().uuid().optional(),
  text: z.string().max(20000).default(''),
  runtime: z.enum(['cloud', 'desktop']).optional(),
  deviceId: z.string().uuid().optional(),
  /** Give the same (new) task to this agent too, to compare the answers. */
  compareWith: z.string().uuid().optional(),
  /** A new task's own model, when the user chose another than the agent's. */
  model: TaskModelSchema.optional(),
  attachments: z
    .array(z.object({ artifactId: z.string().uuid(), name: z.string().max(300), mime: z.string().max(150), size: z.number().int().min(0).max(USER_UPLOAD_BYTES) }))
    .max(10)
    .optional(),
});

export const POST = route(async (req) => {
  const user = await requireUser(req);
  const { compareWith, ...b } = await body(req, Schema);
  const r = compareWith && !b.sessionId ? await startCompare({ userId: user.id, ...b }, compareWith) : await startTask({ userId: user.id, ...b });
  return json(r, 201);
});
