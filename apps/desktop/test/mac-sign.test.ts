import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodeP12Input, parseCodesignIdentity, parseKeychainList, stripSigningEnv } from '../scripts/mac-sign.mjs';

describe('mac-sign helpers', () => {
  it('parses untrusted self-signed codesigning identity output', () => {
    const out = [
      'Policy: Code Signing',
      '  Matching identities',
      '  1) 3e2d577d2c47cd720283e7ff72463f4acd0558fd "Wren Code Sign" (CSSMERR_TP_NOT_TRUSTED)',
      '     1 identities found',
      '',
      '  Valid identities only',
      '     0 valid identities found',
    ].join('\n');
    expect(parseCodesignIdentity(out)).toEqual({
      hash: '3E2D577D2C47CD720283E7FF72463F4ACD0558FD',
      name: 'Wren Code Sign',
    });
    expect(parseCodesignIdentity('0 identities found')).toBeNull();
  });

  it('parses user keychain search list output', () => {
    const out = [
      '    "/Users/test/Library/Keychains/login.keychain-db"',
      '    "/Library/Keychains/System.keychain"',
    ].join('\n');
    expect(parseKeychainList(out)).toEqual([
      '/Users/test/Library/Keychains/login.keychain-db',
      '/Library/Keychains/System.keychain',
    ]);
  });

  it('decodes base64 and file path PKCS#12 inputs and rejects invalid data', () => {
    const fakeDer = Buffer.concat([Buffer.from([0x30, 0x82]), Buffer.alloc(40, 0x01)]);
    expect(decodeP12Input(fakeDer.toString('base64'))).toEqual(fakeDer);
    const dir = mkdtempSync(join(tmpdir(), 'wren-mac-sign-test-'));
    try {
      const p = join(dir, 'cert.p12');
      writeFileSync(p, fakeDer);
      expect(decodeP12Input(p)).toEqual(fakeDer);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(() => decodeP12Input('')).toThrow(/empty/i);
    expect(() => decodeP12Input(Buffer.from('not a p12 file at all, just text').toString('base64'))).toThrow(/not a valid PKCS#12/i);
  });

  it('strips all signing secrets from env copies without mutating the input', () => {
    const env = {
      PATH: '/usr/bin',
      MAC_SIGN_CERT_P12: 'secret-p12',
      MAC_SIGN_CERT_PASSWORD: 'secret-pw',
      CSC_LINK: 'secret-csc',
      CSC_KEY_PASSWORD: 'secret-csc-pw',
      APPLE_ID: 'a@b.com',
      APPLE_APP_SPECIFIC_PASSWORD: 'app-pw',
      APPLE_TEAM_ID: 'TEAM123',
    };
    const cleaned = stripSigningEnv(env);
    expect(cleaned).toEqual({ PATH: '/usr/bin' });
    expect(env.MAC_SIGN_CERT_P12).toBe('secret-p12');
  });
});
