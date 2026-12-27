'use client';

import { supabase } from '@/lib/client/supabase';
import { forgetPushHere } from './push';

/** Signs out here. The page is loaded anew, so nothing of this account's stays in it for whoever is next at this screen. */
export async function signOutHere(to = '/login', opts?: { local?: boolean }): Promise<void> {
  await forgetPushHere(opts);
  await supabase().auth.signOut();
  window.location.replace(to);
}
