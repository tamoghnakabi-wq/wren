// Finds the other AI apps' logs on this computer, reads the usage in them (parse.ts) and sums it by day,
// app and model. Runs in a worker (worker.ts): the first read of a few GB takes seconds. What was read is
// cached per file (size and modification time), so later reads only open files that changed.

import { randomBytes } from 'node:crypto';
import { closeSync, constants, createReadStream, fstatSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type ReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createZstdDecompress } from 'node:zlib';
import { agMetadata, agRecords, claudeLine, codexWanted, createCodexParser, grokLine, mergeInto, MIN_USAGE_TS, openCodeRow, total, type AgEntry, type AppId, type Speed, type UsageRec } from './parse';

export const APPS: AppId[] = ['claude-code', 'codex', 'grok-build', 'antigravity', 'opencode'];
/** The report's days go back at least this far (all of the logs since 0.1.57, which brought "All time"). */
export const WINDOW_DAYS = 90;
/** Prompt sizes past which some models charge more: every `above_<n>k_tokens` tier in the price list. */
export const PROMPT_TIERS = [32_000, 100_000, 128_000, 200_000, 256_000, 272_000, 512_000];
/**
 * How much of one Codex rollout is read. A long session's log is really this big (847 MB in a week, nearly all of it
 * tool output), so a log on disk only has a ceiling, and a compressed one may unpack to 100 times its size: the most
 * among 279 real ones was 24 times, a zip bomb reaches thousands.
 */
const MAX_LOG_BYTES = 16 * 1024 ** 3;
const MIN_UNPACKED_BYTES = 256 * 1024 * 1024;
export const unpackedLimit = (compressedBytes: number) => Math.min(MAX_LOG_BYTES, Math.max(MIN_UNPACKED_BYTES, compressedBytes * 100));
/** Maximum single line length in any JSONL log; longer lines are skipped without buffering unbounded memory. */
const MAX_LINE_BYTES = 8 * 1024 * 1024;
/** How much of a line `wanted` sees. */
const HEAD_BYTES = 1024;
const CHUNK_BYTES = 1024 * 1024;
// 3 (0.1.57): every request is kept, not just the last 90 days', so older caches are read again from the files.
const CACHE_VERSION = 3;

export interface ScanInput {
  home: string;
  dataDir: string;
  /** CLAUDE_CONFIG_DIR, CODEX_HOME, GROK_HOME, XDG_DATA_HOME when set. */
  env: Record<string, string | undefined>;
  now: number;
}

/** day × app × model × speed × prompt tier, summed. */
export interface LocalUsageRow {
  day: string;
  app: AppId;
  model: string;
  speed: Speed;
  /** The largest of PROMPT_TIERS the requests' prompts were over (0: none). */
  tier: number;
  requests: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  output: number;
  reasoning: number;
  /** The cost the app recorded for all of these requests, or null when it didn't. */
  costUsd: number | null;
}

export interface LocalUsageReport {
  version: 1;
  generatedAt: number;
  /** Calendar days on this computer, oldest first; the last is today. From the first day any app was used (at least 90 days back). */
  days: string[];
  /** The report covers all of the logs, not only the last 90 days (0.1.57+; the page offers "All time"). */
  allTime?: true;
  apps: { id: AppId; found: boolean; files: number; unreadable: number }[];
  rows: LocalUsageRow[];
  /** One entry per session: its app and the last day it used a model. */
  sessions: [AppId, string][];
  /** Seconds the read took (most of it the first time). */
  seconds: number;
}

// ------------------------------------------------------------------ where each app keeps its logs

interface Source {
  app: AppId;
  /** Folders to walk. */
  roots: string[];
  /** Which files under them hold usage. */
  match: (name: string) => boolean;
  kind: 'lines' | 'codex' | 'opencode' | 'antigravity';
}

function sources({ home, env }: ScanInput): Source[] {
  const xdgData = env.XDG_DATA_HOME?.trim() || join(home, '.local', 'share');
  const claudeHomes = (env.CLAUDE_CONFIG_DIR?.trim() || '').split(',').map((s) => s.trim()).filter(Boolean);
  return [
    { app: 'claude-code', roots: [...claudeHomes, join(home, '.claude'), join(home, '.config', 'claude')].map((d) => join(d, 'projects')), match: (n) => n.endsWith('.jsonl'), kind: 'lines' },
    { app: 'codex', roots: [env.CODEX_HOME?.trim() || join(home, '.codex')].flatMap((d) => [join(d, 'sessions'), join(d, 'archived_sessions')]), match: (n) => n.endsWith('.jsonl') || n.endsWith('.jsonl.zst'), kind: 'codex' },
    { app: 'grok-build', roots: [join(env.GROK_HOME?.trim() || join(home, '.grok'), 'sessions')], match: (n) => n === 'updates.jsonl', kind: 'lines' },
    { app: 'antigravity', roots: ['antigravity', 'antigravity-cli', 'antigravity-ide', 'antigravity-backup'].map((d) => join(home, '.gemini', d, 'conversations')), match: (n) => n.endsWith('.db'), kind: 'antigravity' },
    {
      app: 'opencode',
      roots: [...new Set([join(xdgData, 'opencode'), ...(env.LOCALAPPDATA?.trim() ? [join(env.LOCALAPPDATA.trim(), 'opencode')] : []), ...(env.APPDATA?.trim() ? [join(env.APPDATA.trim(), 'opencode')] : [])])],
      match: (n) => n === 'opencode.db',
      kind: 'opencode',
    },
  ];
}

/** Files under `root` whose names match, without following links (a link could lead anywhere). */
async function walk(root: string, match: (n: string) => boolean, depth = 0): Promise<string[]> {
  if (depth > 8) return [];
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    const p = join(root, e.name);
    if (e.isDirectory()) out.push(...(await walk(p, match, depth + 1)));
    else if (e.isFile() && match(e.name)) out.push(p);
  }
  return out;
}

// ------------------------------------------------------------------ reading one file

/** A record as cached: [ts, model, session, input, cacheRead, cacheWrite, cacheWrite1h, output, reasoning, speed, costUsd, key]. */
type Packed = [number, string, string, number, number, number, number, number, number, Speed, number | null, string | null];
const pack = (r: UsageRec): Packed => [r.ts, r.model, r.session, r.input, r.cacheRead, r.cacheWrite, r.cacheWrite1h, r.output, r.reasoning, r.speed, r.costUsd, r.key];
function unpack(p: unknown): UsageRec {
  if (!Array.isArray(p) || p.length !== 12) throw new Error('bad cache row');
  const [ts, model, session, input, cacheRead, cacheWrite, cacheWrite1h, output, reasoning, speed, costUsd, key] = p;
  if (
    typeof ts !== 'number' ||
    !Number.isFinite(ts) ||
    typeof model !== 'string' ||
    typeof session !== 'string' ||
    typeof input !== 'number' ||
    typeof cacheRead !== 'number' ||
    typeof cacheWrite !== 'number' ||
    typeof cacheWrite1h !== 'number' ||
    typeof output !== 'number' ||
    typeof reasoning !== 'number' ||
    (speed !== 'standard' && speed !== 'fast' && speed !== 'ultrafast') ||
    (costUsd !== null && (typeof costUsd !== 'number' || !Number.isFinite(costUsd))) ||
    (key !== null && typeof key !== 'string')
  ) {
    throw new Error('bad cache row');
  }
  return { ts, model, session, input, cacheRead, cacheWrite, cacheWrite1h, output, reasoning, speed, costUsd, key };
}

/** Open a regular file without following symlinks or blocking on FIFOs/devices. */
function openRegularStream(path: string, maxFileBytes?: number): { stream: ReadStream; size: number } {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(path, flags);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error('not a regular file');
    if (maxFileBytes !== undefined && st.size > maxFileBytes) throw new Error('file too large');
    return { stream: createReadStream('', { fd, autoClose: true, highWaterMark: CHUNK_BYTES }), size: st.size };
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

/**
 * Stream UTF-8 lines with bounded memory per line and an optional total byte cap. `wanted` looks at the start of a line
 * longer than that: a line it turns down is passed over without being kept or decoded (most are megabytes of tool output).
 */
function forEachLine(stream: NodeJS.ReadableStream, onLine: (line: string) => void, opts: { maxBytes?: number; wanted?: (head: string) => boolean } = {}): Promise<void> {
  const { maxBytes, wanted } = opts;
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (e: Error) => {
      if (settled) return;
      settled = true;
      (stream as { destroy?: () => void }).destroy?.();
      reject(e);
    };
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    let totalBytes = 0;
    let parts: Buffer[] = [];
    let partBytes = 0;
    let skip = false;
    let checked = !wanted;
    const emit = () => {
      if (!skip && partBytes > 0) {
        let line = Buffer.concat(parts, partBytes).toString('utf8');
        if (line.endsWith('\r')) line = line.slice(0, -1);
        onLine(line);
      }
      parts = [];
      partBytes = 0;
      skip = false;
      checked = !wanted;
    };
    stream.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (maxBytes !== undefined && totalBytes > maxBytes) {
        fail(new Error('stream too large'));
        return;
      }
      let off = 0;
      while (off < buf.length) {
        const nl = buf.indexOf(0x0a, off);
        const end = nl < 0 ? buf.length : nl;
        if (!skip) {
          const segLen = end - off;
          if (partBytes + segLen > MAX_LINE_BYTES) {
            parts = [];
            partBytes = 0;
            skip = true;
          } else if (segLen > 0) {
            parts.push(buf.subarray(off, end));
            partBytes += segLen;
            if (!checked && partBytes >= HEAD_BYTES) {
              checked = true;
              if (!wanted!(Buffer.concat(parts, partBytes).toString('latin1', 0, HEAD_BYTES))) {
                parts = [];
                partBytes = 0;
                skip = true;
              }
            }
          }
        }
        if (nl >= 0) {
          emit();
          off = nl + 1;
        } else {
          break;
        }
      }
    });
    stream.on('end', () => {
      if (settled) return;
      emit();
      done();
    });
    stream.on('error', (e) => fail(e instanceof Error ? e : new Error(String(e))));
  });
}

async function readLines(path: string, parseLine: (l: string) => UsageRec[]): Promise<UsageRec[]> {
  const out: UsageRec[] = [];
  const { stream } = openRegularStream(path);
  await forEachLine(stream, (line) => {
    for (const r of parseLine(line)) out.push(r);
  });
  return out;
}

async function readCodex(path: string): Promise<UsageRec[]> {
  const parser = createCodexParser();
  const compressed = path.endsWith('.zst');
  const { stream: src, size } = openRegularStream(path, MAX_LOG_BYTES);
  if (!compressed) {
    await forEachLine(src, parser.feed, { maxBytes: MAX_LOG_BYTES, wanted: codexWanted });
    return parser.finish();
  }
  const gunzip = createZstdDecompress({ chunkSize: CHUNK_BYTES });
  src.on('error', (e) => gunzip.destroy(e));
  src.pipe(gunzip);
  try {
    await forEachLine(gunzip, parser.feed, { maxBytes: unpackedLimit(size), wanted: codexWanted });
  } finally {
    src.destroy();
    gunzip.destroy();
  }
  return parser.finish();
}

type Sqlite = { prepare(sql: string): { all(...p: unknown[]): Record<string, unknown>[] }; exec(sql: string): void; close(): void };
function openDb(path: string): Sqlite {
  // Refuse symlinks/FIFOs before handing the path to SQLite.
  if (!lstatSync(path).isFile()) throw new Error('not a regular file');
  // node:sqlite is loaded only here, so a Node without it fails just these two apps.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (p: string, o: { readOnly: boolean; defensive?: boolean }) => Sqlite };
  const db = new DatabaseSync(path, { readOnly: true, defensive: true });
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; PRAGMA busy_timeout = 200;');
  } catch (e) {
    db.close();
    throw e;
  }
  return db;
}
/** Plain tables only: never virtual tables, which can run arbitrary module code on SELECT. */
const tablesOf = (db: Sqlite) =>
  new Set(
    db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'")
      .all()
      .filter((r) => typeof r.sql !== 'string' || !/^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(r.sql))
      .map((r) => String(r.name)),
  );
/** Column names for a known plain table, or null if the table defines generated columns (hidden 2/3). */
function safeColumns(db: Sqlite, table: string): Set<string> | null {
  const info = db.prepare(`PRAGMA table_xinfo(${table})`).all();
  const cols = new Set<string>();
  for (const r of info) {
    if (r.hidden === 2 || r.hidden === 3) return null;
    cols.add(String(r.name));
  }
  return cols;
}

/** Only the message tables, and only the usage fields of each message (never its text). */
function readOpenCode(path: string): UsageRec[] {
  const db = openDb(path);
  try {
    const tables = tablesOf(db);
    const out: UsageRec[] = [];
    for (const table of ['message', 'session_message']) {
      if (!tables.has(table)) continue;
      const cols = safeColumns(db, table);
      if (!cols || !cols.has('data')) continue;
      const created = cols.has('time_created') ? 'time_created' : 'NULL';
      const where = [table === 'session_message' && cols.has('type') ? "type IN ('assistant', 'compaction')" : '', "typeof(data) = 'text' AND json_valid(data)", "(json_type(data, '$.role') IS NULL OR data ->> '$.role' = 'assistant')"].filter(Boolean);
      const rows = db
        .prepare(
          `SELECT ${cols.has('session_id') ? 'session_id' : "''"} AS session, ${created} AS created, json_object('tokens', data -> '$.tokens', 'cost', data -> '$.cost', 'model', data -> '$.model', 'modelID', data -> '$.modelID', 'time', data -> '$.time', 'sessionID', data -> '$.sessionID') AS usage FROM ${table} WHERE ${where.join(' AND ')}`,
        )
        .all();
      for (const row of rows) {
        const r = openCodeRow(String(row.usage), String(row.session ?? ''), row.created);
        if (r) out.push(r);
      }
    }
    return out;
  } finally {
    db.close();
  }
}

function readAntigravity(path: string, fileMtime: number, names: Map<number, string>): UsageRec[] {
  const db = openDb(path);
  try {
    const tables = tablesOf(db);
    const genCols = tables.has('gen_metadata') ? safeColumns(db, 'gen_metadata') : null;
    const stepCols = tables.has('steps') ? safeColumns(db, 'steps') : null;
    const hasGen = !!genCols && genCols.has('idx') && genCols.has('data');
    const hasSteps = !!stepCols && stepCols.has('idx') && stepCols.has('metadata');
    if (!hasGen && !hasSteps) return [];
    const read = (sql: string, step: boolean) => {
      const out: (AgEntry & { idx: number })[] = [];
      for (const row of db.prepare(sql).all()) {
        if (!(row.data instanceof Uint8Array) || typeof row.idx !== 'number') continue;
        try {
          out.push({ ...agMetadata(row.data, step), idx: row.idx });
        } catch {
          /* a blob we can't read: skip it */
        }
      }
      return out.sort((a, b) => a.idx - b.idx);
    };
    const gens = hasGen ? read('SELECT idx, data FROM gen_metadata', false) : [];
    const steps = hasSteps ? read('SELECT idx, metadata AS data FROM steps WHERE metadata IS NOT NULL', true) : [];
    // Names learned here help entries elsewhere that carry only a model number.
    for (const e of [...gens, ...steps]) if (e.modelId > 0 && /^(?:gemini-\d|claude-|gpt-)/.test(e.model)) names.set(e.modelId, e.model);
    const session = path.replace(/^.*[\\/]/, '').replace(/\.db$/, '');
    return agRecords(session, steps, gens, fileMtime, names);
  } finally {
    db.close();
  }
}

// ------------------------------------------------------------------ the cache

interface CachedFile {
  /** Size and modification time (plus the write-ahead log's, for databases) when read. */
  stamp: string;
  recs: Packed[];
}
interface Cache {
  v: number;
  files: Record<string, CachedFile>;
  agNames?: Record<string, string>;
}
const cachePath = (dataDir: string) => join(dataDir, 'local-usage.json');

function loadCache(dataDir: string): Cache {
  try {
    const c = JSON.parse(readFileSync(cachePath(dataDir), 'utf8')) as Cache;
    if (c?.v === CACHE_VERSION && c.files && typeof c.files === 'object' && !Array.isArray(c.files)) {
      const agNames = c.agNames && typeof c.agNames === 'object' && !Array.isArray(c.agNames) ? c.agNames : undefined;
      return { v: CACHE_VERSION, files: c.files, ...(agNames ? { agNames } : {}) };
    }
  } catch {
    /* none yet, or unreadable: read everything again */
  }
  return { v: CACHE_VERSION, files: {} };
}
function saveCache(dataDir: string, c: Cache) {
  const p = cachePath(dataDir);
  const tmp = `${p}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(c), { mode: 0o600 });
    renameSync(tmp, p);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw e;
  }
}
function stampOf(path: string, db: boolean): string | null {
  try {
    const s = statSync(path);
    let stamp = `${s.size}:${s.mtimeMs}`;
    if (db) {
      // New rows sit in the write-ahead log until SQLite folds them into the file.
      try {
        const w = statSync(`${path}-wal`);
        stamp += `|${w.size}:${w.mtimeMs}`;
      } catch {
        /* no log */
      }
    }
    return stamp;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ the scan

/** This computer's calendar day of a time. */
export function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
export function windowStart(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (WINDOW_DAYS - 1));
  return d.getTime();
}
export function tierOf(r: UsageRec): number {
  const prompt = r.input + r.cacheRead + r.cacheWrite;
  let t = 0;
  for (const x of PROMPT_TIERS) if (prompt > x) t = x;
  return t;
}

export async function scan(input: ScanInput): Promise<LocalUsageReport> {
  const started = Date.now();
  const cache = loadCache(input.dataDir);
  const next: Cache = { v: CACHE_VERSION, files: {} };
  const apps: LocalUsageReport['apps'] = [];
  const byApp = new Map<AppId, UsageRec[]>();
  const agNames = new Map<number, string>();
  if (cache.agNames) {
    for (const [k, v] of Object.entries(cache.agNames)) {
      const id = Number(k);
      if (Number.isInteger(id) && id > 0 && typeof v === 'string' && /^(?:gemini-\d|claude-|gpt-)/.test(v)) agNames.set(id, v);
    }
  }

  for (const src of sources(input)) {
    const seenRoots = new Set<string>();
    let found = false;
    let files = 0;
    let unreadable = 0;
    const recs: UsageRec[] = [];
    for (const root of src.roots) {
      let real: string;
      try {
        // A linked root (dotfiles kept elsewhere) is fine; reading the same folder twice isn't.
        real = realpathSync(root);
      } catch {
        continue;
      }
      if (seenRoots.has(real)) continue;
      seenRoots.add(real);
      found = true;
      for (const path of await walk(real, src.match)) {
        const db = src.kind === 'opencode' || src.kind === 'antigravity';
        const stamp = stampOf(path, db);
        if (stamp === null) continue;
        files++;
        const key = `${src.app}\0${path}`;
        const hit = Object.hasOwn(cache.files, key) ? cache.files[key] : undefined;
        let got: UsageRec[] | null = null;
        if (hit && typeof hit === 'object' && hit.stamp === stamp && Array.isArray(hit.recs)) {
          try {
            got = hit.recs.map(unpack);
          } catch {
            got = null;
          }
        }
        if (got === null) {
          try {
            got =
              src.kind === 'codex'
                ? await readCodex(path)
                : src.kind === 'opencode'
                  ? readOpenCode(path)
                  : src.kind === 'antigravity'
                    ? readAntigravity(path, Number(stamp.split('|')[0].split(':')[1]), agNames)
                    : await readLines(path, src.app === 'claude-code' ? claudeLine : grokLine);
          } catch {
            unreadable++;
            continue;
          }
        }
        next.files[key] = { stamp, recs: got.map(pack) };
        recs.push(...got);
      }
    }
    apps.push({ id: src.app, found, files, unreadable });
    byApp.set(src.app, recs);
  }
  if (agNames.size) next.agNames = Object.fromEntries([...agNames.entries()].map(([k, v]) => [String(k), v]));
  const prevKeys = Object.keys(cache.files);
  const nextKeys = Object.keys(next.files);
  const cacheDirty =
    prevKeys.length !== nextKeys.length ||
    nextKeys.some((k) => cache.files[k]?.stamp !== next.files[k]?.stamp) ||
    JSON.stringify(cache.agNames ?? {}) !== JSON.stringify(next.agNames ?? {});
  if (cacheDirty) {
    try {
      saveCache(input.dataDir, next);
    } catch {
      /* the next read just starts over */
    }
  }

  // The same request seen twice (content blocks, copied history) counts once.
  const maxTs = input.now + 86_400_000;
  const rows = new Map<string, LocalUsageRow>();
  const sessions = new Map<string, [AppId, string]>();
  for (const [app, recs] of byApp) {
    const byKey = new Map<string, UsageRec>();
    const unique: UsageRec[] = [];
    for (const r of recs) {
      if (!Number.isFinite(r.ts) || r.ts < MIN_USAGE_TS || r.ts > maxTs) continue;
      if (r.key === null) unique.push(r);
      else {
        const had = byKey.get(r.key);
        if (had) mergeInto(had, r);
        else {
          const copy = { ...r };
          byKey.set(r.key, copy);
          unique.push(copy);
        }
      }
    }
    for (const r of unique) {
      if (total(r) === 0) continue;
      const day = localDay(r.ts);
      const tier = tierOf(r);
      const reported = r.costUsd !== null;
      const k = `${day}\0${app}\0${r.model}\0${r.speed}\0${tier}\0${reported}`;
      let row = rows.get(k);
      if (!row) rows.set(k, (row = { day, app, model: r.model, speed: r.speed, tier, requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0, reasoning: 0, costUsd: reported ? 0 : null }));
      row.requests++;
      row.input += r.input;
      row.cacheRead += r.cacheRead;
      row.cacheWrite += r.cacheWrite;
      row.cacheWrite1h += r.cacheWrite1h;
      row.output += r.output;
      row.reasoning += r.reasoning;
      if (row.costUsd !== null) row.costUsd += r.costUsd ?? 0;
      if (r.session) {
        const sk = `${app}\0${r.session}`;
        const s = sessions.get(sk);
        if (!s || s[1] < day) sessions.set(sk, [app, day]);
      }
    }
  }
  // Every day from the first one any app was used (at least the last 90) to today, on this computer's calendar.
  const today = localDay(input.now);
  let first = localDay(windowStart(input.now));
  for (const r of rows.values()) if (r.day < first) first = r.day;
  const days: string[] = [];
  const [y, m, d0] = first.split('-').map(Number);
  for (let d = new Date(y, m - 1, d0, 12); days.length < 100_000; d.setDate(d.getDate() + 1)) {
    const day = localDay(d.getTime());
    if (day > today) break;
    days.push(day);
  }
  return { version: 1, generatedAt: input.now, days, allTime: true, apps, rows: [...rows.values()].filter((r) => r.day <= today), sessions: [...sessions.values()], seconds: Math.round((Date.now() - started) / 100) / 10 };
}

