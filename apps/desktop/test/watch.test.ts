import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FolderWatcher, ignoredName, readWatches, type Watch } from '../src/main/watch';

// Watched folders: which files count as arrived, one task for files that come together, and no agent starting itself
// over and over with its own results.
let dir = '';
let now = 0;
let saved: Watch[] = [];
let device: string | null = 'd1';
let allowed = true;
let started: { files: string[]; more: number; folder: string; instructions: string }[] = [];
let working = false;
let fail: { status: number; message: string } | null = null;
let notes: string[] = [];

const watcher = () =>
  new FolderWatcher({
    load: () => structuredClone(saved),
    save: (w) => void (saved = structuredClone(w)),
    deviceId: () => device,
    allowed: () => allowed,
    start: async (b) => {
      if (fail) throw Object.assign(new Error(fail.message), { status: fail.status });
      started.push(b);
      return { sessionId: `session-${started.length}`, runId: `run-${started.length}` };
    },
    working: (id) => working && id === `run-${started.length}`,
    changed: () => {},
    notify: (n) => void notes.push(n.title),
    now: () => now,
  });
const put = (n: string, s = 'x') => writeFileSync(join(dir, n), s);
/** Look, let `ms` pass, look again: enough for a file that has stopped growing. */
const settle = async (w: FolderWatcher, ms = 4000) => {
  await w.scan();
  now += ms;
  await w.scan();
};
/** The folder's task begins, ends, and some time goes by. */
const finish = async (w: FolderWatcher) => {
  working = true;
  now += 1000;
  await w.scan();
  working = false;
  now += 60_000;
  await w.scan();
};

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'wren-watch-')));
  now = 1_000_000;
  saved = [];
  device = 'd1';
  allowed = true;
  started = [];
  working = false;
  fail = null;
  notes = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('a watched folder', () => {
  it('starts one task for files that arrive together, once they are whole, and not for what was there', async () => {
    put('old.pdf');
    const w = watcher();
    w.add(dir, 'agent', '  File these  ');
    await settle(w);
    expect(started).toEqual([]);
    put('b.pdf');
    put('a.pdf', 'grow');
    await w.scan();
    now += 2000;
    put('a.pdf', 'growing');
    await w.scan();
    now += 2000;
    await w.scan();
    expect(started).toEqual([]); // a.pdf changed two seconds ago
    now += 2000;
    await w.scan();
    expect(started).toMatchObject([{ files: ['a.pdf', 'b.pdf'], more: 0, instructions: 'File these' }]);
    await finish(w);
    await settle(w);
    expect(started).toHaveLength(1);
    expect(w.list()).toMatchObject([{ lastSessionId: 'session-1', paused: false }]);
    expect(w.list()[0]).not.toHaveProperty('seen');
  });

  it('also starts for files that came while Wren was closed', async () => {
    watcher().add(dir, 'agent', 'File these');
    put('scan.pdf');
    const later = watcher();
    await settle(later);
    expect(started).toMatchObject([{ files: ['scan.pdf'] }]);
  });

  it('leaves alone hidden files, downloads under way, folders, links and empty files', async () => {
    const w = watcher();
    w.add(dir, 'agent', 'File these');
    for (const n of ['.DS_Store', 'film.mp4.crdownload', 'x.pdf.part', '~$letter.docx']) put(n);
    mkdirSync(join(dir, 'folder'));
    symlinkSync('/etc/hosts', join(dir, 'link.txt'));
    put('empty.txt', '');
    await settle(w);
    expect(started).toEqual([]);
    renameSync(join(dir, 'x.pdf.part'), join(dir, 'x.pdf')); // the download finished
    put('empty.txt', 'filled');
    await settle(w);
    expect(started).toMatchObject([{ files: ['empty.txt', 'x.pdf'] }]);
    expect(ignoredName('report.pdf')).toBe(false);
  });

  it('drops a pending file if a folder takes its place while it settles', async () => {
    const w = watcher();
    w.add(dir, 'agent', 'Read it');
    put('report');
    await w.scan();
    rmSync(join(dir, 'report'));
    mkdirSync(join(dir, 'report'));
    now += 5000;
    await w.scan();
    expect(started).toEqual([]);
  });

  it('treats ordinary object property names as real file names', async () => {
    const w = watcher();
    w.add(dir, 'agent', 'Read these');
    for (const n of ['constructor', 'toString', '__proto__']) put(n);
    await settle(w);
    expect(started).toHaveLength(1);
    expect(started[0].files.sort()).toEqual(['__proto__', 'constructor', 'toString']);
  });

  it('checks the next watch is still active after awaiting an earlier start', async () => {
    const w = watcher();
    w.add(dir, 'agent', 'First');
    w.add(dir, 'other', 'Second');
    put('new');
    await w.scan();
    now += 5000;
    const scanning = w.scan();
    w.remove(saved[1].id);
    await scanning;
    expect(started.map((s) => s.instructions)).toEqual(['First']);
  });

  it('does not send a second watch to a different account linked while the first was starting', async () => {
    const w = watcher();
    w.add(dir, 'agent', 'First');
    w.add(dir, 'other', 'Second');
    put('new');
    await w.scan();
    now += 5000;
    const scanning = w.scan();
    device = 'd2';
    await scanning;
    expect(started.map((s) => s.instructions)).toEqual(['First']);
  });

  it('doesn’t take a renamed or rewritten file for a new one, but does take the same name after it was gone', async () => {
    put('notes.txt');
    put('scan.pdf');
    const w = watcher();
    w.add(dir, 'agent', 'File these');
    renameSync(join(dir, 'notes.txt'), join(dir, 'notes 2.txt'));
    put('.swap');
    renameSync(join(dir, '.swap'), join(dir, 'scan.pdf')); // how editors save
    await settle(w);
    expect(started).toEqual([]);
    rmSync(join(dir, 'scan.pdf'));
    await settle(w);
    put('scan.pdf', 'the next scan');
    await settle(w);
    expect(started).toMatchObject([{ files: ['scan.pdf'] }]);
  });

  it('holds files that appear while its task works, and pauses when that keeps happening', async () => {
    const w = watcher();
    w.add(dir, 'agent', 'Summarise into this folder');
    put('0.pdf');
    await settle(w);
    for (let i = 1; i <= 6; i++) {
      expect(started).toHaveLength(i);
      working = true;
      now += 1000;
      await w.scan();
      put(`${i}.md`, 'summary');
      await settle(w);
      expect(started).toHaveLength(i); // waits for the task to end
      working = false;
      now += 60_000;
      await settle(w);
    }
    expect(started).toHaveLength(6);
    expect(w.list()).toMatchObject([{ paused: true, problem: expect.stringContaining('save') }]);
    expect(notes).toEqual(['Wren stopped watching a folder']);
    // Turned on again: what is there now counts as seen.
    w.set(w.list()[0].id, { paused: false });
    await settle(w);
    expect(started).toHaveLength(6);
    expect(w.list()[0].problem).toBeUndefined();
  });

  it('tries again when the server can’t be reached, and stops when the agent is gone', async () => {
    const w = watcher();
    w.add(dir, 'agent', 'File these');
    fail = { status: 0, message: 'offline.' };
    put('a.pdf');
    await settle(w);
    expect(w.list()[0].problem).toContain('try again');
    fail = null;
    await settle(w);
    expect(started).toEqual([]); // not at once
    now += 60_000;
    await w.scan();
    expect(started).toHaveLength(1);
    expect(w.list()[0].problem).toBeUndefined();
    await finish(w);
    fail = { status: 404, message: 'Agent not found.' };
    put('b.pdf');
    await settle(w);
    expect(w.list()[0]).toMatchObject({ paused: true, problem: 'Agent not found.' });
  });

  it('starts nothing in a folder agents may no longer use, for another account, or once removed', async () => {
    const w = watcher();
    w.add(dir, 'agent', 'File these');
    allowed = false;
    put('a.pdf');
    await settle(w);
    expect(w.list()[0].problem).toContain('no longer use');
    allowed = true;
    device = 'someone-else';
    await settle(w);
    expect(w.list()).toEqual([]);
    device = 'd1';
    w.remove(w.list()[0].id);
    await settle(w);
    expect(started).toEqual([]);
    expect(saved).toEqual([]);
  });

  it('names at most twenty files and says how many more', async () => {
    const w = watcher();
    w.add(dir, 'agent', 'File these');
    for (let i = 0; i < 25; i++) put(`f${String(i).padStart(2, '0')}.pdf`);
    await settle(w);
    expect(started[0].files).toHaveLength(20);
    expect(started[0].more).toBe(5);
  });

  it('refuses the same folder twice, a folder agents may not use, and empty instructions', () => {
    const w = watcher();
    expect(() => w.add(dir, 'agent', ' ')).toThrow('Say what');
    w.add(dir, 'agent', 'x');
    expect(() => w.add(dir, 'agent', 'y')).toThrow('already');
    allowed = false;
    expect(() => w.add(dir, 'agent2', 'x')).toThrow('may not use');
    expect(readWatches('nonsense')).toEqual([]);
    expect(readWatches([{ id: 1 }, saved[0]])).toHaveLength(1);
  });
});
