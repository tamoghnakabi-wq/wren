import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { preconnect } from 'react-dom';
import { supabaseServer, userFromClaims } from '@/lib/auth';
import { mfaStatusFor } from '@/lib/mfa';
import { safeNext } from '@/lib/next-path';
import { startData } from '@/lib/start-data';
import { AppProvider } from '@/components/app/provider';
import { Shell } from '@/components/app/shell';
import { StepUpProvider } from '@/components/app/step-up';
import { ConfirmProvider, ToastProvider } from '@/components/ui';

export const metadata = { title: 'App' };

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const sb = await supabaseServer();
  const { data } = await sb.auth.getClaims();
  const claims = data?.claims;
  if (!claims?.sub) redirect('/login');
  // Two-step sign-in not finished in this session: finish it first (the API and the database
  // refuse everything until then anyway).
  const status = await mfaStatusFor(userFromClaims(claims as Record<string, unknown>)!);
  if (!status.facts.sessionAlive) redirect('/auth/signout');
  if (!status.satisfied) {
    const path = (await headers()).get('x-wren-path') ?? '/app';
    redirect(`/auth/mfa?next=${encodeURIComponent(safeNext(path))}`);
  }
  // What the browser asks the database itself (lib/client/live.ts) then doesn't wait for a connection first.
  preconnect(process.env.NEXT_PUBLIC_SUPABASE_URL!, { crossOrigin: 'anonymous' });
  // Not awaited: the page goes out now, and the rows follow in the same answer.
  const start = startData(sb, claims.sub);
  return (
    // The app's own colours and glass (globals.css); the site's pages keep theirs.
    <div className="wren-app contents">
      <ToastProvider>
        <ConfirmProvider>
          <StepUpProvider>
            <AppProvider key={claims.sub} userId={claims.sub} email={status.facts.userEmail || String(claims.email ?? '')} guest={status.facts.guest} start={start}>
              <Shell>{children}</Shell>
            </AppProvider>
          </StepUpProvider>
        </ConfirmProvider>
      </ToastProvider>
    </div>
  );
}
