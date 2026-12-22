import { app, safeStorage } from 'electron';
import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync, readSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { dataDir, readJson, readSecret, secretDigest, writeJson, writeSecret } from './config';

// macOS lets a Keychain item be read without asking only by the exact build that made it, or that the user
// allowed: without an Apple developer ID that is the build's own hash, whatever certificate signed it. So every
// update asked for the login password before Wren could read its saved sign-ins (0.1.62's fixed certificate
// didn't change that). An update hands them over instead: the old build, which can read them, encrypts them with
// a new key and passes that key on through the install script's memory and a pipe, never through a file, an
// argument or the environment. The new build then replaces the Keychain item with one of its own.

const FILE = 'handover.json';
/** Every file `writeSecret` keeps: what is encrypted with the key in the Keychain. */
const SECRET = /^(device|chatgpt|chatgpt-hint|revoke-pending(\.(held|unreadable)-[\w-]+)?)\.bin$/;
const PIPE = 'key';

interface Sealed {
  /** The version it is for: no other build takes it. */
  to: string;
  /** The install folder (in Wren's data folder) where the pipe with the key appears. */
  folder: string;
  iv: string;
  tag: string;
  data: string;
}
/** A secret's value, and the hash of its stored bytes when it was read. */
type Secrets = Record<string, { value: unknown; digest: string }>;

export const handoverPipe = (folder: string) => join(folder, PIPE);

/**
 * The old build, right before it starts the installer: keeps the saved sign-ins, encrypted, for `version`. Returns
 * the key to give the installer, or null when there is nothing to hand over with (the new build asks, as before).
 */
export function sealHandover(version: string, folder: string): string | null {
  dropHandover();
  if (process.platform !== 'darwin' || !safeStorage.isEncryptionAvailable()) return null;
  const secrets: Secrets = {};
  for (const name of readdirSync(dataDir())) {
    if (!SECRET.test(name)) continue;
    const digest = secretDigest(name);
    const value = digest && readSecret<unknown>(name);
    // One this build can't read either was made with another key, and stays as it is.
    if (digest && value !== null) secrets[name] = { value, digest };
  }
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(secrets), 'utf8'), cipher.final()]);
  writeJson(FILE, { to: version, folder: basename(folder), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') } satisfies Sealed);
  return key.toString('hex');
}

/** Removes what an update that didn't happen left. Never while an installer is still at work. */
export function dropHandover() {
  rmSync(join(dataDir(), FILE), { force: true });
}

/** Removes Wren's Keychain item (its name is Electron's). True once there is none. macOS doesn't ask for this. */
function removeKeychainItem(): boolean {
  const name = app.getName();
  try {
    execFileSync('/usr/bin/security', ['delete-generic-password', '-s', `${name} Safe Storage`, '-a', `${name} Key`], { stdio: 'ignore', timeout: 10_000 });
    return true;
  } catch (e) {
    return (e as { status?: number }).status === 44; // errSecItemNotFound
  }
}

/** The line written to the pipe at `path`, or null if none came within `ms`. */
export async function readPipe(path: string, ms: number): Promise<string | null> {
  const end = Date.now() + ms;
  const buf = Buffer.alloc(256);
  let fd: number | undefined;
  let text = '';
  try {
    for (;;) {
      try {
        // Without O_NONBLOCK this would wait forever for a writer that is gone.
        fd ??= openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
        if (!fstatSync(fd).isFIFO()) return null;
        text += buf.toString('utf8', 0, readSync(fd, buf));
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'EAGAIN') return null; // not there yet, or nothing written yet
      }
      if (text.includes('\n')) return text.slice(0, text.indexOf('\n'));
      if (text.length > 1024 || Date.now() >= end) return null;
      await new Promise((r) => setTimeout(r, 50));
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The new build, before anything reads a saved sign-in: takes over what the old one kept for it. `moved`: they are
 * now stored under this build's own Keychain item, so macOS has nothing to ask. `none`: nothing was kept for this
 * version. `kept`: it couldn't be used and nothing was changed, so macOS asks once, as it always did.
 */
export async function takeHandover(version: string, opts: { waitMs?: number; removeItem?: () => boolean } = {}): Promise<'moved' | 'none' | 'kept'> {
  if (process.platform !== 'darwin') return 'none';
  const sealed = readJson<Partial<Sealed> | null>(FILE, null);
  if (!sealed || sealed.to !== version) return 'none';
  let secrets: Secrets;
  try {
    if (typeof sealed.folder !== 'string' || !/^install-\w+$/.test(sealed.folder)) return 'kept';
    const key = await readPipe(handoverPipe(join(dataDir(), sealed.folder)), opts.waitMs ?? 5000);
    if (!key || !/^[0-9a-f]{64}$/.test(key)) return 'kept';
    const d = createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), Buffer.from(sealed.iv ?? '', 'base64'), { authTagLength: 16 });
    d.setAuthTag(Buffer.from(sealed.tag ?? '', 'base64'));
    secrets = JSON.parse(Buffer.concat([d.update(Buffer.from(sealed.data ?? '', 'base64')), d.final()]).toString('utf8')) as Secrets;
    // One saved again after it was kept (a renewed ChatGPT sign-in, say) is newer than the copy: macOS asks instead.
    if (Object.entries(secrets).some(([name, s]) => !SECRET.test(name) || secretDigest(name) !== s.digest)) return 'kept';
  } catch {
    return 'kept';
  } finally {
    dropHandover(); // the key can't be asked for twice
  }
  if (!(opts.removeItem ?? removeKeychainItem)()) return 'kept';
  for (const [name, s] of Object.entries(secrets)) writeSecret(name, s.value);
  return 'moved';
}
