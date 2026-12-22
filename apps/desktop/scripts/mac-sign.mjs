// Custom macOS code-signing hook for electron-builder (`mac.sign`).
//
// When `MAC_SIGN_CERT_P12` (base64 PKCS#12 or file path) is set, signs the app
// with that persistent certificate using a temporary keychain that is deleted
// right after signing. This works with a free self-signed Code Signing cert
// (no `sudo` / System keychain trust needed on CI or locally), so the app keeps a
// stable Designated Requirement across updates
// (`identifier "app.wren.desktop" and certificate root = H"<sha1>"`).
//
// That alone doesn't stop macOS asking for the login password after an update: a
// Keychain item also lists the builds that may read it (its partition list), and
// without an Apple team ID each build is its own hash. `src/main/handover.ts` is
// what avoids the question.
//
// When `MAC_SIGN_CERT_P12` is unset, falls back to electron-builder's default
// ad-hoc signature (`-`) so local builds work with no setup.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SIGNING_ENV_KEYS = [
  'MAC_SIGN_CERT_P12',
  'MAC_SIGN_CERT_PASSWORD',
  'CSC_LINK',
  'CSC_KEY_PASSWORD',
  'APPLE_ID',
  'APPLE_APP_SPECIFIC_PASSWORD',
  'APPLE_TEAM_ID',
];

/** Returns a copy of `env` with code-signing secrets stripped (safe for npm install / build steps). */
export function stripSigningEnv(env = process.env) {
  const out = { ...env };
  for (const k of SIGNING_ENV_KEYS) delete out[k];
  return out;
}

/** Parses `security find-identity -p codesigning <keychain>` output for the first 40-hex SHA-1 identity. */
export function parseCodesignIdentity(output) {
  for (const line of String(output).split(/\r?\n/)) {
    const m = line.match(/^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"/);
    if (m) return { hash: m[1].toUpperCase(), name: m[2] };
  }
  return null;
}

/** Parses quoted paths from `security list-keychains -d user`. */
export function parseKeychainList(output) {
  return String(output)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('"') && line.endsWith('"') && line.length > 2)
    .map((line) => line.slice(1, -1));
}

/** Decodes `MAC_SIGN_CERT_P12` from either a file path or a base64 string and checks the PKCS#12 DER header. */
export function decodeP12Input(value) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) throw new Error('MAC_SIGN_CERT_P12 is empty');
  const bytes = !trimmed.includes('\n') && existsSync(trimmed) ? readFileSync(trimmed) : Buffer.from(trimmed.replace(/\s+/g, ''), 'base64');
  // PKCS#12 is ASN.1 DER starting with a SEQUENCE tag (0x30).
  if (bytes.length < 32 || bytes[0] !== 0x30) {
    throw new Error('MAC_SIGN_CERT_P12 is not a valid PKCS#12 certificate (expected base64 .p12 or file path)');
  }
  return bytes;
}

function security(args) {
  return execFileSync('/usr/bin/security', args, { encoding: 'utf8' });
}

export async function sign(opts) {
  const { signAsync } = await import('@electron/osx-sign');
  const rawCert = process.env.MAC_SIGN_CERT_P12?.trim();
  if (!rawCert) {
    return signAsync(opts);
  }

  const p12Bytes = decodeP12Input(rawCert);
  const password = (process.env.MAC_SIGN_CERT_PASSWORD ?? '').replace(/\r?\n$/, '');
  const dir = mkdtempSync(join(tmpdir(), 'wren-mac-sign-'));
  const p12Path = join(dir, 'cert.p12');
  const kc = join(dir, 'sign.keychain-db');
  const kcPass = randomBytes(32).toString('hex');
  let origKeychains = [];

  try {
    writeFileSync(p12Path, p12Bytes, { mode: 0o600 });
    origKeychains = parseKeychainList(security(['list-keychains', '-d', 'user']));

    security(['create-keychain', '-p', kcPass, kc]);
    security(['unlock-keychain', '-p', kcPass, kc]);
    security(['set-keychain-settings', kc]);
    security(['list-keychains', '-d', 'user', '-s', kc, ...origKeychains]);
    security(['import', p12Path, '-k', kc, '-P', password, '-T', '/usr/bin/codesign']);
    security(['set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', kcPass, kc]);

    // Omit `-v` so an untrusted self-signed certificate is returned; codesign still embeds its cert hash
    // into the Designated Requirement (`identifier "app.wren.desktop" and certificate root = H"<sha1>"`).
    const id = parseCodesignIdentity(security(['find-identity', '-p', 'codesigning', kc]));
    if (!id) throw new Error('No code signing identity found in MAC_SIGN_CERT_P12');

    const baseOptionsForFile = opts.optionsForFile;
    const optionsForFile = (filePath) => {
      const base = baseOptionsForFile ? baseOptionsForFile(filePath) : {};
      return {
        ...base,
        hardenedRuntime: false,
        // Apple's timestamp authority rejects self-signed certificates.
        timestamp: 'none',
      };
    };

    await signAsync({
      ...opts,
      identity: id.hash,
      identityValidation: false,
      keychain: kc,
      optionsForFile,
    });
    console.log(`[mac-sign] Signed ${opts.app} with "${id.name}" (${id.hash})`);
  } finally {
    if (origKeychains.length > 0) {
      try {
        security(['list-keychains', '-d', 'user', '-s', ...origKeychains]);
      } catch {
        /* best effort */
      }
    }
    try {
      security(['delete-keychain', kc]);
    } catch {
      /* best effort */
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

export default sign;
