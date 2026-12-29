import { choiceFor, sameModel, type TaskModel } from '../task-model';
import type { ModelChoice } from './sources';
import type { Agent } from './types';

// The model the message box uses for an agent's new tasks.
// It is kept in this browser, per agent, so a model picked once is there for the next task too. It lasts while the agent's
// own model stays what it was: changing that in the agent's settings is the newer decision.
export const MEMORY_EVENT = 'wren:models';
export const memoryKey = (userId: string) => `wren-models:${userId}`;
type Remembered = Record<string, TaskModel & { over: string }>;
const mark = (m: Agent['model'] | undefined) => `${m?.source ?? ''} ${m?.model ?? ''} ${m?.effort ?? ''}`;

function readMemory(raw: string | null): Remembered {
  try {
    const v = JSON.parse(raw ?? '{}') as Remembered;
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** What a remembered choice means for this agent now; undefined for the agent's own model. */
export function rememberedChoice(raw: string | null, agent: Agent | undefined): TaskModel | undefined {
  const kept = agent && readMemory(raw)[agent.id];
  if (!kept || kept.over !== mark(agent.model)) return undefined;
  const c = choiceFor(agent.model, kept);
  return c && !sameModel(c, agent.model) ? c : undefined;
}

export function rememberChoice(store: Pick<Storage, 'getItem' | 'setItem'>, userId: string, agent: Agent, choice: TaskModel | null): void {
  const all = readMemory(store.getItem(memoryKey(userId)));
  delete all[agent.id];
  if (choice && !sameModel(choice, agent.model)) all[agent.id] = { ...choice, over: mark(agent.model) };
  // The newest hundred: agents come and go.
  store.setItem(memoryKey(userId), JSON.stringify(Object.fromEntries(Object.entries(all).slice(-100))));
}

/** A model's name as the message box shows it: the list's, else its id without the provider in front. */
export const modelName = (id: string, models: ModelChoice[]) => models.find((m) => m.id === id)?.name ?? id.replace(/^[a-z0-9-]+\//, '');
