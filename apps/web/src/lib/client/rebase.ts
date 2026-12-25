/**
 * A form after what it edits was saved elsewhere (an agent's model switched in the page's header, another tab):
 * the fields the user has changed here stay as they have them, and the rest follow what's saved now, so saving the
 * form doesn't put old values back. `base` is what the form was filled in from, `next` what is saved now.
 */
export function rebaseDraft<T extends object>(draft: T, base: T, next: T): T {
  const out = { ...next };
  for (const k of Object.keys(next) as (keyof T)[]) if (JSON.stringify(draft[k]) !== JSON.stringify(base[k])) out[k] = draft[k];
  return out;
}
