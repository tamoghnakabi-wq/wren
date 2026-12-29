import { redirect } from 'next/navigation';
import { AuthShell } from '@/components/auth-form';
import { LeaveForm } from '@/components/leave-form';
import { guestHere } from '@/lib/guest-here';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Sign in' };

/** A sign-in link opened where someone uses Wren without an account: following it leaves behind what they made (see /auth/callback). */
export default async function LeavePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const link = Object.entries(await searchParams).filter((e): e is [string, string] => typeof e[1] === 'string');
  if (!link.some(([k]) => k === 'code' || k === 'token_hash')) redirect('/login');
  if (!(await guestHere())) redirect(`/auth/callback?${new URLSearchParams(link)}`);
  return (
    <AuthShell>
      <LeaveForm link={link} />
    </AuthShell>
  );
}
