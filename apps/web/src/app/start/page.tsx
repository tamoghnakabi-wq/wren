import { redirect } from 'next/navigation';
import { AuthShell } from '@/components/auth-form';
import { StartForm } from '@/components/start-form';
import { guestsAllowed } from '@/lib/guest';
import { safeNext } from '@/lib/next-path';

export const metadata = { title: 'Start' };

/**
 * Where someone new begins: straight in without an account, or with one. While that isn't offered, "Start" means a new
 * account; someone sent here from a page of the app (`next`) most likely has one and was signed out.
 */
export default async function StartPage({ searchParams }: { searchParams: Promise<{ next?: string | string[] }> }) {
  const { next: asked } = await searchParams;
  const next = safeNext(typeof asked === 'string' ? asked : null);
  if (!(await guestsAllowed())) redirect(`${asked ? '/login' : '/signup'}${next !== '/app' ? `?next=${encodeURIComponent(next)}` : ''}`);
  return (
    <AuthShell>
      <StartForm next={next} />
    </AuthShell>
  );
}
