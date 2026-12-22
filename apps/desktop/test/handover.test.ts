import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Handing the saved sign-ins from the old build to the new one, so an update doesn't make macOS ask for the
// Keychain (see handover.ts). The Keychain here is one item with the build that made it: another build that
// reads it is refused, which is where macOS would ask.
const h = vi.hoisted(() => ({
  build: 'old',
  item: null as null | { owner: string; key: string },
  asked: 0,
  locked: false,
  made: 0,
  /** What the install script was started with. */
  args: [] as string[],
  exited: null as null | Promise<number | null>,
}));
vi.mock('electron', () => {
  const key = () => {
    if (h.locked) return null;
    h.item ??= { owner: h.build, key: `key-${++h.made}` };
    if (h.item.owner !== h.build) h.asked++;
    return h.item.key;
  };
  return {
    app: { getName: () => 'Wren', getPath: () => tmpdir(), getVersion: () => '0.1.65', quit: () => {} },
    net: {},
    safeStorage: {
      isEncryptionAvailable: () => key() !== null,
      encryptString: (s: string) => Buffer.from(`${key()}|${Buffer.from(s).toString('base64')}`),
      decryptString: (b: Buffer) => {
        const [k, v] = b.toString().split('|');
        if (k !== key()) throw new Error('Error while decrypting the ciphertext');
        return Buffer.from(v, 'base64').toString();
      },
    },
  };
});
vi.mock('node:child_process', async (orig) => {
  const real = await orig<typeof import('node:child_process')>();
  return {
    ...real,
    // The real install script, except that it opens nothing and doesn't wait for this test to quit.
    spawn: (cmd: string, args: string[], opts: Parameters<typeof real.spawn>[2]) => {
      h.args = args;
      writeFileSync(args[0], readFileSync(args[0], 'utf8').replaceAll('/usr/bin/open', '/usr/bin/true').replace(/^while kill.*$/m, ''));
      const child = real.spawn(cmd, args, opts!);
      h.exited = new Promise((r) => child.once('exit', r));
      return child;
    },
  };
});

const dir = mkdtempSync(join(tmpdir(), 'wren-handover-'));
process.env.WREN_DATA_DIR = dir;
const { dropHandover, handoverPipe, readPipe, sealHandover, takeHandover } = await import('../src/main/handover');
const { readSecret, writeSecret } = await import('../src/main/config');
const { Updater } = await import('../src/main/updater');
const { spawn: realSpawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process');

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeAll(() => Object.defineProperty(process, 'platform', { ...realPlatform, value: 'darwin' }));
afterAll(() => {
  Object.defineProperty(process, 'platform', realPlatform);
  rmSync(dir, { recursive: true, force: true });
});

let folder: string;
const kept = join(dir, 'handover.json');
const removeItem = vi.fn(() => {
  h.item = null;
  return true;
});
/** What the install script does with the key once the new version is in place. */
const pass = (key: string | null) => realSpawn('/bin/bash', ['-c', '/usr/bin/mkfifo -m 600 "$1" && printf "%s\\n" "$2" > "$1"', 'bash', handoverPipe(folder), key ?? '']);

beforeEach(() => {
  for (const f of readdirSync(dir)) rmSync(join(dir, f), { recursive: true, force: true });
  folder = mkdtempSync(join(dir, 'install-'));
  Object.assign(h, { build: 'old', item: null, asked: 0, locked: false });
  removeItem.mockClear();
  writeSecret('device.bin', { token: 'device-token' });
  writeSecret('chatgpt.bin', { refresh: 'chatgpt-token' });
  writeSecret('revoke-pending.held-1-ab.bin', [{ token: 'held-token' }]);
});

describe('handing the saved sign-ins to an updated Wren', () => {
  it('moves them under the new build\'s own Keychain item, without macOS asking', async () => {
    const key = sealHandover('0.1.65', folder);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    // Nothing readable on disk, and not the key either.
    for (const secret of ['device-token', 'chatgpt-token', 'held-token', key!]) expect(readFileSync(kept, 'utf8')).not.toContain(secret);
    expect(statSync(kept).mode & 0o777).toBe(0o600);
    h.build = 'new';
    pass(key);
    expect(await takeHandover('0.1.65', { removeItem })).toBe('moved');
    expect(readSecret('device.bin')).toEqual({ token: 'device-token' });
    expect(readSecret('chatgpt.bin')).toEqual({ refresh: 'chatgpt-token' });
    expect(readSecret('revoke-pending.held-1-ab.bin')).toEqual([{ token: 'held-token' }]);
    expect(h).toMatchObject({ asked: 0, item: { owner: 'new' } });
    expect(existsSync(kept)).toBe(false);
  });

  it('asks as before without a handover (an update by hand)', async () => {
    h.build = 'new';
    expect(await takeHandover('0.1.65', { removeItem })).toBe('none');
    expect(removeItem).not.toHaveBeenCalled();
    expect(readSecret('device.bin')).toEqual({ token: 'device-token' });
    expect(h.asked).toBeGreaterThan(0);
  });

  it('is only for the version it was made for: the old one, reopened, drops it', async () => {
    sealHandover('0.1.65', folder);
    expect(await takeHandover('0.1.64', { removeItem })).toBe('none');
    expect(existsSync(kept)).toBe(true); // the installer may still be about to open the new version
    dropHandover();
    expect(existsSync(kept)).toBe(false);
    expect(readSecret('device.bin')).toEqual({ token: 'device-token' });
    expect(h.asked).toBe(0);
  });

  it.each([
    ['no key comes', async () => {}],
    ['the key is another one', async () => void pass('0'.repeat(64))],
    ['the pipe is an ordinary file', async (key: string) => writeFileSync(handoverPipe(folder), `${key}\n`)],
    ['a sign-in was saved again since', async (key: string) => {
      writeSecret('chatgpt.bin', { refresh: 'renewed' });
      pass(key);
    }],
  ])('changes nothing when %s', async (_why, act) => {
    const key = sealHandover('0.1.65', folder)!;
    await act(key);
    const before = readFileSync(join(dir, 'chatgpt.bin'));
    h.build = 'new';
    expect(await takeHandover('0.1.65', { waitMs: 400, removeItem })).toBe('kept');
    expect(removeItem).not.toHaveBeenCalled();
    expect(readFileSync(join(dir, 'chatgpt.bin'))).toEqual(before);
    expect(readSecret('device.bin')).toEqual({ token: 'device-token' });
    expect(existsSync(kept)).toBe(false);
  });

  it('changes nothing when the old Keychain item can\'t be removed', async () => {
    const key = sealHandover('0.1.65', folder);
    pass(key);
    h.build = 'new';
    expect(await takeHandover('0.1.65', { removeItem: () => false })).toBe('kept');
    expect(readSecret('device.bin')).toEqual({ token: 'device-token' });
  });

  it('hands over nothing without the Keychain, and leaves what it can\'t read itself', async () => {
    h.locked = true;
    expect(sealHandover('0.1.65', folder)).toBeNull();
    expect(existsSync(kept)).toBe(false);
    h.locked = false;
    writeFileSync(join(dir, 'revoke-pending.unreadable-9.bin'), 'another-key|eA==');
    pass(sealHandover('0.1.65', folder));
    h.build = 'new';
    expect(await takeHandover('0.1.65', { removeItem })).toBe('moved');
    expect(readFileSync(join(dir, 'revoke-pending.unreadable-9.bin'), 'utf8')).toBe('another-key|eA==');
  });

  it('gives up on a pipe nobody writes to', async () => {
    realSpawn('/usr/bin/mkfifo', [handoverPipe(folder)]);
    expect(await readPipe(handoverPipe(folder), 300)).toBeNull();
  });
});

// `ditto` and `shasum` as macOS has them.
describe.runIf(realPlatform.value === 'darwin')('the install script', () => {
  it('passes the key on once the new version is in place, never in its arguments', async () => {
    const work = mkdtempSync(join(tmpdir(), 'wren-bundle-'));
    const bundle = (v: string, at: string) => {
      mkdirSync(join(work, at, 'Wren.app/Contents/MacOS'), { recursive: true });
      writeFileSync(join(work, at, 'Wren.app/Contents/MacOS/Wren'), v);
      return join(work, at, 'Wren.app');
    };
    const installed = bundle('old', 'Applications');
    const zip = join(work, 'update.zip');
    await new Promise((r) => realSpawn('/usr/bin/ditto', ['-c', '-k', '--keepParent', bundle('new', 'release'), zip]).once('exit', r));
    const exec = process.execPath;
    process.execPath = join(installed, 'Contents/MacOS/Wren');
    try {
      const u = new Updater(() => {});
      const bytes = readFileSync(zip);
      u.state = { available: true, version: '0.1.65', ready: true, file: zip, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
      expect(await u.install(async () => true, () => {})).toBe('started');
    } finally {
      process.execPath = exec;
    }
    expect(await h.exited).toBe(0); // done without waiting for the new version, which waits for it to end
    expect(readFileSync(join(installed, 'Contents/MacOS/Wren'), 'utf8')).toBe('new');
    expect(h.args.join(' ')).not.toMatch(/[0-9a-f]{64}.*[0-9a-f]{64}/); // the archive's checksum only
    h.build = 'new';
    expect(await takeHandover('0.1.65', { removeItem })).toBe('moved');
    expect(readSecret('device.bin')).toEqual({ token: 'device-token' });
    expect(h.asked).toBe(0);
    rmSync(work, { recursive: true, force: true });
  });
});
