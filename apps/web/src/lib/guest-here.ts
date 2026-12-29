import { supabaseServer } from './auth';
import { isGuest } from './guest';

/**
 * Whether this browser is being used without an account. The sign-in's token can say so for an hour after an account
 * was added, so the profile has the last word.
 */
export async function guestHere(): Promise<boolean> {
  const { data } = await (await supabaseServer()).auth.getClaims();
  const c = data?.claims as { sub?: string; is_anonymous?: boolean } | undefined;
  return !!c?.sub && c.is_anonymous === true && (await isGuest(c.sub));
}
