import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Email confirmation is on (2026-11-08). A confirmation link opened in another browser (a phone's
// mail app) has confirmed the address, but its code can't be finished there (the verifier is in the
// first browser's cookies): before, the sign-in page showed supabase-js's own message about PKCE.

let exchange: { error: { message: string; code?: string } | null };
let guest = false;
const exchanged = vi.fn();
const supabaseServer = vi.fn(async () => ({
  auth: {
    exchangeCodeForSession: vi.fn(async (code: string) => (exchanged(code), exchange)),
    verifyOtp: vi.fn(async (o: { token_hash: string }) => (exchanged(o.token_hash), { error: null })),
  },
}));
vi.mock('@/lib/auth', () => ({ supabaseServer }));
vi.mock('@/lib/next-path', () => import('../src/lib/next-path'));
vi.mock('@/lib/same-site', () => import('../src/lib/same-site'));
vi.mock('@/lib/guest-here', () => ({ guestHere: async () => guest }));

const { GET, POST } = await import('../src/app/auth/callback/route');

const SITE = 'https://wren-agents.vercel.app';
const MISSING = { message: 'PKCE code verifier not found in storage. This can happen if …', code: 'pkce_code_verifier_not_found' };

async function open(query: string) {
  const res = await GET(new NextRequest(`${SITE}/auth/callback?${query}`));
  const to = new URL(res.headers.get('location')!);
  return { path: to.pathname, params: Object.fromEntries(to.searchParams) };
}

beforeEach(() => {
  exchange = { error: null };
  guest = false;
  exchanged.mockClear();
});

describe('a link opened in another browser', () => {
  it('a sign-up link says the email is confirmed and asks to sign in, keeping where to go next', async () => {
    exchange = { error: MISSING };
    expect(await open('code=abc&signup=1&next=%2Fapp%2Flink%3Fcode%3DXY')).toEqual({ path: '/login', params: { notice: 'confirmed', next: '/app/link?code=XY' } });
  });

  it('an account added to what someone made without one says to go back there', async () => {
    exchange = { error: MISSING };
    expect(await open('code=abc&keep=1&next=%2Fapp%2Fsettings%3Ftab%3Dsecurity')).toEqual({ path: '/login', params: { notice: 'kept', next: '/app/settings?tab=security' } });
  });

  it('any other link says to open it where it was asked for (not the PKCE message)', async () => {
    exchange = { error: MISSING };
    const r = await open('code=abc&next=%2Fauth%2Fupdate-password');
    expect(r.path).toBe('/login');
    expect(r.params.error).toMatch(/different browser/);
    expect(r.params.error).not.toMatch(/PKCE/);
    expect(r.params.notice).toBeUndefined();
  });
});

describe('everything else is as before', () => {
  it('a link finished in its own browser goes on to the app', async () => {
    expect(await open('code=abc&signup=1&next=%2Fapp%2Fagents')).toEqual({ path: '/app/agents', params: {} });
  });

  it('an expired or used link says so', async () => {
    exchange = { error: { message: 'invalid flow state, no valid flow state found', code: 'flow_state_not_found' } };
    expect((await open('code=abc&signup=1')).params).toEqual({ error: 'That link has expired. Sign in, or request a new one.' });
  });

  it('a link Supabase already refused keeps its reason, and the notice only comes from a missing verifier', async () => {
    exchange = { error: MISSING };
    expect((await open('error_description=Email+link+is+invalid+or+has+expired&signup=1')).params).toEqual({ error: 'That link has expired. Sign in, or request a new one.' });
  });
});

// A guest has only this browser's session: a link that replaced it would lose everything they made, and anyone can
// send someone a link.
describe('a link opened where someone uses Wren without an account', () => {
  beforeEach(() => {
    guest = true;
  });

  it('asks first, and changes nothing until they say so', async () => {
    expect(await open('code=abc&next=%2Fauth%2Fupdate-password')).toEqual({ path: '/auth/leave', params: { code: 'abc', next: '/auth/update-password' } });
    expect(await open('token_hash=xyz&type=magiclink')).toEqual({ path: '/auth/leave', params: { token_hash: 'xyz', type: 'magiclink' } });
    // Saying it keeps the session doesn't make it so.
    expect((await open('token_hash=xyz&type=magiclink&keep=1')).path).toBe('/auth/leave');
    expect((await open('code=abc&token_hash=xyz&type=magiclink&keep=1')).path).toBe('/auth/leave');
    // Nor does saying there was an error, or leaving something out.
    for (const q of ['token_hash=xyz&type=signup&error_description=', 'token_hash=xyz&type=signup&error_description=x', 'code=abc&error_description=', 'token_hash=xyz', 'code=&token_hash=xyz&type=magiclink&keep=1']) expect((await open(q)).path).toBe('/auth/leave');
    expect(exchanged).not.toHaveBeenCalled();
  });

  it('a new account’s address is confirmed all the same, and signing in to it can wait', async () => {
    expect(await open('code=abc&signup=1')).toEqual({ path: '/login', params: { notice: 'confirmed' } });
    expect(exchanged).not.toHaveBeenCalled();
  });

  it('the link that adds an account to what they have goes straight through', async () => {
    expect(await open('code=abc&keep=1&next=%2Fapp%2Fsettings%3Ftab%3Dsecurity')).toEqual({ path: '/app/settings', params: { tab: 'security' } });
    expect(exchanged).toHaveBeenCalledWith('abc');
  });

  it('their answer finishes it, from Wren’s own page only', async () => {
    const answer = (headers: Record<string, string>) => POST(new NextRequest(`${SITE}/auth/callback`, { method: 'POST', headers, body: new URLSearchParams({ code: 'abc', next: '/app/agents' }) }));
    for (const h of [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { origin: 'https://evil.example' }, {}] as Record<string, string>[]) expect((await answer(h)).status).toBe(403);
    expect(exchanged).not.toHaveBeenCalled();
    const ok = await answer({ 'sec-fetch-site': 'same-origin' });
    expect([ok.status, new URL(ok.headers.get('location')!).pathname]).toEqual([303, '/app/agents']);
    // Safari before 16.4 says only which site's page sent it.
    expect((await answer({ origin: SITE, host: new URL(SITE).host })).status).toBe(303);
  });
});
