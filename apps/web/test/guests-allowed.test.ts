import { beforeEach, describe, expect, it, vi } from 'vitest';

// Wren offers "Start without an account" only while Supabase Auth allows it, so the web can go live before the switch
// in Supabase is turned on, and turning it off again takes the offer away.
vi.mock('../src/lib/env', () => ({ env: { supabaseUrl: 'https://auth.example.test', supabaseKey: 'key' } }));
vi.mock('../src/lib/db', () => ({ db: () => () => Promise.resolve([]) }));
vi.mock('../src/lib/auth', () => ({ HttpError: class extends Error {} }));
vi.mock('@/lib/guest', () => import('../src/lib/guest'));
vi.mock('@/lib/next-path', () => import('../src/lib/next-path'));
vi.mock('@/components/auth-form', () => ({ AuthShell: () => null }));
vi.mock('@/components/start-form', () => ({ StartForm: () => null }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`→ ${to}`);
  },
}));

const { default: StartPage } = await import('../src/app/start/page');

let now = Date.now();
vi.spyOn(Date, 'now').mockImplementation(() => now);
const settings = (s: unknown, ok = true) => vi.stubGlobal('fetch', vi.fn(async () => ({ ok, status: ok ? 200 : 500, json: async () => s })));
const open = async (next?: string) => {
  now += 61_000; // the answer is kept for a minute
  return StartPage({ searchParams: Promise.resolve({ next }) }).then(() => 'start', (e: Error) => e.message);
};
beforeEach(() => vi.unstubAllGlobals());

describe('starting without an account', () => {
  it('is offered while Supabase allows it', async () => {
    settings({ external: { anonymous_users: true }, disable_signup: false });
    expect(await open()).toBe('start');
  });

  it('goes on to creating an account when it doesn’t, can’t say, or sign-ups are closed', async () => {
    settings({ external: { anonymous_users: false } });
    expect(await open()).toBe('→ /signup');
    // Sent here from a page of the app: signed out, and most likely with an account (nobody's browser is marked yet).
    expect(await open('/app/s/1')).toBe('→ /login?next=%2Fapp%2Fs%2F1');
    expect(await open('/app')).toBe('→ /login');
    settings({ external: { anonymous_users: true }, disable_signup: true });
    expect(await open()).toBe('→ /signup');
    settings({}, false);
    expect(await open()).toBe('→ /signup');
  });

  it('stays offered through a moment without an answer', async () => {
    settings({ external: { anonymous_users: true } });
    expect(await open()).toBe('start');
    settings({}, false);
    expect(await open()).toBe('start');
  });
});
