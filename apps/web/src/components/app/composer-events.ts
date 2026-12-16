// Events the message box listens for (kept apart from composer.tsx so the timeline can send them without loading it).

/** An answer the user tapped on an agent's question (its options): sent as the user's reply, the draft left alone. */
export const ANSWER_EVENT = 'wren:answer';
export type AnswerDetail = string | { text: string; onDone?: (sent: boolean) => void };
/** A suggested task tapped on Home: it fills the empty box (never sends), to be read and finished first. */
export const FILL_EVENT = 'wren:fill';
/** Files dropped anywhere on a task page, forwarded into the task's composer. */
export const DROP_FILES_EVENT = 'wren:drop-files';
