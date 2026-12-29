'use client';

import { useCallback, useEffect, useState } from 'react';
import { filtered, firstPage } from '@/lib/live-query';
import { coalesce } from './coalesce';
import { deletedRows } from './deleted-rows';
import { mergeLiveRows, orderLiveRows } from './live-rows';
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
  /**
   * Realtime filter column (one equality, Supabase limitation); 'mine' is the owner's rows. Deletions come only
   * through a filter on a column of the table's replica identity (migration 0020), never one that can be null.
   */
  realtimeFilter?: { column: string; value: string } | 'mine';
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
  if (preloaded.size > MAX_REMEMBERED) preloaded.delete(preloaded.keys().next().value!);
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
      expected.clear();
      preloaded.clear();
      clearUnsent();
      for (const cb of authResetListeners) cb();
    }
    rememberedFor = user;
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useLive<T extends object = any>(o: LiveOptions, onDelete?: (id: string) => void): { rows: T[]; loading: boolean; error: string | null; reload: () => void; reset: () => void } {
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
    // A server-rendered list and a browser refresh can both be on their way when Realtime
    // delivers a newer version. Replay those changes on each response before showing it.
    const ahead = expected.get(key) as Promise<T[] | null> | undefined;
    expected.delete(key);
    let sinceStart = ahead ? new Map<unknown, T | null>() : null;
    let during: Map<unknown, T | null> | null = null;
    // A limited list needs its next row when a visible one is removed. Keep the
    // current page here so a burst of removals can share one catch-up request.
    let pageRows = (lastRows.get(key) as T[] | undefined) ?? [];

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
      for (const r of list) {
        const id = (r as R)[pk];
        // A live change already updated (or removed) this row in `kept`.
        if (!done || !during?.has(id)) kept.set(id, r);
      }
      const next = orderLiveRows([...kept.values()], opts);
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
    const refresh = async (changes: Map<unknown, T | null>) => {
      const before = new Map(kept) as Map<unknown, R>;
      const { data, error } = await firstPage(sb, opts);
      if (stale()) return;
      if (opts.keepAll && opts.order && !error) {
        const page = (data ?? []) as unknown as R[];
        for (const id of deletedRows(before, page, { pk, column: opts.order.column, full: !!opts.limit && page.length >= opts.limit })) {
          if (!changes.has(id)) kept.delete(id);
        }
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
        else {
          const page = (data ?? []) as unknown as T[];
          pageRows = mergeLiveRows(page, changes, opts);
          sinceStart = null;
          setState({ key, rows: pageRows, loading: false, error: null });
          if (opts.limit && page.length >= opts.limit && pageRows.length < opts.limit) void load();
        }
      }
    };
    const load = coalesce(async () => {
      if (stale()) return;
      during = new Map();
      try {
        await refresh(during);
      } finally {
        during = null;
      }
    });

    let channel: ReturnType<typeof sb.channel> | null = null;
    // Realtime applies RLS with the socket's token, so attach the session first.
    (async () => {
      const { data } = await sb.auth.getSession();
      if (data.session) await sb.realtime.setAuth(data.session.access_token);
      if (stale()) return;
      const only = opts.realtimeFilter === 'mine' ? data.session && { column: 'user_id', value: data.session.user.id } : opts.realtimeFilter;
      channel = sb
        .channel(`live:${opts.table}:${Math.random().toString(36).slice(2)}`)
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: opts.table, ...(only ? { filter: `${only.column}=eq.${only.value}` } : {}) },
          (payload) => {
            if (stale()) return;
            const gone = payload.eventType === 'DELETE';
            const id = ((gone ? payload.old : payload.new) as Row)[pk];
            if (gone && typeof id === 'string') onDelete?.(id);
            const row = !gone && matches(payload.new as Row) ? (payload.new as T) : null;
            during?.set(id, row);
            sinceStart?.set(id, row);
            if (opts.keepAll) {
              if (row) {
                const old = kept.get(id);
                keep([old ? ({ ...old, ...row } as T) : row]);
              } else if (kept.delete(id)) keep([]);
              return;
            }
            if (!row && !pageRows.some((r) => (r as R)[pk] === id)) return;
            const refill = !row && opts.limit && pageRows.length >= opts.limit;
            const next = mergeLiveRows(pageRows, new Map([[id, row]]), opts);
            pageRows = next;
            setState((prev) => ({ key, rows: next, loading: prev.key === key ? prev.loading : false, error: prev.key === key ? prev.error : null }));
            if (refill) void load();
          },
        )
        .subscribe((status) => {
          if (status === 'SUBSCRIBED') load();
        });
    })();
    // Catch up after the tab was hidden (mobile browsers drop sockets).
    const onVisible = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', onVisible);
    if (!ahead) load();
    else
      void ahead
        .catch(() => null)
        .then((rows) => {
          if (stale()) return;
          // Loaded again once subscribed, so what happened on the way isn't missed.
          if (!sinceStart) return;
          if (rows) {
            const next = mergeLiveRows(rows, sinceStart, opts);
            pageRows = next;
            setState((prev) => (prev.key === key && !prev.loading ? prev : { key, rows: next, loading: false, error: null }));
          } else load();
          sinceStart = null;
        });
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      if (channel) sb.removeChannel(channel);
    };
  }, [key, nonce, onDelete]);

  return { rows, loading, error, reload, reset };
}
