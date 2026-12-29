import type { EventRow } from './types';

/** A task's messages as Markdown, for "Copy transcript" and "Download transcript". */
export function transcriptMarkdown(title: string, agentName: string, events: Pick<EventRow, 'type' | 'data'>[]): string {
  const parts: string[] = [`# ${title}`, ''];
  for (const e of events) {
    if (e.type !== 'message') continue;
    const text = String(e.data.text ?? '').trim();
    if (!text) continue;
    const from = e.data.from as { name?: string } | undefined; // another agent's question, not the user's
    parts.push(`## ${e.data.role === 'user' ? (from ? from.name || 'Another agent' : 'You') : agentName}`, '', text, '');
  }
  return parts.join('\n').trim() + '\n';
}

/**
 * Every message of a task before `seq`, oldest first, a page at a time: `page` answers up to `size` rows older
 * than the seq it's given, newest first.
 */
export async function messagesBefore<T extends { seq: number }>(seq: number, page: (below: number) => Promise<T[]>, size: number): Promise<T[]> {
  const out: T[] = [];
  let below = seq;
  for (;;) {
    const rows = await page(below);
    out.push(...rows);
    if (rows.length < size) return out.reverse();
    below = rows[rows.length - 1]!.seq;
  }
}
