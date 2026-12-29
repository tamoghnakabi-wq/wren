import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import { GUEST_SIGNUP, safeNext, urlFor } from './lib/next-path';

/** Marks a browser somebody has used the app in. Says nothing about who. */
const KNOWN = 'wren-known';

// Refreshes the Supabase session cookie and keeps signed-out visitors out of
// the app. Authorization itself happens in every API route.
export async function proxy(request: NextRequest) {
  // The app layout sends unfinished two-step sign-ins back here afterwards.
  request.headers.set('x-wren-path', request.nextUrl.pathname + request.nextUrl.search);
  let response = NextResponse.next({ request });
  const supabase = createServerClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (list) => {
        for (const { name, value } of list) request.cookies.set(name, value);
        response = NextResponse.next({ request });
        for (const { name, value, options } of list) response.cookies.set(name, value, options);
      },
    },
  });
  const { data } = await supabase.auth.getClaims();
  const signedIn = !!data?.claims?.sub;
  // Without an account: they may still go and sign in to one.
  const guest = signedIn && data?.claims?.is_anonymous === true;
  const path = request.nextUrl.pathname;

  if (!signedIn && path.startsWith('/app')) {
    const url = request.nextUrl.clone();
    // Someone who has been in the app here before signs in again; anyone new is asked how they want to start.
    url.pathname = request.cookies.has(KNOWN) ? '/login' : '/start';
    url.search = `?next=${encodeURIComponent(path + request.nextUrl.search)}`;
    return NextResponse.redirect(url);
  }
  // A new account for a guest is made from the profile they have (Settings), so what they did comes along.
  if (guest && path === '/signup') return NextResponse.redirect(urlFor(request.nextUrl.origin, GUEST_SIGNUP));
  if (signedIn && (path === '/start' || path === '/signup' || (path === '/login' && !guest))) {
    return NextResponse.redirect(urlFor(request.nextUrl.origin, safeNext(request.nextUrl.searchParams.get('next'))));
  }
  if (signedIn && !request.cookies.has(KNOWN)) {
    response.cookies.set(KNOWN, '1', { path: '/', maxAge: 400 * 86_400, httpOnly: true, sameSite: 'lax', secure: request.nextUrl.protocol === 'https:' });
  }
  return response;
}

export const config = {
  matcher: ['/app/:path*', '/start', '/login', '/signup', '/auth/:path*'],
};
