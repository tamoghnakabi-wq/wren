'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { SettingsView } from '@/components/app/settings-view';
import { pageUnder } from '@/components/app/settings-window';
import { openSettings } from '@/lib/client/settings-window';
import { useRoomFor, WINDOWS_FROM } from '@/lib/client/windows';

/**
 * Settings as a page: on a phone. Where there's room it's a window over the app (components/app/settings-window.tsx), so
 * an address that leads here opens that over the page there was, or over Home.
 */
export default function SettingsPage() {
  const router = useRouter();
  const windows = useRoomFor(WINDOWS_FROM);
  useEffect(() => {
    if (windows && openSettings(window.location.href)) router.replace(pageUnder());
  }, [windows, router]);
  if (windows) return null;
  // Hidden rather than left out: the server doesn't know how wide the browser is.
  return (
    <div className="lg:hidden">
      <SettingsView />
    </div>
  );
}
