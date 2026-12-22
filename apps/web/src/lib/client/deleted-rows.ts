type Row = Record<string, unknown>;

/**
 * Of the rows a growing list already had when a load of its newest page began (`before`), the ones that page should
 * have held and didn't: deleted while nobody was listening (messages edited on another device while this one slept).
 * `full`: the page reached its limit, so rows older than it say nothing.
 */
export function deletedRows(before: ReadonlyMap<unknown, Row>, page: readonly Row[], o: { pk: string; column: string; full: boolean }): unknown[] {
  const got = new Set(page.map((r) => r[o.pk]));
  let oldest: string | number | undefined;
  for (const r of page) {
    const v = r[o.column] as string | number;
    if (oldest === undefined || v < oldest) oldest = v;
  }
  return [...before].filter(([id, r]) => !got.has(id) && (!o.full || oldest === undefined || (r[o.column] as string | number) >= oldest)).map(([id]) => id);
}
