import type { LiveOptions } from './live';

type Row = Record<string, unknown>;

/** Apply the changes received while a snapshot was in flight, including removals from the filter.
 * The map holds just the last change per row, even during a long streaming answer. */
export function mergeLiveRows<T extends object>(rows: T[], changes: ReadonlyMap<unknown, T | null>, opts: LiveOptions): T[] {
  if (!changes.size) return rows;
  const pk = opts.pk ?? 'id';
  const byId = new Map(rows.map((r) => [(r as Row)[pk], r]));
  for (const [id, change] of changes) {
    if (!change) byId.delete(id);
    else byId.set(id, { ...byId.get(id), ...change });
  }
  return orderLiveRows([...byId.values()], opts);
}

/** Sort a fresh array the same way as the query. Only a growing timeline may outlive its page limit. */
export function orderLiveRows<T extends object>(rows: T[], opts: LiveOptions): T[] {
  if (opts.order) {
    const { column, ascending } = opts.order;
    rows.sort((a, b) => {
      const x = (a as Row)[column] as string | number;
      const y = (b as Row)[column] as string | number;
      if (x === y) return 0;
      return (x > y ? 1 : -1) * (ascending ? 1 : -1);
    });
  }
  return !opts.keepAll && opts.limit && rows.length > opts.limit ? rows.slice(0, opts.limit) : rows;
}
