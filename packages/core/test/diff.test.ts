import { describe, expect, it } from 'vitest';
import { diffText, type TextDiff } from '../src/diff';

/** Applying the shown lines must give both versions back (for texts short enough to be shown whole). */
const rebuilt = (d: TextDiff, side: '+' | '-') => d.hunks.flatMap((h) => h.lines).filter((l) => l.t === ' ' || l.t === side).map((l) => l.s);

describe('diffText', () => {
  it('says nothing about equal texts', () => {
    expect(diffText('a\nb\n', 'a\nb\n')).toEqual({ add: 0, del: 0, hunks: [] });
    expect(diffText('', '')).toEqual({ add: 0, del: 0, hunks: [] });
  });
  it('shows an edited line with the lines around it, numbered in both versions', () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    const after = [...before];
    after[9] = 'changed';
    const d = diffText(before.join('\n'), after.join('\n'));
    expect(d).toMatchObject({ add: 1, del: 1 });
    expect(d.hunks).toHaveLength(1);
    expect(d.hunks[0]).toMatchObject({ before: 7, after: 7 });
    expect(d.hunks[0].lines.map((l) => l.t).join('')).toBe('   -+   ');
  });
  it('keeps far-apart edits in separate hunks', () => {
    const before = Array.from({ length: 60 }, (_, i) => `l${i}`);
    const after = ['new first', ...before.slice(0, 50), ...before.slice(51)];
    const d = diffText(before.join('\n'), after.join('\n'));
    expect(d).toMatchObject({ add: 1, del: 1 });
    expect(d.hunks.map((h) => [h.before, h.after])).toEqual([[1, 1], [48, 49]]);
  });
  it('counts a new or emptied file whole, and ignores line-ending changes', () => {
    expect(diffText('', 'a\nb\nc')).toMatchObject({ add: 3, del: 0 });
    expect(diffText('a\nb\n', '')).toMatchObject({ add: 0, del: 2 });
    expect(diffText('a\r\nb\r\n', 'a\nb\n')).toMatchObject({ add: 0, del: 0 });
  });
  it('gives both versions back for random edits', () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    for (let t = 0; t < 200; t++) {
      const a = Array.from({ length: rnd(12) }, () => 'abcd'[rnd(4)]);
      const b = Array.from({ length: rnd(12) }, () => 'abcd'[rnd(4)]);
      const d = diffText(a.join('\n'), b.join('\n'));
      if (a.join('\n') === b.join('\n')) continue;
      // Everything within three lines of a change is shown; with 12 lines at most, that can still leave some out.
      const missing = a.length - rebuilt(d, '-').length;
      expect(b.length - rebuilt(d, '+').length).toBe(missing);
      expect(b.length - a.length).toBe(d.add - d.del);
      if (!missing) {
        expect(rebuilt(d, '-')).toEqual(a);
        expect(rebuilt(d, '+')).toEqual(b);
      }
    }
  });
  it('stays quick on two large, unrelated texts, and shows only the first lines', () => {
    const a = Array.from({ length: 20_000 }, (_, i) => `a${i}`).join('\n');
    const b = Array.from({ length: 20_000 }, (_, i) => `b${i}`).join('\n');
    const t = Date.now();
    const d = diffText(a, b, 100);
    expect(d).toMatchObject({ add: 20_000, del: 20_000, cut: true });
    expect(d.hunks[0].lines).toHaveLength(100);
    expect(Date.now() - t).toBeLessThan(2000);
  });
});
