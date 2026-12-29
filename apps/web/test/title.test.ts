import { afterEach, describe, expect, it, vi } from 'vitest';
import { keepTitle } from '../src/lib/client/title';

/** A document's title as browsers have it: tidied when read, and every write is a change someone may be watching. */
function page(start: string) {
  let text = start;
  let writes = 0;
  const watching = new Set<() => void>();
  const doc = {
    head: {},
    get title() {
      return text.replace(/[\t\n\f\r ]+/g, ' ').replace(/^ | $/g, '');
    },
    set title(v: string) {
      text = v;
      if (++writes > 50) throw new Error('the title is being written without end');
      for (const cb of watching) queueMicrotask(cb);
    },
  };
  vi.stubGlobal('document', doc);
  vi.stubGlobal(
    'MutationObserver',
    class {
      constructor(private cb: () => void) {}
      observe() {
        watching.add(this.cb);
      }
      disconnect() {
        watching.delete(this.cb);
      }
    },
  );
  return { doc, writes: () => writes };
}
const settle = () => new Promise((r) => setTimeout(r, 5));
afterEach(() => vi.unstubAllGlobals());

describe('the tab’s title', () => {
  it.each(['Create a file that contains exactly:  · Wren', 'two  spaces · Wren', ' first\tand\nlast ', 'plain · Wren', ''])('%j is set, and then left alone', async (title) => {
    const p = page('App · Wren');
    const stop = keepTitle(title);
    await settle();
    expect(p.writes()).toBeLessThanOrEqual(2);
    expect(p.doc.title).toBe(title.trim().replace(/\s+/g, ' '));
    stop();
  });

  it('goes back over the one Next puts in later, until it is let go', async () => {
    const p = page('App · Wren');
    const stop = keepTitle('A  task · Wren');
    await settle();
    p.doc.title = 'App · Wren';
    await settle();
    expect(p.doc.title).toBe('A task · Wren');
    stop();
    p.doc.title = 'Something else';
    await settle();
    expect(p.doc.title).toBe('Something else');
  });
});
