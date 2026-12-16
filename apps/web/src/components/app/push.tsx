'use client';

import { BellRing, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '@/lib/client/api';
import { desktop } from '@/lib/client/desktop';
import { Button } from '../ui';

const KEY = 'wren-push-dismissed';
const OPTOUT_KEY = 'wren-push-optout';

function urlBase64ToUint8Array(base64: string) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

export type PushState = 'unsupported' | 'needs-install' | 'default' | 'granted' | 'denied';

export function pushState(): PushState {
  if (typeof window === 'undefined') return 'unsupported';
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const standalone = window.matchMedia('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone;
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || typeof Notification === 'undefined') return ios && !standalone ? 'needs-install' : 'unsupported';
  return Notification.permission as PushState;
}

/** The active Web Push endpoint for this browser, or null when unsubscribed. */
export async function currentPushEndpoint(): Promise<string | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  try {
    const reg = await navigator.serviceWorker.getRegistration('/');
    const sub = await reg?.pushManager?.getSubscription().catch(() => null);
    return sub?.endpoint ?? null;
  } catch {
    return null;
  }
}

/** A registration still on its way, which signing out waits for (it would add the subscription back). */
let registering: Promise<unknown> | null = null;

export function enablePush(): Promise<PushState> {
  try {
    localStorage.removeItem(OPTOUT_KEY);
  } catch {}
  const run = (async (): Promise<PushState> => {
    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') return perm as PushState;
    const key = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
    if (!key) return 'unsupported';
    await navigator.serviceWorker.ready;
    const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(key) }));
    await api('/api/push/subscribe', { body: sub.toJSON() });
    return 'granted';
  })();
  registering = run.catch(() => {});
  return run;
}

const within = (p: Promise<unknown> | null, ms: number) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]);

/**
 * Before this browser signs out (W-199): remove its subscription from the account, end it here (the
 * push service then drops anything still on its way to it) and close the notifications it already
 * shows, which may hold the account's task details. `local` skips the server, for pages with no
 * sign-in to ask with. Never throws, and waits for the server at most a few seconds, so signing out
 * isn't held up: the server pushes only to sign-ins that are still live anyway.
 */
export async function forgetPushHere(opts: { local?: boolean; optOut?: boolean } = {}): Promise<void> {
  if (opts.optOut) {
    try {
      localStorage.setItem(OPTOUT_KEY, '1');
      localStorage.setItem(KEY, '1');
    } catch {}
  }
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  try {
    await within(registering, 5000);
    const reg = await navigator.serviceWorker.getRegistration('/');
    if (!reg) return;
    const sub = await reg.pushManager?.getSubscription().catch(() => null);
    if (sub) {
      if (!opts.local) {
        const removed = fetch('/api/push/subscribe', {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ endpoint: sub.endpoint }),
          credentials: 'same-origin',
        }).catch(() => {});
        await within(removed, 5000);
      }
      await sub.unsubscribe().catch(() => {});
    }
    for (const n of await reg.getNotifications().catch(() => [] as Notification[])) n.close();
  } catch {}
}

/** Gentle one-time banner offering notifications (not shown inside the desktop app). */
export function PushPrompt() {
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (desktop()) {
      if (typeof Notification !== 'undefined' && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
      return;
    }
    let dismissed = false;
    let optedOut = false;
    try {
      dismissed = localStorage.getItem(KEY) === '1';
      optedOut = localStorage.getItem(OPTOUT_KEY) === '1';
    } catch {}
    const s = pushState();
    if (s === 'granted') {
      // Keep the subscription fresh on this device unless the user explicitly turned push off here.
      if (!optedOut) enablePush().catch(() => {});
      return;
    }
    const t = setTimeout(() => setShow(!dismissed && !optedOut && s === 'default'), 4000);
    return () => clearTimeout(t);
  }, []);
  if (!show) return null;
  const dismiss = () => {
    setShow(false);
    try {
      localStorage.setItem(KEY, '1');
    } catch {}
  };
  return (
    <div className="animate-in fixed inset-x-3 bottom-20 z-40 mx-auto max-w-md rounded-2xl border border-border bg-surface p-4 shadow-pop lg:right-6 lg:bottom-6 lg:left-auto">
      <div className="flex gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-brand">
          <BellRing className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold">Get notified on this device</p>
          <p className="mt-0.5 text-[13px] text-muted">Know when an agent finishes, has a question, or needs your approval — even when Wren is closed.</p>
          <div className="mt-3 flex gap-2">
            <Button
              size="sm"
              loading={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await enablePush();
                } finally {
                  setBusy(false);
                  dismiss();
                }
              }}
            >
              Turn on
            </Button>
            <Button size="sm" variant="ghost" onClick={dismiss}>
              Not now
            </Button>
          </div>
        </div>
        <button onClick={dismiss} className="self-start text-faint" aria-label="Dismiss">
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
