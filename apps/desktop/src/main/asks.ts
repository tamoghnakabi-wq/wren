import { ENGINE_SOURCES as CORE_ENGINE_SOURCES, type MessageData, type SessionEvent } from '@wren/core';

const ENGINE_SOURCES = new Set<string>(CORE_ENGINE_SOURCES);

/**
 * What the user said that a CLI engine hasn't been given yet: messages after the last turn's
 * cursor (the newest event it had seen), or after an answer from Wren's own agent, which reads
 * the whole conversation. Several can arrive while an engine works; they all go in one prompt.
 */
export function pendingTurn(events: SessionEvent[]) {
  type Cursor = { consumedSeq: number; interrupted?: boolean; stopped?: boolean; turn?: number };
  const msg = (e: SessionEvent) => (e.type === 'message' ? (e.data as MessageData) : null);
  const answered = (e: SessionEvent) => msg(e)?.role === 'assistant' && e.status === 'done';
  const newest = [...events].reverse();
  const cursor = newest.find((e) => e.type === 'reasoning' && typeof (e.data as Cursor).consumedSeq === 'number');
  const own = newest.find((e) => answered(e) && !ENGINE_SOURCES.has(msg(e)?.source ?? ''));
  // Wren may have answered a turn that was interrupted in the CLI. The old
  // interruption no longer applies. Older versions only recorded the answer's seq.
  const cut = cursor && (cursor.seq ?? 0) > (own?.seq ?? -1) ? (cursor.data as Cursor) : undefined;
  const boundary = cursor ? own : newest.find(answered);
  const after = cut?.consumedSeq ?? (boundary && msg(boundary)?.consumedSeq) ?? boundary?.seq ?? -1;
  const asks = events.filter((e) => msg(e)?.role === 'user' && (e.seq ?? 0) > after);
  return { asks, cut };
}
