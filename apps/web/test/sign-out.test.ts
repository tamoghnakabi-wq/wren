import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signOutHere, watchAccount } from '../src/components/app/sign-out';

type AuthChange = (event: string, session: { user: { id: string } } | null) => void;
const { auth, forget, replace, unsubscribe } = vi.hoisted(() => ({
  auth: { onAuthStateChange: vi.fn(), signOut: vi.fn(), getSession: vi.fn() },
  forget: vi.fn(),
  replace: vi.fn(),
  unsubscribe: vi.fn(),
}));

vi.mock('@/lib/client/supabase', () => ({ supabase: () => ({ auth }) }));
vi.mock('../src/components/app/push', () => ({ forgetPushHere: forget }));

describe('sign out of this browser', () => {
  let change: AuthChange;
  beforeEach(() => {
    vi.stubGlobal('window', { location: { replace } });
    auth.onAuthStateChange.mockImplementation((cb: AuthChange) => {
      change = cb;
      return { data: { subscription: { unsubscribe } } };
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('closes other tabs on sign-out or an account switch, leaving token refreshes alone', () => {
    const leave = vi.fn();
    const stop = watchAccount('me', leave);
    change('INITIAL_SESSION', { user: { id: 'me' } });
    change('TOKEN_REFRESHED', { user: { id: 'me' } });
    expect(replace).not.toHaveBeenCalled();
    change('SIGNED_OUT', null);
    expect(replace).toHaveBeenCalledWith('/login');
    change('SIGNED_IN', { user: { id: 'another' } });
    expect(leave).toHaveBeenCalledTimes(2);
    stop();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('stays when the sign-in only couldn’t be renewed just now, and leaves when there is none', async () => {
    const later = () => new Promise((r) => setTimeout(r, 5));
    const leave = vi.fn();
    auth.getSession.mockResolvedValue({ data: { session: null }, error: { name: 'AuthRetryableFetchError' } });
    watchAccount('me', leave);
    change('INITIAL_SESSION', null);
    await later();
    expect(leave).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();

    auth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    const stop = watchAccount('me', leave);
    change('INITIAL_SESSION', null);
    await later();
    expect(replace.mock.calls).toEqual([['/login']]);

    // Nor once the page has gone.
    change('INITIAL_SESSION', null);
    stop();
    await later();
    expect(leave).toHaveBeenCalledOnce();
  });

  it('ends only the current session and honors the initiating tab’s redirect', async () => {
    watchAccount('me', vi.fn());
    auth.signOut.mockImplementation(async () => change('SIGNED_OUT', null));
    await signOutHere('/', { local: true });
    expect(forget).toHaveBeenCalledWith({ local: true });
    expect(auth.signOut).toHaveBeenCalledWith({ scope: 'local' });
    expect(replace.mock.calls).toEqual([['/']]);
  });
});
