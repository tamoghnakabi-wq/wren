// What changed between two versions of a text file, line by line: for the "Files changed" card's counts and its
// before/after view. Small on purpose: common start and end trimmed, Myers' algorithm on what's left, and past
// a limit the rest is shown as replaced whole instead of working on it for seconds.

export interface DiffLine {
  t: ' ' | '+' | '-';
  s: string;
}
export interface DiffHunk {
  /** First line of the hunk in each version, counted from 1. */
  before: number;
  after: number;
  lines: DiffLine[];
}
export interface TextDiff {
  add: number;
  del: number;
  hunks: DiffHunk[];
  /** Only the first lines are in `hunks`. */
  cut?: boolean;
}

/** How different two texts may be (added plus removed lines) before the middle counts as replaced whole. */
const MAX_EDITS = 1200;
const CONTEXT = 3;

const split = (s: string): string[] => {
  if (!s) return [];
  const lines = s.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
};

/** Every line of both versions in order, marked kept, added or removed. */
function edits(a: string[], b: string[]): DiffLine[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const keep = (s: string): DiffLine => ({ t: ' ', s });
  return [...a.slice(0, start).map(keep), ...middle(a.slice(start, endA), b.slice(start, endB)), ...a.slice(endA).map(keep)];
}

function middle(a: string[], b: string[]): DiffLine[] {
  const whole = (): DiffLine[] => [...a.map((s): DiffLine => ({ t: '-', s })), ...b.map((s): DiffLine => ({ t: '+', s }))];
  if (!a.length || !b.length) return whole();
  const max = Math.min(a.length + b.length, MAX_EDITS);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2)); // only the part this step can read
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < a.length && y < b.length && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= a.length && y >= b.length) return backtrack(a, b, trace, d);
    }
  }
  return whole();
}

function backtrack(a: string[], b: string[], trace: Int32Array[], steps: number): DiffLine[] {
  const out: DiffLine[] = [];
  let x = a.length;
  let y = b.length;
  for (let d = steps; d > 0; d--) {
    const v = trace[d];
    const at = (k: number) => v[k + d + 1];
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY && x > 0 && y > 0 && a[x - 1] === b[y - 1]) {
      out.push({ t: ' ', s: a[--x] });
      y--;
    }
    if (down) out.push({ t: '+', s: b[--y] });
    else out.push({ t: '-', s: a[--x] });
  }
  while (x > 0) {
    out.push({ t: ' ', s: a[--x] });
    y--;
  }
  return out.reverse();
}

/** The changes from `before` to `after` in hunks with a few unchanged lines around them (at most `maxLines` lines). */
export function diffText(before: string, after: string, maxLines = 600): TextDiff {
  const all = edits(split(before), split(after));
  const near = new Uint8Array(all.length);
  let add = 0;
  let del = 0;
  all.forEach((l, i) => {
    if (l.t === ' ') return;
    if (l.t === '+') add++;
    else del++;
    near.fill(1, Math.max(0, i - CONTEXT), Math.min(all.length, i + CONTEXT + 1));
  });
  const hunks: DiffHunk[] = [];
  let a = 1;
  let b = 1;
  let shown = 0;
  let cut = false;
  let open: DiffHunk | null = null;
  for (let i = 0; i < all.length; i++) {
    const l = all[i];
    if (!near[i]) open = null;
    else if (shown >= maxLines) {
      cut = true;
      break;
    } else {
      if (!open) hunks.push((open = { before: a, after: b, lines: [] }));
      open.lines.push(l);
      shown++;
    }
    if (l.t !== '+') a++;
    if (l.t !== '-') b++;
  }
  return { add, del, hunks, ...(cut ? { cut } : {}) };
}
