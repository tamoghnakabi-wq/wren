import { cookies } from 'next/headers';

// Safari forgets cookies a page's script wrote after seven days without a visit, but keeps the ones a server set. The
// sign-in's are written by script (Supabase renews them in the browser). With an account that costs a sign-in; without
// one it would cost everything made here, so the browser asks for them to be set again (components/app/provider.tsx).
// It only gets back what it sent.
export async function POST(req: Request) {
  if (req.headers.get('sec-fetch-site') !== 'same-origin') return new Response(null, { status: 403 });
  const jar = await cookies();
  for (const c of jar.getAll()) {
    if (/^sb-[\w-]+-auth-token(\.\d+)?$/.test(c.name)) jar.set(c.name, c.value, { path: '/', sameSite: 'lax', maxAge: 400 * 86_400, secure: new URL(req.url).protocol === 'https:' });
  }
  return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
}
