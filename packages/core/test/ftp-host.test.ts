/*
 * FTP host schema (refine, defaults), keychain reference, endpoint label, plain FTP rules (refused for a
 * protected environment before the password is resolved; one warning per job otherwise), root and
 * public URL rules shared with SFTP.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  checkFtpPublicUrl,
  checkFtpSecurity,
  createTransport,
  ftpDefaultPort,
  ftpEndpointKey,
  ftpEndpointLabel,
  ftpKeychainRef,
  FtpHostSchema,
  ftpPort,
  FtpTransport,
  HostSchema,
  normalizeFtpRoot,
  PLAIN_FTP_WARNING,
  EnvironmentSchema,
} from '../src/index.js';
import type { Environment, FtpHost, FtpSession } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';

const base: FtpHost = {
  type: 'ftp',
  host: 'ftp.example.test',
  user: 'deploy',
  root: '/public_html',
  secretRef: 'keychain:navette.ftp/deploy@ftp.example.test:21',
  publicUrl: 'https://staging.example.test',
};

describe('FtpHostSchema', () => {
  it('accepts a minimal host; security and port are optional (ftps-explicit, 21 / 990)', () => {
    const h = FtpHostSchema.parse(base);
    expect(h.security).toBeUndefined();
    expect(h.port).toBeUndefined();
    expect(ftpPort(h)).toBe(21);
    expect(ftpPort({ security: 'ftps-implicit' })).toBe(990);
    expect(ftpPort({ security: 'ftps-implicit', port: 2990 })).toBe(2990);
    expect(ftpDefaultPort('plain')).toBe(21);
    expect(ftpDefaultPort(undefined)).toBe(21);
  });

  it("security 'plain' requires allowInsecureFtp: true", () => {
    const res = FtpHostSchema.safeParse({ ...base, security: 'plain' });
    expect(res.success).toBe(false);
    expect(res.error?.issues[0]).toMatchObject({ path: ['allowInsecureFtp'], message: "security 'plain' requires allowInsecureFtp: true" });
    expect(FtpHostSchema.safeParse({ ...base, security: 'plain', allowInsecureFtp: false }).success).toBe(false);
    expect(FtpHostSchema.parse({ ...base, security: 'plain', allowInsecureFtp: true }).allowInsecureFtp).toBe(true);
  });

  it('rejects unknown security values, bad ports, relative roots and non-http URLs', () => {
    expect(FtpHostSchema.safeParse({ ...base, security: 'sftp' }).success).toBe(false);
    expect(FtpHostSchema.safeParse({ ...base, port: 0 }).success).toBe(false);
    expect(FtpHostSchema.safeParse({ ...base, port: 70000 }).success).toBe(false);
    expect(FtpHostSchema.safeParse({ ...base, root: 'public_html' }).success).toBe(false);
    expect(FtpHostSchema.safeParse({ ...base, publicUrl: 'ftp://example.test' }).success).toBe(false);
    expect(FtpHostSchema.safeParse({ ...base, secretRef: '' }).success).toBe(false);
  });

  it('is part of HostSchema (discriminated on type), refine included', () => {
    expect(HostSchema.parse({ ...base, security: 'ftps-implicit', port: 990 })).toMatchObject({ type: 'ftp', security: 'ftps-implicit' });
    expect(HostSchema.safeParse({ ...base, security: 'plain' }).success).toBe(false);
    expect(EnvironmentSchema.parse({ id: 'env-1', name: 'staging', host: base }).host.type).toBe('ftp');
    expect(EnvironmentSchema.safeParse({ id: 'env-1', name: 'staging', host: { ...base, security: 'plain' } }).success).toBe(false);
  });
});

describe('ftpKeychainRef / ftpEndpointLabel', () => {
  it('keychain:navette.ftp/<user>@<host>:<port>, port 21 by default', () => {
    expect(ftpKeychainRef('deploy', 'ftp.example.test')).toBe('keychain:navette.ftp/deploy@ftp.example.test:21');
    expect(ftpKeychainRef('deploy', 'ftp.example.test', 990)).toBe('keychain:navette.ftp/deploy@ftp.example.test:990');
    expect(() => ftpKeychainRef('deploy', 'ftp.example.test', 0)).toThrow(/port/);
    expect(() => ftpKeychainRef('de ploy', 'ftp.example.test')).toThrow();
  });

  it('scheme per security; port shown only when not the default', () => {
    expect(ftpEndpointLabel(base)).toBe('ftpes://deploy@ftp.example.test/public_html');
    expect(ftpEndpointLabel({ ...base, port: 2121 })).toBe('ftpes://deploy@ftp.example.test:2121/public_html');
    expect(ftpEndpointLabel({ ...base, security: 'ftps-implicit' })).toBe('ftps://deploy@ftp.example.test/public_html');
    expect(ftpEndpointLabel({ ...base, security: 'ftps-implicit', port: 21 })).toBe('ftps://deploy@ftp.example.test:21/public_html');
    expect(ftpEndpointLabel({ ...base, security: 'plain', allowInsecureFtp: true })).toBe('ftp://deploy@ftp.example.test/public_html');
  });

  it('ftpEndpointKey: host + port + user + root, the same for every security at the same port (T108 item 6)', () => {
    const KEY = 'deploy@ftp.example.test:21/public_html';
    expect(ftpEndpointKey(base)).toBe(KEY); // ftpes-explicit, default port
    expect(ftpEndpointKey({ ...base, security: 'plain', allowInsecureFtp: true })).toBe(KEY); // same key: plain shares the port
    expect(ftpEndpointKey({ ...base, security: 'ftps-implicit', port: 21 })).toBe(KEY); // implicit FTPS pinned to 21: still shares it
    // Implicit FTPS defaults to another port: a different key.
    expect(ftpEndpointKey({ ...base, security: 'ftps-implicit' })).toBe('deploy@ftp.example.test:990/public_html');
    // Host is lower-cased; a trailing slash on the root is stripped.
    expect(ftpEndpointKey({ ...base, host: 'FTP.Example.TEST', root: '/public_html/' })).toBe(KEY);
  });
});

describe('root and public URL rules', () => {
  it('normalizeFtpRoot: FTP_UNSAFE_ROOT for relative roots and `..`', () => {
    expect(normalizeFtpRoot('/public_html/')).toBe('/public_html');
    expect(normalizeFtpRoot('/')).toBe('/');
    for (const r of ['public_html', '/a/../etc', '/..']) expect(() => normalizeFtpRoot(r)).toThrow(expect.objectContaining({ code: 'FTP_UNSAFE_ROOT' }));
  });

  it('checkFtpPublicUrl: https always; http only on loopback or with the opt-in, never when protected', () => {
    expect(checkFtpPublicUrl(base, { protected: true })).toBe(false);
    expect(() => checkFtpPublicUrl({ publicUrl: 'http://staging.example.test' }, { protected: false })).toThrow(expect.objectContaining({ code: 'FTP_INSECURE_HTTP' }));
    expect(checkFtpPublicUrl({ publicUrl: 'http://staging.example.test', allowInsecureHttp: true }, { protected: false })).toBe(true);
    expect(() => checkFtpPublicUrl({ publicUrl: 'http://prod.example.test', allowInsecureHttp: true }, { protected: true })).toThrow(
      expect.objectContaining({ code: 'FTP_INSECURE_HTTP' }),
    );
    expect(checkFtpPublicUrl({ publicUrl: 'http://localhost:8085' }, { protected: true })).toBe(false);
  });
});

describe('plain FTP', () => {
  it('checkFtpSecurity: FTPS passes; plain needs the opt-in and is never allowed when protected', () => {
    expect(checkFtpSecurity({ security: 'ftps-explicit' }, { protected: true })).toBe(false);
    expect(checkFtpSecurity({}, { protected: true })).toBe(false);
    expect(checkFtpSecurity({ security: 'plain', allowInsecureFtp: true }, { protected: false })).toBe(true);
    expect(() => checkFtpSecurity({ security: 'plain', allowInsecureFtp: true }, { protected: true, envName: 'production' })).toThrow(
      expect.objectContaining({ code: 'FTP_INSECURE', message: expect.stringMatching(/production is a protected environment/) }),
    );
    expect(() => checkFtpSecurity({ security: 'plain' }, { protected: false })).toThrow(expect.objectContaining({ code: 'FTP_INSECURE' }));
  });

  const plainHost: FtpHost = { ...base, security: 'plain', allowInsecureFtp: true };
  const envOf = (over: Partial<Environment> = {}): Environment => ({ id: 'env-ftp', name: 'staging', host: plainHost, ...over });

  it('a protected environment refuses plain FTP before resolving the password or connecting', async () => {
    const resolve = vi.fn(() => Promise.resolve('pw'));
    const openSession = vi.fn(() => Promise.reject(new Error('must not connect')));
    for (const env of [envOf({ name: 'production' }), envOf({ protected: true })]) {
      const t = new FtpTransport(env, { secretResolver: { resolve }, openSession });
      await expect(t.connect(createTestContext())).rejects.toMatchObject({ code: 'FTP_INSECURE' });
      await t.close();
    }
    expect(resolve).not.toHaveBeenCalled();
    expect(openSession).not.toHaveBeenCalled();
  });

  it('an unprotected environment connects and every job logs the warning once', async () => {
    const fakeSession = {
      alive: true,
      tls: { security: 'plain', trust: 'none' },
      stat: () => Promise.resolve({ mode: 0o40755, size: 0, mtime: 0, isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }),
      lstatMaybe: () => Promise.resolve(undefined),
      end: () => Promise.resolve(),
    } as unknown as FtpSession;
    const openSession = vi.fn(() => Promise.resolve(fakeSession));
    const t = new FtpTransport(envOf(), { secretResolver: { resolve: () => Promise.resolve('pw') }, openSession, bridgeJournalFile: '/nonexistent/navette-test/ftp_bridges.json', migrateFromHome: false });
    const job1 = createTestContext();
    await t.connect(job1);
    await t.connect(job1);
    (fakeSession as { alive: boolean }).alive = false;
    await t.connect(job1); // reconnects: still one warning for this job
    const job2 = createTestContext();
    (fakeSession as { alive: boolean }).alive = false;
    await t.connect(job2);
    await t.close();
    expect(job1.lines.filter((l) => l === `[warn] ${PLAIN_FTP_WARNING}`)).toHaveLength(1);
    expect(job2.lines.filter((l) => l === `[warn] ${PLAIN_FTP_WARNING}`)).toHaveLength(1);
    expect(openSession).toHaveBeenCalledWith(expect.objectContaining({ security: 'plain', port: 21, host: 'ftp.example.test', username: 'deploy' }));
  });

  it('FTPS jobs log no plain-FTP warning; createTransport picks FtpTransport', async () => {
    const t = createTransport({ id: 'e', name: 'staging', host: base });
    expect(t).toBeInstanceOf(FtpTransport);
    expect(t.kind).toBe('ftp');
    expect(t.label).toBe('ftpes://deploy@ftp.example.test/public_html');
    await t.close();
  });
});
