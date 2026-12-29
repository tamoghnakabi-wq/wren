'use client';

import Link from 'next/link';
import { Mail } from 'lucide-react';
import { useEffect, useState } from 'react';
import { supabase } from '@/lib/client/supabase';
import { Button, buttonClass, Input, Label } from '../ui';

type SectionProps = { id?: string; title: string; subtitle?: string; children: React.ReactNode };

const problem = (e: { code?: string; status?: number; message?: string }) =>
  e.code === 'email_exists'
    ? 'That email already has a Wren account. Sign in to it instead, or use another address.'
    : e.code === 'weak_password'
      ? (e.message ?? 'Choose a stronger password.')
      : e.code === 'email_address_invalid' || e.code === 'validation_failed'
        ? 'That doesn’t look like an email address Wren can write to.'
        : e.status === 429
          ? 'Too many emails were sent just now. Wait a minute and try again.'
          : 'The account couldn’t be created. Try again.';

/**
 * Settings → Security & account for someone without an account: adds one to the profile they have, so everything stays
 * where it is. The email counts once its link has been opened, on any device; until then nothing changes here. When it
 * does, the profile's row says so and Settings shows the account's own parts.
 */
export function GuestAccount({ section: Section }: { section: React.ComponentType<SectionProps> }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);

  // Asked for earlier (and the page loaded again since): still waiting for that email's link.
  useEffect(() => {
    let gone = false;
    supabase()
      .auth.getUser()
      .then(({ data }) => !gone && data.user?.new_email && setSentTo(data.user.new_email))
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, []);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const sb = supabase();
      const back = { emailRedirectTo: `${window.location.origin}/auth/callback?keep=1&next=${encodeURIComponent('/app/settings?tab=security')}` };
      let { data, error } = await sb.auth.updateUser({ email: email.trim(), password }, back);
      // Asked for before with the same password (the address had a typo, say): that one is kept, so only the address
      // changes. The link sent to the earlier address stops working with it.
      if (error?.code === 'same_password') ({ data, error } = await sb.auth.updateUser({ email: email.trim() }, back));
      if (error) return setError(problem(error));
      setPassword('');
      // Where addresses count without being confirmed, it is an account already: the profile's row says so in a moment.
      if (!data.user?.email) setSentTo(email.trim());
    } catch {
      setError('Wren couldn’t reach its server. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section id="create-account" title="Create an account" subtitle="You’re using Wren without one. Everything you’ve made here stays, and an account adds cloud computers, your phone and your other computers.">
      {sentTo ? (
        <div className="animate-in flex gap-3.5 px-4 py-4" role="status">
          <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-bg-subtle">
            <Mail className="h-4.5 w-4.5" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">Check your email</p>
            <p className="mt-0.5 text-[13px] leading-relaxed text-muted">
              Open the link we sent to <b className="font-medium break-words text-text">{sentTo}</b>. This page carries on by itself.
            </p>
            <Button size="sm" variant="ghost" className="mt-2 -ml-2.5" onClick={() => setSentTo(null)}>
              Use a different email
            </Button>
          </div>
        </div>
      ) : (
        <form onSubmit={create} className="space-y-4 px-4 py-4">
          <div>
            <Label htmlFor="g-email">Email</Label>
            <Input id="g-email" type="email" inputMode="email" autoComplete="email" autoCapitalize="none" spellCheck={false} required value={email} onChange={(e) => setEmail(e.target.value)} aria-invalid={!!error || undefined} aria-describedby={error ? 'g-error' : undefined} />
          </div>
          <div>
            <Label htmlFor="g-password" hint="At least 8 characters.">
              Password
            </Label>
            <Input id="g-password" type="password" autoComplete="new-password" required minLength={8} maxLength={200} value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
          {error && (
            <p id="g-error" role="alert" className="animate-in rounded-xl bg-danger-soft px-3 py-2 text-[13px] text-danger">
              {error}
            </p>
          )}
          <Button type="submit" loading={busy}>
            Create account
          </Button>
        </form>
      )}
      <div className="flex flex-wrap items-center gap-3 px-4 py-3.5">
        <div className="min-w-0 flex-1 basis-60">
          <p className="text-sm font-medium">Already have an account?</p>
          <p className="mt-0.5 text-[13px] text-muted">Signing in opens that account’s agents and tasks. The ones you made here stay behind.</p>
        </div>
        <Link href="/login" className={buttonClass('secondary', 'sm')}>
          Sign in
        </Link>
      </div>
    </Section>
  );
}
