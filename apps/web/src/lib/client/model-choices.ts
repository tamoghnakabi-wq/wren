'use client';

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useApp } from '@/components/app/provider';
import type { TaskModel } from '../task-model';
import { api } from './api';
import { MEMORY_EVENT, memoryKey, rememberChoice, rememberedChoice } from './model-memory';
import { engineModels, mergeOpenAIModels, type ModelChoice } from './sources';
import type { Agent, Device } from './types';

// The models an agent's provider offers, for the model menu in the message box and the switcher on the agent's page,
// and the model the box remembers for an agent's new tasks.

const engineCap = (d: Pick<Device, 'capabilities'>, source: string) =>
  source === 'claude-code' ? d.capabilities?.claudeCode : source === 'codex' ? d.capabilities?.codex : source === 'grok-build' ? d.capabilities?.grokBuild : source === 'opencode' ? d.capabilities?.opencode : undefined;
export const isEngine = (source: string) => ['claude-code', 'codex', 'grok-build', 'opencode'].includes(source);

/** What a provider's own list said, for a while: opening the menu again shows it at once. */
const lists = new Map<string, { at: number; models: ModelChoice[]; note: string | null }>();
const FRESH_MS = 5 * 60_000;

export interface ModelChoices {
  models: ModelChoice[];
  loading: boolean;
  /** Why there is nothing (or not everything) to choose from. */
  note: string | null;
  /** OpenAI's starter list, before a sign-in or key brings the account's own. */
  starter: boolean;
}

/** `wanted`: ask the provider now (the menu is open); lists a computer reported are there at once. */
export function useModelChoices(agent: Agent | undefined, wanted: boolean, current?: string): ModelChoices {
  const { devices, flags, userId } = useApp();
  const source = agent?.model?.source ?? '';
  const connectionId = agent?.model?.connectionId;
  const own = agent?.model?.model;
  const known = useMemo<ModelChoice[] | null>(() => {
    if (!source || (source === 'platform' && !flags.platform)) return [];
    const list = isEngine(source)
      ? engineModels(source, devices.map((d) => engineCap(d, source)?.models), own || undefined)
      : source === 'local'
        ? devices.flatMap((d) => d.capabilities?.local?.models ?? []).filter((m, i, all) => all.findIndex((x) => x.id === m.id) === i)
        : null;
    // What is in use stays listed, also when its computer no longer reports it.
    return list && [...list, ...[own, current].filter((id, i, all): id is string => !!id && all.indexOf(id) === i && !list.some((m) => m.id === id)).map((id) => ({ id, name: id }))];
  }, [source, devices, own, current, flags.platform]);
  const key = known ? null : JSON.stringify([userId, source, connectionId ?? '']);
  const [, redraw] = useState(0);
  const got = key ? lists.get(key) : undefined;
  useEffect(() => {
    if (!key || !wanted || (lists.has(key) && Date.now() - lists.get(key)!.at < FRESH_MS)) return;
    let gone = false;
    const params = new URLSearchParams({ source, ...(connectionId ? { connectionId } : {}) });
    api<{ models: ModelChoice[]; error?: string; needsConnection?: boolean }>(`/api/models?${params}`)
      .then((r) => lists.set(key, { at: Date.now(), models: r.models ?? [], note: r.error ?? (r.needsConnection && source !== 'openai' ? 'Add an API key for this provider in Connections to see its models.' : null) }))
      // Asked again the next time the menu opens.
      .catch((e) => lists.set(key, { at: 0, models: lists.get(key)?.models ?? [], note: (e as Error).message }))
      .finally(() => !gone && redraw((n) => n + 1));
    return () => {
      gone = true;
    };
  }, [key, wanted, source, connectionId]);

  return useMemo(() => {
    if (known) return { models: known, loading: false, note: known.length || source !== 'local' ? null : 'No local models found. Start LM Studio or Ollama on your computer.', starter: false };
    // Before OpenAI has been asked, the models a signed-in ChatGPT plan listed are known already.
    if (!got) return { models: source === 'openai' ? devices.flatMap((d) => d.capabilities?.chatgpt?.models ?? []).filter((m, i, all) => all.findIndex((x) => x.id === m.id) === i) : [], loading: true, note: null, starter: false };
    const keep = (models: ModelChoice[]) => [...[own, current].filter((id, i, all): id is string => !!id && all.indexOf(id) === i && !models.some((m) => m.id === id)).map((id) => ({ id, name: id })), ...models];
    if (source !== 'openai') return { models: keep(got.models), loading: false, note: got.note, starter: false };
    const merged = mergeOpenAIModels({ apiModels: got.models, chatgptModels: devices.flatMap((d) => d.capabilities?.chatgpt?.models ?? []), current: own || undefined });
    return { models: keep(merged.models), loading: false, note: got.note, starter: merged.isFallback };
  }, [known, got, source, devices, own, current]);
}

// ---------------------------------------------------------------- the choice for new tasks

/** The model chosen for this agent's new tasks in this browser, and how to choose it. */
export function useNewTaskModel(agent: Agent | undefined): [TaskModel | undefined, (c: TaskModel | null) => void] {
  const { userId } = useApp();
  const raw = useSyncExternalStore(
    (cb) => {
      window.addEventListener('storage', cb);
      window.addEventListener(MEMORY_EVENT, cb);
      return () => {
        window.removeEventListener('storage', cb);
        window.removeEventListener(MEMORY_EVENT, cb);
      };
    },
    () => {
      try {
        return localStorage.getItem(memoryKey(userId));
      } catch {
        return memory;
      }
    },
    () => null,
  );
  const choose = useCallback(
    (c: TaskModel | null) => {
      if (!agent) return;
      try {
        rememberChoice(localStorage, userId, agent, c);
      } catch {
        // Storage is off or full: it holds for this window.
        rememberChoice({ getItem: () => memory, setItem: (_k, v) => void (memory = v) }, userId, agent, c);
      }
      window.dispatchEvent(new Event(MEMORY_EVENT));
    },
    [agent, userId],
  );
  return [useMemo(() => rememberedChoice(raw, agent), [raw, agent]), choose];
}
let memory: string | null = null;
