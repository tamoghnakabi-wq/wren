import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type LoginEngine = 'claude-code' | 'codex' | 'grok-build' | 'opencode';

/** One word for bash, whatever the path holds. */
const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

const LOGIN_INFO: Record<LoginEngine, { label: string; args: string[] }> = {
  'claude-code': { label: 'Claude Code (type /login if asked)', args: [] },
  codex: { label: 'Codex', args: ['login'] },
  'grok-build': { label: 'Grok Build', args: ['login'] },
  opencode: { label: 'OpenCode', args: ['auth', 'login'] },
};

/**
 * The script Terminal runs to sign in to an engine's CLI (macOS). Terminal runs it outside every
 * sandbox, so it lives where agents can neither write nor read: a new folder in Wren's data folder
 * (W-172; the temp folder is theirs to write). Made fresh and exclusively, so nothing put there
 * beforehand is used. It starts `program`, the engine program Wren checked (`engineProgram`), by its
 * full path: a bare name would be looked up again by Terminal's shell, in folders Wren didn't check
 * (W-183). Returns the script and the folder to remove afterwards.
 */
export function engineLoginScript(dataDir: string, engine: LoginEngine, program: string): { file: string; dir: string } {
  const parent = join(dataDir, 'login');
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(parent, `${engine}-`));
  const file = join(dir, `wren-${engine}-login.command`);
  const info = LOGIN_INFO[engine];
  const cmd = [shellQuote(program), ...info.args].join(' ');
  writeFileSync(file, `#!/bin/bash\necho "Signing in to ${info.label}…"\n${cmd}\n`, { mode: 0o700, flag: 'wx' });
  return { file, dir };
}
