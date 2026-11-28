import { z } from 'zod';
import { requireUser } from '@/lib/auth';
import { CHECK_INS, createGoal } from '@/lib/goals';
import { body, json, route, uuid } from '@/lib/http';

export const maxDuration = 30;

// A new goal: saved, and its task started with the agent (the goal's own conversation).
const Schema = z.object({ agentId: uuid, title: z.string().trim().min(1).max(200), details: z.string().max(4000).default(''), checkIn: z.enum(CHECK_INS).default('weekly') });

export const POST = route(async (req) => {
  const user = await requireUser(req);
  const b = await body(req, Schema);
  return json(await createGoal(user.id, b));
});
