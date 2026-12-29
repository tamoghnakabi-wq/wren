'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useDesktop } from '@/lib/client/desktop';
import { linkThisComputer } from '@/lib/client/link-computer';
import { supabase } from '@/lib/client/supabase';
import { Button, buttonClass } from './ui';

const withNext = (path: string, next: string) => `${path}${next !== '/app' ? `?next=${encodeURIComponent(next)}` : ''}`;

/** Starts a profile without an account in this browser or app, and goes in. */
export function StartWithout({ next, variant = 'primary', children }: { next: string; variant?: 'primary' | 'secondary'; children: React.ReactNode }) {
  const d = useDesktop();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const { error } = await supabase().auth.signInAnonymously();
      if (error) {
        setError(error.status === 429 ? 'Too many people have started from this network in the last hour. Try again later, or create an account.' : 'Wren couldn’t start just now. Try again.');
        return setBusy(false);
      }
      // In the desktop app the agents' computer is this one: the app asks for that right away. Not linked is fine too
      // (it is somebody else's, or the answer was no): Home offers it.
      const linked = d ? await d.status().then((s) => s.linked, () => true) : true;
      if (!linked) await linkThisComputer().catch(() => {});
      // A whole load: nothing of whoever was here before stays in the page.
      window.location.replace(next);
    } catch {
      setError('Wren couldn’t reach its server. Check your connection and try again.');
      setBusy(false);
    }
  };
  return (
    <div>
      <Button size="lg" variant={variant} className="w-full" loading={busy} onClick={() => void start()} aria-describedby={error ? 'start-error' : undefined}>
        {children}
      </Button>
      {error && (
        <p id="start-error" role="alert" className="animate-in mt-3 rounded-xl bg-danger-soft px-3 py-2 text-[13px] text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

export function StartForm({ next }: { next: string }) {
  const d = useDesktop();
  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-[32px] leading-none font-bold">Start using Wren</h1>
        <p className="mt-2 text-[15px] leading-relaxed text-muted">
          {d ? 'No account needed. Your agents work on this computer, with the AI plans you already have.' : 'No account needed. Without one, your agents work on your Mac or PC through the Wren app.'}
        </p>
      </div>
      <div className="space-y-3">
        <StartWithout next={next}>Start without an account</StartWithout>
        <Link href={withNext('/signup', next)} className={buttonClass('secondary', 'lg', 'w-full')}>
          Create an account
        </Link>
      </div>
      <p className="text-[13px] leading-relaxed text-muted">
        An account adds cloud computers, your phone and your other computers. You can add one later and keep everything. Until then, only {d ? 'this app' : 'this browser'} can open what you make.
      </p>
      <p className="text-[13px] text-muted">
        Already have an account?{' '}
        <Link href={withNext('/login', next)} className="font-medium text-text">
          Sign in
        </Link>
      </p>
    </div>
  );
}
