import type { SupabaseClient } from '@supabase/supabase-js';
import { appQueries, type AppQuery, type StartData } from './app-queries';
import { firstPage } from './live-query';

/**
 * The app's first rows, read as the signed-in user (row security applies) while the page is on its way and sent with it:
 * the browser otherwise starts up first and then asks for each list on its own, two trips each. Never fails.
 */
export async function startData(sb: SupabaseClient, userId: string): Promise<StartData> {
  const read = Object.entries(appQueries(userId)).map(async ([name, opts]) => {
    try {
      const { data, error } = await firstPage(sb, opts).abortSignal(AbortSignal.timeout(4000));
      return [name, error ? null : (data as unknown as object[])] as const;
    } catch {
      return [name, null] as const;
    }
  });
  return Object.fromEntries(await Promise.all(read)) as Record<AppQuery, object[] | null>;
}
