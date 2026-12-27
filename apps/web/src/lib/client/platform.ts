'use client';

import { useSyncExternalStore } from 'react';
import { desktop } from './desktop';

const never = () => () => {};

/** For shortcut hints: ⌘ on a Mac, Ctrl elsewhere (decided after hydration). */
export const useIsMac = () => useSyncExternalStore(never, () => /Mac|iPhone|iPad/.test(navigator.platform), () => true);

/** Whether this is the desktop app's window (decided after hydration). */
export const useInApp = () => useSyncExternalStore(never, () => !!desktop(), () => false);
