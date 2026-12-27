// What other parts of a page send to a message box (kept apart from composer.tsx so the timeline can send them
// without loading it). Several chats can be open at once (floating windows), each with its own box, so every one
// of these names the box it's for and the others leave it alone.

/** An answer the user tapped on an agent's question (its options): sent as the user's reply, the draft left alone. */
export const ANSWER_EVENT = 'wren:answer';
export interface AnswerDetail {
  text: string;
  onDone?: (sent: boolean) => void;
}
/** A suggested task tapped on Home: it fills the empty box (never sends), to be read and finished first. */
export const FILL_EVENT = 'wren:fill';
/** Files dropped anywhere on a chat, forwarded into its box. */
export const DROP_FILES_EVENT = 'wren:drop-files';
/** The text the user chose to quote from an agent's answer. */
export const QUOTE_EVENT = 'wren:quote';

interface Payloads {
  [ANSWER_EVENT]: AnswerDetail;
  [FILL_EVENT]: string;
  [DROP_FILES_EVENT]: File[];
  [QUOTE_EVENT]: string;
}

/** The box on Home (a chat's box goes by its session's id). */
export const HOME_BOX = 'home';

export function toBox<K extends keyof Payloads>(event: K, box: string, value: Payloads[K]) {
  window.dispatchEvent(new CustomEvent(event, { detail: { box, value } }));
}

/** Listens for `event` meant for `box`; returns what stops it. */
export function onBox<K extends keyof Payloads>(event: K, box: string, cb: (value: Payloads[K]) => void): () => void {
  const on = (e: Event) => {
    const d = (e as CustomEvent<{ box: string; value: Payloads[K] } | null>).detail;
    if (d?.box === box) cb(d.value);
  };
  window.addEventListener(event, on);
  return () => window.removeEventListener(event, on);
}
