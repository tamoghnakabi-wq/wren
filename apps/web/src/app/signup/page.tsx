import { Suspense } from 'react';
import { AuthForm, AuthShell } from '@/components/auth-form';
import { guestsAllowed } from '@/lib/guest';

// Asked per visit: whether Wren can be used without an account is a setting of the sign-in service.
export const dynamic = 'force-dynamic';

export const metadata = { title: 'Create account' };

export default async function SignupPage() {
  const start = await guestsAllowed();
  return (
    <AuthShell>
      <Suspense>
        <AuthForm mode="signup" start={start} />
      </Suspense>
    </AuthShell>
  );
}
