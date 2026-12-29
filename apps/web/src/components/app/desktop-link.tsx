'use client';

import { Laptop } from 'lucide-react';
import { useState } from 'react';
import { accountLabel } from '@/lib/guest-name';
import { desktop, type DesktopStatus } from '@/lib/client/desktop';
import { linkThisComputer } from '@/lib/client/link-computer';
import { Button, useToast } from '../ui';
import { useApp } from './provider';

/** Whether this computer works for somebody else: another account, or a profile without one that was used here before. */
export function linkedElsewhere(status: DesktopStatus, me: { userId: string; email: string; devices: { id: string }[] }): boolean {
  if (!status.linked || !status.account) return false;
  if (status.account.id) return status.account.id !== me.userId;
  // An app that hasn't been told whose it is (0.1.71 and older, until it checks in): by the address, unless it's in the list.
  return !!status.account.email && status.account.email !== accountLabel(me.userId, me.email) && !me.devices.some((d) => d.id === status.deviceId);
}

/** Inside the desktop app: one click lets the agents of whoever is using it work on this computer. */
export function DesktopLinkBanner() {
  const { desktop: status, userId, email, guest, devices } = useApp();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const d = desktop();
  if (!d || !status) return null;
  const elsewhere = linkedElsewhere(status, { userId, email, devices });
  if (status.linked && !elsewhere) return null;
  return (
    <div className="mb-6 flex flex-wrap items-center gap-3 rounded-2xl border border-brand/30 bg-brand-soft/60 p-4">
      <Laptop className="h-6 w-6 text-brand" aria-hidden />
      <div className="min-w-0 flex-1 basis-60">
        <p className="text-sm font-semibold">Let {elsewhere ? 'your' : ''} agents work on this computer</p>
        <p className="text-[13px] text-muted">
          {elsewhere
            ? `${status.deviceName ?? 'This computer'} still works for ${status.account?.email ?? 'someone else'}. Move it here and their tasks stop running on it.`
            : guest
              ? 'Without an account, this is where they do their work. You choose which folders they may use in Settings.'
              : `Link ${status.deviceName ?? 'this computer'} to your account. You choose which folders agents may use in Settings.`}
        </p>
      </div>
      <Button
        size="sm"
        loading={busy}
        onClick={async () => {
          setBusy(true);
          try {
            if (elsewhere) {
              await d.unlink(); // asks first
              if ((await d.status()).linked) return;
            }
            await linkThisComputer();
            toast('Linking…');
          } catch (e) {
            toast((e as Error).message, 'error');
          } finally {
            setBusy(false);
          }
        }}
      >
        {elsewhere ? 'Move it here' : guest ? 'Allow' : 'Link this computer'}
      </Button>
    </div>
  );
}
