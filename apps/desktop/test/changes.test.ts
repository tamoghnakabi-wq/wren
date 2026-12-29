import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0' }, safeStorage: {} }));
const reported: { runId: string; files: { undone: boolean; path: string }[] }[] = [];
vi.mock('../src/main/api', () => ({ deviceJson: async (_p: string, b: (typeof reported)[0]) => (reported.push(b), {}) }));
const top = realpathSync(mkdtempSync(join(tmpdir(), 'wren-changes-')));
process.env.WREN_DATA_DIR = join(top, 'data');
const { begin, finish, noteBefore, tidy, readRecord } = await import('../src/main/changes/scan');
const { changeDiff, changedPath, putBack, taskChanges } = await import('../src/main/changes');
const { savePolicy, loadPolicy } = await import('../src/main/config');

const RUN = '11111111-2222-4333-8444-555555555555';
const store = join(top, 'data', 'changes');
let work: string;
let n = 0;
const at = (p: string) => join(work, p);
const put = (p: string, s: string) => {
  mkdirSync(join(at(p), '..'), { recursive: true });
  writeFileSync(at(p), s);
};
const get = (p: string) => readFileSync(at(p), 'utf8');
const job = (limits = {}) => ({ store, runId: RUN, roots: [work], avoid: [join(top, 'data'), join(work, 'secrets')], home: join(top, 'home'), limits });
const kinds = (r: ReturnType<typeof finish>) => Object.fromEntries((r?.files ?? []).map((c) => [c.sides[c.sides.length - 1].path.slice(work.length + 1), c.kind]));

beforeEach(() => {
  work = join(top, `work${n++}`);
  mkdirSync(work, { recursive: true });
  savePolicy({ ...loadPolicy(), folders: [work] });
  reported.length = 0;
});
afterEach(() => rmSync(store, { recursive: true, force: true }));

describe('what a task changed', () => {
  it('lists added, edited, deleted and moved files, with line counts', () => {
    put('a.txt', 'one\ntwo\n');
    put('b.txt', 'gone\n');
    put('sub/c.txt', 'moves\n');
    put('same.txt', 'x');
    begin(job());
    put('a.txt', 'one\nTWO\nthree\n');
    rmSync(at('b.txt'));
    renameSync(at('sub/c.txt'), at('d.txt'));
    put('new/e.txt', 'hello\n');
    const r = finish({ ...job(), final: true })!;
    expect(kinds(r)).toEqual({ 'a.txt': 'edited', 'b.txt': 'deleted', 'd.txt': 'moved', 'new/e.txt': 'added' });
    expect(r.files.find((c) => c.kind === 'edited')).toMatchObject({ add: 2, del: 1, undoable: true });
    expect(r.newDirs).toEqual([at('new')]);
  });

  it('says nothing when nothing changed, or a file was only touched', () => {
    put('a.txt', 'one');
    begin(job());
    utimesSync(at('a.txt'), new Date(), new Date(Date.now() + 5000));
    expect(finish({ ...job(), final: true })).toBeNull();
    expect(existsSync(join(store, 'runs', RUN))).toBe(false);
  });

  it('sees a change that kept the size and the time', () => {
    put('a.txt', 'one');
    const { atime, mtime } = statSync(at('a.txt'));
    begin(job());
    writeFileSync(at('a.txt'), 'two');
    utimesSync(at('a.txt'), atime, mtime);
    expect(kinds(finish({ ...job(), final: true }))).toEqual({ 'a.txt': 'edited' });
  });

  // 2026-12-29: a chat that only said "hi" showed "Changed 1 file" for a file iCloud had swapped for a new copy.
  // A file with a size but nothing on the disk stands in for one iCloud keeps elsewhere.
  describe.skipIf(process.platform !== 'darwin')('with a file iCloud keeps elsewhere', () => {
    const time = new Date('2026-12-19T00:44:15Z');
    const away = (p: string, size: number, when = time) => {
      rmSync(at(p), { force: true });
      writeFileSync(at(p), '');
      truncateSync(at(p), size);
      utimesSync(at(p), when, when);
      expect(statSync(at(p))).toMatchObject({ size, blocks: 0 });
    };
    const here = (p: string, s: string, when = time) => {
      put(`${p}.new`, s);
      utimesSync(at(`${p}.new`), when, when);
      renameSync(at(`${p}.new`), at(p)); // another inode, as iCloud does it
    };

    it('says nothing when iCloud only fetched it, swapped it or put it away', () => {
      away('fetched', 183);
      away('swapped', 183);
      here('put-away', 'x'.repeat(183));
      begin(job());
      here('fetched', 'x'.repeat(183));
      away('swapped', 183);
      away('put-away', 183);
      expect(finish({ ...job(), final: true })).toBeNull();
    });

    it('still lists it when it was written to, made or deleted', () => {
      away('same-size', 183);
      away('longer', 183);
      away('gone', 183);
      begin(job());
      here('same-size', 'y'.repeat(183), new Date(time.getTime() + 60_000));
      here('longer', 'y'.repeat(184));
      rmSync(at('gone'));
      here('made', 'new');
      expect(kinds(finish({ ...job(), final: true }))).toEqual({ 'same-size': 'edited', longer: 'edited', gone: 'deleted', made: 'added' });
    });

    it('knows it from notes an older Wren made', () => {
      away('a', 183);
      begin(job());
      const latest = join(store, 'latest.json');
      const notes = JSON.parse(readFileSync(latest, 'utf8'));
      delete notes.files[at('a')].away;
      writeFileSync(latest, JSON.stringify(notes));
      rmSync(join(store, 'runs', RUN), { recursive: true });
      mkdirSync(join(store, 'blobs'), { recursive: true });
      begin(job());
      here('a', 'x'.repeat(183));
      expect(finish({ ...job(), final: true })).toBeNull();
    });
  });

  it('leaves out made-again folders, links, private places and a change of capitals', () => {
    put('Name.txt', 'x');
    writeFileSync(join(top, 'outside.txt'), 'private');
    begin(job());
    put('node_modules/x/index.js', '1');
    put('.git/index', '1');
    put('secrets/key', '1');
    put('.DS_Store', '1');
    symlinkSync(join(top, 'outside.txt'), at('link.txt'));
    symlinkSync(top, at('linkdir'));
    if (process.platform === 'darwin') renameSync(at('Name.txt'), at('name.txt'));
    expect(finish({ ...job(), final: true })).toBeNull();
  });

  it('keeps a copy of a hard-linked name as its own file', () => {
    put('a.txt', 'one');
    begin(job());
    linkSync(at('a.txt'), at('b.txt'));
    expect(kinds(finish({ ...job(), final: true }))).toEqual({ 'b.txt': 'added' });
  });

  it('carries on from the first notes when the task pauses, and counts what was put back meanwhile', () => {
    put('a.txt', 'one');
    begin(job());
    put('a.txt', 'two');
    expect(kinds(finish({ ...job(), final: false }))).toEqual({ 'a.txt': 'edited' });
    put('a.txt', 'one');
    begin(job());
    put('b.txt', 'x');
    expect(kinds(finish({ ...job(), final: true }))).toEqual({ 'b.txt': 'added' });
  });

  it('with more files than it notes, never calls an old file new, and still knows what Wren’s own tools wrote', () => {
    for (let i = 0; i < 6; i++) put(`f${i}.txt`, `${i}`);
    for (let i = 0; i < 6; i++) utimesSync(at(`f${i}.txt`), new Date(0), new Date(1_600_000_000_000));
    put('deep/er/old.txt', 'before');
    put('deep/er/gone.txt', 'before');
    expect(begin(job({ files: 3 }))).toMatchObject({ files: 3, partial: true });
    for (const p of ['deep/er/old.txt', 'deep/er/gone.txt', 'deep/er/made.txt']) noteBefore(store, RUN, at(p));
    put('deep/er/old.txt', 'after');
    put('deep/er/made.txt', 'new');
    rmSync(at('deep/er/gone.txt'));
    const r = finish({ ...job({ files: 3 }), final: true })!;
    expect(kinds(r)).toEqual({ 'deep/er/old.txt': 'edited', 'deep/er/gone.txt': 'deleted', 'deep/er/made.txt': 'added' });
    expect(r.files.every((c) => c.undoable)).toBe(true);
    expect(r.partial).toBe(true);
  });

  it('does not offer to delete old files omitted from a partial scan even if they look new', () => {
    for (const p of ['a.txt', 'b.txt']) {
      put(p, 'already here');
      const ahead = new Date(Date.now() + 5_000);
      utimesSync(at(p), ahead, ahead);
    }
    expect(begin(job({ files: 1 })).partial).toBe(true);
    // More time to read the folder at the end. Both files were here when the task started.
    const result = finish({ ...job(), final: true });
    expect(result?.files.filter((c) => c.undoable) ?? []).toEqual([]);
  });

  it('clears a previously reported change when a resumed run puts everything back', () => {
    put('before.txt', 'original');
    begin(job());
    put('before.txt', 'changed');
    expect(finish({ ...job(), final: false })?.total).toBe(1);
    begin(job());
    put('before.txt', 'original');
    expect(finish({ ...job(), final: true })).toMatchObject({ total: 0, files: [] });
    expect(taskChanges(RUN)).toBeNull();
  });

  it('drops old records and the copies nothing needs any more', () => {
    put('a.txt', 'one');
    begin(job());
    put('a.txt', 'two');
    finish({ ...job(), final: true });
    const other = { ...job(), runId: RUN.replace('1', '2') };
    begin(other);
    put('a.txt', 'three');
    finish({ ...other, final: true });
    tidy(store, undefined, Date.now() + 40 * 86_400_000);
    expect(readRecord(store, RUN)).toBeNull(); // past its time; the newest always stays
    expect(readRecord(store, other.runId)).not.toBeNull();
  });
});

describe('putting files back', () => {
  const change = () => {
    put('a.txt', 'one\n');
    put('run.sh', '#!/bin/sh\n');
    chmodSync(at('run.sh'), 0o755);
    put('sub/c.txt', 'moves\n');
    begin(job());
    put('a.txt', 'two\n');
    rmSync(at('run.sh'));
    renameSync(at('sub/c.txt'), at('d.txt'));
    put('new/deep/e.txt', 'hello\n');
    finish({ ...job(), final: true });
  };
  const n = (p: string) => taskChanges(RUN)!.files.find((f) => f.path.endsWith(p))!.n;

  it('puts one file back and leaves the rest', async () => {
    change();
    const r = await putBack(RUN, [n('a.txt')], 'before', false);
    expect(r).toMatchObject({ done: [n('a.txt')], conflicts: [], failed: [] });
    expect(get('a.txt')).toBe('one\n');
    expect(existsSync(at('d.txt'))).toBe(true);
    expect(taskChanges(RUN)!.files.map((f) => f.undone).filter(Boolean)).toHaveLength(1);
    expect(reported.at(-1)!.files.filter((f) => f.undone)).toHaveLength(1);
  });

  it('keeps both results when two files are put back at the same time', async () => {
    change();
    const undo = (p: string) => putBack(RUN, [n(p)], 'before', false);
    const [first, second] = await Promise.all([undo('a.txt'), undo('run.sh')]);
    expect(first.done).toHaveLength(1);
    expect(second.done).toHaveLength(1);
    expect(taskChanges(RUN)!.files.filter((f) => f.undone)).toHaveLength(2);
    expect(reported.at(-1)!.files.filter((f) => f.undone)).toHaveLength(2);
  });

  it('recognizes later edits even when a program preserved the modification time and size', async () => {
    put('a.txt', 'first');
    begin(job());
    put('a.txt', 'two');
    const time = new Date('2025-10-01T00:00:00.000Z');
    utimesSync(at('a.txt'), time, time);
    finish({ ...job(), final: true });
    put('a.txt', 'new');
    utimesSync(at('a.txt'), time, time);
    expect(await putBack(RUN, null, 'before', false)).toMatchObject({ done: [], conflicts: [n('a.txt')] });
    expect(get('a.txt')).toBe('new');
  });

  it.skipIf(process.platform === 'win32')('restores a permission-only change and protects a later permission edit', async () => {
    put('script', 'run');
    chmodSync(at('script'), 0o644);
    begin(job());
    chmodSync(at('script'), 0o755);
    expect(kinds(finish({ ...job(), final: true }))).toEqual({ script: 'edited' });
    chmodSync(at('script'), 0o700);
    expect((await putBack(RUN, null, 'before', false)).conflicts).toEqual([n('script')]);
    await putBack(RUN, null, 'before', true);
    expect(statSync(at('script')).mode & 0o777).toBe(0o644);
    await putBack(RUN, null, 'after', false);
    expect(statSync(at('script')).mode & 0o777).toBe(0o700);
  });

  it('puts everything back, folders and permissions too, and the changes in again', async () => {
    change();
    expect((await putBack(RUN, null, 'before', false)).done).toHaveLength(4);
    expect(get('a.txt')).toBe('one\n');
    expect(get('sub/c.txt')).toBe('moves\n');
    expect(existsSync(at('d.txt'))).toBe(false);
    expect(changedPath(RUN, n('d.txt'))).toBe(at('sub/c.txt'));
    expect(existsSync(at('new'))).toBe(false);
    if (process.platform !== 'win32') expect(statSync(at('run.sh')).mode & 0o777).toBe(0o755);
    expect((await putBack(RUN, null, 'after', false)).done).toHaveLength(4);
    expect(get('a.txt')).toBe('two\n');
    expect(get('new/deep/e.txt')).toBe('hello\n');
    expect(existsSync(at('run.sh'))).toBe(false);
    expect(get('d.txt')).toBe('moves\n');
    expect(existsSync(at('sub/c.txt'))).toBe(false);
  });

  it('leaves a file alone that changed since, unless told to, and then loses nothing', async () => {
    change();
    put('a.txt', 'mine\n');
    expect(await putBack(RUN, [n('a.txt')], 'before', false)).toMatchObject({ done: [], conflicts: [n('a.txt')] });
    expect(get('a.txt')).toBe('mine\n');
    expect((await putBack(RUN, [n('a.txt')], 'before', true)).done).toHaveLength(1);
    expect(get('a.txt')).toBe('one\n');
    await putBack(RUN, [n('a.txt')], 'after', false);
    expect(get('a.txt')).toBe('mine\n');
  });

  it('never writes outside the folders allowed now, or through a folder swapped for a link', async () => {
    change();
    const out = join(top, `out${Math.random()}`);
    mkdirSync(out);
    rmSync(at('sub'), { recursive: true });
    symlinkSync(out, at('sub'));
    const moved = await putBack(RUN, [n('d.txt')], 'before', true);
    expect(moved.failed[0].error).toMatch(/outside the folders/);
    expect(existsSync(join(out, 'c.txt'))).toBe(false);
    expect(existsSync(at('d.txt'))).toBe(true);
    savePolicy({ ...loadPolicy(), folders: [out] });
    expect((await putBack(RUN, [n('a.txt')], 'before', false)).failed).toHaveLength(1);
    expect(get('a.txt')).toBe('two\n');
    expect(() => changedPath(RUN, n('a.txt'))).toThrow(/outside/);
  });

  it('shows the lines, and refuses what it has no record of', () => {
    change();
    expect(changeDiff(RUN, n('a.txt'))).toMatchObject({ add: 1, del: 1 });
    expect(changeDiff(RUN, n('d.txt')).hunks).toEqual([]);
    expect(() => changeDiff('../../etc', 0)).toThrow(/no longer has copies/);
    expect(() => changeDiff(RUN, 99)).toThrow(/isn’t in this task/);
    expect(taskChanges('nope')).toBeNull();
  });
});
