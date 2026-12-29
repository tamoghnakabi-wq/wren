'use client';

import Link from 'next/link';
import { useState } from 'react';
import { GUEST_SIGNUP } from '@/lib/next-path';
import { forgetPushHere } from './app/push';
import { Button, buttonClass } from './ui';

export function LeaveForm({ link }: { link: [string, string][] }) {
  const [busy, setBusy] = useState(false);
  return (
    <form
      method="post"
      action="/auth/callback"
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        const form = e.currentTarget;
        setBusy(true);
        // Someone else from here on: this browser's notifications for what was made here end.
        await forgetPushHere({ local: true }).catch(() => {});
        form.submit();
      }}
    >
      <div>
        <h1 className="font-display text-[32px] leading-[1.05] font-bold">Sign in and leave this behind?</h1>
        <p className="mt-2 text-sm leading-relaxed text-muted">
          You’re using Wren here without an account, and this link signs you in to one. What you made here stays behind and can’t be opened again.
        </p>
      </div>
      <p className="rounded-xl bg-bg-subtle px-3 py-2 text-[13px] leading-relaxed text-muted">
        To keep it,{' '}
        <Link href={GUEST_SIGNUP} className="font-medium text-text underline underline-offset-2">
          create an account
        </Link>{' '}
        with an address you haven’t used here. If you didn’t ask for this link, stay where you are.
      </p>
      {link.map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <Link href="/app" className={buttonClass('primary', 'lg', 'w-full')}>
        Stay here
      </Link>
      <Button type="submit" variant="ghost" className="w-full" loading={busy}>
        Sign in and leave it
      </Button>
    </form>
  );
}
