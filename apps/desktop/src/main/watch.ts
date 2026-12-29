import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync, watch as watchFolder, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';

// Watched folders: when a file arrives in one, a task starts here with the agent and the words the user set for it.
// The folder is chosen in this computer's own dialog and must be one agents may use. Nothing is uploaded: the server
// is told the files' names, and the agent reads them here. Kept in watch.json in Wren's data folder.
//
// "Arrived" means a file that wasn't in the folder before (also one that came while Wren was closed), whole (its size
// has stopped changing), and not a download still under way or a hidden file. Files that arrive together start one
// task. An agent that saves its results in the folder would start itself again: files that appear while the folder's
// own task works wait for it to end, and after a few tasks in a row started that way the folder is paused.

export interface Watch {
  id: string;
  /** The computer's link this belongs to: another account's folders never start this one's agents. */
  deviceId: string;
  folder: string;
  agentId: string;
  instructions: string;
  paused: boolean;
  /** What was in the folder last time: name → file number, so a renamed or rewritten file isn't a new one. */
  seen: Record<string, string>;
  /** Why it doesn't work, in words for the user. */
  problem?: string;
  /** How many tasks in a row began with files that appeared during the one before. */
  chain?: number;
  lastRunId?: string;
  lastSessionId?: string;
  lastAt?: string;
}

/** What the page is told: never the list of what's in the folder. */
export type WatchView = Pick<Watch, 'id' | 'folder' | 'agentId' | 'instructions' | 'paused' | 'problem' | 'lastSessionId' | 'lastAt'>;

export interface WatchDeps {
  load: () => Watch[];
  save: (w: Watch[]) => void;
  /** This computer's link; null while it isn't linked. */
  deviceId: () => string | null;
  /** Whether agents may use this folder (as it is allowed right now). */
  allowed: (folder: string) => boolean;
  start: (b: { agentId: string; folder: string; files: string[]; more: number; instructions: string }) => Promise<{ sessionId: string; runId: string }>;
  /** Whether that task is at work on this computer. */
  working: (runId: string) => boolean;
  changed: () => void;
  notify: (n: { title: string; body: string; url: string }) => void;
  now?: () => number;
  log?: (m: string) => void;
}

export const MAX_WATCHES = 10;
/** More than this in one folder is somebody's archive, not an inbox. */
export const MAX_ENTRIES = 5000;
/** A file is whole once its size and date have stayed the same this long. */
const SETTLE_MS = 3000;
/** Files that arrive together start together; one still growing holds the others up no longer than this. */
const GATHER_MS = 60_000;
/** A new task may take this long to begin here before its folder stops waiting for it. */
const BEGIN_MS = 90_000;
/** Files noticed this soon after a task ended were most likely its own. */
const TAIL_MS = 15_000;
const MAX_CHAIN = 5;
const NAMES = 20;
const SCAN_MS = 15_000;

/** Hidden, still downloading, or a program's own leftovers. */
export const ignoredName = (n: string) => n.startsWith('.') || n.startsWith('~$') || /\.(crdownload|download|opdownload|part|partial|tmp|temp|aria2|!ut)$/i.test(n) || /^(Thumbs\.db|desktop\.ini|Icon\r)$/i.test(n);

interface Pending {
  ino: string;
  size: number;
  mtime: number;
  /** When it last changed, and when it was first noticed. */
  since: number;
  first: number;
  /** It appeared while the folder's own task worked. */
  during: boolean;
}

interface Live {
  pending: Map<string, Pending>;
  /** Names missing last time: gone for good only when missing twice (a program saving a file swaps it). */
  missing: Set<string>;
  watcher?: FSWatcher;
  startedAt?: number;
  lastWorked?: number;
  /** After a start that failed: not again before this. */
  retryAt?: number;
  busy?: boolean;
}

export class FolderWatcher {
  private live = new Map<string, Live>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private scanning = false;
  private generation = 0;
  private readonly now: () => number;

  constructor(private readonly d: WatchDeps) {
    this.now = d.now ?? Date.now;
  }

  start() {
    this.running = true;
    this.soon(0);
  }

  stop() {
    this.generation++;
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const l of this.live.values()) l.watcher?.close();
    this.live.clear();
  }

  list(): WatchView[] {
    return this.mine().map(({ id, folder, agentId, instructions, paused, problem, lastSessionId, lastAt }) => ({ id, folder: shown(folder), agentId, instructions, paused, problem, lastSessionId, lastAt }));
  }

  /** Watch `folder` (chosen in this computer's dialog, and allowed). What is in it now counts as seen. */
  add(folder: string, agentId: string, instructions: string): void {
    const deviceId = this.d.deviceId();
    if (!deviceId) throw new Error('Link this computer first.');
    const words = clean(instructions);
    const real = realpathSync(folder);
    const mine = this.mine();
    if (mine.length >= MAX_WATCHES) throw new Error(`This computer can watch up to ${MAX_WATCHES} folders. Remove one first.`);
    if (mine.some((w) => w.folder === real && w.agentId === agentId)) throw new Error('This agent already watches that folder.');
    if (!this.d.allowed(real)) throw new Error('Agents may not use that folder on this computer.');
    this.save([...this.all(), { id: randomUUID(), deviceId, folder: real, agentId, instructions: words, paused: false, seen: listing(real) }]);
    this.soon(0);
  }

  set(id: string, p: { instructions?: string; paused?: boolean }): void {
    const w = this.mine().find((x) => x.id === id);
    if (!w) throw new Error('That folder isn’t watched any more.');
    const next: Watch = { ...w, instructions: p.instructions === undefined ? w.instructions : clean(p.instructions) };
    if (p.paused !== undefined && p.paused !== w.paused) {
      next.paused = p.paused;
      if (!p.paused) {
        // On again: what came while it was off isn't started all at once.
        next.seen = listing(w.folder);
        next.problem = undefined;
        next.chain = 0;
      }
      this.drop(id);
    }
    this.put(next);
    this.soon(0);
  }

  remove(id: string): void {
    this.drop(id);
    this.save(this.all().filter((w) => w.id !== id));
  }

  /** Look now: something changed in a folder, or a task began or ended here. */
  soon(ms = 1200) {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.scan(), ms);
  }

  async scan(): Promise<void> {
    if (this.scanning) return this.soon();
    this.scanning = true;
    let next = SCAN_MS;
    try {
      const mine = this.mine();
      for (const id of [...this.live.keys()]) if (!mine.some((w) => w.id === id && !w.paused)) this.drop(id);
      const generation = this.generation;
      for (const watch of mine) {
        if (generation !== this.generation) break;
        // An earlier folder's start can take seconds. Recheck the linked account and any edits meanwhile.
        const w = this.mine().find((current) => current.id === watch.id);
        if (w && !w.paused) next = Math.min(next, await this.look(w));
      }
    } catch (e) {
      this.d.log?.((e as Error).message);
    } finally {
      this.scanning = false;
      if (this.running) this.soon(next);
    }
  }

  /** One folder: what's new in it, and a task once it has all arrived. Returns when to look again. */
  private async look(w: Watch): Promise<number> {
    const l = this.of(w);
    const now = this.now();
    if (!this.d.allowed(w.folder)) return this.trouble(w, 'Agents may no longer use this folder. Allow it again in Settings, or stop watching it.');
    let here: Record<string, string>;
    try {
      here = listing(w.folder);
    } catch (e) {
      return this.trouble(w, (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'Wren can’t find this folder. It may have been moved, or its disk isn’t connected.' : (e as Error).message);
    }
    this.listen(w, l);

    const working = !!w.lastRunId && this.d.working(w.lastRunId);
    if (working) {
      l.lastWorked = now;
      l.startedAt = undefined;
    }
    const beginning = l.startedAt !== undefined && now - l.startedAt < BEGIN_MS;

    // Names that are gone; and files under a new name, or rewritten in place, which aren't new.
    const seen: Record<string, string> = Object.assign(Object.create(null), w.seen);
    for (const n of Object.keys(seen)) {
      if (n in here) l.missing.delete(n);
      else if (l.missing.has(n)) {
        l.missing.delete(n);
        delete seen[n];
      } else l.missing.add(n);
    }
    const known = new Set(Object.values(w.seen));
    for (const [n, ino] of Object.entries(here)) if (n in seen || known.has(ino)) seen[n] = ino;

    for (const n of [...l.pending.keys()]) if (!(n in here) || n in seen) l.pending.delete(n);
    for (const n of Object.keys(here)) {
      if (n in seen || ignoredName(n)) continue;
      const s = fileAt(join(w.folder, n));
      if (!s || !s.size) {
        l.pending.delete(n); // it may have been replaced by a folder or link while settling
        continue;
      }
      const p = l.pending.get(n);
      if (!p || p.ino !== here[n]) l.pending.set(n, { ino: here[n], size: s.size, mtime: s.mtime, since: now, first: now, during: working || beginning || (l.lastWorked !== undefined && now - l.lastWorked < TAIL_MS) });
      else if (p.size !== s.size || p.mtime !== s.mtime) Object.assign(p, { size: s.size, mtime: s.mtime, since: now });
    }

    let row: Watch = { ...w, seen, problem: l.retryAt ? w.problem : undefined };
    const save = () => {
      if (JSON.stringify(row) !== JSON.stringify(w)) this.put(row);
    };
    if (!l.pending.size) return save(), SCAN_MS;
    if (working || beginning) return save(), 5000;
    if (l.retryAt && now < l.retryAt) return save(), Math.min(SCAN_MS, l.retryAt - now);

    const all = [...l.pending.entries()];
    const ready = all.filter(([, p]) => now - p.since >= SETTLE_MS);
    if (!ready.length || (ready.length < all.length && now - Math.min(...all.map(([, p]) => p.first)) < GATHER_MS)) return save(), 1200;

    const chain = ready.every(([, p]) => p.during) ? (w.chain ?? 0) + 1 : 0;
    if (chain > MAX_CHAIN) {
      this.put({ ...row, paused: true, chain: 0, problem: `Paused: each of the last ${MAX_CHAIN} tasks here was followed by new files. If the agent saves its results in this folder, tell it to save them somewhere else, then turn this on again.` });
      this.d.notify({ title: 'Wren stopped watching a folder', body: `New files kept appearing in ${shown(w.folder)} while its agent worked there.`, url: `/app/agents/${w.agentId}?tab=schedules` });
      this.d.changed();
      return SCAN_MS;
    }
    const names = ready.map(([n]) => n).sort((a, b) => a.localeCompare(b));
    try {
      const r = await this.d.start({ agentId: w.agentId, folder: shown(w.folder), files: names.slice(0, NAMES).map((n) => n.slice(0, 500)), more: Math.max(0, names.length - NAMES), instructions: w.instructions });
      for (const n of names) {
        seen[n] = here[n];
        l.pending.delete(n);
      }
      l.startedAt = this.now();
      l.retryAt = undefined;
      row = { ...row, seen, chain, problem: undefined, lastRunId: r.runId, lastSessionId: r.sessionId, lastAt: new Date(this.now()).toISOString() };
      this.d.log?.(`${names.length} new in a watched folder -> ${r.sessionId.slice(0, 8)}`);
    } catch (e) {
      const err = e as { status?: number; code?: string; message: string };
      // The agent is gone or can't take tasks: no use trying again on its own. Anything else is tried again later.
      const final = err.status === 404 || err.status === 400;
      row = { ...row, paused: final, problem: final ? err.message : `The last try didn’t work: ${err.message} Wren will try again.` };
      l.retryAt = this.now() + (err.status === 429 ? 10 * 60_000 : 60_000);
    }
    // Stopped, changed or removed by the user meanwhile: their word stands.
    const cur = this.mine().find((x) => x.id === w.id);
    if (cur && this.live.get(w.id) === l) this.put({ ...row, paused: cur.paused || row.paused, instructions: cur.instructions });
    this.d.changed();
    return 5000;
  }

  private trouble(w: Watch, problem: string): number {
    if (w.problem !== problem) {
      this.put({ ...w, problem });
      this.d.changed();
    }
    return SCAN_MS;
  }

  private of(w: Watch): Live {
    let l = this.live.get(w.id);
    if (!l) this.live.set(w.id, (l = { pending: new Map(), missing: new Set() }));
    return l;
  }

  /** The system says when something changes there; the regular look is for disks where it doesn't. */
  private listen(w: Watch, l: Live) {
    if (l.watcher || !this.running) return;
    try {
      l.watcher = watchFolder(w.folder, { persistent: false }, () => this.soon());
      l.watcher.on('error', () => {
        l.watcher?.close();
        l.watcher = undefined;
      });
    } catch {
      l.watcher = undefined;
    }
  }

  private drop(id: string) {
    this.live.get(id)?.watcher?.close();
    this.live.delete(id);
  }

  private all = () => this.d.load();
  private mine() {
    const id = this.d.deviceId();
    return id ? this.all().filter((w) => w.deviceId === id) : [];
  }
  private save(list: Watch[]) {
    this.d.save(list);
  }
  private put(w: Watch) {
    this.save(this.all().map((x) => (x.id === w.id ? w : x)));
  }
}

const clean = (s: string) => {
  const t = s.trim().slice(0, 4000);
  if (!t) throw new Error('Say what the agent should do with each new file.');
  return t;
};

const shown = (p: string, home = homedir()) => (p === home || p.startsWith(home + sep) ? `~${p.slice(home.length)}` : p);

/** What is in a folder: name → file number. Hidden and unfinished files are left out, so they are new once done. */
function listing(folder: string): Record<string, string> {
  const names = readdirSync(folder).filter((n) => !ignoredName(n));
  if (names.length > MAX_ENTRIES) throw new Error(`That folder holds more than ${MAX_ENTRIES.toLocaleString('en-US')} files. Choose a smaller one, such as a new folder just for this.`);
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const n of names) {
    try {
      const s = lstatSync(join(folder, n), { bigint: true });
      // An empty file isn't there yet: a program has made room for it and is about to fill it.
      if (!s.isFile() || s.size) out[n] = String(s.ino);
    } catch {
      /* gone again */
    }
  }
  return out;
}

/** A plain file's size and date; null for anything else (a folder, a link). */
function fileAt(p: string): { size: number; mtime: number } | null {
  try {
    const s = lstatSync(p);
    return s.isFile() ? { size: s.size, mtime: s.mtimeMs } : null;
  } catch {
    return null;
  }
}

/** The file as it was saved; anything that isn't a list of watches counts as none. */
export function readWatches(v: unknown): Watch[] {
  if (!Array.isArray(v)) return [];
  return v.filter((w): w is Watch => !!w && typeof w === 'object' && ['id', 'deviceId', 'folder', 'agentId', 'instructions'].every((k) => typeof (w as Record<string, unknown>)[k] === 'string') && !!(w as Watch).seen && typeof (w as Watch).seen === 'object');
}
