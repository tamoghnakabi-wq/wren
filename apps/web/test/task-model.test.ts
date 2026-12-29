import { describe, expect, it } from 'vitest';
import type { Agent } from '../src/lib/client/types';
import { modelName, rememberChoice, rememberedChoice } from '../src/lib/client/model-memory';
import { choiceFor, sameModel, taskModel } from '../src/lib/task-model';

const claude = { source: 'claude-code', model: 'default', effort: 'high' } as const;
const openai = { source: 'openai', model: 'gpt-6.1-sol', connectionId: 'key-1', effort: 'high' } as const;

describe('the model a task uses', () => {
  it('is the agent’s until the task has its own', () => {
    expect(taskModel(claude, null)).toBe(claude);
    expect(taskModel(claude, { source: 'claude-code', model: 'sonnet' })).toEqual({ source: 'claude-code', model: 'sonnet' });
    expect(taskModel(claude, { source: 'claude-code', model: 'sonnet', effort: 'low' })).toEqual({ source: 'claude-code', model: 'sonnet', effort: 'low' });
  });

  it('keeps the agent’s own key, whatever the choice says', () => {
    expect(taskModel(openai, { source: 'openai', model: 'gpt-6.3-astra', connectionId: 'someone-elses' })).toEqual({ source: 'openai', model: 'gpt-6.3-astra', connectionId: 'key-1' });
  });

  it('ignores a choice made for another provider, or one that isn’t a choice', () => {
    expect(taskModel(claude, { source: 'codex', model: 'gpt-6.3-astra' })).toBe(claude);
    for (const bad of [undefined, 'sonnet', 7, {}, { source: 'claude-code' }, { source: 'claude-code', model: '' }, { source: 'claude-code', model: 4 }]) expect(choiceFor(claude, bad)).toBeUndefined();
    expect(choiceFor(claude, { source: 'claude-code', model: 'sonnet', effort: 'enormous' })).toEqual({ source: 'claude-code', model: 'sonnet' });
    expect(choiceFor(undefined, claude)).toBeUndefined();
  });

  it('tells two choices apart by model and effort', () => {
    expect(sameModel(claude, { source: 'claude-code', model: 'default', effort: 'high' })).toBe(true);
    expect(sameModel(claude, { source: 'claude-code', model: 'default' })).toBe(false);
    expect(sameModel(claude, { source: 'claude-code', model: 'opus', effort: 'high' })).toBe(false);
  });
});

describe('the model the message box remembers for new tasks', () => {
  const box = () => {
    let raw: string | null = null;
    return { getItem: () => raw, setItem: (_k: string, v: string) => void (raw = v), get raw() { return raw; } };
  };
  const agent = { id: 'a1', model: claude } as unknown as Agent;

  it('is there for the agent’s next task, and only that agent’s', () => {
    const s = box();
    rememberChoice(s, 'u1', agent, { source: 'claude-code', model: 'sonnet', effort: 'low' });
    expect(rememberedChoice(s.raw, agent)).toEqual({ source: 'claude-code', model: 'sonnet', effort: 'low' });
    expect(rememberedChoice(s.raw, { ...agent, id: 'a2' })).toBeUndefined();
  });

  it('ends when the agent’s own model is changed, which is the newer decision', () => {
    const s = box();
    rememberChoice(s, 'u1', agent, { source: 'claude-code', model: 'sonnet' });
    expect(rememberedChoice(s.raw, { ...agent, model: { ...claude, effort: 'max' } })).toBeUndefined();
    expect(rememberedChoice(s.raw, { ...agent, model: { source: 'codex', model: 'default' } })).toBeUndefined();
  });

  it('is dropped by choosing the agent’s own model again', () => {
    const s = box();
    rememberChoice(s, 'u1', agent, { source: 'claude-code', model: 'sonnet' });
    rememberChoice(s, 'u1', agent, { ...claude });
    expect(s.raw).toBe('{}');
    rememberChoice(s, 'u1', agent, { source: 'claude-code', model: 'sonnet' });
    rememberChoice(s, 'u1', agent, null);
    expect(rememberedChoice(s.raw, agent)).toBeUndefined();
  });

  it('survives damaged storage and keeps to a hundred agents', () => {
    for (const raw of ['', '{', '[]', 'null', '{"a1":5}', '{"a1":{"over":"claude-code default high"}}']) expect(rememberedChoice(raw, agent)).toBeUndefined();
    const s = box();
    for (let i = 0; i < 120; i++) rememberChoice(s, 'u1', { ...agent, id: `x${i}` }, { source: 'claude-code', model: 'sonnet' });
    const kept = Object.keys(JSON.parse(s.raw!));
    expect(kept).toHaveLength(100);
    expect(kept.at(-1)).toBe('x119');
  });
});

it('names a model that isn’t in the list without its provider', () => {
  expect(modelName('anthropic/claude-opus-5.6', [])).toBe('claude-opus-5.6');
  expect(modelName('sonnet', [{ id: 'sonnet', name: 'Sonnet 5.6' }])).toBe('Sonnet 5.6');
});
