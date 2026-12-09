/*
 * FTPS trust decision (pure), data connection binding, and the pins file.
 */
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkFtpDataChannel, decideFtpTlsTrust, forgetFtpTlsPin, ftpTlsPin, normalizeFingerprint256, pinFtpTlsCertificate, untrustedReason } from '../src/index.js';
import type { FtpCertificateInfo } from '../src/index.js';

const FP_A = Array.from({ length: 32 }, (_, i) => (i * 7).toString(16).padStart(2, '0').toUpperCase()).join(':');
const FP_B = Array.from({ length: 32 }, (_, i) => (255 - i).toString(16).padStart(2, '0').toUpperCase()).join(':');
const cert: FtpCertificateInfo = {
  fingerprint256: FP_A,
  subject: 'CN=ftp-wp.test',
  issuer: 'CN=ftp-wp.test',
  validFrom: '2026-12-01T00:00:00.000Z',
  validTo: '2027-12-01T00:00:00.000Z',
};
const input = { host: 'ftp.example.test', port: 21, cert };

describe('decideFtpTlsTrust', () => {
  it('a CA-valid certificate is accepted without consulting the pins', () => {
    expect(decideFtpTlsTrust({ ...input, authorized: true })).toBe('ca');
    expect(decideFtpTlsTrust({ ...input, authorized: true, pin: FP_B })).toBe('ca');
  });

  it('self-signed, no pin: FTP_TLS_UNTRUSTED with the certificate details', () => {
    let err: unknown;
    try {
      decideFtpTlsTrust({ ...input, authorized: false, authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({
      code: 'FTP_TLS_UNTRUSTED',
      details: { host: 'ftp.example.test', port: 21, fingerprint256: FP_A, subject: 'CN=ftp-wp.test', issuer: 'CN=ftp-wp.test', validFrom: cert.validFrom, validTo: cert.validTo, reason: 'self-signed' },
    });
    expect((err as Error).message).toContain(FP_A);
  });

  it('reasons', () => {
    expect(untrustedReason('DEPTH_ZERO_SELF_SIGNED_CERT')).toBe('self-signed');
    expect(untrustedReason('SELF_SIGNED_CERT_IN_CHAIN')).toBe('self-signed');
    expect(untrustedReason('ERR_TLS_CERT_ALTNAME_INVALID')).toBe('hostname-mismatch');
    expect(untrustedReason('CERT_HAS_EXPIRED')).toBe('expired');
    expect(untrustedReason('CERT_NOT_YET_VALID')).toBe('not-yet-valid');
    expect(untrustedReason('UNABLE_TO_GET_ISSUER_CERT_LOCALLY')).toBe('untrusted-ca');
    expect(untrustedReason(undefined)).toBe('untrusted-ca');
    expect(() => decideFtpTlsTrust({ ...input, authorized: false, authorizationError: 'ERR_TLS_CERT_ALTNAME_INVALID' })).toThrow(
      expect.objectContaining({ details: expect.objectContaining({ reason: 'hostname-mismatch' }) }),
    );
  });

  it('pinned: accepted when the fingerprint matches (any case)', () => {
    expect(decideFtpTlsTrust({ ...input, authorized: false, authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT', pin: FP_A })).toBe('pinned');
    expect(decideFtpTlsTrust({ ...input, authorized: false, pin: FP_A.toLowerCase() })).toBe('pinned');
  });

  it('a different pin: FTP_TLS_PIN_MISMATCH with both fingerprints', () => {
    expect(() => decideFtpTlsTrust({ ...input, authorized: false, pin: FP_B })).toThrow(
      expect.objectContaining({
        code: 'FTP_TLS_PIN_MISMATCH',
        details: { host: 'ftp.example.test', port: 21, expectedFingerprint256: FP_B, fingerprint256: FP_A, subject: 'CN=ftp-wp.test', validTo: cert.validTo },
      }),
    );
  });

  it('no certificate at all is untrusted', () => {
    expect(() => decideFtpTlsTrust({ host: 'h', port: 21, authorized: false, cert: undefined, pin: FP_A })).toThrow(expect.objectContaining({ code: 'FTP_TLS_UNTRUSTED' }));
  });
});

describe('checkFtpDataChannel', () => {
  const pinned = { host: 'ftp.example.test', port: 21, trust: 'pinned' as const, cert };
  it('accepts a resumed session, or the same certificate', () => {
    expect(() => checkFtpDataChannel({ reused: true, authorized: false }, pinned)).not.toThrow();
    expect(() => checkFtpDataChannel({ reused: false, authorized: false, fingerprint256: FP_A.toLowerCase() }, pinned)).not.toThrow();
  });

  /** The error checkFtpDataChannel throws (fails the test when it throws nothing). */
  const thrown = (fn: () => void): Error & { code?: string; details?: Record<string, unknown> } => {
    try {
      fn();
    } catch (err) {
      return err as Error & { code?: string };
    }
    throw new Error('expected checkFtpDataChannel to throw');
  };

  it('another certificate: FTP_TLS_DATA_MISMATCH (never a pin mismatch: nothing to trust), even if CA-valid, unless the control connection was CA-trusted', () => {
    const other = thrown(() => checkFtpDataChannel({ reused: false, authorized: true, fingerprint256: FP_B.toLowerCase() }, pinned));
    expect(other).toMatchObject({ code: 'FTP_TLS_DATA_MISMATCH' });
    // Exactly the contract's details: no `fingerprint256` a client could offer to pin.
    expect(other.details).toStrictEqual({ host: 'ftp.example.test', port: 21, controlFingerprint256: FP_A, dataFingerprint256: FP_B });
    expect(other.message).toMatch(/data connection/);
    const none = thrown(() => checkFtpDataChannel({ reused: false, authorized: false }, pinned));
    expect(none).toMatchObject({ code: 'FTP_TLS_DATA_MISMATCH' });
    expect(none.details).toStrictEqual({ host: 'ftp.example.test', port: 21, controlFingerprint256: FP_A, dataFingerprint256: '' });
    const ca = { ...pinned, trust: 'ca' as const };
    expect(() => checkFtpDataChannel({ reused: false, authorized: true, fingerprint256: FP_B }, ca)).not.toThrow();
    expect(thrown(() => checkFtpDataChannel({ reused: false, authorized: false, fingerprint256: FP_B }, ca))).toMatchObject({
      code: 'FTP_TLS_DATA_MISMATCH',
      details: { controlFingerprint256: FP_A, dataFingerprint256: FP_B },
    });
  });
});

describe('pins file', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'navette-ftp-pins-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('pin, read, replace, forget; written 0600', async () => {
    const file = path.join(dir, 'sub', 'ftp_tls_pins.json');
    expect(await ftpTlsPin(file, 'ftp.example.test', 21)).toBeUndefined();
    expect(await forgetFtpTlsPin(file, 'ftp.example.test')).toBe(false);
    await pinFtpTlsCertificate(file, 'ftp.example.test', 21, FP_A.toLowerCase());
    await pinFtpTlsCertificate(file, 'ftp.example.test', 990, FP_B);
    expect(await ftpTlsPin(file, 'ftp.example.test', 21)).toBe(FP_A);
    expect(await ftpTlsPin(file, 'ftp.example.test', 990)).toBe(FP_B);
    expect(await ftpTlsPin(file, 'other.example.test', 21)).toBeUndefined();
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const json = JSON.parse(await readFile(file, 'utf8')) as { version: number; pins: Record<string, { fingerprint256: string; addedAt: string }> };
    expect(json.version).toBe(1);
    expect(Object.keys(json.pins).sort()).toEqual(['[ftp.example.test]:21', '[ftp.example.test]:990']);
    await pinFtpTlsCertificate(file, 'ftp.example.test', 21, FP_B);
    expect(await ftpTlsPin(file, 'ftp.example.test', 21)).toBe(FP_B);
    expect(await forgetFtpTlsPin(file, 'ftp.example.test')).toBe(true);
    expect(await ftpTlsPin(file, 'ftp.example.test', 21)).toBeUndefined();
    expect(await ftpTlsPin(file, 'ftp.example.test', 990)).toBe(FP_B);
    expect(await forgetFtpTlsPin(file, 'ftp.example.test', 990)).toBe(true);
  });

  it('a damaged file gives FTP_TLS_PINS_INVALID (read, pin and forget)', async () => {
    for (const content of ['{not json', JSON.stringify({ version: 2, pins: {} }), JSON.stringify({ version: 1, pins: { x: { fingerprint256: 1 } } })]) {
      const file = path.join(dir, 'bad.json');
      await writeFile(file, content);
      await expect(ftpTlsPin(file, 'h', 21)).rejects.toMatchObject({ code: 'FTP_TLS_PINS_INVALID' });
      await expect(pinFtpTlsCertificate(file, 'h', 21, FP_A)).rejects.toMatchObject({ code: 'FTP_TLS_PINS_INVALID' });
      await expect(forgetFtpTlsPin(file, 'h', 21)).rejects.toMatchObject({ code: 'FTP_TLS_PINS_INVALID' });
      expect(await readFile(file, 'utf8')).toBe(content); // left as is
    }
  });

  it('refuses a malformed fingerprint or port', async () => {
    const file = path.join(dir, 'strict.json');
    await expect(pinFtpTlsCertificate(file, 'h', 21, 'SHA256:abc')).rejects.toMatchObject({ code: 'FTP_TLS_PINS_INVALID' });
    await expect(pinFtpTlsCertificate(file, 'h', 21, FP_A.slice(3))).rejects.toMatchObject({ code: 'FTP_TLS_PINS_INVALID' });
    await expect(pinFtpTlsCertificate(file, 'h', 0, FP_A)).rejects.toMatchObject({ code: 'FTP_TLS_PINS_INVALID' });
    expect(normalizeFingerprint256(FP_A.toLowerCase())).toBe(FP_A);
    expect(normalizeFingerprint256('zz')).toBeUndefined();
  });
});
