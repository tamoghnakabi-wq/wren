'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Eye, EyeOff, MailCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { mfaInfo } from '@/lib/client/mfa';
import { safeAuthError, safeNext } from '@/lib/next-path';
import { supabase } from '@/lib/client/supabase';
import { forgetPushHere } from './app/push';
import { Logo } from './brand';
import { AgentCharacter } from './agent-character';
import { Button, Input, Label } from './ui';

export function AuthShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid min-h-dvh lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
      {/* The night side: the crew waiting for their first job. Wide screens only. */}
      <aside className="relative isolate hidden overflow-hidden bg-night p-10 text-night-text lg:flex lg:flex-col">
        <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 -z-10 h-2/3 bg-[radial-gradient(60%_70%_at_50%_100%,rgb(255_255_255/0.08),transparent_72%)]" />
        <Link href="/" aria-label="Wren home" className="w-fit rounded-lg">
          <Logo tone="night" />
        </Link>
        <div className="mt-auto">
          <div className="flex items-end gap-3">
            <AgentCharacter character="kit" color="rose" mood="hello" size={64} seed="auth-kit" />
            <AgentCharacter character="pip" color="orange" mood="idle" size={88} seed="auth-pip" />
            <AgentCharacter character="bolt" color="violet" mood="thinking" size={64} seed="auth-bolt" />
          </div>
          <p className="mt-8 font-display text-[clamp(40px,3.6vw,56px)] leading-[0.95] font-bold">
            <span className="block">It does the work.</span>
            <span className="block">You keep the last word.</span>
          </p>
          <p className="mt-4 max-w-[40ch] text-[15px] leading-relaxed text-night-muted">Agents with their own computers, on the web, on your phone and on your Mac or PC.</p>
        </div>
      </aside>
      <div className="flex flex-col items-center justify-center px-4 py-10">
        <Link href="/" className="mb-8 rounded-lg lg:hidden" aria-label="Wren home">
          <Logo />
        </Link>
        <div className="w-full max-w-[400px] rounded-[20px] border border-border bg-surface p-7 shadow-pop sm:p-8 lg:border-0 lg:bg-transparent lg:p-0 lg:shadow-none">{children}</div>
        <p className="mt-6 max-w-sm text-center text-[12px] text-faint">
          By continuing you agree to the <Link href="/legal" className="underline">terms and privacy notice</Link>.
        </p>
      </div>
    </div>
  );
}

export function AuthForm({ mode }: { mode: 'login' | 'signup' }) {
  const router = useRouter();
  const params = useSearchParams();
  const next = safeNext(params.get('next'));
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(() => safeAuthError(params.get('error')));
  const notice = mode === 'login' && params.get('notice') === 'confirmed' ? 'Your email is confirmed. Sign in to continue.' : null;
  const [sent, setSent] = useState<'confirm' | 'reset' | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const sb = supabase();
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  // Nobody is signed in on this page (the proxy sends a signed-in browser to the app), so any push
  // subscription here is left from a sign-in that ended without signing out here, e.g. one revoked
  // elsewhere (W-199): end it and close what it shows. The app subscribes again after signing in.
  useEffect(() => {
    void forgetPushHere({ local: true });
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === 'signup') {
        const { data, error } = await sb.auth.signUp({
          email,
          password,
          options: { data: { name: name.trim() }, emailRedirectTo: `${origin}/auth/callback?signup=1&next=${encodeURIComponent(next)}` },
        });
        if (error) throw error;
        if (data.session) {
          router.replace(next);
          router.refresh();
        } else setSent('confirm');
      } else {
        const { error } = await sb.auth.signInWithPassword({ email, password });
        if (error) throw error;
        // Accounts with two-step sign-in finish on the next page.
        const mfa = await mfaInfo().catch(() => null);
        router.replace(mfa && !mfa.satisfied ? `/auth/mfa?next=${encodeURIComponent(next)}` : next);
        router.refresh();
      }
    } catch (err) {
      const msg = (err as Error).message;
      setError(/Email not confirmed/i.test(msg) ? 'Please confirm your email first — check your inbox for the link.' : /Invalid login/i.test(msg) ? 'Wrong email or password.' : msg);
    } finally {
      setBusy(false);
    }
  }

  async function reset() {
    if (!email) return setError('Enter your email first.');
    setBusy(true);
    const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: `${origin}/auth/callback?next=/auth/update-password` });
    setBusy(false);
    if (error) setError(error.message);
    else setSent('reset');
  }

  if (sent)
    return (
      <div className="animate-in text-center" role="status">
        <MailCheck className="mx-auto h-10 w-10 text-brand" aria-hidden />
        <h1 className="mt-4 text-xl font-semibold">Check your email</h1>
        <p className="mt-2 text-sm text-muted">
          {sent === 'confirm' ? 'We sent a confirmation link to ' : 'We sent a password reset link to '}
          <b className="text-text">{email}</b>.
        </p>
        <Button variant="ghost" className="mt-4" onClick={() => setSent(null)}>
          Back
        </Button>
      </div>
    );

  return (
    <form onSubmit={submit} className="space-y-4">
      <div>
        <h1 className="font-display text-[32px] leading-none font-bold">{mode === 'signup' ? 'Create your account' : 'Welcome back'}</h1>
        <p className="mt-1 text-sm text-muted">{mode === 'signup' ? 'Your own team of AI agents, everywhere you are.' : 'Sign in to your agents.'}</p>
      </div>
      {mode === 'signup' && (
        <div>
          <Label htmlFor="name">Name</Label>
          <Input id="name" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
        </div>
      )}
      <div>
        <Label htmlFor="email">Email</Label>
        <Input id="email" type="email" inputMode="email" autoComplete="email" autoCapitalize="none" spellCheck={false} required value={email} onChange={(e) => setEmail(e.target.value)} aria-invalid={!!error || undefined} aria-describedby={error ? 'auth-error' : undefined} />
      </div>
      <div>
        <Label htmlFor="password">Password</Label>
        <div className="relative">
          <Input
            id="password"
            type={showPassword ? 'text' : 'password'}
            autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
            required
            minLength={mode === 'signup' ? 8 : 1}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="pr-11"
            aria-invalid={!!error || undefined}
            aria-describedby={[mode === 'signup' ? 'password-hint' : '', error ? 'auth-error' : ''].filter(Boolean).join(' ') || undefined}
          />
          <button
            type="button"
            onClick={() => setShowPassword((v) => !v)}
            className="absolute inset-y-0 right-0 flex w-10 items-center justify-center rounded-r-xl text-faint transition-colors hover:text-text"
            aria-label={showPassword ? 'Hide password' : 'Show password'}
            aria-pressed={showPassword}
          >
            {showPassword ? <EyeOff className="h-4 w-4" aria-hidden /> : <Eye className="h-4 w-4" aria-hidden />}
          </button>
        </div>
        {mode === 'signup' && (
          <p id="password-hint" className="mt-1 text-[12px] text-faint">
            At least 8 characters.
          </p>
        )}
      </div>
      {notice && !error && (
        <p role="status" className="animate-in rounded-xl bg-success-soft px-3 py-2 text-[13px] text-success">
          {notice}
        </p>
      )}
      {error && (
        <p id="auth-error" role="alert" className="animate-in rounded-xl bg-danger-soft px-3 py-2 text-[13px] text-danger">
          {error}
        </p>
      )}
      <Button type="submit" className="w-full" size="lg" loading={busy}>
        {mode === 'signup' ? 'Create account' : 'Sign in'}
      </Button>
      <div className="flex items-center justify-between text-[13px] text-muted">
        {mode === 'login' ? (
          <>
            <button type="button" onClick={reset} disabled={busy} className="transition-colors hover:text-text disabled:opacity-50">
              Forgot password?
            </button>
            <Link href={`/signup${next !== '/app' ? `?next=${encodeURIComponent(next)}` : ''}`} className="font-medium text-text">
              Create account
            </Link>
          </>
        ) : (
          <span>
            Already have an account?{' '}
            <Link href={`/login${next !== '/app' ? `?next=${encodeURIComponent(next)}` : ''}`} className="font-medium text-text">
              Sign in
            </Link>
          </span>
        )}
      </div>
    </form>
  );
}
