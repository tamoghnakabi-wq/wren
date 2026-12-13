// "Bring over what another AI knows" (an agent's Memory tab): a prompt the user pastes into ChatGPT, Claude or
// Gemini, and the answer they paste back, split into one memory per line for them to check before saving.

export const MEMORY_IMPORT_PROMPT = `I'm setting up a new assistant and want it to know me as well as you do. From our conversations and anything you've saved about me, list what would help it: my work and projects, how I like answers written, the tools and setup I use, people and places that matter to me, goals I'm working on, and anything I asked you to remember.

Write each item as one short sentence that makes sense on its own, on its own line, starting with "- ". Leave out passwords, card numbers, keys and other secrets, and anything you aren't sure of.`;

export const IMPORT_MAX = 40;
const MAX_CHARS = 600;

/** Lines that look like they carry a secret: listed, but not ticked. */
const SECRETISH =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._-]{16,}|\b(sk-[a-z0-9_-]{8,}|sk_(live|test)_[a-z0-9]{10,}|rk_(live|test)_[a-z0-9]{10,}|xai-[a-z0-9_-]{10,}|gh[pous]_[a-z0-9]{10,}|github_pat_[a-z0-9_]{10,}|glpat-[a-z0-9_-]{10,}|npm_[a-z0-9]{10,}|xox[baprs]-[a-z0-9-]{8,}|AKIA[0-9A-Z]{8,}|AIza[0-9A-Za-z_-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,})|\b(password|passcode|pin|cvv|api key|secret key|token)\s*(\bis\b|:|=)/i;

export interface FoundMemory {
  text: string;
  /** Ticked to save (lines that look like secrets start unticked). */
  keep: boolean;
}

/** The pasted answer as separate memories: bullets and numbers stripped, headings and repeats dropped, at most 40. */
export function splitMemories(answer: string): FoundMemory[] {
  const out: FoundMemory[] = [];
  const seen = new Set<string>();
  for (const raw of answer.replace(/\r\n?/g, '\n').split('\n')) {
    let line = raw.trim().replace(/^(?:[-*•–—]|\d{1,3}[.)])\s+/, '').replace(/^\*\*(.+?):?\*\*:?\s*/, '$1: ').trim();
    if (!line || line.length < 4) continue;
    // A heading ("Work:", "## Preferences") rather than a fact.
    if (/^#{1,6}\s/.test(line) || (/:$/.test(line) && line.length <= 60)) continue;
    line = line.replace(/\s+/g, ' ');
    if (line.length > MAX_CHARS) line = `${line.slice(0, MAX_CHARS - 1)}…`;
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ text: line, keep: !SECRETISH.test(line) });
    if (out.length === IMPORT_MAX) break;
  }
  return out;
}
