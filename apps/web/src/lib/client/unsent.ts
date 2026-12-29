import type { Attachment } from './upload';

// What is typed or attached in a composer and not sent yet, kept while the user looks at another page and comes
// back. Only in this window's memory (⌘S puts a draft aside for good, lib/client/stash.ts).

export interface Unsent {
  text: string;
  files: Attachment[];
  fromLink?: boolean;
  /** The intended recipient of a new task, independent of which agent was active most recently. */
  agentId?: string;
  /** A second agent asked too. */
  also?: string;
  /** Where the task runs, chosen for this agent. */
  runs?: { agent: string; on: 'cloud' | 'desktop' };
}

const MAX_KEPT = 50;
/** Files one message can have. */
export const MAX_FILES = 10;
const kept = new Map<string, Unsent>();

export const unsentFor = (key: string | undefined): Unsent | undefined => (key ? kept.get(key) : undefined);

export function keepUnsent(key: string | undefined, d: Unsent): void {
  if (!key) return;
  kept.delete(key);
  if (!d.text.trim() && !d.files.length && !d.agentId && !d.also && !d.runs) return;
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
  const files = [...first, ...then.filter((f) => !first.some((x) => x.artifactId === f.artifactId))];
  // A message keeps the choices it was written with, also when that's none.
  const agentId = back.agentId ?? cur.agentId;
  const also = message ? back.also : (back.also ?? cur.also);
  const runs = message ? back.runs : (back.runs ?? cur.runs);
  return { text, files, ...(back.fromLink || cur.fromLink ? { fromLink: true } : {}), ...(agentId ? { agentId } : {}), ...(also ? { also } : {}), ...(runs ? { runs } : {}) };
}

const open = new Map<string, (d: Unsent) => void>();
/** Boxes whose draft moved to another: a file still uploading for one of them follows it there. */
const movedTo = new Map<string, string>();
/** The composer on screen for `key` takes what comes back for it; returns the clean-up. */
export function onGiveBack(key: string | undefined, take: (d: Unsent) => void): () => void {
  if (!key) return () => {};
  movedTo.delete(key);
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
  const to = open.has(key) ? key : (movedTo.get(key) ?? key);
  const take = open.get(to);
  if (take) take(d);
  else keepUnsent(to, mergeUnsent(d, kept.get(to)));
}

/** What's written in one box goes to another (the new-task window opened as a page), next to what's there. */
export function moveUnsent(from: string, to: string): void {
  const d = kept.get(from);
  open.delete(from);
  kept.delete(from);
  movedTo.set(from, to);
  if (d) giveBack(to, d, account);
}

/** Another account signed in, or this one signed out. */
export function clearUnsent(): void {
  account++;
  kept.clear();
  open.clear();
  movedTo.clear();
}
