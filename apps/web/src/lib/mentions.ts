// Naming another agent in a message with @ ("@Scout, check this"). Shared by the message box (the list that opens
// at the @, and the names it shows as understood), the chat (which marks them) and the server (which decides who
// was named, from the user's own words). No imports: it runs in the browser and on the server.

export interface Mentionable {
  id: string;
  name: string;
}

export interface Mention<T extends Mentionable = Mentionable> {
  start: number;
  /** Just past the name. */
  end: number;
  agents: T[];
}

/** The most agents one message or task may name. */
export const MAX_MENTIONS = 20;

const WORD = /[\p{L}\p{N}_]/u;
/** What may not come right before the @: it would be an email address, a path or a package name. */
const GLUED = /[\p{L}\p{N}_.@/\\+-]/u;

const charBefore = (text: string, at: number) => (at > 0 ? [...text.slice(Math.max(0, at - 2), at)].pop() ?? '' : '');
const charAt = (text: string, at: number) => (at < text.length ? String.fromCodePoint(text.codePointAt(at)!) : '');

/**
 * Where `text` names one of `agents` with @, in order. The longest name wins ("@Code Builder" over "@Code"), any
 * case, and only a whole name counts ("@Scouts" isn't Scout). Agents that share a name are all named by it.
 */
export function mentionsIn<T extends Mentionable>(text: string, agents: T[]): Mention<T>[] {
  const byName = new Map<string, T[]>();
  for (const a of agents) {
    const name = a.name.trim().toLowerCase();
    if (name) byName.set(name, [...(byName.get(name) ?? []), a]);
  }
  const names = [...byName.keys()].sort((a, b) => b.length - a.length);
  const out: Mention<T>[] = [];
  for (let at = text.indexOf('@'); at >= 0 && names.length; at = text.indexOf('@', at + 1)) {
    if (GLUED.test(charBefore(text, at))) continue;
    const hit = names.find((n) => text.slice(at + 1, at + 1 + n.length).toLowerCase() === n && !WORD.test(charAt(text, at + 1 + n.length)));
    if (!hit) continue;
    out.push({ start: at, end: at + 1 + hit.length, agents: byName.get(hit)! });
    at += hit.length;
  }
  return out;
}

/** "Scout", "Scout and Penny", "Scout, Penny and Fern". */
export const nameList = (names: string[]) => (names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** The agents `text` names, each once. */
export function namedAgents<T extends Mentionable>(text: string, agents: T[]): T[] {
  const seen = new Map<string, T>();
  for (const m of mentionsIn(text, agents)) for (const a of m.agents) if (seen.size < MAX_MENTIONS) seen.set(a.id, a);
  return [...seen.values()];
}

/** The name being typed after an @ just before the caret: where the @ is, and what is typed of the name so far. */
export function typedMention(text: string, caret: number): { start: number; query: string } | null {
  const start = text.lastIndexOf('@', caret - 1);
  if (start < 0 || caret - start > 60 || GLUED.test(charBefore(text, start))) return null;
  const query = text.slice(start + 1, caret);
  if (/[\n@]/.test(query) || /^\s/.test(query)) return null;
  return { start, query };
}

/**
 * The agents to offer for what is typed after the @: names that start with it first, then names with a word that does.
 * None once the name is there in full: "@Scout" needs no choosing, unless there is a "Scout Two" to choose as well.
 */
export function mentionChoices<T extends Mentionable>(query: string, agents: T[]): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return agents;
  const name = (a: T) => a.name.trim().toLowerCase();
  if (agents.some((a) => name(a) === q)) {
    const longer = agents.filter((a) => name(a) !== q && name(a).startsWith(/\s$/.test(query) ? `${q} ` : q));
    return longer.length && !/\s$/.test(query) ? [...agents.filter((a) => name(a) === q), ...longer] : longer;
  }
  const first = agents.filter((a) => name(a).startsWith(q));
  return [...first, ...agents.filter((a) => !first.includes(a) && name(a).split(/\s+/).some((w) => w.startsWith(q)))];
}

/** `text` with the name typed at `start` replaced by the agent's, and where the caret goes. */
export function insertMention(text: string, start: number, caret: number, name: string): { text: string; caret: number } {
  const after = text.slice(caret);
  const put = `@${name.trim()}${/^[\s,.;:!?)]/.test(after) ? '' : ' '}`;
  return { text: text.slice(0, start) + put + after, caret: start + put.length + (/^\s/.test(after) ? 1 : 0) };
}
