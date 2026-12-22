import { describe, expect, it } from 'vitest';
import { deletedRows } from '../src/lib/client/deleted-rows';
import { clearUnsent, keepUnsent, unsentFor } from '../src/lib/client/unsent';
import { messagesBefore, transcriptMarkdown } from '../src/lib/client/transcript';
import { filesNote, withoutFilesNote } from '../src/lib/files-note';

// 2026-12-22 audit: the task page.

describe('the attached files line', () => {
  it('comes off again whatever the files are called', () => {
    // A "]" in a name left the line in the message, and a message being sent never matched its saved copy.
    for (const names of [['notes.txt'], ['notes [v2].pdf'], ['a[1].png', 'b].md'], ['two\nlines.txt']]) {
      expect(withoutFilesNote(`Sum this up${filesNote(names)}`)).toBe('Sum this up');
      expect(withoutFilesNote(filesNote(names))).toBe('');
    }
    expect(filesNote([])).toBe('');
    expect(withoutFilesNote('See [Attached files: x] above')).toBe('See [Attached files: x] above');
  });
});

describe('rows deleted while the page wasn’t listening', () => {
  const rows = (...seqs: number[]) => new Map(seqs.map((seq) => [`e${seq}`, { id: `e${seq}`, seq }]));
  const page = (...seqs: number[]) => seqs.map((seq) => ({ id: `e${seq}`, seq }));
  const o = { pk: 'id', column: 'seq' };
  it('go, and older history the page doesn’t reach stays', () => {
    // Message 3 was edited on another device: 3 to 5 are gone, 6 is the new one.
    expect(deletedRows(rows(1, 2, 3, 4, 5), page(6, 2, 1), { ...o, full: false })).toEqual(['e3', 'e4', 'e5']);
    expect(deletedRows(rows(1, 2, 3, 4, 5), page(6, 4, 3), { ...o, full: true })).toEqual(['e5']);
    expect(deletedRows(rows(1, 2, 3), page(4, 3), { ...o, full: true })).toEqual([]);
    expect(deletedRows(rows(1, 2), [], { ...o, full: false })).toEqual(['e1', 'e2']);
  });
});

describe('an unsent message', () => {
  const file = { artifactId: 'f1', name: 'notes.txt', mime: 'text/plain', size: 5 };
  it('is there again in its own task, until it’s sent or the account changes', () => {
    keepUnsent('task-1', { text: 'half a thou', files: [file] });
    keepUnsent('task-2', { text: 'other', files: [] });
    expect(unsentFor('task-1')).toEqual({ text: 'half a thou', files: [file] });
    expect(unsentFor(undefined)).toBeUndefined();
    keepUnsent('task-1', { text: '  ', files: [] });
    expect(unsentFor('task-1')).toBeUndefined();
    clearUnsent();
    expect(unsentFor('task-2')).toBeUndefined();
  });
});

describe('a task’s transcript', () => {
  const all = Array.from({ length: 25 }, (_, i) => ({ seq: i + 1, type: 'message' as const, data: { role: i % 2 ? 'assistant' : 'user', text: `m${i + 1}` } }));
  it('includes the messages from before the history on the page', async () => {
    const asked: number[] = [];
    const page = async (below: number) => {
      asked.push(below);
      return all.filter((e) => e.seq < below).reverse().slice(0, 10);
    };
    const earlier = await messagesBefore(23, page, 10);
    expect(earlier.map((e) => e.seq)).toEqual(all.slice(0, 22).map((e) => e.seq));
    expect(asked).toEqual([23, 13, 3]);
    const md = transcriptMarkdown('Trip', 'Kit', [...earlier, ...all.slice(22)]);
    expect(md.startsWith('# Trip\n\n## You\n\nm1\n\n## Kit\n\nm2\n')).toBe(true);
    expect(md.match(/^m\d+$/gm)).toHaveLength(25);
  });
});
