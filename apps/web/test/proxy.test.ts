import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Where the proxy sends people: signed out, with an account, and without one.
let claims: { sub: string; is_anonymous?: boolean } | null = null;
vi.mock('@supabase/ssr', () => ({ createServerClient: () => ({ auth: { getClaims: async () => ({ data: claims ? { claims } : null }) } }) }));
const { proxy } = await import('../src/proxy');

const SITE = 'https://wren.test';
async function go(path: string, cookie = '') {
  const res = await proxy(new NextRequest(SITE + path, { headers: cookie ? { cookie } : {} }));
  const to = res.headers.get('location');
  return { to: to && to.replace(SITE, ''), known: res.cookies.get('wren-known') };
}
beforeEach(() => {
  claims = null;
});

describe('nobody signed in', () => {
  it('someone new is asked how to start; someone who has used Wren here signs in again', async () => {
    expect((await go('/app/agents?x=1')).to).toBe('/start?next=%2Fapp%2Fagents%3Fx%3D1');
    expect((await go('/app', 'wren-known=1')).to).toBe('/login?next=%2Fapp');
  });
  it('the sign-in pages open', async () => {
    for (const p of ['/start', '/login', '/signup']) expect((await go(p)).to).toBeNull();
  });
});

describe('with an account', () => {
  beforeEach(() => {
    claims = { sub: 'a', is_anonymous: false };
  });
  it('goes to the app from every sign-in page', async () => {
    for (const p of ['/start', '/login', '/signup']) expect((await go(`${p}?next=/app/inbox`)).to).toBe('/app/inbox');
  });
  it('marks the browser once, saying nothing about who', async () => {
    expect((await go('/app')).known).toMatchObject({ value: '1', httpOnly: true, secure: true });
    expect((await go('/app', 'wren-known=1')).known).toBeUndefined();
  });
});

describe('without an account', () => {
  beforeEach(() => {
    claims = { sub: 'g', is_anonymous: true };
  });
  it('is in the app, may sign in to an account, and creates one from the profile there is', async () => {
    expect((await go('/app')).to).toBeNull();
    expect((await go('/login')).to).toBeNull();
    expect((await go('/start')).to).toBe('/app');
    expect((await go('/signup')).to).toBe('/app/settings?tab=security');
  });
});
