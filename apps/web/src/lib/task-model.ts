import { isEffort, type Effort, type ModelRef } from '@wren/core/types';

// Which model a task uses. An agent has a provider and a default model; a task can use another model or effort of the
// same provider, chosen in the message box. Shared by the API and the page, so both always say the same.

/** A task's own choice (sessions.model), or what the message box remembers for an agent's new tasks. */
export interface TaskModel {
  source: string;
  model: string;
  effort?: Effort;
}

/** `own` as a choice for this agent: undefined when it isn't one, or was made while the agent had another provider. */
export function choiceFor(agent: ModelRef | null | undefined, own: unknown): TaskModel | undefined {
  const c = own as Partial<TaskModel> | null | undefined;
  if (!agent?.source || !c || typeof c !== 'object' || c.source !== agent.source || typeof c.model !== 'string' || !c.model) return undefined;
  return { source: agent.source, model: c.model, ...(isEffort(c.effort) ? { effort: c.effort } : {}) };
}

export const sameModel = (a: TaskModel, b: TaskModel) => a.source === b.source && a.model === b.model && (a.effort ?? '') === (b.effort ?? '');

/** The model a task's next turn uses: its own choice, else the agent's. The key always stays the agent's. */
export function taskModel(agent: ModelRef, own: unknown): ModelRef {
  const c = choiceFor(agent, own);
  if (!c) return agent;
  const m: ModelRef = { ...agent, model: c.model, effort: c.effort };
  if (!c.effort) delete m.effort;
  return m;
}
