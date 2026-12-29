import { ALWAYS_ASK, visible } from './rules';
import type { Risk } from './types';

// An approval as a notification: what it says, and whether "Approve" may be a button on it. Only when the
// notification shows all of what would happen: a notification cuts off long text, and nobody should approve
// a part as the whole. Anything longer, critical, or hard to read is opened in Wren first; Deny is always fine.

export interface ApprovalNotice {
  body: string;
  /** The body is everything there is to know, so it can be approved from here. */
  whole: boolean;
}

/** What an open notification shows without cutting it (macOS shows about four lines of 45 characters). */
const FITS = 140;
/** Line breaks and invisible or direction-changing characters could hide what is really being approved. */
const ODD = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
/** What a title is made of: not said again when the title has it. Anything else is always named (a "true" in a command isn't `background: true`). */
const IN_TITLE = new Set(['command', 'path', 'url', 'target']);

export function approvalNotice(req: { tool: string; title: string; risk: Risk | string; reason?: string | null; args?: Record<string, unknown> }): ApprovalNotice {
  const reason = req.reason ? ` — ${req.reason}` : '';
  const parts = details(req.args);
  const missing = parts?.filter((p) => !(IN_TITLE.has(p.name) && req.title.includes(p.value))).map((p) => (p.label ? `${p.label} ${p.value}` : p.value));
  const all = `${req.title}${missing?.length ? ` · ${missing.join(' · ')}` : ''}${reason}`;
  const whole = !!parts && req.risk !== 'critical' && !ALWAYS_ASK.has(req.tool) && all.length <= FITS && !ODD.test(all) && visible(all) === all && !req.title.includes('…');
  return { body: whole ? all : visible(`${req.title}${reason}`), whole };
}

/** Every argument as short text, or null when one isn't plain enough to read in a line. */
function details(args: Record<string, unknown> | undefined): { name: string; label: string; value: string }[] | null {
  const out: { name: string; label: string; value: string }[] = [];
  for (const [k, v] of Object.entries(args ?? {})) {
    if (v === undefined || v === null || v === '') continue;
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') return null;
    out.push({ name: k, label: k === 'command' || k === 'path' || k === 'url' ? '' : k === 'cwd' ? 'in' : `${k}:`, value: String(v) });
  }
  return out;
}
