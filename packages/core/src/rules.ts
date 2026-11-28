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

const MAX_KEY = 2000;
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
 * A GitHub path as one endpoint of one repository: query dropped, lower case, slashes merged, and numbers (an
 * issue, a pull request, a comment) as `*`, so "comment on issues in a/b" is one rule. Anything with dot segments
 * or encoded characters isn't remembered.
 */
function githubEndpoint(path: string): string | null {
  const p = path.split(/[?#]/)[0].toLowerCase().replace(/\/{2,}/g, '/');
  if (!p.startsWith('/') || /%|\\|(^|\/)\.\.?(\/|$)/.test(p)) return null;
  return p.replace(/\/\d+(?=\/|$)/g, '/*').replace(/\/$/, '');
}

/** The rule that would cover this action, or null when it can't be always allowed. */
export function approvalRule(tool: string, args: Record<string, unknown>, risk: Risk | string): ApprovalRule | null {
  if (risk === 'critical' || ALWAYS_ASK.has(tool)) return null;
  const out = (key: string, label: string): ApprovalRule | null => (key.length > MAX_KEY ? null : { key, label: clip(label, 300) });
  if (/^mcp_[a-z0-9]+\.[\w.-]+$/i.test(tool)) return out(`tool:${tool}`, `Use the ${tool.slice(tool.indexOf('.') + 1)} tool of a connected MCP server`);
  switch (tool) {
    case 'computer.shell': {
      const command = text(args.command).trim();
      if (!command || command.includes('\n')) return null;
      const cwd = text(args.cwd).trim();
      if (cwd.includes('\n')) return null;
      // A newline separates them: a command holding one is never remembered (above), and Postgres text can't hold NUL.
      return out(`shell:${cwd}\n${command}`, `Run \`${clip(command, 160)}\`${cwd ? ` in ${clip(cwd, 80)}` : ''}`);
    }
    case 'computer.write_file':
    case 'computer.edit_file': {
      const path = text(args.path).trim();
      if (!path) return null;
      return out(`file:${tool}:${path}`, `${tool === 'computer.write_file' ? 'Write' : 'Edit'} ${clip(path, 200)}`);
    }
    case 'computer.open': {
      const target = text(args.target ?? args.path ?? args.url).trim();
      if (!target) return null;
      return out(`open:${target}`, `Open ${clip(target, 200)}`);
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
