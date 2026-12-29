// Files a task changed on this computer: what the task page lists (window.wren.taskChanges), their before and
// after, and putting them back. The copies and the contents stay here; Wren's server is told only the names,
// the kind of change and the line counts (POST /api/device/changes), so a phone can show what happened.

import { readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { Worker } from 'node:worker_threads';
import { diffText, type TextDiff } from '@wren/core';
import { deviceJson } from '../api';
import { dataDir, loadPolicy } from '../config';
import { modeConfined, readConfined, removeConfined, removeEmptyFolder, writeConfined } from '../confined';
import { allowedRoots, confinePath } from '../paths';
import { appDirs, credentialStores } from '../sandbox';
import { blobPath, keepCopy, LIMITS, lstatOrNull, noteBefore, readRecord, runDir, textOf, writeRecord, type Change, type ChangeRecord, type Kept, type ScanJob, type Side } from './scan';

const store = () => join(dataDir(), 'changes');
const RUN_ID = /^[0-9a-f-]{36}$/i;
const log = (m: string) => console.log(`[wren changes] ${m}`);

let distDir = '';
/** Where the worker is: next to main.js; packaged, outside app.asar (electron-builder's asarUnpack). */
export function setChangesDist(dir: string) {
  distDir = dir.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1').replace(/app\.asar$/, 'app.asar.unpacked');
}

export const changesWorker = () => join(distDir, 'changes-worker.js');

/** Scans and restores run one at a time. They update the same records and reuse the same copies. */
let line: Promise<unknown> = Promise.resolve();

function inWorker<T>(op: 'begin' | 'finish', runId: string, folders: string[], final = false): Promise<T | null> {
  const job: ScanJob & { op: string; final: boolean } = { op, final, store: store(), runId, roots: allowedRoots(folders), avoid: [dataDir(), ...appDirs(), ...credentialStores()], home: homedir() };
  const run = () =>
    new Promise<T | null>((resolve) => {
      const w = new Worker(changesWorker(), { workerData: job, resourceLimits: { maxOldGenerationSizeMb: 768 } });
      const done = (v: T | null) => {
        clearTimeout(timer);
        resolve(v);
        void w.terminate().catch(() => {});
      };
      const timer = setTimeout(() => (log(`${op} took too long`), done(null)), 60_000);
      w.once('message', (m: { result?: T; error?: string }) => {
        if (m.error) log(`${op}: ${m.error}`);
        done(m.result ?? null);
      });
      w.once('error', (e) => (log(`${op}: ${(e as Error).message}`), done(null)));
      w.once('exit', () => done(null));
    });
  const p = line.then(run, run);
  line = p;
  return p;
}

/** Tasks whose folders were too large to note whole: their own file writes are noted one by one. */
const partial = new Set<string>();

/** Before a task starts: note the allowed folders. Never in the task's way: without it, there is just no list. */
export async function beginChanges(runId: string, folders: string[]): Promise<void> {
  if (!distDir || !folders.length) return;
  const r = await inWorker<{ files: number; partial: boolean }>('begin', runId, folders);
  if (!r || r.partial) partial.add(runId);
}

/** The task went to another computer after all: nothing to keep for it. */
export function dropChanges(runId: string): void {
  partial.delete(runId);
  if (RUN_ID.test(runId) && !readRecord(store(), runId)) rmSync(runDir(store(), runId), { recursive: true, force: true });
}

/** One of Wren's file tools is about to write `path` (its real place, already checked). */
export function beforeWrite(runId: string, path: string): void {
  if (!partial.has(runId)) return;
  try {
    noteBefore(store(), runId, path);
  } catch (e) {
    log(`noting ${path}: ${(e as Error).message}`);
  }
}

/** After it: find out what changed and tell the server what the task page shows elsewhere. */
export async function endChanges(runId: string, opts: { final: boolean; shared: boolean }): Promise<void> {
  if (!distDir) return;
  const r = await inWorker<ChangeRecord>('finish', runId, [], opts.final);
  if (opts.final) partial.delete(runId);
  if (!r) return;
  await report(r, opts.shared);
}

/** A path as people write it: from the home folder where it is in it. */
export const shown = (p: string, home = homedir()) => (p === home || p.startsWith(home + sep) ? `~${p.slice(home.length)}` : p);

/** What the page (and Wren's server) are given of a change: no contents. */
export interface ShownChange {
  n: number;
  kind: Change['kind'];
  path: string;
  from?: string;
  add: number;
  del: number;
  binary?: boolean;
  size: number;
  undoable: boolean;
  undone: boolean;
}
export function show(c: Change): ShownChange {
  const at = c.sides[c.sides.length - 1];
  return {
    n: c.n,
    kind: c.kind,
    path: shown(at.path),
    ...(c.kind === 'moved' ? { from: shown(c.sides[0].path) } : {}),
    add: c.add,
    del: c.del,
    ...(c.binary ? { binary: true } : {}),
    size: at.after?.size ?? at.before?.size ?? 0,
    undoable: c.undoable,
    undone: c.state === 'before',
  };
}

/** Rows the server keeps; the computer itself has them all. */
const REPORTED = 300;
const reporting = new Map<string, Promise<void>>();

/** Keep an older, retried report from overwriting a more recent undo on another device. */
async function report(r: ChangeRecord, shared?: boolean): Promise<void> {
  const prior = reporting.get(r.runId);
  const send = () => sendReport(r, shared);
  const pending = prior ? prior.then(send, send) : send();
  reporting.set(r.runId, pending);
  try {
    await pending;
  } finally {
    if (reporting.get(r.runId) === pending) reporting.delete(r.runId);
  }
}

async function sendReport(r: ChangeRecord, shared?: boolean): Promise<void> {
  const body = { runId: r.runId, total: r.total, partial: r.partial, ...(shared === undefined ? {} : { shared }), files: r.files.slice(0, REPORTED).map(show) };
  for (let i = 0; i < 3; i++) {
    try {
      await deviceJson('/api/device/changes', body);
      return;
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status && status < 500 && status !== 429) return log(`report: ${(e as Error).message}`);
      await new Promise((f) => setTimeout(f, 2000 * (i + 1)));
    }
  }
}

function record(runId: unknown): ChangeRecord {
  const r = typeof runId === 'string' && RUN_ID.test(runId) ? readRecord(store(), runId) : null;
  if (!r) throw new Error('This computer no longer has copies of these files (they are kept for 30 days).');
  return r;
}
const change = (r: ChangeRecord, n: unknown): Change => {
  const c = r.files.find((f) => f.n === n);
  if (!c) throw new Error('That change isn’t in this task’s list any more.');
  return c;
};

export function taskChanges(runId: unknown): { files: ShownChange[]; total: number; partial: boolean } | null {
  const r = typeof runId === 'string' && RUN_ID.test(runId) ? readRecord(store(), runId) : null;
  return r && { files: r.files.map(show), total: r.total, partial: r.partial };
}

/** One file's lines before and after. */
export function changeDiff(runId: unknown, n: unknown): TextDiff & { binary?: boolean } {
  const c = change(record(runId), n);
  const none = { add: 0, del: 0, hunks: [] };
  if (c.kind === 'moved') return none;
  const a = textOf(store(), c.sides[0].before);
  const b = textOf(store(), c.sides[0].after);
  return a === null || b === null ? { ...none, binary: true } : diffText(a, b);
}

/** Where a changed file is now, to show it in Finder or Explorer. */
export function changedPath(runId: unknown, n: unknown): string {
  const c = change(record(runId), n);
  const side = c.state === 'before' ? c.sides[0] : c.sides[c.sides.length - 1];
  return confinePath(side.path, allowedRoots(loadPolicy().folders));
}

export interface PutBackResult {
  /** The changes that are now as asked. */
  done: number[];
  /** Changed since by someone else: only with `force`. */
  conflicts: number[];
  failed: { n: number; path: string; error: string }[];
  files: ShownChange[];
}

/**
 * Put files back to how they were before the task (`to: 'before'`), or its changes back in (`'after'`). A file that
 * is neither version any more was changed since: it is left alone unless `force`, which keeps what was there so
 * that putting the change back brings it back. Everything stays inside the folders allowed now.
 */
export function putBack(runId: unknown, ns: unknown, to: unknown, force: unknown): Promise<PutBackResult> {
  const run = () => restore(runId, ns, to, force);
  const result = line.then(run, run);
  line = result.then(() => undefined, () => undefined);
  return result;
}

async function restore(runId: unknown, ns: unknown, to: unknown, force: unknown): Promise<PutBackResult> {
  const r = record(runId);
  if (to !== 'before' && to !== 'after') throw new Error('Nothing to do.');
  const wanted = Array.isArray(ns) ? new Set(ns.filter((n): n is number => Number.isInteger(n))) : null;
  const roots = allowedRoots(loadPolicy().folders);
  const res: PutBackResult = { done: [], conflicts: [], failed: [], files: [] };
  const emptied = new Set<string>();
  for (const c of r.files) {
    if (wanted ? !wanted.has(c.n) : !c.undoable) continue;
    try {
      if (!c.undoable) throw new Error('Wren has no copy of it (too large, or on a disk it can’t copy from).');
      const now = await Promise.all(c.sides.map((s) => stateOf(s, to, roots)));
      if (!force && now.includes('other')) {
        res.conflicts.push(c.n);
        continue;
      }
      // What should be there first, then what shouldn't: a move never leaves the file nowhere.
      const order = c.sides.map((s, i) => ({ s, is: now[i] })).sort((a, b) => Number(!a.s[to]) - Number(!b.s[to]));
      for (const { s, is } of order) {
        if (is !== 'done') await putSide(s, to, is === 'other', roots);
        if (!s[to]) for (const d of r.newDirs) if (s.path.startsWith(d + sep)) emptied.add(d);
      }
      c.state = to;
      res.done.push(c.n);
    } catch (e) {
      res.failed.push({ n: c.n, path: shown(c.sides[c.sides.length - 1].path), error: (e as Error).message });
    }
  }
  // Folders the task made, once nothing is left in them, the innermost first.
  if (to === 'before') for (const d of [...emptied].sort((a, b) => b.length - a.length).slice(0, 200)) await removeEmptyFolder(d, roots, dataDir());
  writeRecord(store(), r);
  res.files = r.files.map(show);
  if (res.done.length) void report(r);
  return res;
}

/** Whether a path is already as asked, still the other version, or something else by now. */
async function stateOf(s: Side, to: 'before' | 'after', roots: string[]): Promise<'done' | 'ready' | 'other'> {
  confinePath(s.path, roots); // throws once its folder is no longer allowed
  if (await is(s.path, s[to], roots)) return 'done';
  return (await is(s.path, s[to === 'before' ? 'after' : 'before'], roots)) ? 'ready' : 'other';
}
async function is(path: string, k: Kept | null, roots: string[]): Promise<boolean> {
  const st = lstatOrNull(path);
  if (!k || !st) return !k && !st;
  if (!st.isFile() || st.size !== k.size) return false;
  if (process.platform !== 'win32' && (st.mode & 0o777) !== k.mode) return false;
  // Editors and sync tools can preserve both size and mtime. A changed ctime calls for a byte comparison.
  if (st.mtimeMs === k.mtime && st.ctimeMs === k.ctime && st.ino === k.ino) return true;
  return (await readConfined(path, roots, dataDir(), LIMITS.clone)).equals(readFileSync(blobPath(store(), k.blob)));
}

async function putSide(s: Side, to: 'before' | 'after', keep: boolean, roots: string[]): Promise<void> {
  const want = s[to];
  if (keep) {
    // Changed since: what is there now takes the other version's place, so nothing is lost for good.
    const st = lstatOrNull(s.path);
    if (st) {
      const blob = keepCopy(store(), s.path, st, { copies: LIMITS.copies });
      if (!blob) throw new Error('It changed since, and Wren couldn’t keep a copy of how it is now, so it was left alone.');
      s[to === 'before' ? 'after' : 'before'] = { size: st.size, mtime: st.mtimeMs, ctime: st.ctimeMs, ino: st.ino, mode: st.mode & 0o777, blob };
    } else s[to === 'before' ? 'after' : 'before'] = null;
  }
  if (!want) return removeConfined(s.path, roots, dataDir());
  await writeConfined(s.path, readFileSync(blobPath(store(), want.blob)), roots, dataDir());
  if ((lstatOrNull(s.path)?.mode ?? 0) % 0o1000 !== want.mode) await modeConfined(s.path, want.mode, roots, dataDir());
  const st = lstatOrNull(s.path);
  if (st) Object.assign(want, { size: st.size, mtime: st.mtimeMs, ctime: st.ctimeMs, ino: st.ino });
}
