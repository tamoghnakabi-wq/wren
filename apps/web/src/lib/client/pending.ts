import { withoutFilesNote } from '../files-note';
import type { EventRow } from './types';
import type { Attachment } from './upload';

// Messages shown in a task as being sent, until the saved ones arrive with the task's events.

export interface PendingMessage {
  session: string;
  localId: string;
  text: string;
  attachments: Attachment[];
  /** The newest event there was when it was sent: its saved copy comes after it. */
  afterSeq: number;
  sentAt: string;
  /** The saved message it turned out to be. It stays with it: that one can go again (edited, or answered afresh). */
  landedAs?: string;
}

type Row = Pick<EventRow, 'id' | 'seq' | 'type' | 'data'>;

/** Marks the ones whose saved message has arrived, oldest first, each saved message for one only. The same list when none has. */
export function landPending(pending: PendingMessage[], session: string, rows: Row[]): PendingMessage[] {
  if (!pending.some((p) => p.session === session && !p.landedAs)) return pending;
  const taken = new Set(pending.map((p) => p.landedAs));
  const said = rows.filter((e) => e.type === 'message' && e.data.role === 'user');
  let changed = false;
  const next = pending.map((p) => {
    if (p.session !== session || p.landedAs) return p;
    const hit = said.find((e) => e.seq > p.afterSeq && !taken.has(e.id) && withoutFilesNote(String(e.data.text ?? '')).trim() === p.text.trim());
    if (!hit) return p;
    taken.add(hit.id);
    changed = true;
    return { ...p, landedAs: hit.id };
  });
  return changed ? next : pending;
}

/** With one more. Those that have landed are only kept while another waits that could be mistaken for the same message. */
export function addPending(pending: PendingMessage[], p: PendingMessage): PendingMessage[] {
  return [...(pending.some((x) => !x.landedAs) ? pending : []), p];
}
