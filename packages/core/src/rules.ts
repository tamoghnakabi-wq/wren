import type { Risk } from './types';

// "Always allow" (an approval card's choice, as Muse and Claude Code have it): what one saved rule covers, so an
// agent isn't asked again for the very same action. Each rule is narrow on purpose: one MCP tool, one exact
// command in one folder, one site, one GitHub endpoint of one repository, one file, one link. Never a critical
// action, and never one Wren asks about every time (task.schedule): those are always asked. The server applies
// rules when an approval is created (web lib/runner/store.ts) and refuses them where approvals are made on the
// computer only (remote approvals off).

/** Asked about every time, whatever the agent's autonomy, and never covered by a rule (core loop, engines). */
export const ALWAYS_ASK = new Set(['task.schedule']);

export interface ApprovalRule {
  /** What the rule matches, exactly (stored as `approval_rules.rule_key`). */
  key: string;
  /** How the user sees it: "Run `npm test`", "Fetch pages from example.com". */
  label: string;
}

const MAX_KEY_BYTES = 2000;
const utf8Len = (s: string) => new TextEncoder().encode(s).length;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** For a rule's name: a disguised part is written out before anything is cut, so the cut can't hide that it is there. */
const shown = (s: string, n: number) => clip(visible(s), n);
const text = (v: unknown) => (typeof v === 'string' ? v : '');

/** A web address's host, if it is plain http(s); else nothing. */
function webHost(url: string): { origin: string; host: string } | null {
  try {
    const u = new URL(url.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    return { origin: u.origin, host: u.host.toLowerCase() };
  } catch {
    return null;
  }
}

/**
 * A GitHub path as one endpoint of one repository: query dropped, lower case, slashes merged, and numeric
 * resource ids (issues, PRs, comments, runs…) as `*`, so "comment on issues in a/b" is one rule without
 * generalizing repo names, workflow ids, contents paths or git refs. Anything with dot segments or encoded
 * characters isn't remembered.
 */
const GITHUB_NUMERIC_COLLECTIONS = /\/(issues|pulls|comments|reviews|milestones|releases|assets|check-runs|check-suites|runs|jobs)\/\d+(?=\/|$)/g;
function githubEndpoint(path: string): string | null {
  const p = path.split(/[?#]/)[0].toLowerCase().replace(/\/{2,}/g, '/');
  if (!p.startsWith('/') || /%|\\|(^|\/)\.\.?(\/|$)/.test(p)) return null;
  // Loop in case two collection/id pairs appear in one path (e.g. /pulls/1/reviews/2).
  let prev = p;
  for (;;) {
    const next = prev.replace(GITHUB_NUMERIC_COLLECTIONS, '/$1/*');
    if (next === prev) break;
    prev = next;
  }
  return prev.replace(/\/$/, '');
}

/** Characters that take no room, or turn round the text after them: with one, `invoice_⟨U+202E⟩fdp.sh` reads as a .pdf. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
const code = (c: string) => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`;

/**
 * Text as an approval shows it: characters that could hide or disguise something are written out, and so is a gap so wide
 * that what comes after it could be missed. Line breaks stay, and what emoji and scripts such as Persian or Hindi need.
 */
export function visible(text: string): string {
  const spaced = text.replace(/\r\n/g, '\n').replace(/(?<=\S)[\p{Zs}\t]{40,}(?=\S)/gu, (gap) => ` ⟨${gap.length} spaces⟩ `);
  return spaced.replace(UNSEEN, (c, at: number, all: string) => {
    if (c === '\n' || c === '\t') return c;
    const before = all[at - 1] ?? '';
    const after = all[at + 1] ?? '';
    if ((c === '\uFE0E' || c === '\uFE0F') && before && !/[\uFE0E\uFE0F]/.test(before)) return c;
    // Joins two letters or emoji. Beside plain Latin text it does nothing but hide.
    if ((c === '\u200C' || c === '\u200D') && before > '\u007F' && after > '\u007F' && !UNSEEN_ONE.test(after)) return c;
    return code(c);
  });
}
const UNSEEN_ONE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
/** The same for what belongs on one line: a line break in a name or a folder could imitate the line below it. */
const inLine = (text: string) => visible(text).replace(/[\n\t]/g, code);

/** What each may take of `max` when they share it: short ones are whole, the long ones get the same. */
function share(sizes: number[], max: number): number {
  let left = max;
  const sorted = [...sizes].sort((a, b) => a - b);
  for (let i = 0; i < sorted.length; i++) {
    const each = Math.floor(left / (sorted.length - i));
    if (sorted[i] > each) return Math.max(each, 60);
    left -= sorted[i];
  }
  return Infinity;
}

function cut(text: string, max: number): string {
  const more = text.length - max;
  return more > 0 ? `${text.slice(0, max)}… [${more.toLocaleString('en-US')} more characters not shown here]` : text;
}

/** A value with its long texts cut, wherever they are in it: every name in it stays. */
const trimmed = (v: unknown, max: number): unknown =>
  typeof v === 'string' ? cut(v, max) : Array.isArray(v) ? v.map((x) => trimmed(x, max)) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trimmed(x, max)])) : v;

/** A value as it was sent, in at most about `max` characters: long texts in it are cut first, each saying by how much. */
export function valueText(v: unknown, max: number, indent?: number): string {
  if (typeof v === 'string') return visible(JSON.stringify(cut(v, max)));
  let text = JSON.stringify(v, null, indent) ?? String(v);
  for (let each = max; text.length > max && each >= 60; each = Math.floor(each / 2)) text = JSON.stringify(trimmed(v, each), null, indent);
  return visible(cut(text, max));
}

/** How long each of an action's arguments may be, so that every one of them is named in `max` characters. */
export const argShare = (values: unknown[], max: number): number =>
  share(
    values.map((v) => (typeof v === 'string' ? v : (JSON.stringify(v) ?? '')).length),
    max,
  );

/** More than one line of a command or a file: marked, so nothing in it can pass for a line that Wren wrote. */
const block = (text: string, empty: string) => (text === '' ? `(${empty})` : visible(text).includes('\n') ? visible(text).replace(/^/gm, '│ ') : visible(text));

/**
 * What an action would do, as plain text (the desktop app's own prompts; the web's card has rows, client/arg-rows.ts): a
 * command in full and where it runs, a file's path and content, else its arguments. Every argument is named, whatever else
 * a connected server's tool takes beside a `command`; a value too long for `max` says how much more there is. So nobody
 * approves a part as the whole.
 */
export function approvalText(args: Record<string, unknown> | undefined, max: number): string {
  if (!args) return '';
  const given = Object.entries(args).filter(([, v]) => v !== undefined);
  const lines = (those: [string, unknown][], each: number) => those.map(([k, v]) => `[${/^[\w.$-]+$/.test(k) ? k : inLine(JSON.stringify(k))}: ${valueText(v, each)}]`);
  const { command, cwd, path, content } = args;
  if (typeof command === 'string') {
    const folder = typeof cwd === 'string' && cwd ? cwd : null;
    const rest = given.filter(([k]) => k !== 'command' && !(folder && k === 'cwd'));
    const added = [...(folder ? [`[in ${/[\]"]/.test(folder) ? inLine(JSON.stringify(folder)) : inLine(folder)}]`] : []), ...lines(rest, argShare(rest.map(([, v]) => v), max))];
    return [block(command, 'an empty command'), added.join('\n')].filter(Boolean).join('\n\n');
  }
  if (typeof path === 'string' && typeof content === 'string') {
    const rest = given.filter(([k]) => k !== 'path' && k !== 'content');
    const each = argShare([...rest.map(([, v]) => v), content], max);
    return `${[inLine(path), ...lines(rest, each)].join('\n')}\n\n${block(cut(content, each), 'empty')}`;
  }
  const whole = JSON.stringify(args, null, 2);
  return whole.length <= max ? visible(whole) : lines(given, argShare(given.map(([, v]) => v), max)).join('\n');
}

/** What a rule goes on to allow, for the question before it's saved: often more than the one action that was asked about. */
export function ruleReach(rule: ApprovalRule): string {
  switch (rule.key.slice(0, rule.key.indexOf(':') + 1)) {
    case 'tool:':
      return 'when it uses this tool, whatever it does with it';
    case 'file:':
      return 'when it changes this file, whatever it changes';
    case 'fetch:':
    case 'navigate:':
      return 'when it opens a page of this site, whichever it is';
    case 'github:':
      return 'when it does this on GitHub, whatever it sends';
    default:
      return rule.key === 'screen' ? 'when it captures the screen' : 'for this exact action';
  }
}

/** The rule that would cover this action, or null when it can't be always allowed. */
export function approvalRule(tool: string, args: Record<string, unknown>, risk: Risk | string): ApprovalRule | null {
  if (risk === 'critical' || ALWAYS_ASK.has(tool)) return null;
  // Postgres text can't hold NUL, and the unique B-tree index on rule_key caps entry size at 2,704 bytes.
  const out = (key: string, label: string): ApprovalRule | null => (key.includes('\0') || utf8Len(key) > MAX_KEY_BYTES ? null : { key, label: clip(label, 300) });
  if (/^mcp_[a-z0-9]+\.[\w.-]+$/i.test(tool)) return out(`tool:${tool}`, `Use the ${tool.slice(tool.indexOf('.') + 1)} tool of a connected MCP server`);
  switch (tool) {
    case 'computer.shell': {
      const command = text(args.command).trim();
      if (!command || /[\r\n]/.test(command)) return null;
      const cwd = text(args.cwd).trim();
      if (/[\r\n]/.test(cwd)) return null;
      // A newline separates them: a command or folder holding one is never remembered (above).
      return out(`shell:${cwd}\n${command}`, `Run \`${shown(command, 160)}\`${cwd ? ` in ${shown(cwd, 80)}` : ''}`);
    }
    case 'computer.write_file':
    case 'computer.edit_file': {
      const path = text(args.path).trim();
      if (!path) return null;
      return out(`file:${tool}:${path}`, `${tool === 'computer.write_file' ? 'Write' : 'Edit'} ${shown(path, 200)}`);
    }
    case 'computer.open': {
      const target = text(args.target).trim();
      if (!target) return null;
      const isUrl = /^https?:\/\//i.test(target);
      const reveal = !isUrl && args.reveal === true;
      return out(reveal ? `reveal:${target}` : `open:${target}`, `${reveal ? 'Show' : 'Open'} ${shown(target, 200)}`);
    }
    case 'web.fetch': {
      const h = webHost(text(args.url));
      return h ? out(`fetch:${h.host}`, `Fetch pages from ${h.host}`) : null;
    }
    case 'browser.navigate': {
      const h = webHost(text(args.url));
      return h ? out(`navigate:${h.origin}`, `Open pages on ${h.host}`) : null;
    }
    case 'github.request': {
      const method = text(args.method).toUpperCase();
      if (!['POST', 'PATCH', 'PUT'].includes(method)) return null;
      const endpoint = githubEndpoint(text(args.path));
      return endpoint ? out(`github:${method} ${endpoint}`, `GitHub ${method} ${endpoint}`) : null;
    }
    case 'screen.capture':
      return out('screen', 'Capture the screen');
    default:
      return null;
  }
}
