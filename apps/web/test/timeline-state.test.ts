import { describe, expect, it } from 'vitest';
import type { EventRow } from '../src/lib/client/types';
import { lastVisibleEvent, streamingMarkdown, thinkingMode } from '../src/lib/client/timeline-state';

const at = '2026-12-16T15:30:00.000Z';
let seq = 0;
function ev(type: EventRow['type'], status: string, data: Record<string, unknown>, runId = 'r1'): EventRow {
  seq++;
  return { id: `ev-${seq}`, seq, session_id: 's1', run_id: runId, type, status, data, created_at: at, updated_at: at };
}

describe('lastVisibleEvent', () => {
  it('skips hidden reasoning, plan, and task.update_plan rows', () => {
    const reply = ev('message', 'done', { role: 'assistant', text: 'Done!' });
    const events = [
      ev('message', 'done', { role: 'user', text: 'hi' }),
      reply,
      ev('plan', 'done', { items: [] }),
      ev('tool', 'done', { name: 'task.update_plan', title: 'Update plan', args: {} }),
      ev('reasoning', 'done', { engine: 'claude-code', consumedSeq: 1 }),
    ];
    expect(lastVisibleEvent(events)?.id).toBe(reply.id);
  });
});

describe('thinkingMode', () => {
  const none = new Map<string, 'ended' | 'stopping'>();

  it('returns hidden when not working', () => {
    const events = [ev('message', 'done', { role: 'user', text: 'hi' })];
    expect(thinkingMode(events, { working: false, ended: none })).toBe('hidden');
  });

  it('returns show after a user message or an empty streaming placeholder', () => {
    expect(thinkingMode([ev('message', 'done', { role: 'user', text: 'hi' })], { working: true, ended: none })).toBe('show');
    expect(
      thinkingMode(
        [ev('message', 'done', { role: 'user', text: 'hi' }), ev('message', 'streaming', { role: 'assistant', text: '' })],
        { working: true, ended: none },
      ),
    ).toBe('show');
  });

  it('returns hidden while streaming text or live reasoning (even if a hidden reasoning cursor follows)', () => {
    const streamingText = [
      ev('message', 'done', { role: 'user', text: 'hi' }),
      ev('message', 'streaming', { role: 'assistant', text: 'Hello there' }),
      ev('reasoning', 'done', { engine: 'claude-code', resumeId: 'abc' }),
    ];
    expect(thinkingMode(streamingText, { working: true, ended: none })).toBe('hidden');

    const streamingReasoning = [
      ev('message', 'done', { role: 'user', text: 'hi' }),
      ev('message', 'streaming', { role: 'assistant', text: '', thinking: 'Checking the files…' }),
    ];
    expect(thinkingMode(streamingReasoning, { working: true, ended: none })).toBe('hidden');
  });

  it('returns settling right after a completed text-only reply (preventing the post-reply Thinking flash)', () => {
    const events = [
      ev('message', 'done', { role: 'user', text: 'hi' }),
      ev('message', 'done', { role: 'assistant', text: 'Hi! What can I help you with?' }),
      ev('reasoning', 'done', { engine: 'claude-code', consumedSeq: 1 }),
    ];
    expect(thinkingMode(events, { working: true, ended: none })).toBe('settling');
  });

  it('returns show immediately when a completed assistant message carries tool calls or a tool is running', () => {
    const withCalls = [
      ev('message', 'done', { role: 'user', text: 'list files' }),
      ev('message', 'done', { role: 'assistant', text: 'Let me check.', calls: [{ callId: 'c1', namespace: 'computer', name: 'list_files', args: {} }] }),
    ];
    expect(thinkingMode(withCalls, { working: true, ended: none })).toBe('show');

    const withRunningTool = [
      ev('message', 'done', { role: 'assistant', text: 'Checking…' }),
      ev('tool', 'running', { name: 'computer.shell', title: 'Run ls', args: {} }),
    ];
    expect(thinkingMode(withRunningTool, { working: true, ended: none })).toBe('show');
  });
});

describe('streamingMarkdown', () => {
  it('appends an inline caret for regular prose and lists', () => {
    expect(streamingMarkdown('Hello world')).toEqual({ content: 'Hello world ▍', inlineCaret: true });
    expect(streamingMarkdown('- item one')).toEqual({ content: '- item one ▍', inlineCaret: true });
  });

  it('keeps the caret outside unclosed code fences, closing fence lines, tables, and trailing newlines', () => {
    expect(streamingMarkdown('```ts\nconst x = 1')).toEqual({ content: '```ts\nconst x = 1', inlineCaret: false });
    expect(streamingMarkdown('```ts\nconst x = 1\n```')).toEqual({ content: '```ts\nconst x = 1\n```', inlineCaret: false });
    expect(streamingMarkdown('| Col A | Col B |')).toEqual({ content: '| Col A | Col B |', inlineCaret: false });
    expect(streamingMarkdown('Paragraph done.\n')).toEqual({ content: 'Paragraph done.\n', inlineCaret: false });
    expect(streamingMarkdown('See [docs](https://example.com')).toEqual({ content: 'See [docs](https://example.com', inlineCaret: false });
  });

  it('resumes inline caret once a code fence is closed and prose follows on a new line', () => {
    const text = '```ts\nconst x = 1\n```\nAll set';
    expect(streamingMarkdown(text)).toEqual({ content: `${text} ▍`, inlineCaret: true });
  });
});
