'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { StepUpProvider } from '@/components/app/step-up';
import { AuthShell } from '@/components/auth-form';
import { Button, Input, Label, Spinner } from '@/components/ui';
import { api, ApiError } from '@/lib/client/api';
import { mfaInfo } from '@/lib/client/mfa';

export default function UpdatePasswordPage() {
  return (
    <AuthShell>
      <StepUpProvider>
        <UpdatePassword />
      </StepUpProvider>
    </AuthShell>
  );
}

/** "2 computers were unlinked and a start link was paused. Link yours again from the Wren app." */
function endedText({ unlinked, paused }: { unlinked: number; paused: number }): string {
  const done = [
    unlinked && (unlinked === 1 ? 'the linked computer was unlinked' : `${unlinked} linked computers were unlinked`),
    paused && (paused === 1 ? 'its start link was paused' : `${paused} start links were paused`),
  ].filter(Boolean);
  return `${done.join(' and ')}.${unlinked ? ' Link yours again from the Wren app.' : ''}`;
}

function UpdatePassword() {
  const router = useRouter();
  const [ready, setReady] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ended, setEnded] = useState<{ unlinked: number; paused: number } | null>(null);
  // The reset link alone isn't enough with two-step sign-in on: finish the second step first. The
  // server enforces this (POST /api/account/password, and for email codes Supabase's endpoint is
  // closed to anything else); the form just doesn't show until it's done.
  useEffect(() => {
    mfaInfo().then((m) => {
      if (!m) router.replace('/login');
      else if (!m.satisfied) router.replace('/auth/mfa?next=/auth/update-password');
      else setReady(true);
    });
  }, [router]);
  if (!ready)
    return (
      <div className="flex justify-center py-10">
        <Spinner />
      </div>
    );
  if (ended)
    return (
      <div className="animate-in space-y-4" role="status">
        <h1 className="text-xl font-semibold">Your password is changed</h1>
        <p className="text-sm leading-relaxed text-muted">
          This account was first used without an email address, so nobody had shown it was yours. To be safe, {endedText(ended)} Agents and tasks are still there: if some aren’t yours, delete them.
        </p>
        <Button className="w-full" onClick={() => router.replace('/app')}>
          Open Wren
        </Button>
      </div>
    );
  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          // Asks to confirm with the second step first if it wasn't just done.
          const r = await api<{ unlinked: number; paused: number }>('/api/account/password', { body: { password } });
          if (r.unlinked || r.paused) setEnded(r);
          else router.replace('/app');
        } catch (err) {
          setError((err as ApiError).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <h1 className="text-xl font-semibold">Choose a new password</h1>
      <div>
        <Label htmlFor="pw">New password</Label>
        <Input id="pw" type="password" autoComplete="new-password" minLength={8} required value={password} onChange={(e) => setPassword(e.target.value)} />
      </div>
      {error && <p role="alert" className="rounded-xl bg-danger-soft px-3 py-2 text-[13px] text-danger">{error}</p>}
      <Button type="submit" className="w-full" loading={busy}>
        Save password
      </Button>
    </form>
  );
}
