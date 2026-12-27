import type { SupabaseClient } from '@supabase/supabase-js';
import type { LiveOptions } from './client/live';

// The queries behind useLive (lib/client/live.ts), apart from it so the server can run the same ones (lib/start-data.ts).

/** A query for these options' rows (filters only; the caller orders and limits). */
export function filtered(sb: SupabaseClient, opts: LiveOptions) {
  let q = sb.from(opts.table).select(opts.select ?? '*');
  for (const [k, v] of Object.entries(opts.eq ?? {})) if (v !== undefined) q = v === null ? q.is(k, null) : q.eq(k, v);
  for (const k of Object.keys(opts.is ?? {})) q = q.is(k, null);
  for (const k of opts.notNull ?? []) q = q.not(k, 'is', null);
  if (opts.inList) q = q.in(opts.inList.column, opts.inList.values);
  return q;
}

/** The same with its order and limit: what a query starts with. */
export function firstPage(sb: SupabaseClient, opts: LiveOptions) {
  let q = filtered(sb, opts);
  if (opts.order) q = q.order(opts.order.column, { ascending: !!opts.order.ascending });
  if (opts.limit) q = q.limit(opts.limit);
  return q;
}
