import { approvalText } from '@wren/core/rules';

// What an action was given, the way people read it: a label and a value for each thing, instead of the JSON it was
// sent as. Nothing is left out: what can't be shown that way is shown as it was sent (approvalText).

export interface ArgRow {
  key: string;
  label: string;
  value: string;
  /** A path, an address or code, which reads better in the fixed-width font. */
  code?: boolean;
}

const FIRST = ['to', 'cc', 'bcc', 'subject', 'title', 'body', 'message', 'text'];
const CODE = /^(path|file|folder|cwd|url|uri|code|sql|script|html|pattern|selector|regex|old_text|new_text)$/i;

/** `thread_id`, `calendarId` → "Thread id", "Calendar id". */
function label(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : key;
}

const plain = (v: unknown): string | null => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : v === null ? 'None' : null);

/** One row for each argument, or null when they aren't all plain (a command, a file's content, nested data). */
export function argRows(args: Record<string, unknown> | undefined): ArgRow[] | null {
  if (!args || typeof args.command === 'string' || (typeof args.path === 'string' && typeof args.content === 'string')) return null;
  const rows: ArgRow[] = [];
  for (const [key, v] of Object.entries(args)) {
    if (v === undefined) continue;
    const parts = Array.isArray(v) ? v.map(plain) : [plain(v)];
    if (parts.includes(null)) return null;
    const value = parts.join('\n');
    rows.push({ key, label: key === 'body' && !('message' in args) ? 'Message' : label(key), value: value === '' ? (Array.isArray(v) && !v.length ? 'None' : 'Empty') : value, ...(CODE.test(key) && { code: true }) });
  }
  if (!rows.length) return null;
  const rank = (r: ArgRow) => {
    const i = FIRST.indexOf(r.key.toLowerCase());
    return i < 0 ? FIRST.length : i;
  };
  return rows.map((r, i) => ({ r, i })).sort((a, b) => rank(a.r) - rank(b.r) || a.i - b.i).map((x) => x.r);
}

/** Past this much, an approval says how much more there is instead of drawing it all. */
const MOST = 20_000;

/** What an approval or a step shows of its arguments: rows, or text in one block. */
export function argsShown(args: Record<string, unknown> | undefined, max = MOST): { rows: ArgRow[] } | { text: string } | null {
  const rows = argRows(args);
  if (rows && rows.reduce((n, r) => n + r.value.length, 0) <= max) return { rows };
  const text = args && Object.keys(args).length ? approvalText(args, max) : '';
  return text ? { text } : null;
}
