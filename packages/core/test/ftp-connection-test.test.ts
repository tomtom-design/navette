/*
 * testFtpConnection: pre-connect rules (nothing resolved, nothing opened), password sources, the TLS
 * answers (untrusted with details, pinned, nothing ever pinned), the root inspection (one real listing of
 * the root, suggested docroots), the per-step timeout, the job log, and that only read commands reach the
 * server (in-process FTP server, test/helpers/mini-ftp-server.ts).
 */
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, Socket } from 'node:net';
import type { AddressInfo, Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSecretResolver,
  defaultSecretResolver,
  enqueueFtpConnectionTest,
  FTP_TEST_JOB_KIND,
  FtpSession,
  JobManager,
  pinFtpTlsCertificate,
  SecretError,
  serializeError,
  siteJobKey,
  testFtpConnection,
} from '../src/index.js';
import type { FtpConnectionTestOptions, FtpTestHost, JobEvent } from '../src/index.js';
import { createFakeSecretTools } from './helpers/fake-secret-tools.js';
import type { FakeSecretTools } from './helpers/fake-secret-tools.js';
import { makeSelfSignedCert, startMiniFtpServer } from './helpers/mini-ftp-server.js';
import type { MiniFtpOptions, MiniFtpServer, TestCert } from './helpers/mini-ftp-server.js';

const PASSWORD = 'Corr3ct-Ftp-Battery-Staple';
const WRITE_COMMANDS = /^(STOR|APPE|STOU|DELE|RMD|XRMD|MKD|XMKD|RNFR|RNTO|SITE|MFMT|MFF|ALLO)\b|^MDTM \d{14} /i;

let dir: string;
let cert: TestCert | undefined;
let explicit: MiniFtpServer;
let listOnly: MiniFtpServer;
let silent: NetServer;
let silentPort: number;
const silentSockets = new Set<Socket>();
let n = 0;
let extraCommon: Omit<MiniFtpOptions, 'security'>;
const extras: MiniFtpServer[] = [];
/** Another server on the same tree (closed and checked for writes at the end). */
const extraServer = async (o: Partial<MiniFtpOptions> & Pick<MiniFtpOptions, 'security'>): Promise<MiniFtpServer> => {
  const srv = await startMiniFtpServer({ ...extraCommon, ...o });
  extras.push(srv);
  return srv;
};

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-ftp-conntest-'));
  const root = path.join(dir, 'remote');
  await mkdir(path.join(root, 'wp/wp-includes'), { recursive: true });
  await mkdir(path.join(root, 'wp/wp-content'), { recursive: true });
  await writeFile(path.join(root, 'wp/wp-config.php'), '<?php\n');
  await mkdir(path.join(root, 'nested/site/wp-includes'), { recursive: true });
  await mkdir(path.join(root, 'nested/site/wp-content'), { recursive: true });
  await writeFile(path.join(root, 'nested/wp-config.php'), '<?php\n');
  await mkdir(path.join(root, 'empty'), { recursive: true });
  await writeFile(path.join(root, 'file.txt'), 'x');
  // Accounts whose WordPress is one level down (T99 suggestedRoots).
  const wordpress = async (d: string, config = true): Promise<void> => {
    await mkdir(path.join(root, d, 'wp-includes'), { recursive: true });
    await mkdir(path.join(root, d, 'wp-content'), { recursive: true });
    if (config) await writeFile(path.join(root, d, 'wp-config.php'), '<?php\n');
  };
  await wordpress('home/public_html');
  await mkdir(path.join(root, 'home/www'), { recursive: true }); // a usual name, but no WordPress
  await wordpress('home/web', false); // no wp-config.php here nor in /home
  await wordpress('home/notes'); // WordPress, but not a usual docroot name
  await wordpress('home2/public_html');
  await symlink('public_html', path.join(root, 'home2/www')); // cPanel: www -> public_html
  await wordpress('home3/web', false);
  await writeFile(path.join(root, 'home3/wp-config.php'), '<?php\n'); // one level up counts
  cert = await makeSelfSignedCert('ftp-wp.test');
  const common = { root, user: 'u', password: PASSWORD, cert, chmod: true, mfmt: true, mdtm: true, mdtmSet: true };
  explicit = await startMiniFtpServer({ ...common, security: 'explicit', mlsd: true });
  listOnly = await startMiniFtpServer({ ...common, security: 'plain', mlsd: false });
  extraCommon = common;
  silent = createServer((s) => {
    silentSockets.add(s);
    s.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
  silentPort = (silent.address() as AddressInfo).port;
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  for (const srv of [explicit, listOnly, ...extras]) {
    expect(srv.commands.filter((c) => WRITE_COMMANDS.test(c))).toEqual([]);
    await srv.close();
  }
  for (const s of silentSockets) s.destroy();
  await new Promise<void>((resolve) => silent.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

const pinsFile = (): string => path.join(dir, `pins-${++n}.json`);
const pinned = async (): Promise<string> => {
  const f = pinsFile();
  await pinFtpTlsCertificate(f, '127.0.0.1', explicit.port, cert!.fingerprint256);
  return f;
};
const ftpHost = (over: Partial<FtpTestHost> = {}): FtpTestHost => ({
  type: 'ftp',
  host: '127.0.0.1',
  port: explicit.port,
  user: 'u',
  root: '/wp',
  publicUrl: 'https://staging.example.test',
  ...over,
});
const plainHost = (over: Partial<FtpTestHost> = {}): FtpTestHost => ftpHost({ port: listOnly.port, security: 'plain', allowInsecureFtp: true, ...over });
const options = (over: Partial<FtpConnectionTestOptions> = {}): FtpConnectionTestOptions => ({
  tlsPinsFile: path.join(dir, 'none.json'),
  protected: false,
  password: PASSWORD,
  timeoutMs: 10_000,
  ...over,
});
const failure = (p: Promise<unknown>): Promise<Error & { code?: string; details?: Record<string, unknown> }> =>
  p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (err: unknown) => err as Error & { code?: string },
  );
const expectNoSecret = (err: unknown, ...secrets: string[]): void => {
  const texts = [JSON.stringify(serializeError(err, { includeStack: true }))];
  for (let e: unknown = err; e instanceof Error; e = e.cause) texts.push(e.message, String(e));
  for (const s of secrets) for (const t of texts) expect(t).not.toContain(s);
};

describe('testFtpConnection: before connecting', () => {
  const spies = () => ({ open: vi.spyOn(FtpSession, 'open'), resolve: vi.spyOn(defaultSecretResolver, 'resolve') });

  it('refuses an unsafe root without connecting or resolving the password', async () => {
    const s = spies();
    for (const root of ['/var/www/../etc', '/..', 'public_html']) {
      const err = await failure(testFtpConnection(ftpHost({ root, secretRef: 'keychain:navette.ftp/u@127.0.0.1:21' }), options({ password: undefined })));
      expect(err).toMatchObject({ code: 'FTP_UNSAFE_ROOT' });
    }
    expect(s.open).not.toHaveBeenCalled();
    expect(s.resolve).not.toHaveBeenCalled();
  });

  it('refuses plain FTP on a protected environment (even with allowInsecureFtp), and without the opt-in', async () => {
    const s = spies();
    const err = await failure(testFtpConnection(plainHost(), options({ protected: true })));
    expect(err).toMatchObject({ code: 'FTP_INSECURE' });
    expect(err.message).toMatch(/protected environment/);
    const err2 = await failure(testFtpConnection(plainHost({ allowInsecureFtp: false }), options()));
    expect(err2).toMatchObject({ code: 'FTP_INSECURE' });
    expect(s.open).not.toHaveBeenCalled();
    expectNoSecret(err, PASSWORD);
  });

  it('refuses plain HTTP like SFTP does (FTP_INSECURE_HTTP), loopback allowed', async () => {
    const s = spies();
    for (const [over, prot] of [
      [{ publicUrl: 'http://prod.example.test', allowInsecureHttp: true }, true],
      [{ publicUrl: 'http://staging.example.test' }, false],
    ] as const) {
      const err = await failure(testFtpConnection(ftpHost(over), options({ protected: prot })));
      expect(err).toMatchObject({ code: 'FTP_INSECURE_HTTP' });
    }
    expect(s.open).not.toHaveBeenCalled();
    s.open.mockRestore();
    const ok = await testFtpConnection(plainHost({ publicUrl: 'http://localhost:8085' }), options());
    expect(ok.root.looksLikeWordPress).toBe(true);
  });

  it('needs a password or a secret reference (SECRET_REF_INVALID)', async () => {
    const s = spies();
    for (const password of [undefined, '']) {
      const err = await failure(testFtpConnection(ftpHost(), options({ password })));
      expect(err).toMatchObject({ code: 'SECRET_REF_INVALID' });
      expect(err).toBeInstanceOf(SecretError);
      expect(err.message).toContain(`u@127.0.0.1:${explicit.port}`);
    }
    expect(s.open).not.toHaveBeenCalled();
  });

  it('does not connect when the signal is already aborted', async () => {
    const s = spies();
    const err = await failure(testFtpConnection(ftpHost(), options({ signal: AbortSignal.abort() })));
    expect(err).toMatchObject({ code: 'FTP_CONNECT_FAILED' });
    expect(s.open).not.toHaveBeenCalled();
  });
});

describe('testFtpConnection: password sources', () => {
  it('uses the typed password before the secret reference', async () => {
    const resolve = vi.spyOn(defaultSecretResolver, 'resolve');
    const res = await testFtpConnection(plainHost({ secretRef: 'keychain:navette.ftp/u@127.0.0.1:21' }), options());
    expect(res.root.exists).toBe(true);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('resolves host.secretRef when no password is given', async () => {
    const resolve = vi.spyOn(defaultSecretResolver, 'resolve').mockResolvedValue(PASSWORD);
    const ref = 'keychain:navette.ftp/u@127.0.0.1:21';
    const res = await testFtpConnection(plainHost({ secretRef: ref }), options({ password: undefined }));
    expect(resolve).toHaveBeenCalledWith(ref, { fresh: true, allowEmpty: true });
    expect(JSON.stringify(res)).not.toContain(PASSWORD);
    expect(res.secret).toStrictEqual({ provider: 'keychain', value: 'ok' });
  });

  it('lets SECRET_* errors through unchanged', async () => {
    const notFound = new SecretError('SECRET_NOT_FOUND', 'No Keychain item');
    vi.spyOn(defaultSecretResolver, 'resolve').mockRejectedValueOnce(notFound);
    await expect(testFtpConnection(plainHost({ secretRef: 'keychain:navette.ftp/missing' }), options({ password: undefined }))).rejects.toBe(notFound);
  });

  it('a wrong password gives FTP_AUTH_FAILED and never appears in the error', async () => {
    const wrong = 'Wr0ng-Ftp-Password-Never-Printed';
    const err = await failure(testFtpConnection(plainHost(), options({ password: wrong })));
    expect(err).toMatchObject({ code: 'FTP_AUTH_FAILED' });
    expectNoSecret(err, wrong, PASSWORD);
  });
});

describe('testFtpConnection: the secret used (T97)', () => {
  const REF = 'op://Hosting/Example FTP/password?account=my';
  const OP_READ = 'read --account my --no-newline op://Hosting/Example FTP/password';
  const KEYCHAIN_REF = 'keychain:navette.ftp/u@127.0.0.1:21';
  let tools: FakeSecretTools;
  beforeEach(async () => {
    tools = await createFakeSecretTools();
  });
  afterEach(async () => {
    await tools.cleanup();
  });
  /** The process-wide resolver, backed by the fake `op` / `security` (never the real ones). */
  const fakeSecrets = (extra: Record<string, string> = {}) => {
    const r = createSecretResolver({ env: tools.env({ FAKE_SECRET: PASSWORD, ...extra }), fallbackDirs: { op: [], security: [] } });
    vi.spyOn(defaultSecretResolver, 'resolve').mockImplementation((ref, o) => r.resolve(ref, o));
    return r;
  };
  const keychainItem = (value: string): Promise<void> => writeFile(path.join(tools.store, 'navette.ftp.u@127.0.0.1:21'), value);

  it('always reads 1Password again (a cached value is ignored) and reports the provider and the account', async () => {
    const valueFile = path.join(tools.dir, 'value');
    const r = fakeSecrets({ FAKE_OP_MODE: 'file', FAKE_SECRET_FILE: valueFile });
    await writeFile(valueFile, 'Stale-Cached-Password');
    expect(await r.resolve(REF)).toBe('Stale-Cached-Password'); // what a previous push left in the cache
    await writeFile(valueFile, PASSWORD);
    for (let i = 0; i < 2; i++) {
      const res = await testFtpConnection(plainHost({ secretRef: REF }), options({ password: undefined }));
      expect(res.secret).toStrictEqual({ provider: '1password', account: 'my', value: 'ok' });
      expect(JSON.stringify(res)).not.toContain(PASSWORD);
    }
    expect(await tools.calls()).toEqual([OP_READ, OP_READ, OP_READ]);
  });

  it('no ?account=: the account is omitted (op used its default)', async () => {
    fakeSecrets({ FAKE_OP_MODE: 'ok' });
    const res = await testFtpConnection(plainHost({ secretRef: 'op://Hosting/Example FTP/password' }), options({ password: undefined }));
    expect(res.secret).toStrictEqual({ provider: '1password', value: 'ok' });
  });

  it('typed and Keychain passwords', async () => {
    fakeSecrets();
    const typed = await testFtpConnection(plainHost({ secretRef: KEYCHAIN_REF }), options());
    expect(typed.secret).toStrictEqual({ provider: 'typed', value: 'ok' });
    await keychainItem(PASSWORD);
    const keychain = await testFtpConnection(plainHost({ secretRef: KEYCHAIN_REF }), options({ password: undefined }));
    expect(keychain.secret).toStrictEqual({ provider: 'keychain', value: 'ok' });
  });

  it('a value with surrounding whitespace: the refused login says so in details.secret, never the value', async () => {
    const padded = ` ${PASSWORD}\n`;
    fakeSecrets({ FAKE_OP_MODE: 'ok', FAKE_SECRET: padded });
    const err = await failure(testFtpConnection(plainHost({ secretRef: REF }), options({ password: undefined })));
    expect(err).toMatchObject({ code: 'FTP_AUTH_FAILED', details: { secret: { provider: '1password', account: 'my', value: 'surrounding-whitespace' } } });
    expectNoSecret(err, padded.trim());
    const typed = await failure(testFtpConnection(plainHost(), options({ password: `${PASSWORD} ` })));
    expect(typed).toMatchObject({ code: 'FTP_AUTH_FAILED', details: { secret: { provider: 'typed', value: 'surrounding-whitespace' } } });
    expectNoSecret(typed, PASSWORD);
  });

  it('an empty value: SECRET_NOT_FOUND with details.secret, and no connection is attempted', async () => {
    fakeSecrets({ FAKE_OP_MODE: 'empty' });
    const open = vi.spyOn(FtpSession, 'open');
    const err = await failure(testFtpConnection(plainHost({ secretRef: REF }), options({ password: undefined })));
    expect(err).toBeInstanceOf(SecretError);
    expect(err).toMatchObject({ code: 'SECRET_NOT_FOUND', details: { secret: { provider: '1password', account: 'my', value: 'empty' } } });
    expect(err.message).toMatch(/is empty/);
    await keychainItem('');
    const empty = await failure(testFtpConnection(plainHost({ secretRef: KEYCHAIN_REF }), options({ password: undefined })));
    expect(empty).toMatchObject({ code: 'SECRET_NOT_FOUND', details: { secret: { provider: 'keychain', value: 'empty' } } });
    expect(open).not.toHaveBeenCalled();
  });
});

describe('testFtpConnection: TLS', () => {
  it('an unpinned self-signed certificate: FTP_TLS_UNTRUSTED with details, nothing pinned, no login', async () => {
    const f = pinsFile();
    const before = explicit.commands.length;
    const err = await failure(testFtpConnection(ftpHost(), options({ tlsPinsFile: f })));
    expect(err).toMatchObject({
      code: 'FTP_TLS_UNTRUSTED',
      details: { host: '127.0.0.1', port: explicit.port, fingerprint256: cert!.fingerprint256, subject: 'CN=ftp-wp.test', reason: 'self-signed' },
    });
    await expect(stat(f)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(explicit.commands.slice(before).some((c) => /^(USER|PASS)\b/.test(c))).toBe(false);
    expectNoSecret(err, PASSWORD);
  });

  it('pinned: the tls block of the result, and the root inspection', async () => {
    const res = await testFtpConnection(ftpHost(), options({ tlsPinsFile: await pinned(), protected: true }));
    expect(res.tls).toMatchObject({ security: 'ftps-explicit', trust: 'pinned', fingerprint256: cert!.fingerprint256, subject: 'CN=ftp-wp.test' });
    expect(res.tls.protocol).toMatch(/^TLSv1\.[23]$/);
    expect(new Date(res.tls.validTo!).getTime()).toBeGreaterThan(Date.now());
    expect(res.root).toEqual({ path: '/wp', exists: true, looksLikeWordPress: true, found: ['wp-config.php', 'wp-includes', 'wp-content'] });
  });

  it('plain: trust none', async () => {
    const res = await testFtpConnection(plainHost(), options());
    expect(res.tls).toEqual({ security: 'plain', trust: 'none' });
  });
});

describe('testFtpConnection: root inspection (MLST and LIST servers)', () => {
  const both = async (root: string): Promise<unknown[]> => [
    (await testFtpConnection(ftpHost({ root }), options({ tlsPinsFile: await pinned() }))).root,
    (await testFtpConnection(plainHost({ root }), options())).root,
  ];

  it('normalizes the root; wp-config.php one level up counts', async () => {
    for (const r of await both('/wp/')) expect(r).toEqual({ path: '/wp', exists: true, looksLikeWordPress: true, found: ['wp-config.php', 'wp-includes', 'wp-content'] });
    for (const r of await both('/nested/site')) expect(r).toEqual({ path: '/nested/site', exists: true, looksLikeWordPress: true, found: ['../wp-config.php', 'wp-includes', 'wp-content'] });
  });

  it('a missing root is a result; a file or an empty directory is not WordPress', async () => {
    for (const r of await both('/missing')) expect(r).toEqual({ path: '/missing', exists: false, looksLikeWordPress: false, found: [] });
    for (const r of await both('/file.txt')) expect(r).toEqual({ path: '/file.txt', exists: true, looksLikeWordPress: false, found: [] });
    for (const r of await both('/empty')) expect(r).toEqual({ path: '/empty', exists: true, looksLikeWordPress: false, found: [] });
  });
});

describe('testFtpConnection: timeouts and cancel', () => {
  it('a server that never answers gives FTP_CONNECT_FAILED after timeoutMs', async () => {
    const t0 = Date.now();
    const err = await failure(testFtpConnection(plainHost({ port: silentPort }), options({ timeoutMs: 300 })));
    expect(err).toMatchObject({ code: 'FTP_CONNECT_FAILED' });
    expect(err.message).toMatch(/no answer within 0\.3 s/);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expectNoSecret(err, PASSWORD);
  });

  it('aborting while connecting gives FTP_CONNECT_FAILED (cancelled)', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    const err = await failure(testFtpConnection(plainHost({ port: silentPort }), options({ signal: ac.signal })));
    expect(err).toMatchObject({ code: 'FTP_CONNECT_FAILED' });
    expect(err.message).toMatch(/cancelled/);
  });

  it('a refused connection gives FTP_CONNECT_FAILED', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const freePort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    await expect(testFtpConnection(plainHost({ port: freePort }), options())).rejects.toMatchObject({ code: 'FTP_CONNECT_FAILED' });
  });
});

describe('testFtpConnection: one real listing of the root (T99)', () => {
  it('lists the root through the sync listing path (a data connection) and reads the markers from that listing', async () => {
    const before = explicit.commands.length;
    const res = await testFtpConnection(ftpHost({ root: '/wp' }), options({ tlsPinsFile: await pinned() }));
    expect(res.root).toEqual({ path: '/wp', exists: true, looksLikeWordPress: true, found: ['wp-config.php', 'wp-includes', 'wp-content'] });
    const sent = explicit.commands.slice(before);
    expect(sent).toContain('EPSV');
    expect(sent).toContain('MLSD /wp');
    expect(sent.filter((c) => /^MLST \/wp\/wp-/.test(c))).toEqual([]); // no per-marker probe

    const plainBefore = listOnly.commands.length;
    const top = await testFtpConnection(plainHost({ root: '/' }), options());
    expect(top.root).toEqual({ path: '/', exists: true, looksLikeWordPress: false, found: [] });
    expect(listOnly.commands.slice(plainBefore)).toContain('LIST -a /');
  });

  it('a listing refused with another code than 550 is an error carrying the server text, not "absent" (root / too)', async () => {
    const refuse: MiniFtpOptions['override'] = (verb) => (verb === 'MLSD' || verb === 'LIST' ? "425 Can't open data connection" : undefined);
    const mlsd = await extraServer({ security: 'plain', mlsd: true, override: refuse });
    const list = await extraServer({ security: 'plain', mlsd: false, override: refuse });
    for (const port of [mlsd.port, list.port]) {
      for (const root of ['/', '/wp']) {
        const err = await failure(testFtpConnection(plainHost({ port, root }), options()));
        expect(err, `${port} ${root}`).toMatchObject({ code: 'FTP_LIST_FAILED', details: { path: root, reply: "425 Can't open data connection", secret: { provider: 'typed' } } });
        expect(err.message).toContain("425 Can't open data connection");
        expectNoSecret(err, PASSWORD);
      }
    }
  });

  it('only a per-path 550 counts as absent: another refusal of a marker is an error', async () => {
    const srv = await extraServer({ security: 'plain', mlsd: true, override: (verb, arg) => (verb === 'MLST' && arg === '/nested/wp-config.php' ? '451 Requested action aborted: local error' : undefined) });
    const err = await failure(testFtpConnection(plainHost({ port: srv.port, root: '/nested/site' }), options()));
    expect(err).toMatchObject({ code: 'FTP_LIST_FAILED', details: { path: '/nested/wp-config.php', reply: '451 Requested action aborted: local error' } });
    expect(err.message).toContain('451 Requested action aborted: local error');
    // A 550 is the answer "not there": /wp has no wp-config.php one level up.
    const ok = await testFtpConnection(plainHost({ port: srv.port, root: '/wp' }), options());
    expect(ok.root.found).toEqual(['wp-config.php', 'wp-includes', 'wp-content']);
  });
});

describe('testFtpConnection: suggestedRoots (T99)', () => {
  const both = async (root: string): Promise<Array<Record<string, unknown>>> => [
    { ...(await testFtpConnection(ftpHost({ root }), options({ tlsPinsFile: await pinned() }))).root },
    { ...(await testFtpConnection(plainHost({ root }), options())).root },
  ];

  it('a root that is not WordPress: the usual docroots below it that look like WordPress, as absolute paths', async () => {
    for (const r of await both('/home')) expect(r).toStrictEqual({ path: '/home', exists: true, looksLikeWordPress: false, found: [], suggestedRoots: ['/home/public_html'] });
    // www -> public_html is the same folder: suggested once.
    for (const r of await both('/home2')) expect(r).toStrictEqual({ path: '/home2', exists: true, looksLikeWordPress: false, found: [], suggestedRoots: ['/home2/public_html'] });
    // wp-config.php one level up (in the root itself) counts for a docroot below it.
    for (const r of await both('/home3')) expect(r).toStrictEqual({ path: '/home3', exists: true, looksLikeWordPress: false, found: ['wp-config.php'], suggestedRoots: ['/home3/web'] });
  });

  it('none when the root is WordPress, missing, a file, or has no usual docroot that looks like WordPress', async () => {
    for (const root of ['/wp', '/missing', '/file.txt', '/empty', '/']) {
      for (const r of await both(root)) expect(r, root).not.toHaveProperty('suggestedRoots');
    }
  });

  it('a docroot the server refuses to list (550) is skipped; any other refusal is an error', async () => {
    const deny = await extraServer({ security: 'plain', mlsd: true, override: (verb, arg) => (verb === 'MLSD' && arg === '/home/public_html' ? '550 Permission denied' : undefined) });
    const res = await testFtpConnection(plainHost({ port: deny.port, root: '/home' }), options());
    expect(res.root).toStrictEqual({ path: '/home', exists: true, looksLikeWordPress: false, found: [] });
    const broken = await extraServer({ security: 'plain', mlsd: true, override: (verb, arg) => (verb === 'MLSD' && arg === '/home/public_html' ? '426 Connection closed; transfer aborted' : undefined) });
    const err = await failure(testFtpConnection(plainHost({ port: broken.port, root: '/home' }), options()));
    expect(err).toMatchObject({ code: 'FTP_LIST_FAILED', details: { path: '/home/public_html', reply: '426 Connection closed; transfer aborted' } });
  });
});

describe('testFtpConnection: per-step timeout (T99)', () => {
  it('an EPSV data port that never answers leaves time for the PASV fallback within the budget', { timeout: 20_000 }, async () => {
    const BLACKHOLE_PORT = 1;
    const connect = Object.getOwnPropertyDescriptor(Socket.prototype, 'connect')!.value as (this: Socket, ...a: unknown[]) => Socket;
    vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (this: Socket, ...args: unknown[]) {
      const o = args[0] as { port?: unknown } | undefined;
      if (o && typeof o === 'object' && Number(o.port) === BLACKHOLE_PORT) return this; // SYN dropped: never connects
      return connect.apply(this, args);
    });
    const srv = await extraServer({
      security: 'plain',
      mlsd: false,
      pasv: true,
      override: (verb) => (verb === 'EPSV' ? `229 Entering Extended Passive Mode (|||${BLACKHOLE_PORT}|)` : undefined),
    });
    const t0 = Date.now();
    const res = await testFtpConnection(plainHost({ port: srv.port, root: '/wp' }), options({ timeoutMs: 3_000 }));
    expect(res.root.looksLikeWordPress).toBe(true);
    expect(srv.commands).toContain('EPSV');
    expect(srv.commands).toContain('PASV');
    expect(Date.now() - t0).toBeLessThan(3_000);
  });
});

describe('testFtpConnection: job log (T99)', () => {
  const logs = (events: JobEvent[]): string[] => events.flatMap((e) => (e.type === 'log' ? [e.message] : []));

  it('enqueueFtpConnectionTest: kind ftp.test, one log line per step, the result, never the password', async () => {
    const jobs = new JobManager();
    const job = enqueueFtpConnectionTest(jobs, ftpHost({ root: '/home' }), options({ tlsPinsFile: await pinned() }));
    expect(FTP_TEST_JOB_KIND).toBe('ftp.test');
    expect(job.kind).toBe('ftp.test');
    const snap = await job.done;
    expect(snap.status).toBe('succeeded');
    expect(snap.result).toMatchObject({ tls: { trust: 'pinned' }, root: { path: '/home', suggestedRoots: ['/home/public_html'] }, secret: { provider: 'typed', value: 'ok' } });
    const lines = logs(job.getEvents());
    for (const step of [
      /Connecting to u@127\.0\.0\.1:\d+ \(FTPS explicit\)/,
      /TLS.*certificate.*pinned/i,
      /Logged in as u/,
      /Password: typed/,
      /Listed \/home/,
      /WordPress markers in \/home/,
      /WordPress found in \/home\/public_html/,
    ]) {
      expect(lines.some((l) => step.test(l)), String(step)).toBe(true);
    }
    expect(JSON.stringify(job.getEvents())).not.toContain(PASSWORD);
  });

  it('a stored secret: its source is logged (T97 shape), never its value', async () => {
    vi.spyOn(defaultSecretResolver, 'resolve').mockResolvedValue(PASSWORD);
    const job = enqueueFtpConnectionTest(new JobManager(), plainHost({ secretRef: 'keychain:navette.ftp/u@127.0.0.1:21' }), options({ password: undefined }));
    const snap = await job.done;
    expect(snap.status).toBe('succeeded');
    expect(logs(job.getEvents()).some((l) => /Password: from the Keychain/.test(l))).toBe(true);
    expect(JSON.stringify(job.getEvents())).not.toContain(PASSWORD);
  });

  it('a failed test fails the job with the error (logged), never the password', async () => {
    const wrong = 'Wr0ng-Ftp-Password-Never-Logged';
    const job = enqueueFtpConnectionTest(new JobManager(), plainHost(), options({ password: wrong }));
    const snap = await job.done;
    expect(snap.status).toBe('failed');
    expect(snap.error).toMatchObject({ code: 'FTP_AUTH_FAILED' });
    expect(logs(job.getEvents()).some((l) => /FTP_AUTH_FAILED/.test(l))).toBe(true);
    const all = JSON.stringify([job.getEvents(), snap]);
    expect(all).not.toContain(wrong);
    expect(all).not.toContain(PASSWORD);
  });

  it('its key never waits for a site job', async () => {
    const jobs = new JobManager();
    let release!: () => void;
    const site = jobs.enqueue('site.sync', () => new Promise<void>((resolve) => (release = resolve)), { exclusiveKey: siteJobKey('site-1') });
    const test = enqueueFtpConnectionTest(jobs, plainHost(), options());
    expect((await test.done).status).toBe('succeeded');
    expect(site.status).toBe('running');
    release();
    await site.done;
  });
});
