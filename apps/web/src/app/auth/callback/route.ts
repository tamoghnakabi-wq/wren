import { NextResponse, type NextRequest } from 'next/server';
import type { EmailOtpType } from '@supabase/supabase-js';
import { supabaseServer } from '@/lib/auth';
import { guestHere } from '@/lib/guest-here';
import { AUTH_ERROR_DIFFERENT_BROWSER, AUTH_ERROR_EXPIRED, AUTH_ERROR_GENERIC, safeNext, urlFor } from '@/lib/next-path';
import { fromOwnPage } from '@/lib/same-site';

// Finishes email confirmation, magic links and password resets (PKCE code or
// token hash), then sends the user on to the app.
//
// A code link only finishes in the browser that asked for it: the code's verifier is in that
// browser's cookies. Opened anywhere else (a phone's mail app, another browser), the sign-up link has
// still confirmed the address (Supabase confirms before it hands out the code), so the user just signs
// in; any other link has to be opened where it was asked for, or asked for again.
//
// Someone using Wren without an account in this browser has nothing but this browser's session, and a link would
// replace it: everything they made would be gone, by one press on a link anyone could have sent. So a link never does
// that by itself: they are asked first (/auth/leave), and that page's button comes back here with POST.

export async function GET(request: NextRequest) {
  const url = request.nextUrl;
  const q = url.searchParams;
  const link = q.has('code') || (q.has('token_hash') && q.has('type'));
  // The link that adds an account to what they have keeps the session. Only as a code, which this browser asked for itself.
  const keeps = q.get('keep') === '1' && q.has('code') && !q.has('token_hash');
  if (link && !q.has('error_description') && !keeps && (await guestHere())) {
    // A new account's address: it is confirmed by now, so signing in to it can wait until they want to.
    if (q.get('signup') === '1' && q.has('code')) return toLogin(url.origin, q, 'notice', 'confirmed');
    const ask = urlFor(url.origin, '/auth/leave');
    ask.search = url.search;
    return NextResponse.redirect(ask);
  }
  return finish(url.origin, q);
}

/** The button on /auth/leave. */
export async function POST(request: NextRequest) {
  if (!fromOwnPage(request)) return new Response(null, { status: 403 });
  const form = await request.formData();
  return finish(request.nextUrl.origin, new URLSearchParams([...form].filter((f): f is [string, string] => typeof f[1] === 'string')));
}

async function finish(origin: string, q: URLSearchParams) {
  const next = safeNext(q.get('next'));
  const sb = await supabaseServer();
  const code = q.get('code');
  const tokenHash = q.get('token_hash');
  const type = q.get('type') as EmailOtpType | null;
  let error: string | null = q.get('error_description');
  if (!error && code) {
    const failed = (await sb.auth.exchangeCodeForSession(code)).error;
    if (failed?.code === 'pkce_code_verifier_not_found') {
      if (q.get('signup') === '1') return toLogin(origin, q, 'notice', 'confirmed');
      // Someone who added an account to what they had without one: the page they did it on carries on by itself.
      if (q.get('keep') === '1') return toLogin(origin, q, 'notice', 'kept');
      return toLogin(origin, q, 'error', AUTH_ERROR_DIFFERENT_BROWSER);
    }
    error = failed?.message ?? null;
  } else if (!error && tokenHash && type) error = (await sb.auth.verifyOtp({ token_hash: tokenHash, type })).error?.message ?? null;
  // 303: what comes after the button's POST is a page to look at.
  if (!error) return NextResponse.redirect(urlFor(origin, next), 303);
  const target = urlFor(origin, '/login');
  target.searchParams.set('error', /expired|invalid/i.test(error) ? AUTH_ERROR_EXPIRED : AUTH_ERROR_GENERIC);
  return NextResponse.redirect(target, 303);
}

function toLogin(origin: string, q: URLSearchParams, key: 'notice' | 'error', value: string) {
  const target = urlFor(origin, '/login');
  target.searchParams.set(key, value);
  const next = safeNext(q.get('next'));
  if (next !== '/app') target.searchParams.set('next', next);
  return NextResponse.redirect(target, 303);
}
