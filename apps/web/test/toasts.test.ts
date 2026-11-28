import { createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

// Toasts read like notifications (2026-11-29, after T3 Code's): a title, then a muted line under it.
vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: ReactNode }) => createElement('a', { href }, children) }));
vi.mock('@/lib/cx', () => import('../src/lib/cx'));

const { splitToast } = await import('../src/components/ui');

describe('splitToast', () => {
  it('makes the first sentence the title, without its full stop', () => {
    expect(splitToast('Goal set. Its first steps are on the way.')).toEqual({ title: 'Goal set', body: 'Its first steps are on the way.' });
    expect(splitToast('Couldn’t copy. Select the text and copy it yourself.')).toEqual({ title: 'Couldn’t copy', body: 'Select the text and copy it yourself.' });
    expect(splitToast('Draft put aside. Press ⌘⇧S in an empty box to bring it back.')).toEqual({ title: 'Draft put aside', body: 'Press ⌘⇧S in an empty box to bring it back.' });
  });

  it('keeps one sentence whole', () => {
    expect(splitToast('Saved')).toEqual({ title: 'Saved' });
    expect(splitToast('Copied.')).toEqual({ title: 'Copied' });
    expect(splitToast('Approved — the agent is continuing.')).toEqual({ title: 'Approved — the agent is continuing' });
    expect(splitToast('Version 0.1.57 is ready to install.')).toEqual({ title: 'Version 0.1.57 is ready to install' });
  });

  it('keeps an ellipsis, a question and an exclamation', () => {
    expect(splitToast('Stopping…')).toEqual({ title: 'Stopping…' });
    expect(splitToast('Linking...')).toEqual({ title: 'Linking...' });
    expect(splitToast('Done! It’s on Home.')).toEqual({ title: 'Done!', body: 'It’s on Home.' });
  });

  it('only splits before a new sentence', () => {
    expect(splitToast('Failed: e.g. the token was rejected.')).toEqual({ title: 'Failed: e.g. the token was rejected' });
    expect(splitToast(`Brought back a draft. 2 more are put aside.`)).toEqual({ title: 'Brought back a draft', body: '2 more are put aside.' });
  });
});
