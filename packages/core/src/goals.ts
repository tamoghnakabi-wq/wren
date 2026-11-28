// Goals (as Muse has them): something the user is working towards with one agent, broken into steps the agent
// keeps up to date (task.update_goal) and the user can tick too, with check-ins every day or week. And the
// playbook: lessons an agent writes down for itself (memory.add_lesson), given with every task.

export interface GoalStep {
  text: string;
  done: boolean;
}

export const GOAL_MAX_STEPS = 30;
export const GOAL_STEP_CHARS = 200;
export const GOAL_NOTE_CHARS = 1000;
export const PLAYBOOK_MAX_CHARS = 8000;
export const LESSON_MAX_CHARS = 300;

/** What task.update_goal asks for, cleaned. */
export interface GoalUpdate {
  steps: GoalStep[];
  status?: 'active' | 'done';
  note?: string;
}

/** A goal as a task is told about it (in its context). */
export interface GoalInfo {
  title: string;
  details: string;
  steps: GoalStep[];
  status: string;
  note?: string;
}

const oneLine = (s: string, n: number) => s.replace(/\s+/g, ' ').trim().slice(0, n);

/** Steps from anyone (an agent, a browser): text on one line, at most 200 characters each, at most 30. */
export function cleanSteps(v: unknown): GoalStep[] {
  if (!Array.isArray(v)) return [];
  const out: GoalStep[] = [];
  for (const s of v) {
    const text = oneLine(typeof s === 'string' ? s : typeof (s as GoalStep)?.text === 'string' ? (s as GoalStep).text : '', GOAL_STEP_CHARS);
    if (!text) continue;
    out.push({ text, done: typeof s === 'object' && s !== null && (s as GoalStep).done === true });
    if (out.length === GOAL_MAX_STEPS) break;
  }
  return out;
}

export function goalUpdate(args: Record<string, unknown>): GoalUpdate {
  const status = args.status === 'done' || args.status === 'active' ? args.status : undefined;
  const note = typeof args.note === 'string' ? args.note.trim().slice(0, GOAL_NOTE_CHARS) : undefined;
  return { steps: cleanSteps(args.steps), status, note: note || undefined };
}

/** "3 of 5 steps done". */
export function goalProgress(steps: GoalStep[]): string {
  return `${steps.filter((s) => s.done).length} of ${steps.length} step${steps.length === 1 ? '' : 's'} done`;
}

/** A lesson for the playbook: one line, at most 300 characters. */
export const cleanLesson = (v: unknown) => (typeof v === 'string' ? oneLine(v, LESSON_MAX_CHARS) : '');

/** The answers an agent offered with task.ask_user, cleaned: up to 4 distinct short ones. */
export function askOptions(args: Record<string, unknown> | undefined): string[] {
  const raw = Array.isArray(args?.options) ? (args!.options as unknown[]) : [];
  const out: string[] = [];
  for (const o of raw) {
    const t = typeof o === 'string' ? oneLine(o, 80) : '';
    if (t && !out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
    if (out.length === 4) break;
  }
  return out;
}
