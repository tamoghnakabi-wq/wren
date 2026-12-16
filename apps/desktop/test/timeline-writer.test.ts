import { afterEach, describe, expect, it, vi } from 'vitest';
import { TimelineWriter } from '../src/engines/common';

describe('TimelineWriter streaming', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the first chunk directly in append instead of an empty placeholder round-trip', async () => {
    const calls: { op: string; status?: string; text?: string }[] = [];
    const store = {
      append: vi.fn(async (_type: string, data: { text?: string }, status?: string) => {
        calls.push({ op: 'append', status, text: data.text });
        return { id: 'msg-1' };
      }),
      update: vi.fn(async (_id: string, patch: { status?: string; data?: { text?: string } }) => {
        calls.push({ op: 'update', status: patch.status, text: patch.data?.text });
      }),
    };
    const writer = new TimelineWriter(store as never, 'claude-code', 'claude-sonnet');
    await writer.textDelta('Hello');
    expect(calls).toEqual([{ op: 'append', status: 'streaming', text: 'Hello' }]);

    await writer.endMessage();
    expect(calls).toEqual([
      { op: 'append', status: 'streaming', text: 'Hello' },
      { op: 'update', status: 'done', text: 'Hello' },
    ]);
  });

  it('waits for an in-flight streaming flush before endMessage writes the final done text', async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    let releasePartialFlush: (() => void) | null = null;
    let storedText = '';
    const store = {
      append: vi.fn(async (_type: string, data: { text?: string }) => {
        storedText = data.text ?? '';
        order.push(`append:${storedText}`);
        return { id: 'msg-1' };
      }),
      update: vi.fn(async (_id: string, patch: { status?: string; data?: { text?: string } }) => {
        const text = patch.data?.text ?? '';
        if (!patch.status) {
          // Simulate a slow in-flight streaming flush that started right before endMessage.
          order.push(`flush-start:${text}`);
          await new Promise<void>((r) => {
            releasePartialFlush = r;
          });
          storedText = text;
          order.push(`flush-end:${text}`);
          return;
        }
        storedText = text;
        order.push(`done:${text}`);
      }),
    };

    const writer = new TimelineWriter(store as never, 'claude-code', 'claude-sonnet');
    await writer.textDelta('Hello');
    await writer.textDelta(', world');
    // Trigger the scheduled streaming flush so it is actively in flight.
    vi.advanceTimersByTime(200);
    expect(releasePartialFlush).not.toBeNull();

    // More text arrives and the reply finishes while the earlier partial flush is still pending.
    await writer.textDelta('! Final answer.');
    const ending = writer.endMessage();
    // endMessage must wait for the partial flush instead of racing past it.
    await Promise.resolve();
    expect(order).toEqual(['append:Hello', 'flush-start:Hello, world']);

    releasePartialFlush!();
    await ending;
    expect(order).toEqual(['append:Hello', 'flush-start:Hello, world', 'flush-end:Hello, world', 'done:Hello, world! Final answer.']);
    expect(storedText).toBe('Hello, world! Final answer.');
  });
});
