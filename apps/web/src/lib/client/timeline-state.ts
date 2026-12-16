import type { EventRow } from './types';

/**
 * Brief settle window after a completed text-only assistant reply before showing "Thinking…" again.
 * Engines and the cloud loop mark the final message `done` (and append hidden `reasoning` cursors)
 * 150ms–1.5s before `runs.status` switches to `completed`; waiting past that gap eliminates the
 * post-reply "Thinking…" flash while still showing it if a multi-turn engine genuinely keeps working.
 */
export const SETTLE_GRACE_MS = 1800;

export type ThinkingMode = 'hidden' | 'settling' | 'show';

/** Whether an event renders visible chat content in the timeline. */
export function isVisibleTimelineEvent(ev: EventRow): boolean {
  if (ev.type === 'reasoning' || ev.type === 'plan') return false;
  if (ev.type === 'tool' && String(ev.data.name ?? '') === 'task.update_plan') return false;
  return true;
}

/** The newest visible timeline event (ignoring hidden `reasoning`, `plan`, and `task.update_plan` rows). */
export function lastVisibleEvent(events: EventRow[]): EventRow | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    if (isVisibleTimelineEvent(events[i])) return events[i];
  }
  return undefined;
}

/**
 * Decides whether the bottom "Thinking…" / "Working…" footer row should be shown immediately,
 * suppressed, or held back briefly while a completed reply finishes closing its run.
 */
export function thinkingMode(
  events: EventRow[],
  opts: { working: boolean; ended: ReadonlyMap<string, 'ended' | 'stopping'> },
): ThinkingMode {
  if (!opts.working) return 'hidden';
  const hasActiveTool = events.some(
    (e) =>
      e.type === 'tool' &&
      String(e.data.name ?? '') !== 'task.update_plan' &&
      (e.status === 'running' || e.status === 'pending' || e.status === 'awaiting_agent') &&
      !(e.run_id && opts.ended.has(e.run_id)),
  );
  if (hasActiveTool) return 'show';

  const last = lastVisibleEvent(events);
  if (last?.type === 'message' && last.data.role !== 'user') {
    const hasText = String(last.data.text ?? '').trim().length > 0;
    const hasThinking = typeof last.data.thinking === 'string' && last.data.thinking.trim().length > 0;
    if (last.status === 'streaming') {
      // Once text or live reasoning text is visible inside AssistantTurn, don't show a duplicate footer row.
      return hasText || hasThinking ? 'hidden' : 'show';
    }
    if (last.status === 'done' && hasText) {
      const hasCalls = Array.isArray(last.data.calls) && last.data.calls.length > 0;
      if (hasCalls) return 'show';
      return 'settling';
    }
  }
  return 'show';
}

/**
 * Safely appends the streaming caret only when it won't corrupt Markdown syntax (such as an unclosed
 * fenced code block, a closing code fence line, a table row, or a trailing newline).
 */
export function streamingMarkdown(text: string): { content: string; inlineCaret: boolean } {
  if (!text) return { content: '', inlineCaret: false };
  // Trailing newline or blank line: keep the caret outside so it doesn't start a phantom paragraph.
  if (/\n\s*$/.test(text)) return { content: text, inlineCaret: false };
  // Inside an unclosed fenced code block (``` or ~~~) or ending right on a fence delimiter line.
  const fenceMatches = text.match(/^[ \t]{0,3}(`{3,}|~{3,})/gm);
  if (fenceMatches && fenceMatches.length % 2 === 1) return { content: text, inlineCaret: false };
  const lastLine = text.slice(text.lastIndexOf('\n') + 1);
  if (/^[ \t]{0,3}(`{3,}|~{3,})/.test(lastLine)) return { content: text, inlineCaret: false };
  // Markdown table row or horizontal rule.
  if (/^\s*\|/.test(lastLine) || /^\s*([-*_]\s*){3,}$/.test(lastLine)) return { content: text, inlineCaret: false };
  // Incomplete inline link/image destination `[label](url` or dangling backtick.
  if (/\[[^\]]*\]\([^)]*$/.test(lastLine)) return { content: text, inlineCaret: false };
  return { content: `${text} ▍`, inlineCaret: true };
}
