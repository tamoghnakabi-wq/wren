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

/** The arguments a short form of an approval doesn't name itself, one to a line: `[as_root: true]`. */
export function otherArgs(args: Record<string, unknown>, named: readonly string[]): string {
  return Object.entries(args)
    .filter(([k, v]) => v !== undefined && !named.includes(k))
    .map(([k, v]) => `[${k}: ${JSON.stringify(v)}]`)
    .join('\n');
}

function cut(text: string, max: number): string {
  const more = text.length - max;
  return more > 0 ? `${text.slice(0, max)}…\n\n[${more.toLocaleString('en-US')} more characters not shown here]` : text;
}

/**
 * What an action would do, as an approval shows it: a command in full and where it runs, a file's path and content, else its
 * arguments. Whatever else it was given is listed too (a connected server's tool can take a `command` and a `host`), and where
 * it's longer than `max` it says how much more there is, so nobody approves a part as the whole.
 */
export function approvalText(args: Record<string, unknown> | undefined, max: number): string {
  if (!args) return '';
  if (typeof args.command === 'string') {
    const cwd = typeof args.cwd === 'string' && args.cwd ? args.cwd : null;
    const rest = cut(otherArgs(args, cwd ? ['command', 'cwd'] : ['command']), max);
    return [args.command, [cwd && `[in ${cwd}]`, rest].filter(Boolean).join('\n')].filter(Boolean).join('\n\n');
  }
  if (typeof args.path === 'string' && typeof args.content === 'string') {
    // Above the content, which can be long: a branch or a repository must not be in the part that's cut.
    const rest = otherArgs(args, ['path', 'content']);
    return cut(`${args.path}${rest && `\n${rest}`}\n\n${args.content}`, max);
  }
  return cut(JSON.stringify(args, null, 2), max);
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
      return out(`shell:${cwd}\n${command}`, `Run \`${clip(command, 160)}\`${cwd ? ` in ${clip(cwd, 80)}` : ''}`);
    }
    case 'computer.write_file':
    case 'computer.edit_file': {
      const path = text(args.path).trim();
      if (!path) return null;
      return out(`file:${tool}:${path}`, `${tool === 'computer.write_file' ? 'Write' : 'Edit'} ${clip(path, 200)}`);
    }
    case 'computer.open': {
      const target = text(args.target).trim();
      if (!target) return null;
      const isUrl = /^https?:\/\//i.test(target);
      const reveal = !isUrl && args.reveal === true;
      return out(reveal ? `reveal:${target}` : `open:${target}`, `${reveal ? 'Show' : 'Open'} ${clip(target, 200)}`);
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
