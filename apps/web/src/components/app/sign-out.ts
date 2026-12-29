'use client';

import { supabase } from '@/lib/client/supabase';
import { forgetPushHere } from './push';

let leaving = false;

/** A sign-out or account change in another tab must also close this account's open pages here. */
export function watchAccount(userId: string, onLeave: () => void): () => void {
  let watching = true;
  const leave = () => {
    if (!watching) return;
    onLeave();
    // The tab that requested sign-out owns its redirect (e.g. after deleting the account).
    if (!leaving) window.location.replace('/login');
  };
  const { data } = supabase().auth.onAuthStateChange((event, session) => {
    if (event === 'SIGNED_OUT' || (session && session.user.id !== userId)) leave();
    // No session to begin with is also what a sign-in that couldn't be renewed just now looks like (no network):
    // only one that is really gone counts. Asked once this callback is over, as the client is locked during it.
    else if (event === 'INITIAL_SESSION' && !session)
      setTimeout(async () => {
        const now = await supabase().auth.getSession().catch(() => null);
        if (now && !now.error && !now.data.session) leave();
      });
  });
  return () => {
    watching = false;
    data.subscription.unsubscribe();
  };
}

/** Signs out here. The page is loaded anew, so nothing of this account's stays in it for whoever is next at this screen. */
export async function signOutHere(to = '/login', opts?: { local?: boolean }): Promise<void> {
  if (leaving) return;
  leaving = true;
  try {
    await forgetPushHere(opts);
    await supabase().auth.signOut({ scope: 'local' });
  } finally {
    leaving = false;
    window.location.replace(to);
  }
}
