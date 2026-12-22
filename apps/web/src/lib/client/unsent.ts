import type { Attachment } from './upload';

// What is typed or attached in a composer and not sent yet, kept while the user looks at another page and comes
// back. Only in this window's memory (⌘S puts a draft aside for good, lib/client/stash.ts).

export interface Unsent {
  text: string;
  files: Attachment[];
  fromLink?: boolean;
}

const MAX_KEPT = 50;
const kept = new Map<string, Unsent>();

export const unsentFor = (key: string | undefined): Unsent | undefined => (key ? kept.get(key) : undefined);

export function keepUnsent(key: string | undefined, d: Unsent): void {
  if (!key) return;
  kept.delete(key);
  if (!d.text.trim() && !d.files.length) return;
  kept.set(key, d);
  if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
}

/** Another account signed in, or this one signed out. */
export const clearUnsent = (): void => kept.clear();
