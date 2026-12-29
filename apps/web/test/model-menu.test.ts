import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Agent } from '../src/lib/client/types';

// The model picker in the message box. An agent can be saved without a brain (`{}`): Home, which shows the message box
// for the first agent, broke for whoever had one.
vi.mock('next/navigation', () => ({ useRouter: () => ({ push() {} }) }));
vi.mock('@/lib/client/api', () => ({ api: async () => ({}) }));
vi.mock('@/lib/client/model-choices', () => ({ useModelChoices: () => ({ models: [{ id: 'default', name: 'Default – Opus 5.6' }], loading: false, note: null, starter: false }) }));
vi.mock('@/lib/client/model-memory', () => import('../src/lib/client/model-memory'));
vi.mock('@/lib/client/sources', () => import('../src/lib/client/sources'));
vi.mock('@/lib/task-model', () => import('../src/lib/task-model'));
vi.mock('@/lib/cx', () => import('../src/lib/cx'));
const { ToastProvider } = await import('../src/components/ui');
const { ModelMenu } = await import('../src/components/app/model-menu');

const show = (model: unknown) =>
  renderToString(createElement(ToastProvider, null, createElement(ModelMenu, { agent: { id: 'a', name: 'Pip', model } as Agent, onPick: () => {}, inTask: false })));

describe('the model picker', () => {
  it('shows the model an agent has', () => {
    expect(show({ source: 'claude-code', model: 'default' })).toContain('Opus 5.6');
  });
  it('shows nothing for an agent that has none', () => {
    for (const none of [{}, { source: 'claude-code' }, null]) expect(show(none)).not.toContain('<button');
  });
});
