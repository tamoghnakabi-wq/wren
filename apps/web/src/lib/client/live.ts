'use client';

import { useCallback, useEffect, useState } from 'react';
import { filtered, firstPage } from '@/lib/live-query';
import { coalesce } from './coalesce';
import { deletedRows } from './deleted-rows';
import { supabase } from './supabase';
import { clearUnsent } from './unsent';

// Reads rows the user owns straight from Postgres (RLS) and keeps them fresh
// with Realtime postgres_changes. Rows are merged by primary key `pk`.

export interface LiveOptions {
  table: string;
  select?: string;
  eq?: Record<string, string | null | undefined>;
  is?: Record<string, null>;
  /** Columns that must have a value (e.g. `archived_at` for archived tasks). */
  notNull?: string[];
  inList?: { column: string; values: string[] };
  order?: { column: string; ascending?: boolean };
  limit?: number;
  pk?: string;
  /** Realtime filter column (one equality, Supabase limitation). */
  realtimeFilter?: { column: string; value: string };
  enabled?: boolean;
  /**
   * Rows stay until they are deleted (the limit applies to each load, not to what is kept), and a reload
   * whose newest page doesn't reach what is already kept also fetches the rows in between (by the
   * order column), so a growing list like a task timeline never develops a hole.
   */
  keepAll?: boolean;
}

type Row = Record<string, unknown>;

/** Rows per request when filling a gap in a keepAll list. */
const GAP_PAGE = 1000;

/**
 * The last rows each query had (by its options), so a page opened again shows them at once while it loads
 * them again, instead of a skeleton each time. Only in this window's memory, for the most recent queries, and
 * cleared when the signed-in user changes or signs out (sign-out doesn't reload the page).
 */
const lastRows = new Map<string, unknown[]>();
const MAX_REMEMBERED = 60;
let rememberedFor: string | null | undefined;
let authEpoch = 0;
let watchingAuth = false;
const authResetListeners = new Set<() => void>();

/** Runs `cb` whenever the user signs out or switches accounts, so page-local memory caches clear too. */
export function onAuthReset(cb: () => void): () => void {
  watchAuth();
  authResetListeners.add(cb);
  return () => {
    authResetListeners.delete(cb);
  };
}

function remember(key: string, rows: unknown[], epoch: number) {
  if (epoch !== authEpoch || rememberedFor === null) return;
  lastRows.delete(key);
  lastRows.set(key, rows);
  if (lastRows.size > MAX_REMEMBERED) lastRows.delete(lastRows.keys().next().value!);
}

/** Rows on their way with the page (lib/start-data.ts), by query: each query that starts takes its own instead of asking. */
const expected = new Map<string, Promise<unknown[] | null>>();

export function expectRows(o: LiveOptions, rows: Promise<unknown[] | null>) {
  if (typeof window !== 'undefined') expected.set(JSON.stringify(o), rows);
}

/** When each query was last preloaded: the pointer resting on a row again soon after doesn't ask again. */
const preloaded = new Map<string, number>();

/**
 * Loads a query's rows into what useLive remembers, ahead of the page that reads them (a task row the pointer
 * rests on): that page then opens with them instead of a skeleton, and loads them again itself.
 */
export async function preloadLive(o: LiveOptions): Promise<void> {
  if (typeof window === 'undefined' || o.enabled === false) return;
  const key = JSON.stringify(o);
  if (lastRows.has(key) || Date.now() - (preloaded.get(key) ?? 0) < 15_000) return;
  preloaded.set(key, Date.now());
  watchAuth();
  const epoch = authEpoch;
  const { data, error } = await firstPage(supabase(), o);
  if (!error && !lastRows.has(key)) remember(key, (data ?? []) as unknown[], epoch);
}

function watchAuth() {
  if (watchingAuth || typeof window === 'undefined') return;
  watchingAuth = true;
  supabase().auth.onAuthStateChange((event, session) => {
    const user = session?.user?.id ?? null;
    if (event === 'SIGNED_OUT' || (rememberedFor !== undefined && user !== rememberedFor)) {
      authEpoch++;
      lastRows.clear();
      preloaded.clear();
      clearUnsent();
      for (const cb of authResetListeners) cb();
    }
    rememberedFor = user;
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useLive<T extends object = any>(o: LiveOptions): { rows: T[]; loading: boolean; error: string | null; reload: () => void; reset: () => void } {
  const key = JSON.stringify(o);
  // Bind rows/loading/error to the query key so a key change never reads or caches rows under the wrong key.
  const [state, setState] = useState<{ key: string; rows: T[]; loading: boolean; error: string | null }>(() => ({
    key,
    rows: (lastRows.get(key) as T[] | undefined) ?? [],
    loading: !lastRows.has(key),
    error: null,
  }));
  const [nonce, setNonce] = useState(0);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  /** Clears cached rows for this query and refetches from scratch (used when rows are rewound/deleted in bulk). */
  const reset = useCallback(() => {
    lastRows.delete(key);
    preloaded.delete(key);
    setNonce((n) => n + 1);
  }, [key]);

  const cached = lastRows.get(key) as T[] | undefined;
  const rows = state.key === key ? state.rows : (cached ?? []);
  const loading = o.enabled === false ? false : state.key === key ? state.loading : !cached;
  const error = state.key === key ? state.error : null;

  useEffect(() => {
    watchAuth();
    if (o.enabled !== false && state.key === key && !state.loading && !state.error) {
      remember(key, state.rows, authEpoch);
    }
  }, [key, o.enabled, state]);

  useEffect(() => {
    // The options are plain data, so the effect reads them back from the key it depends on.
    const opts = JSON.parse(key) as LiveOptions;
    if (opts.enabled === false) return; // reported as not loading below
    watchAuth();
    const epoch = authEpoch;
    const sb = supabase();
    const pk = opts.pk ?? 'id';
    type R = Record<string, unknown>;
    let cancelled = false;
    const stale = () => cancelled || epoch !== authEpoch;
    const matches = (r: Row) => {
      for (const [k, v] of Object.entries(opts.eq ?? {})) if (v !== undefined && r[k] !== v) return false;
      for (const k of Object.keys(opts.is ?? {})) if (r[k] !== null && r[k] !== undefined) return false;
      for (const k of opts.notNull ?? []) if (r[k] === null || r[k] === undefined) return false;
      if (opts.inList && !opts.inList.values.includes(String(r[opts.inList.column]))) return false;
      return true;
    };
    const sortRows = (list: T[]) => {
      if (!opts.order) return list;
      const { column, ascending = false } = opts.order;
      return [...list].sort((a, b) => {
        const x = (a as Record<string, unknown>)[column] as string | number;
        const y = (b as Record<string, unknown>)[column] as string | number;
        if (x === y) return 0;
        return (x > y ? 1 : -1) * (ascending ? 1 : -1);
      });
    };

    // keepAll: everything seen for this subscription, by primary key (from what this query had last time, if
    // anything: rows loaded again replace theirs).
    const kept = new Map<unknown, T>();
    // keepAll: how far (by the order column) fetched pages reach without a hole. Seeded from remembered rows
    // so reopening a task after >limit new events still fetches the gap between what was remembered and now.
    let fetchedTop: number | string | undefined;
    if (opts.keepAll) {
      const remembered = (lastRows.get(key) ?? []) as T[];
      for (const r of remembered) {
        kept.set((r as R)[pk], r);
        if (opts.order) {
          const v = (r as R)[opts.order.column] as number | string | undefined;
          if (v !== undefined && (fetchedTop === undefined || v > fetchedTop)) fetchedTop = v;
        }
      }
    }
    const keep = (list: T[], done?: { loading?: boolean; error?: string | null }) => {
      for (const r of list) kept.set((r as R)[pk], r);
      const next = sortRows([...kept.values()]);
      setState((prev) => ({
        key,
        rows: next,
        loading: done?.loading !== undefined ? done.loading : prev.key === key ? prev.loading : false,
        error: done?.error !== undefined ? done.error : prev.key === key ? prev.error : null,
      }));
    };
    const query = () => filtered(sb, opts);

    // One load at a time (initial, after subscribing, after the tab comes back): an older response
    // can't land after a newer one and leave rows in between unfetched.
    const load = coalesce(async () => {
      if (stale()) return;
      const before = new Map(kept) as Map<unknown, R>;
      const { data, error } = await firstPage(sb, opts);
      if (stale()) return;
      if (opts.keepAll && opts.order && !error) {
        const page = (data ?? []) as unknown as R[];
        for (const id of deletedRows(before, page, { pk, column: opts.order.column, full: !!opts.limit && page.length >= opts.limit })) kept.delete(id);
      }
      if (error) {
        setState((prev) => ({
          key,
          rows: prev.key === key ? prev.rows : ((lastRows.get(key) as T[] | undefined) ?? []),
          loading: false,
          error: error.message,
        }));
      } else if (opts.keepAll && opts.order && opts.limit && (data ?? []).length) {
        const col = opts.order.column;
        const val = (r: unknown) => (r as R)[col] as number | string;
        const page = data as unknown as T[];
        const pageNewest = page.reduce((m, r) => (val(r) > m ? val(r) : m), val(page[0]));
        const pageOldest = page.reduce((m, r) => (val(r) < m ? val(r) : m), val(page[0]));
        // A full newest page that starts above what was fetched before leaves rows in between
        // (many arrived while the socket was down): fetch all of them, a page at a time.
        const gap: T[] = [];
        if (fetchedTop !== undefined && page.length >= opts.limit && pageOldest > fetchedTop) {
          let from = fetchedTop;
          for (;;) {
            const r = await query().gt(col, from).lt(col, pageOldest).order(col, { ascending: true }).limit(GAP_PAGE);
            if (stale()) return;
            if (r.error) {
              // Keep what arrived; the hole above `from` is fetched again on the next load.
              keep([...gap, ...page], { loading: false, error: r.error.message });
              fetchedTop = from;
              return;
            }
            const gapRows = (r.data ?? []) as unknown as T[];
            gap.push(...gapRows);
            if (gapRows.length < GAP_PAGE) break;
            from = val(gapRows[gapRows.length - 1]);
          }
        }
        keep([...gap, ...page], { loading: false, error: null });
        fetchedTop = fetchedTop === undefined || pageNewest > fetchedTop ? pageNewest : fetchedTop;
      } else {
        if (opts.keepAll) keep((data ?? []) as unknown as T[], { loading: false, error: null });
        else setState({ key, rows: (data ?? []) as unknown as T[], loading: false, error: null });
      }
    });

    let channel: ReturnType<typeof sb.channel> | null = null;
    // Realtime applies RLS with the socket's token, so attach the session first.
    (async () => {
      const { data } = await sb.auth.getSession();
      if (data.session) await sb.realtime.setAuth(data.session.access_token);
      if (stale()) return;
      channel = sb
        .channel(`live:${opts.table}:${Math.random().toString(36).slice(2)}`)
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: opts.table, ...(opts.realtimeFilter ? { filter: `${opts.realtimeFilter.column}=eq.${opts.realtimeFilter.value}` } : {}) },
          (payload) => {
            if (stale()) return;
            if (opts.keepAll) {
              if (payload.eventType === 'DELETE') {
                kept.delete((payload.old as Row)[pk]);
                const next = sortRows([...kept.values()]);
                setState((prev) => ({
                  key,
                  rows: next,
                  loading: prev.key === key ? prev.loading : false,
                  error: prev.key === key ? prev.error : null,
                }));
              } else if (matches(payload.new as R)) {
                const row = payload.new as T;
                const old = kept.get((row as R)[pk]);
                keep([old ? ({ ...old, ...row } as T) : row]);
              }
              return;
            }
            setState((prev) => {
              const cur = prev.key === key ? prev.rows : ((lastRows.get(key) as T[] | undefined) ?? []);
              let next: T[];
              if (payload.eventType === 'DELETE') {
                next = cur.filter((r) => (r as R)[pk] !== (payload.old as Row)[pk]);
              } else {
                const row = payload.new as T;
                const exists = cur.some((r) => (r as R)[pk] === (row as R)[pk]);
                if (!matches(row as R)) next = exists ? cur.filter((r) => (r as R)[pk] !== (row as R)[pk]) : cur;
                else {
                  const merged = exists ? cur.map((r) => ((r as R)[pk] === (row as R)[pk] ? { ...r, ...row } : r)) : [...cur, row];
                  const sorted = sortRows(merged);
                  next = opts.limit && sorted.length > opts.limit && !opts.order?.ascending ? sorted.slice(0, opts.limit) : sorted;
                }
              }
              return { key, rows: next, loading: prev.key === key ? prev.loading : false, error: prev.key === key ? prev.error : null };
            });
          },
        )
        .subscribe((status) => {
          if (status === 'SUBSCRIBED') load();
        });
    })();
    // Catch up after the tab was hidden (mobile browsers drop sockets).
    const onVisible = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', onVisible);
    const ahead = expected.get(key) as Promise<T[] | null> | undefined;
    expected.delete(key);
    if (!ahead) load();
    else
      void ahead
        .catch(() => null)
        .then((rows) => {
          if (stale()) return;
          // Loaded again once subscribed, so what happened on the way isn't missed.
          if (rows) setState((prev) => (prev.key === key && !prev.loading ? prev : { key, rows, loading: false, error: null }));
          else load();
        });
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      if (channel) sb.removeChannel(channel);
    };
  }, [key, nonce]);

  return { rows, loading, error, reload, reset };
}
