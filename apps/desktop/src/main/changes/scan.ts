// What a task changed in the allowed folders, and copies of the files as they were, so the user can put them back.
//
// Before a task starts, every file in the allowed folders is noted (size, times, inode) and kept as a clone in
// Wren's own data folder. Afterwards the folders are read again and what differs is the task's record. On a Mac's
// own disk (APFS) a clone takes no room and no time until the file changes; elsewhere only small files are copied.
// This finds what a command or a CLI engine did as well as Wren's own file tools, because it looks at the folders
// rather than at what was asked. Reading a folder again only touches what changed since the last time.
//
// No Electron here: this runs in a worker thread (worker.ts), so a large folder never holds up the window.

import { randomUUID } from 'node:crypto';
import { closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { diffText } from '@wren/core';

/** One version of a file: enough to see whether it is still that version, and the copy kept of it ('' = none). */
export interface Kept {
  size: number;
  mtime: number;
  ctime: number;
  ino: number;
  mode: number;
  blob: string;
  /** iCloud kept its contents elsewhere, so there was nothing here to copy. */
  away?: true;
}
export type ChangeKind = 'added' | 'edited' | 'deleted' | 'moved';
/** A path a change touched, before and after it (null: there was no file). A move touches two. */
export interface Side {
  path: string;
  before: Kept | null;
  after: Kept | null;
}
export interface Change {
  n: number;
  kind: ChangeKind;
  sides: Side[];
  add: number;
  del: number;
  binary?: boolean;
  /** Both versions were kept, so it can be put back (and changed again). */
  undoable: boolean;
  /** Which version is there now, as far as Wren put it there. */
  state: 'after' | 'before';
}
export interface ChangeRecord {
  v: 1;
  runId: string;
  at: number;
  total: number;
  files: Change[];
  /** Folders that weren't there before: removed again once nothing is left in them. */
  newDirs: string[];
  /** The folders hold more than Wren keeps track of. */
  partial: boolean;
}
interface Manifest {
  v: 1;
  at: number;
  /** The folders read: compared again after the task, whatever is allowed by then. */
  roots: string[];
  files: Record<string, Kept>;
  dirs: string[];
  partial: boolean;
}

export interface ScanJob {
  /** Wren's own folder for all of this. */
  store: string;
  runId: string;
  roots: string[];
  /** Never entered: Wren itself, credential stores. */
  avoid: string[];
  home: string;
  limits?: Partial<typeof LIMITS>;
}

export const LIMITS = {
  /** Files noted in one task's folders, nearest the top first. */
  files: 30_000,
  /** How long reading the folders may take before the task starts, and after it ends. */
  ms: 6000,
  /** The largest file a copy is kept of: as a clone, and as a real copy where the disk can't clone. */
  clone: 200 * 1024 * 1024,
  copy: 5 * 1024 * 1024,
  /** Real copies one reading makes at most. */
  copies: 300 * 1024 * 1024,
  /** Changes one task's record holds. */
  changes: 5000,
  /** How long, how many and how much is kept for undoing. */
  days: 30,
  records: 200,
  bytes: 4 * 1024 * 1024 * 1024,
};

/** Folders that are made again from other files (or belong to git), so nobody puts single files in them back. */
const DERIVED = new Set(['node_modules', '.git', '.hg', '.svn', '.venv', 'venv', '__pycache__', '.next', '.nuxt', '.turbo', '.cache', '.gradle', '.parcel-cache', '.pytest_cache', '.mypy_cache', 'DerivedData', 'Pods', '.Trash', '.Spotlight-V100', '.fseventsd', '.DocumentRevisions-V100']);
/** Libraries an app looks after itself. */
const APP_LIBRARY = /\.(photoslibrary|musiclibrary|tvlibrary|fcpbundle|imovielibrary|aplibrary)$/i;
/** With the whole home folder allowed: places macOS asks about before anything reads them, and the apps' own. */
const HOME_ASKS = new Set(['Library', 'Desktop', 'Documents', 'Downloads', 'Movies', 'Music', 'Pictures', 'Public', 'Applications']);
const NOISE = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '.localized']);

export const fold = (p: string) => (process.platform === 'linux' ? p : p.normalize('NFC').toLowerCase());
const within = (p: string, root: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

const readJson = <T>(file: string): T | null => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
};
const writeJson = (file: string, value: unknown) => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, file);
};

export const runDir = (store: string, runId: string) => join(store, 'runs', runId);
export const recordFile = (store: string, runId: string) => join(runDir(store, runId), 'record.json');
export const blobPath = (store: string, blob: string) => join(store, 'blobs', blob.slice(0, 2), blob);
export const readRecord = (store: string, runId: string) => readJson<ChangeRecord>(recordFile(store, runId));
export const writeRecord = (store: string, r: ChangeRecord) => writeJson(recordFile(store, r.runId), r);

/** A file iCloud keeps elsewhere (a size, but nothing on the disk): reading it would download it. */
const isAway = (st: Stats) => process.platform === 'darwin' && st.size > 0 && st.blocks === 0;
const kept = (st: Stats, blob: string): Kept => ({ size: st.size, mtime: st.mtimeMs, ctime: st.ctimeMs, ino: st.ino, mode: st.mode & 0o777, blob, ...(isAway(st) ? { away: true } : {}) });
const untouched = (a: Kept, st: Stats) => a.size === st.size && a.mtime === st.mtimeMs && a.ino === st.ino && a.ctime === st.ctimeMs && a.mode === (st.mode & 0o777);

export function lstatOrNull(p: string): Stats | null {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

/**
 * Keep a copy of a file as it is now; '' when it can't be kept. The path is opened without following a link and
 * must still be inside its folder, and the copy must be of the very file that was opened: a folder swapped for a
 * link meanwhile gives no copy, never one of something else.
 */
export function keepCopy(store: string, path: string, st: Stats, budget: { copies: number }, limits = LIMITS): string {
  if (!st.isFile() || st.size > limits.clone || isAway(st)) return '';
  const blob = randomUUID().replaceAll('-', '');
  const to = blobPath(store, blob);
  let fd = -1;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const f = fstatSync(fd);
    const dir = dirname(path);
    if (!f.isFile() || f.dev !== st.dev || f.ino !== st.ino || f.size !== st.size || f.ctimeMs !== st.ctimeMs || fold(realpathSync(dir)) !== fold(dir)) return '';
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    try {
      copyFileSync(path, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE);
      const c = statSync(to);
      if (c.size !== f.size || Math.abs(c.mtimeMs - f.mtimeMs) > 1) {
        rmSync(to, { force: true });
        return '';
      }
    } catch {
      if (f.size > limits.copy || budget.copies < f.size) return '';
      budget.copies -= f.size;
      const out = openSync(to, 'wx', 0o600);
      try {
        const buf = Buffer.alloc(Math.min(1 << 20, Math.max(1, f.size)));
        for (let n = readSync(fd, buf, 0, buf.length, null); n > 0; n = readSync(fd, buf, 0, buf.length, null)) writeFileSync(out, buf.subarray(0, n));
      } finally {
        closeSync(out);
      }
    }
    // Don't offer a partial copy if the file changed or a read ended early.
    const end = fstatSync(fd);
    if (end.ctimeMs !== f.ctimeMs || end.size !== f.size || statSync(to).size !== f.size) {
      rmSync(to, { force: true });
      return '';
    }
    return blob;
  } catch {
    rmSync(to, { force: true });
    return '';
  } finally {
    if (fd >= 0) closeSync(fd);
  }
}

/** Every file in the folders, nearest the top first. False when there was more than the limits allow. */
function walk(job: ScanJob, limits: typeof LIMITS, onFile: (path: string, st: Stats) => void, onDir: (path: string) => void): boolean {
  const end = Date.now() + limits.ms;
  const avoid = job.avoid.map(fold);
  const avoided = (p: string) => {
    const f = fold(p);
    return avoid.some((a) => within(f, a) || f.startsWith(a + '.'));
  };
  // A folder inside another allowed one is read with it.
  const roots = [...new Set(job.roots)].filter((r) => !job.roots.some((o) => o !== r && within(r, o)));
  const queue = roots.map((path) => ({ path, root: true }));
  // …except where that one is the home folder, whose usual places are left to be allowed by name.
  const home = roots.includes(job.home);
  if (home) for (const r of job.roots) if (r !== job.home && HOME_ASKS.has(r.slice(job.home.length + 1).split(sep)[0])) queue.push({ path: r, root: true });
  let complete = !home;
  let files = 0;
  for (let i = 0; i < queue.length; i++) {
    const { path: dir, root } = queue[i];
    if (Date.now() > end || files >= limits.files) return false;
    if (avoided(dir)) continue;
    const st = lstatOrNull(dir);
    if (!st?.isDirectory()) continue;
    let entries;
    try {
      if (fold(realpathSync(dir)) !== fold(dir)) continue; // reached through a link
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      complete = false; // no access: not the same as empty
      continue;
    }
    if (!root) onDir(dir);
    for (const e of entries) {
      const path = join(dir, e.name);
      if (e.isDirectory()) {
        if (DERIVED.has(e.name) || APP_LIBRARY.test(e.name)) continue;
        if (dir === job.home && (HOME_ASKS.has(e.name) || e.name.startsWith('.'))) continue;
        queue.push({ path, root: false });
      } else if (e.isFile() && !NOISE.has(e.name)) {
        if (files >= limits.files || (files % 256 === 0 && Date.now() > end)) return false;
        const s = lstatOrNull(path);
        if (!s?.isFile() || avoided(path)) continue;
        files++;
        onFile(path, s);
      }
    }
  }
  return complete;
}

const latestFile = (store: string) => join(store, 'latest.json');
const baseFile = (store: string, runId: string) => join(runDir(store, runId), 'base.json');
const notedFile = (store: string, runId: string) => join(runDir(store, runId), 'noted.json');

/** Note and keep the folders as they are before a task. A task carried on later keeps its first notes. */
export function begin(job: ScanJob): { files: number; partial: boolean } {
  const limits = { ...LIMITS, ...job.limits };
  const had = readJson<Manifest>(baseFile(job.store, job.runId));
  if (had?.v === 1) return { files: Object.keys(had.files).length, partial: had.partial };
  const last = existsSync(join(job.store, 'blobs')) ? readJson<Manifest>(latestFile(job.store)) : null;
  const budget = { copies: limits.copies };
  const m: Manifest = { v: 1, at: Date.now(), roots: job.roots, files: {}, dirs: [], partial: false };
  m.partial = !walk(
    job,
    limits,
    (path, st) => {
      const known = last?.files[path];
      m.files[path] = known && untouched(known, st) && (known.blob || known.away || !isAway(st)) ? known : kept(st, keepCopy(job.store, path, st, budget, limits));
    },
    (dir) => m.dirs.push(dir),
  );
  writeJson(baseFile(job.store, job.runId), m);
  writeJson(latestFile(job.store), m);
  return { files: Object.keys(m.files).length, partial: m.partial };
}

/**
 * One of Wren's own file tools is about to write `path`: keep it as it is, for a file the notes above don't have
 * (a folder too large to note whole).
 */
export function noteBefore(store: string, runId: string, path: string): void {
  const base = readJson<Manifest>(baseFile(store, runId));
  if (!base || base.files[path]) return;
  const noted = readJson<Record<string, Kept | null>>(notedFile(store, runId)) ?? {};
  if (path in noted) return;
  const st = lstatOrNull(path);
  if (st && !st.isFile()) return;
  noted[path] = st && kept(st, keepCopy(store, path, st, { copies: LIMITS.copies }));
  writeJson(notedFile(store, runId), noted);
}

const TEXT_MAX = 2 * 1024 * 1024;
/** A kept version as text; null when it isn't text, is too large to compare, or wasn't kept. */
export function textOf(store: string, k: Kept | null): string | null {
  if (!k) return '';
  if (!k.blob || k.size > TEXT_MAX) return null;
  try {
    const b = readFileSync(blobPath(store, k.blob));
    return b.includes(0) ? null : new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    return null;
  }
}

function sameBytes(store: string, a: Kept, b: Kept): boolean {
  if (a.size !== b.size || !a.blob || !b.blob) return false;
  const fa = openSync(blobPath(store, a.blob), 'r');
  try {
    const fb = openSync(blobPath(store, b.blob), 'r');
    try {
      const x = Buffer.alloc(1 << 18);
      const y = Buffer.alloc(1 << 18);
      for (;;) {
        const n = readSync(fa, x, 0, x.length, null);
        if (n !== readSync(fb, y, 0, y.length, null) || x.compare(y, 0, n, 0, n) !== 0) return false;
        if (!n) return true;
      }
    } finally {
      closeSync(fb);
    }
  } finally {
    closeSync(fa);
  }
}

/**
 * Whether iCloud only fetched a file, or put it away again, in the meantime. That replaces the file (another inode and
 * change time) without the task doing anything, and one of the two has no contents here to compare. Its size and time
 * stay the same; a program that writes to it has it fetched first and gives it a new time.
 */
const onlyFetched = (a: Kept, b: Kept) => !!(a.away || b.away) && a.size === b.size && a.mode === b.mode && Math.abs(a.mtime - b.mtime) <= 1;

/** What differs from the notes made before the task. `final`: the task won't carry on, so its notes can go. */
export function finish(job: ScanJob & { final: boolean }): ChangeRecord | null {
  const limits = { ...LIMITS, ...job.limits };
  const base = readJson<Manifest>(baseFile(job.store, job.runId));
  if (!base) return readRecord(job.store, job.runId);
  const noted = readJson<Record<string, Kept | null>>(notedFile(job.store, job.runId)) ?? {};
  const before = new Map(Object.entries(base.files));
  for (const [p, k] of Object.entries(noted)) if (k && !before.has(p)) before.set(p, k);
  const budget = { copies: limits.copies };
  const now: Manifest = { v: 1, at: Date.now(), roots: base.roots, files: {}, dirs: [], partial: false };
  const changed: Side[] = [];
  const look = (path: string, st: Stats) => {
    const b = before.get(path);
    if (b && untouched(b, st)) {
      now.files[path] = b;
      return;
    }
    // A missing entry in a partial scan doesn't establish that the task created it. Even birth time
    // can look new after an editor saves via rename. Only a complete scan or a pre-write note can
    // authorize removing it on Undo.
    const known = b !== undefined || path in noted || !base.partial;
    if (!known && Math.max(st.birthtimeMs, st.mtimeMs) <= base.at) return;
    const k = kept(st, keepCopy(job.store, path, st, budget, limits));
    if (b && b.mode === k.mode && sameBytes(job.store, b, k)) {
      now.files[path] = { ...k, blob: b.blob }; // touched, not changed
      return;
    }
    now.files[path] = k;
    if (b && onlyFetched(b, k)) return;
    changed.push({ path, before: b ?? (!known ? { size: -1, mtime: 0, ctime: 0, ino: 0, mode: 0, blob: '' } : null), after: k });
  };
  now.partial = !walk({ ...job, roots: base.roots }, limits, look, (dir) => now.dirs.push(dir));
  for (const p of Object.keys(noted)) {
    const st = p in now.files ? null : lstatOrNull(p);
    if (st?.isFile()) look(p, st);
  }
  const names = new Set(Object.keys(now.files).map(fold));
  for (const [path, b] of before) {
    if (path in now.files) continue;
    // Not seen: gone, or past where this reading got to. A name that only changed its capitals is the same file.
    const st = lstatOrNull(path);
    if (!st) changed.push({ path, before: b, after: null });
    else if (st.isFile() && now.partial && !names.has(fold(path))) look(path, st);
  }

  // A file that went from one place and turned up in another, itself untouched, was moved.
  const gone = new Map(changed.filter((s) => s.before && !s.after).map((s) => [s.before!.ino, s]));
  const moved = new Map<Side, Side>();
  for (const s of changed) {
    const from = !s.before && s.after ? gone.get(s.after.ino) : undefined;
    if (from && from.before!.size === s.after!.size && from.before!.mtime === s.after!.mtime && !moved.has(from)) moved.set(from, s);
  }
  const targets = new Map([...moved].map(([from, to]) => [to, from]));
  const files: Change[] = [];
  const hadDirs = new Set(base.dirs);
  const sameName = new Set([...before.keys()].map(fold));
  for (const s of changed.sort((x, y) => (x.path < y.path ? -1 : 1))) {
    if (moved.has(s)) continue; // shown with where it went
    if (!s.before && sameName.has(fold(s.path)) && !before.has(s.path)) continue; // only its capitals changed
    const from = targets.get(s);
    const sides = from ? [from, s] : [s];
    const kind: ChangeKind = from ? 'moved' : !s.before ? 'added' : !s.after ? 'deleted' : 'edited';
    const undoable = sides.every((x) => [x.before, x.after].every((k) => k === null || k.blob !== ''));
    const c: Change = { n: files.length, kind, sides, add: 0, del: 0, undoable, state: 'after' };
    if (files.length < limits.changes) {
      if (kind !== 'moved') {
        const a = textOf(job.store, s.before);
        const b = textOf(job.store, s.after);
        if (a === null || b === null) c.binary = true;
        else {
          const d = diffText(a, b, 0);
          c.add = d.add;
          c.del = d.del;
        }
      }
    }
    files.push(c);
  }
  const record: ChangeRecord = {
    v: 1,
    runId: job.runId,
    at: Date.now(),
    total: files.length,
    files: files.slice(0, limits.changes),
    newDirs: base.partial ? [] : now.dirs.filter((d) => !hadDirs.has(d)).slice(0, 2000),
    partial: base.partial || now.partial,
  };
  writeJson(latestFile(job.store), now);
  const clearPrevious = !files.length && existsSync(recordFile(job.store, job.runId));
  if (files.length) writeRecord(job.store, record);
  else rmSync(recordFile(job.store, job.runId), { force: true });
  if (job.final) {
    rmSync(baseFile(job.store, job.runId), { force: true });
    rmSync(notedFile(job.store, job.runId), { force: true });
    if (!files.length) rmSync(runDir(job.store, job.runId), { recursive: true, force: true });
  }
  tidy(job.store, limits);
  // Send an empty report if the changes shown at a pause were all reversed on resume.
  return files.length || clearPrevious ? record : null;
}

const blobsOf = (r: ChangeRecord) => r.files.flatMap((c) => c.sides.flatMap((s) => [s.before, s.after])).filter((k): k is Kept => !!k?.blob);

/** Drop records past their time (or past how many and how much is kept), then the copies nothing needs. */
export function tidy(store: string, limits = LIMITS, now = Date.now()): void {
  const runs = join(store, 'runs');
  if (!existsSync(runs)) return;
  const used = new Set<string>();
  const records: { id: string; r: ChangeRecord }[] = [];
  for (const id of readdirSync(runs)) {
    const r = readRecord(store, id);
    const base = readJson<Manifest>(baseFile(store, id));
    if (base && now - base.at > 7 * 86_400_000) rmSync(baseFile(store, id), { force: true }); // its task never ended here
    else if (base) {
      for (const k of Object.values(base.files)) used.add(k.blob);
      for (const k of Object.values(readJson<Record<string, Kept | null>>(notedFile(store, id)) ?? {})) if (k) used.add(k.blob);
    }
    if (r) records.push({ id, r });
    else if (!base) rmSync(join(runs, id), { recursive: true, force: true });
  }
  let bytes = 0;
  records.sort((a, b) => b.r.at - a.r.at);
  records.forEach(({ id, r }, i) => {
    const ks = blobsOf(r);
    bytes += ks.reduce((n, k) => n + k.size, 0);
    if (i > 0 && (i >= limits.records || now - r.at > limits.days * 86_400_000 || bytes > limits.bytes)) return rmSync(join(runs, id), { recursive: true, force: true });
    for (const k of ks) used.add(k.blob);
  });
  for (const k of Object.values(readJson<Manifest>(latestFile(store))?.files ?? {})) used.add(k.blob);
  const blobs = join(store, 'blobs');
  if (!existsSync(blobs)) return;
  for (const d of readdirSync(blobs))
    for (const f of readdirSync(join(blobs, d))) {
      if (used.has(f)) continue;
      const p = join(blobs, d, f);
      const st = lstatOrNull(p);
      // One made a moment ago may belong to a note still being written.
      if (st && now - st.ctimeMs > 10 * 60_000) {
        try {
          unlinkSync(p);
        } catch {
          /* tried again next time */
        }
      }
    }
}
