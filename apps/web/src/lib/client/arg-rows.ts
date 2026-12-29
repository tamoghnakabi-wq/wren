import { argShare, valueText, visible } from '@wren/core/rules';

// What an action was given, the way people read it: a label and a value for each thing, instead of the JSON it was
// sent as. A command, and what goes in a file, is a block of its own beside those rows, so nothing written in it can
// pass for one of them. Every argument has its row: nested data as it was sent, characters that could disguise
// something written out, and a value too long to draw says how much is missing. (Plain text: core's approvalText.)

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

function short(value: string, max: number): string {
  const more = value.length - max;
  return more > 0 ? `${value.slice(0, max)}…\n\n${more.toLocaleString('en-US')} more characters not shown here` : value;
}

/** One row for each argument. */
export function argRows(args: Record<string, unknown>, each = Infinity): ArgRow[] {
  const rows = Object.entries(args)
    .filter(([, v]) => v !== undefined)
    .map(([key, v]): ArgRow => {
      const name = key === 'body' && !('message' in args) ? 'Message' : key === 'cwd' ? 'Folder' : visible(label(key));
      const parts = Array.isArray(v) ? v.map(plain) : [plain(v)];
      // Nested, or a list whose entries have line breaks of their own: only as it was sent is it clear what is what.
      if (parts.includes(null) || (parts.length > 1 && parts.some((x) => x!.includes('\n')))) return { key, label: name, value: valueText(v, each, 2), code: true };
      const value = visible(short(parts.join('\n'), each));
      return { key, label: name, value: value === '' ? (Array.isArray(v) && !v.length ? 'None' : 'Empty') : value, ...(CODE.test(key) && { code: true }) };
    });
  const rank = (r: ArgRow) => {
    const i = FIRST.indexOf(r.key.toLowerCase());
    return i < 0 ? FIRST.length : i;
  };
  return rows.map((r, i) => ({ r, i })).sort((a, b) => rank(a.r) - rank(b.r) || a.i - b.i).map((x) => x.r);
}

/** Past this much, an approval says how much more there is instead of drawing it all. */
const MOST = 20_000;

export interface ArgsShown {
  rows: ArgRow[];
  /** A command (over the rows), or what goes in a file (under them). */
  block?: { text: string; under?: boolean };
}

/** What an approval or a step shows of its arguments. */
export function argsShown(args: Record<string, unknown> | undefined, max = MOST): ArgsShown | null {
  if (!args || !Object.values(args).some((v) => v !== undefined)) return null;
  const { command, content, ...rest } = args;
  if (typeof command === 'string') {
    // Never cut: its end can be what matters.
    const others = content === undefined ? rest : { ...rest, content };
    return { block: { text: visible(command) || 'An empty command' }, rows: argRows(others, argShare(Object.values(others), max)) };
  }
  if (typeof args.path === 'string' && typeof content === 'string') {
    const others = command === undefined ? rest : { ...rest, command };
    const each = argShare([...Object.values(others), content], max);
    // A path is never cut either.
    const rows = argRows(others, each).map((r) => (r.key === 'path' ? { ...r, value: visible(args.path as string) || 'Empty' } : r));
    return { rows: [...rows.filter((r) => r.key === 'path'), ...rows.filter((r) => r.key !== 'path')], block: { text: visible(short(content, each)) || 'Nothing: the file will be empty', under: true } };
  }
  return { rows: argRows(args, argShare(Object.values(args), max)) };
}
