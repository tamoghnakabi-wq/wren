import { afterEach, describe, expect, it } from 'vitest';
import { addPending, landPending, type PendingMessage } from '../src/lib/client/pending';
import { clearUnsent, giveBack, keepUnsent, mergeUnsent, moveUnsent, onGiveBack, unsentAccount, unsentFor } from '../src/lib/client/unsent';
import { rebaseDraft } from '../src/lib/client/rebase';
import { droppedFiles } from '../src/lib/client/upload';
import { describeCronClient } from '../src/lib/client/cron';

// 2026-12-25 bug hunt: the task page and the message box.

const said = (seq: number, text: string) => ({ id: `e${seq}`, seq, type: 'message' as const, data: { role: 'user', text } });
const sending = (localId: string, text: string, afterSeq: number): PendingMessage => ({ session: 's', localId, text, attachments: [], afterSeq, sentAt: '2026-12-25T00:00:00Z' });
const waiting = (list: PendingMessage[]) => list.filter((p) => !p.landedAs).map((p) => p.localId);

describe('a message being sent', () => {
  it('is gone for good once its saved copy arrived, also when that one is edited away', () => {
    const sent = [sending('a', 'Book a table', 3)];
    expect(landPending(sent, 's', [said(2, 'Book a table')])).toBe(sent); // an earlier message with the same words
    const landed = landPending(sent, 's', [said(2, 'Book a table'), said(4, 'Book a table')]);
    expect(waiting(landed)).toEqual([]);
    // Edited (or answered afresh): the saved one is deleted and another takes its place. "Sending…" came back here.
    expect(waiting(landPending(landed, 's', [said(2, 'Book a table'), said(5, 'Book a table for two')]))).toEqual([]);
    expect(landPending(landed, 's', [said(4, 'Book a table')])).toBe(landed); // nothing new: the same list
  });
  it('matches one saved message each, whatever order they arrive in', () => {
    let list = addPending(addPending([], sending('a', 'ok', 3)), sending('b', 'ok', 3));
    list = landPending(list, 's', [said(4, 'ok')]);
    expect(waiting(list)).toEqual(['b']);
    list = addPending(list, sending('c', 'ok', 4)); // "a" is kept, or "b" could take its message
    expect(waiting(landPending(list, 's', [said(4, 'ok')]))).toEqual(['b', 'c']);
    list = landPending(list, 's', [said(4, 'ok'), said(5, 'ok'), said(6, 'ok')]);
    expect(waiting(list)).toEqual([]);
    expect(addPending(list, sending('d', 'next', 6))).toHaveLength(1);
  });
  it('leaves another task’s alone, and knows a message with files', () => {
    const other = [{ ...sending('a', 'hi', 0), session: 't' }];
    expect(landPending(other, 's', [said(1, 'hi')])).toBe(other);
    expect(waiting(landPending([sending('a', 'Read this', 0)], 's', [said(1, 'Read this\n\n[Attached files: a.txt]')]))).toEqual([]);
  });
  it('matches identical captions by their actual uploaded files, excluding pinned ones', () => {
    const file = (artifactId: string) => ({ artifactId, name: 'same.txt', mime: 'text/plain', size: 1 });
    const pending = ['a', 'b'].map((id) => ({ ...sending(id, 'Read this', 0), attachments: [file(id)] }));
    const saved = { ...said(1, ''), data: { role: 'user', text: 'Read this\n\n[Attached files: same.txt]', attachments: [file('b'), { ...file('pin'), pinned: true }] } };
    expect(waiting(landPending(pending, 's', [saved]))).toEqual(['a']);
  });

  it('keeps a literal file label in text when there is no user attachment', () => {
    const text = 'Please quote this\n\n[Attached files: x]';
    const saved = { ...said(1, text), data: { role: 'user', text, attachments: [{ name: 'x', pinned: true }] } };
    expect(waiting(landPending([sending('a', text, 0)], 's', [saved]))).toEqual([]);
  });
});

describe('a message or file that comes back after its box has gone', () => {
  const file = (id: string) => ({ artifactId: id, name: `${id}.txt`, mime: 'text/plain', size: 1 });
  afterEach(clearUnsent);

  it('goes ahead of what was written since; a file on its own goes after the ones there', () => {
    expect(mergeUnsent({ text: 'first', files: [file('a')] }, { text: 'then', files: [file('b'), file('a')] })).toEqual({ text: 'first\n\nthen', files: [file('a'), file('b')] });
    expect(mergeUnsent({ text: '', files: [file('a')] }, { text: 'then', files: [file('b')] })).toEqual({ text: 'then', files: [file('b'), file('a')] });
    expect(mergeUnsent({ text: 'only', files: [], fromLink: true })).toEqual({ text: 'only', files: [], fromLink: true });
    // An oversized draft can be split before sending. Dropping the eleventh file would lose an upload.
    expect(mergeUnsent({ text: '', files: Array.from({ length: 8 }, (_, i) => file(`n${i}`)) }, { text: '', files: [file('a'), file('b'), file('c')] }).files).toHaveLength(11);
  });
  it('is kept for the task it was written in, or goes to the box open there now', () => {
    keepUnsent('task', { text: 'typed since', files: [] });
    giveBack('task', { text: 'couldn’t be sent', files: [] }, unsentAccount());
    expect(unsentFor('task')?.text).toBe('couldn’t be sent\n\ntyped since');
    const got: string[] = [];
    const close = onGiveBack('task', (d) => got.push(d.text));
    giveBack('task', { text: 'again', files: [] }, unsentAccount());
    expect(got).toEqual(['again']);
    // A box that opened since took over: the old one closing doesn't take it away.
    const close2 = onGiveBack('task', (d) => got.push(`2 ${d.text}`));
    close();
    giveBack('task', { text: 'again', files: [] }, unsentAccount());
    expect(got).toEqual(['again', '2 again']);
    close2();
  });
  it('never reaches the next account', () => {
    const since = unsentAccount();
    clearUnsent();
    giveBack('new', { text: 'mine', files: [] }, since);
    expect(unsentFor('new')).toBeUndefined();
  });
});

describe('files dropped', () => {
  const f = (name: string) => new File(['x'], name);
  const item = (file: File, dir = false) => ({ kind: 'file', getAsFile: () => file, webkitGetAsEntry: () => ({ isDirectory: dir }) });
  const dt = (items: unknown[], files: File[]) => ({ items, files }) as unknown as DataTransfer;
  it('leaves folders out and says so', () => {
    const [a, d] = [f('a.txt'), f('photos')];
    expect(droppedFiles(dt([item(a), item(d, true)], [a, d]))).toEqual({ files: [a], folders: true });
    expect(droppedFiles(dt([item(a), { kind: 'string' }], [a]))).toEqual({ files: [a], folders: false });
    expect(droppedFiles(dt([], [a]))).toEqual({ files: [a], folders: false }); // a browser without items
  });
});

it('a schedule for every hour written as every 1 hours says so', () => {
  expect(describeCronClient('0 */1 * * *')).toBe('Every hour');
  expect(describeCronClient('0 */12 * * *')).toBe('Every 12 hours');
});

describe('an agent’s settings while it is saved elsewhere', () => {
  it('keeps what was changed in the form, and follows the rest', () => {
    const base = { name: 'Kit', instructions: 'Be brief.', model: { source: 'openai', model: 'a' } };
    const now = { ...base, model: { source: 'openai', model: 'b' } };
    // The model was switched in the header: saving the form put "a" back.
    expect(rebaseDraft({ ...base, instructions: 'Be thorough.' }, base, now)).toEqual({ ...now, instructions: 'Be thorough.' });
    expect(rebaseDraft({ ...base, model: { source: 'openai', model: 'c' } }, base, now).model.model).toBe('c');
  });
});

describe('the browser tab’s name', () => {
  it('is the page’s own, never the one before', async () => {
    const { pageName, setPageName } = await import('../src/lib/client/page-name');
    expect(pageName('/app/s/a')).toBe('');
    setPageName('/app/s/a', 'Book the ferry');
    expect(pageName('/app/s/a')).toBe('Book the ferry');
    expect(pageName('/app/s/b')).toBe('');
  });
});

describe('a new task written in a window, then opened as a page', () => {
  const file = (n: number) => ({ artifactId: `f${n}`, name: `f${n}.txt`, size: 1, contentType: 'text/plain' }) as never;
  it('keeps the chosen recipient across remounts, a late upload, a move and a failed send', () => {
    clearUnsent();
    keepUnsent('new-window', { text: '', files: [], agentId: 'willow' });
    expect(unsentFor('new-window')?.agentId).toBe('willow');
    keepUnsent('new-window', { text: 'for Willow', files: [], agentId: 'willow', also: 'pine' });
    giveBack('new-window', { text: '', files: [file(1)] }, unsentAccount());
    keepUnsent('new', { text: 'other', files: [], agentId: 'elm' });
    moveUnsent('new-window', 'new');
    expect(unsentFor('new')).toEqual({ text: 'for Willow\n\nother', files: [file(1)], agentId: 'willow', also: 'pine' });
    giveBack('new', { text: 'failed', files: [], agentId: 'birch' }, unsentAccount());
    expect(unsentFor('new')?.agentId).toBe('birch');
    clearUnsent();
    expect(unsentFor('new')).toBeUndefined();
  });
  it('takes its text and files along, next to what Home’s box already had', () => {
    clearUnsent();
    keepUnsent('new', { text: 'from Home', files: [file(1)] });
    keepUnsent('new-window', { text: 'from the window', files: [file(2)] });
    moveUnsent('new-window', 'new');
    expect(unsentFor('new-window')).toBeUndefined();
    expect(unsentFor('new')).toEqual({ text: 'from the window\n\nfrom Home', files: [file(2), file(1)] });
  });
  it('takes the second agent and where it runs along, also with nothing written', () => {
    clearUnsent();
    const runs = { agent: 'puff', on: 'desktop' as const };
    keepUnsent('new', { text: 'from Home', files: [], also: 'kit' });
    keepUnsent('new-window', { text: '', files: [], also: 'bolt', runs });
    moveUnsent('new-window', 'new');
    expect(unsentFor('new')).toEqual({ text: 'from Home', files: [], also: 'bolt', runs });
    // A message keeps its own choices, also when it has none; a file on its own leaves the box's as they are.
    expect(mergeUnsent({ text: 'just Kit', files: [] }, { text: '', files: [], also: 'bolt', runs })).toEqual({ text: 'just Kit', files: [] });
    expect(mergeUnsent({ text: '', files: [file(1)] }, { text: '', files: [], also: 'bolt', runs })).toEqual({ text: '', files: [file(1)], also: 'bolt', runs });
    keepUnsent('new', { text: '', files: [], also: undefined, runs: undefined });
    expect(unsentFor('new')).toBeUndefined();
  });
  it('goes straight into Home’s box when that’s the page', () => {
    clearUnsent();
    const got: string[] = [];
    const off = onGiveBack('new', (d) => got.push(d.text));
    keepUnsent('new-window', { text: 'here', files: [] });
    moveUnsent('new-window', 'new');
    off();
    expect(got).toEqual(['here']);
  });
  it('has a file that was still uploading follow it, until that window is opened again', () => {
    clearUnsent();
    moveUnsent('new-window', 'new');
    giveBack('new-window', { text: '', files: [file(3)] }, unsentAccount());
    expect(unsentFor('new')?.files).toEqual([file(3)]);
    onGiveBack('new-window', () => {})();
    giveBack('new-window', { text: '', files: [file(4)] }, unsentAccount());
    expect(unsentFor('new-window')?.files).toEqual([file(4)]);
    expect(unsentFor('new')?.files).toEqual([file(3)]);
    clearUnsent();
  });
});
