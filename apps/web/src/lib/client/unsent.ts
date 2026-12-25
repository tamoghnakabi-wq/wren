import type { Attachment } from './upload';

// What is typed or attached in a composer and not sent yet, kept while the user looks at another page and comes
// back. Only in this window's memory (⌘S puts a draft aside for good, lib/client/stash.ts).

export interface Unsent {
  text: string;
  files: Attachment[];
  fromLink?: boolean;
}

const MAX_KEPT = 50;
/** Files one message can have. */
export const MAX_FILES = 10;
const kept = new Map<string, Unsent>();

export const unsentFor = (key: string | undefined): Unsent | undefined => (key ? kept.get(key) : undefined);

export function keepUnsent(key: string | undefined, d: Unsent): void {
  if (!key) return;
  kept.delete(key);
  if (!d.text.trim() && !d.files.length) return;
  kept.set(key, d);
  if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
}

/**
 * Something that belongs in a box again (a message that couldn't be sent, a file that finished uploading) next to
 * what's in it now: a message goes before what was written since, files on their own after the ones there.
 */
export function mergeUnsent(back: Unsent, cur: Unsent = { text: '', files: [] }): Unsent {
  const message = !!back.text.trim();
  const text = !message ? cur.text : cur.text.trim() ? `${back.text}\n\n${cur.text}` : back.text;
  const [first, then] = message ? [back.files, cur.files] : [cur.files, back.files];
  const files = [...first, ...then.filter((f) => !first.some((x) => x.artifactId === f.artifactId))].slice(0, MAX_FILES);
  return { text, files, ...(back.fromLink || cur.fromLink ? { fromLink: true } : {}) };
}

const open = new Map<string, (d: Unsent) => void>();
/** The composer on screen for `key` takes what comes back for it; returns the clean-up. */
export function onGiveBack(key: string | undefined, take: (d: Unsent) => void): () => void {
  if (!key) return () => {};
  open.set(key, take);
  return () => {
    if (open.get(key) === take) open.delete(key);
  };
}

let account = 0;
/** Which sign-in this is: what was started under an earlier one isn't given back to the next. */
export const unsentAccount = (): number => account;

/** Gives something back whose composer has gone: to the one there now for the same task, or kept for the next. */
export function giveBack(key: string | undefined, d: Unsent, since: number): void {
  if (!key || since !== account) return;
  const take = open.get(key);
  if (take) take(d);
  else keepUnsent(key, mergeUnsent(d, kept.get(key)));
}

/** Another account signed in, or this one signed out. */
export function clearUnsent(): void {
  account++;
  kept.clear();
}
