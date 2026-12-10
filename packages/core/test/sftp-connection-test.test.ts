/*
 * testSftpConnection against an in-process ssh2 server whose SFTP side serves a temp directory (stat/lstat
 * only, every request recorded): pre-connect rules, password sources, host key pinning, root inspection,
 * timeouts/abort, and that nothing but read requests reaches the server.
 */
import { mkdir, mkdtemp, readFile, rm, stat, lstat, writeFile } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import type { AddressInfo, Server as NetServer, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSecretResolver,
  defaultSecretResolver,
  enqueueSftpConnectionTest,
  hostKeyFingerprint,
  JobManager,
  SecretError,
  serializeError,
  SFTP_TEST_JOB_KIND,
  siteJobKey,
  SftpSession,
  testSftpConnection,
} from '../src/index.js';
import type { JobEvent, SftpConnectionTestOptions, SftpTestHost } from '../src/index.js';
import { createFakeSecretTools } from './helpers/fake-secret-tools.js';
import type { FakeSecretTools } from './helpers/fake-secret-tools.js';
import { testCtx } from './helpers/ctx.js';
import { TEST_HOST_KEY_PRIVATE } from './helpers/test-host-key.js';

interface ServerSftp {
  on(event: string, fn: (reqid: number, p: string) => void): void;
  emit(event: string, ...args: unknown[]): boolean;
  attrs(reqid: number, attrs: { mode: number; uid: number; gid: number; size: number; atime: number; mtime: number }): void;
  status(reqid: number, code: number): void;
}
interface AuthCtx {
  method: string;
  password?: string;
  accept(): void;
  reject(methods?: string[]): void;
}
interface ServerClient {
  on(event: 'authentication', fn: (ctx: AuthCtx) => void): void;
  on(event: 'session', fn: (accept: () => { on(event: 'sftp', fn: (accept: () => ServerSftp) => void): void }) => void): void;
  on(event: 'error' | 'ready' | 'close', fn: () => void): void;
}
interface Ssh2Server {
  listen(port: number, host: string, cb: () => void): void;
  address(): AddressInfo;
  close(cb?: () => void): void;
}
const ssh2 = createRequire(import.meta.url)('ssh2') as {
  Server: new (cfg: { hostKeys: string[] }, onClient: (client: ServerClient) => void) => Ssh2Server;
  utils: {
    parseKey(key: string): { getPublicSSH(): Buffer } | Error;
    sftp: { STATUS_CODE: { NO_SUCH_FILE: number } };
  };
};

const PASSWORD = 'Corr3ct-Horse-Battery-Staple';
const WRONG = 'Wr0ng-Password-Never-Printed';
/** Also accepted by the server: a password whose surrounding whitespace is part of it. */
const PADDED = ` ${PASSWORD}\t`;
const READ_ONLY_REQUESTS = new Set(['STAT', 'LSTAT', 'FSTAT', 'OPENDIR', 'READDIR', 'CLOSE', 'REALPATH']);

let dir: string;
let fsRoot: string;
let server: Ssh2Server | undefined;
let port: number;
let fingerprint: string;
let openClients = 0;
/** Every SFTP request the server received (`<TYPE> <path>`). */
const requests: string[] = [];

let silent: NetServer | undefined;
let silentPort: number;
const silentSockets = new Set<Socket>();

/** SFTP path → local path, clamped to fsRoot (a chroot). */
const local = (p: string): string => path.join(fsRoot, path.posix.normalize(`/${p}`));
const attrsOf = (st: Stats) => ({
  mode: st.mode,
  uid: st.uid,
  gid: st.gid,
  size: st.size,
  atime: Math.floor(st.atimeMs / 1000),
  mtime: Math.floor(st.mtimeMs / 1000),
});

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-sftp-conntest-'));
  fsRoot = path.join(dir, 'remote');
  await mkdir(path.join(fsRoot, 'wp/wp-includes'), { recursive: true });
  await mkdir(path.join(fsRoot, 'wp/wp-content'), { recursive: true });
  await writeFile(path.join(fsRoot, 'wp/wp-config.php'), '<?php // fictional\n');
  await mkdir(path.join(fsRoot, 'site/public/wp-includes'), { recursive: true });
  await mkdir(path.join(fsRoot, 'site/public/wp-content'), { recursive: true });
  await writeFile(path.join(fsRoot, 'site/wp-config.php'), '<?php // one level up\n');
  await mkdir(path.join(fsRoot, 'partial/wp-content'), { recursive: true });
  await writeFile(path.join(fsRoot, 'partial/wp-includes'), 'a file, not a directory');
  await writeFile(path.join(fsRoot, 'partial/wp-config.php'), '<?php\n');
  await mkdir(path.join(fsRoot, 'empty'));
  await writeFile(path.join(fsRoot, 'file.txt'), 'not a directory');

  const parsed = ssh2.utils.parseKey(TEST_HOST_KEY_PRIVATE);
  if (parsed instanceof Error) throw parsed;
  fingerprint = hostKeyFingerprint(parsed.getPublicSSH());
  const { NO_SUCH_FILE } = ssh2.utils.sftp.STATUS_CODE;
  server = new ssh2.Server({ hostKeys: [TEST_HOST_KEY_PRIVATE] }, (client) => {
    openClients++;
    client.on('close', () => openClients--);
    client.on('error', () => undefined);
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && (ctx.password === PASSWORD || ctx.password === PADDED)) ctx.accept();
      else ctx.reject(['password']);
    });
    client.on('session', (accept) =>
      accept().on('sftp', (acceptSftp) => {
        const sftp = acceptSftp();
        const emit = sftp.emit.bind(sftp);
        sftp.emit = (event: string, ...args: unknown[]): boolean => {
          if (/^[A-Z_]+$/.test(event)) requests.push(`${event} ${typeof args[1] === 'string' ? args[1] : ''}`.trim());
          return emit(event, ...args);
        };
        const answer = (fn: (p: string) => Promise<Stats>) => (reqid: number, p: string) => {
          if (p.endsWith('/stall')) return; // never answered (timeout during the root check)
          fn(local(p)).then(
            (st) => sftp.attrs(reqid, attrsOf(st)),
            () => sftp.status(reqid, NO_SUCH_FILE),
          );
        };
        sftp.on('STAT', answer((p) => stat(p)));
        sftp.on('LSTAT', answer((p) => lstat(p)));
        // anything else (OPEN, MKDIR, REMOVE, RENAME, SETSTAT...) is refused by ssh2 as OP_UNSUPPORTED and recorded
      }),
    );
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  port = server.address().port;

  // Accepts TCP connections and never says anything (handshake timeout).
  silent = createServer((socket) => {
    silentSockets.add(socket);
    socket.on('close', () => silentSockets.delete(socket));
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => silent!.listen(0, '127.0.0.1', resolve));
  silentPort = (silent.address() as AddressInfo).port;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await vi.waitFor(() => expect(openClients).toBe(0), { timeout: 5_000 }); // every session was closed
});

afterAll(async () => {
  expect([...new Set(requests.map((r) => r.split(' ')[0]))].filter((t) => !READ_ONLY_REQUESTS.has(t!))).toEqual([]);
  for (const s of silentSockets) s.destroy();
  if (silent) await new Promise<void>((resolve) => silent!.close(() => resolve()));
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

let n = 0;
const knownHosts = (): string => path.join(dir, `known-${++n}.json`);
const sftpHost = (over: Partial<SftpTestHost> = {}): SftpTestHost => ({
  type: 'sftp',
  host: '127.0.0.1',
  port,
  user: 'u',
  root: '/wp',
  publicUrl: 'https://staging.example.test',
  ...over,
});
const options = (over: Partial<SftpConnectionTestOptions> = {}): SftpConnectionTestOptions => ({
  knownHostsFile: knownHosts(),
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
/** Neither the message, the cause chain nor the serialized error mentions the password. */
const expectNoSecret = (err: unknown, ...secrets: string[]): void => {
  const texts = [JSON.stringify(serializeError(err, { includeStack: true }))];
  for (let e: unknown = err; e instanceof Error; e = e.cause) texts.push(e.message, String(e));
  for (const s of secrets) for (const t of texts) expect(t).not.toContain(s);
};

describe('testSftpConnection: before connecting', () => {
  const spies = () => ({ open: vi.spyOn(SftpSession, 'open'), resolve: vi.spyOn(defaultSecretResolver, 'resolve') });

  it('refuses an unsafe root (same rule as the transport) without connecting or resolving the password', async () => {
    const s = spies();
    for (const root of ['/var/www/../etc', '/..', 'public_html']) {
      const err = await failure(testSftpConnection(sftpHost({ root, secretRef: 'keychain:navette.sftp/u@127.0.0.1:22' }), options({ password: undefined })));
      expect(err).toMatchObject({ code: 'SFTP_UNSAFE_ROOT' });
    }
    expect(s.open).not.toHaveBeenCalled();
    expect(s.resolve).not.toHaveBeenCalled();
  });

  it('refuses plain HTTP on a protected environment, even when the host allows it', async () => {
    const s = spies();
    for (const allowInsecureHttp of [undefined, true]) {
      const host = sftpHost({ publicUrl: 'http://prod.example.test', ...(allowInsecureHttp ? { allowInsecureHttp } : {}) });
      const err = await failure(testSftpConnection(host, options({ protected: true })));
      expect(err).toMatchObject({ code: 'SFTP_INSECURE_HTTP' });
      expect(err.message).toMatch(/protected environment/);
      expectNoSecret(err, PASSWORD);
    }
    expect(s.open).not.toHaveBeenCalled();
  });

  it('refuses plain HTTP on an unprotected environment unless the host sets allowInsecureHttp', async () => {
    const s = spies();
    const err = await failure(testSftpConnection(sftpHost({ publicUrl: 'http://staging.example.test' }), options()));
    expect(err).toMatchObject({ code: 'SFTP_INSECURE_HTTP' });
    expect(err.message).toMatch(/allow insecure HTTP for this host/);
    expect(s.open).not.toHaveBeenCalled();
    s.open.mockRestore();

    const ok = await testSftpConnection(sftpHost({ publicUrl: 'http://staging.example.test', allowInsecureHttp: true }), options());
    expect(ok.root.exists).toBe(true);
  });

  it('allows loopback HTTP, even for a protected environment', async () => {
    for (const publicUrl of ['http://localhost:8082', 'http://127.0.0.1', 'http://[::1]:8080', 'http://site.localhost']) {
      const ok = await testSftpConnection(sftpHost({ publicUrl }), options({ protected: true }));
      expect(ok.root.looksLikeWordPress).toBe(true);
    }
  });

  it('needs a password or a secret reference (SECRET_REF_INVALID)', async () => {
    const s = spies();
    for (const password of [undefined, '']) {
      const err = await failure(testSftpConnection(sftpHost(), options({ password })));
      expect(err).toMatchObject({ code: 'SECRET_REF_INVALID' });
      expect(err).toBeInstanceOf(SecretError);
      expect(err.message).toContain('u@127.0.0.1');
    }
    expect(s.open).not.toHaveBeenCalled();
  });

  it('does not connect when the signal is already aborted', async () => {
    const s = spies();
    const err = await failure(testSftpConnection(sftpHost(), options({ signal: AbortSignal.abort() })));
    expect(err).toMatchObject({ code: 'SFTP_CONNECT_FAILED' });
    expect(s.open).not.toHaveBeenCalled();
  });
});

describe('testSftpConnection: password sources', () => {
  it('uses the typed password before the secret reference', async () => {
    const resolve = vi.spyOn(defaultSecretResolver, 'resolve');
    const res = await testSftpConnection(sftpHost({ secretRef: 'keychain:navette.sftp/u@127.0.0.1:22' }), options());
    expect(res.root.exists).toBe(true);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('resolves host.secretRef when no password is given', async () => {
    const resolve = vi.spyOn(defaultSecretResolver, 'resolve').mockResolvedValue(PASSWORD);
    const ref = 'keychain:navette.sftp/u@127.0.0.1:22';
    const res = await testSftpConnection(sftpHost({ secretRef: ref }), options({ password: undefined }));
    expect(resolve).toHaveBeenCalledWith(ref, { fresh: true, allowEmpty: true });
    expect(JSON.stringify(res)).not.toContain(PASSWORD);
    expect(res.secret).toStrictEqual({ provider: 'keychain', value: 'ok' });
  });

  it('lets SECRET_* errors through unchanged', async () => {
    const open = vi.spyOn(SftpSession, 'open');
    const notFound = new SecretError('SECRET_NOT_FOUND', 'No Keychain item');
    vi.spyOn(defaultSecretResolver, 'resolve').mockRejectedValueOnce(notFound);
    await expect(testSftpConnection(sftpHost({ secretRef: 'keychain:navette.sftp/missing' }), options({ password: undefined }))).rejects.toBe(notFound);
    vi.restoreAllMocks();
    const invalid = await failure(testSftpConnection(sftpHost({ secretRef: 'not-a-reference' }), options({ password: undefined })));
    expect(invalid).toMatchObject({ code: 'SECRET_REF_INVALID' });
    expect(open).not.toHaveBeenCalled();
  });

  it('a wrong password gives SFTP_AUTH_FAILED and never appears in the error', async () => {
    const err = await failure(testSftpConnection(sftpHost(), options({ password: WRONG })));
    expect(err).toMatchObject({ code: 'SFTP_AUTH_FAILED' });
    expectNoSecret(err, WRONG);
  });
});

describe('testSftpConnection: the secret used (T97)', () => {
  const REF = 'op://Hosting/Example SFTP/password?account=example.1password.com';
  const OP_READ = 'read --account example.1password.com --no-newline op://Hosting/Example SFTP/password';
  const KEYCHAIN_REF = 'keychain:navette.sftp/u@127.0.0.1:22';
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
  const keychainItem = (value: string): Promise<void> => writeFile(path.join(tools.store, 'navette.sftp.u@127.0.0.1:22'), value);

  it('always reads 1Password again and reports the provider and the account', async () => {
    const r = fakeSecrets({ FAKE_OP_MODE: 'ok' });
    await r.resolve(REF); // cached by an earlier push
    for (let i = 0; i < 2; i++) {
      const res = await testSftpConnection(sftpHost({ secretRef: REF }), options({ password: undefined }));
      expect(res.secret).toStrictEqual({ provider: '1password', account: 'example.1password.com', value: 'ok' });
      expect(JSON.stringify(res)).not.toContain(PASSWORD);
    }
    expect(await tools.calls()).toEqual([OP_READ, OP_READ, OP_READ]);
  });

  it('surrounding whitespace is reported and the test still runs (typed, 1Password, Keychain)', async () => {
    fakeSecrets({ FAKE_OP_MODE: 'ok', FAKE_SECRET: PADDED });
    const typed = await testSftpConnection(sftpHost(), options({ password: PADDED }));
    expect(typed.secret).toStrictEqual({ provider: 'typed', value: 'surrounding-whitespace' });
    const op = await testSftpConnection(sftpHost({ secretRef: 'op://Hosting/Example SFTP/password' }), options({ password: undefined }));
    expect(op.secret).toStrictEqual({ provider: '1password', value: 'surrounding-whitespace' });
    expect(op.root.looksLikeWordPress).toBe(true);
    await keychainItem(PADDED);
    const keychain = await testSftpConnection(sftpHost({ secretRef: KEYCHAIN_REF }), options({ password: undefined }));
    expect(keychain.secret).toStrictEqual({ provider: 'keychain', value: 'surrounding-whitespace' });
    for (const res of [typed, op, keychain]) expect(JSON.stringify(res)).not.toContain(PASSWORD);
  });

  it('a refused login carries details.secret (the wrong value is never shown)', async () => {
    fakeSecrets({ FAKE_OP_MODE: 'ok', FAKE_SECRET: WRONG });
    const err = await failure(testSftpConnection(sftpHost({ secretRef: REF }), options({ password: undefined })));
    expect(err).toMatchObject({ code: 'SFTP_AUTH_FAILED', details: { secret: { provider: '1password', account: 'example.1password.com', value: 'ok' } } });
    expectNoSecret(err, WRONG);
  });

  it('an empty value: SECRET_NOT_FOUND with details.secret, and no connection is attempted', async () => {
    fakeSecrets({ FAKE_OP_MODE: 'empty' });
    const open = vi.spyOn(SftpSession, 'open');
    const err = await failure(testSftpConnection(sftpHost({ secretRef: REF }), options({ password: undefined })));
    expect(err).toMatchObject({ code: 'SECRET_NOT_FOUND', details: { secret: { provider: '1password', account: 'example.1password.com', value: 'empty' } } });
    await keychainItem('');
    const empty = await failure(testSftpConnection(sftpHost({ secretRef: KEYCHAIN_REF }), options({ password: undefined })));
    expect(empty).toMatchObject({ code: 'SECRET_NOT_FOUND', details: { secret: { provider: 'keychain', value: 'empty' } } });
    expect(open).not.toHaveBeenCalled();
  });
});

describe('testSftpConnection: host key', () => {
  it('pins a new key under TOFU, then reports it as known', async () => {
    const file = knownHosts();
    const first = await testSftpConnection(sftpHost(), options({ knownHostsFile: file }));
    expect(first.hostKey).toEqual({ fingerprint, pinned: 'new' });
    const pins = JSON.parse(await readFile(file, 'utf8')) as { hosts: Record<string, { fingerprint: string }> };
    expect(pins.hosts[`[127.0.0.1]:${port}`]?.fingerprint).toBe(fingerprint);
    const second = await testSftpConnection(sftpHost(), options({ knownHostsFile: file }));
    expect(second.hostKey).toEqual({ fingerprint, pinned: 'known' });
    expect(JSON.stringify([first, second])).not.toContain(PASSWORD);
  });

  it('a changed key gives SFTP_HOSTKEY_MISMATCH with both fingerprints; the pin is kept', async () => {
    const file = knownHosts();
    const pinned = { version: 1, hosts: { [`[127.0.0.1]:${port}`]: { fingerprint: 'SHA256:pinnedBeforeReinstall', addedAt: '2026-01-01T00:00:00.000Z' } } };
    await writeFile(file, JSON.stringify(pinned));
    const err = await failure(testSftpConnection(sftpHost(), options({ knownHostsFile: file })));
    expect(err).toMatchObject({
      code: 'SFTP_HOSTKEY_MISMATCH',
      details: { host: '127.0.0.1', port, expectedFingerprint: 'SHA256:pinnedBeforeReinstall', actualFingerprint: fingerprint },
    });
    expectNoSecret(err, PASSWORD);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(pinned);
  });

  it('strict policy: an unknown key gives SFTP_HOSTKEY_UNKNOWN and nothing is pinned', async () => {
    const file = knownHosts();
    const err = await failure(testSftpConnection(sftpHost(), options({ knownHostsFile: file, hostKeyPolicy: 'strict' })));
    expect(err).toMatchObject({ code: 'SFTP_HOSTKEY_UNKNOWN', details: { host: '127.0.0.1', port, actualFingerprint: fingerprint } });
    await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('an unreadable known-hosts file gives SFTP_KNOWN_HOSTS_INVALID', async () => {
    const file = knownHosts();
    await writeFile(file, '{ not json');
    await expect(testSftpConnection(sftpHost(), options({ knownHostsFile: file }))).rejects.toMatchObject({ code: 'SFTP_KNOWN_HOSTS_INVALID' });
  });
});

describe('testSftpConnection: root', () => {
  const root = async (r: string) => (await testSftpConnection(sftpHost({ root: r }), options())).root;

  it('a WordPress root', async () => {
    expect(await root('/wp')).toEqual({ path: '/wp', exists: true, looksLikeWordPress: true, found: ['wp-config.php', 'wp-includes', 'wp-content'] });
  });

  it('normalizes the root (no trailing slash)', async () => {
    expect((await root('/wp//')).path).toBe('/wp');
  });

  it('wp-config.php one level up counts', async () => {
    expect(await root('/site/public')).toEqual({
      path: '/site/public',
      exists: true,
      looksLikeWordPress: true,
      found: ['../wp-config.php', 'wp-includes', 'wp-content'],
    });
  });

  it('a missing root is a result, not an error', async () => {
    expect(await root('/nope/public_html')).toEqual({ path: '/nope/public_html', exists: false, looksLikeWordPress: false, found: [] });
  });

  it('a root that is a file', async () => {
    expect(await root('/file.txt')).toEqual({ path: '/file.txt', exists: true, looksLikeWordPress: false, found: [] });
  });

  it('markers must have the right kind; an empty directory is not WordPress', async () => {
    expect(await root('/partial')).toEqual({ path: '/partial', exists: true, looksLikeWordPress: false, found: ['wp-config.php', 'wp-content'] });
    expect(await root('/empty')).toEqual({ path: '/empty', exists: true, looksLikeWordPress: false, found: [] });
  });

  it('skips the parent check for /', async () => {
    const before = requests.length;
    expect(await root('/')).toEqual({ path: '/', exists: true, looksLikeWordPress: false, found: [] });
    expect(requests.slice(before)).toEqual(expect.arrayContaining(['STAT /', 'STAT /wp-config.php', 'STAT /wp-includes', 'STAT /wp-content']));
    expect(requests.slice(before)).toHaveLength(4);
  });

  it('only reads: stat requests, nothing else', async () => {
    const before = requests.length;
    await root('/site/public');
    expect(requests.slice(before).sort()).toEqual(
      ['STAT /site/public', 'STAT /site/public/wp-config.php', 'STAT /site/wp-config.php', 'STAT /site/public/wp-includes', 'STAT /site/public/wp-content'].sort(),
    );
  });
});

describe('testSftpConnection: timeouts and cancel', () => {
  it('a server that never answers gives SFTP_CONNECT_FAILED after timeoutMs', async () => {
    const t0 = Date.now();
    const err = await failure(testSftpConnection(sftpHost({ port: silentPort }), options({ timeoutMs: 300 })));
    expect(err).toMatchObject({ code: 'SFTP_CONNECT_FAILED' });
    expect(Date.now() - t0).toBeLessThan(5_000);
    expectNoSecret(err, PASSWORD);
  });

  it('a root check that never completes is bounded by the same budget, and the session is closed', async () => {
    const err = await failure(testSftpConnection(sftpHost({ root: '/stall' }), options({ timeoutMs: 1_500 })));
    expect(err).toMatchObject({ code: 'SFTP_CONNECT_FAILED' });
    expect(err.message).toMatch(/no answer within 1\.5 s/);
  });

  it('aborting during the handshake gives SFTP_CONNECT_FAILED', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    const err = await failure(testSftpConnection(sftpHost({ port: silentPort }), options({ signal: ac.signal })));
    expect(err).toMatchObject({ code: 'SFTP_CONNECT_FAILED' });
    expect(err.message).toMatch(/cancelled/);
  });

  it('a refused connection gives SFTP_CONNECT_FAILED', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const freePort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    await expect(testSftpConnection(sftpHost({ port: freePort }), options())).rejects.toMatchObject({ code: 'SFTP_CONNECT_FAILED' });
  });
});

describe('testSftpConnection: ctx steps (T114)', () => {
  it('logs one line per step (public URL, connect, host key, login, root) via ctx.info, and never the password', async () => {
    const ctx = testCtx();
    const res = await testSftpConnection(sftpHost(), options({ knownHostsFile: knownHosts() }), ctx);
    expect(res.root.looksLikeWordPress).toBe(true);
    for (const step of [/Public URL: https:\/\/staging\.example\.test/, /Connecting to u@127\.0\.0\.1:\d+/, /Host key .*: pinned on first use/, /Logged in as u/, /Password: typed/, /WordPress markers in \/wp/]) {
      expect(ctx.lines.some((l) => step.test(l)), String(step)).toBe(true);
    }
    expect(JSON.stringify(ctx.lines)).not.toContain(PASSWORD);
  });

  it('a known (already pinned) host key is logged as matching, not as a new pin', async () => {
    const file = knownHosts();
    await testSftpConnection(sftpHost(), options({ knownHostsFile: file }));
    const ctx = testCtx();
    await testSftpConnection(sftpHost(), options({ knownHostsFile: file }), ctx);
    expect(ctx.lines.some((l) => /Host key .*: matches the pinned key/.test(l))).toBe(true);
  });

  it('callers without ctx behave as today (no throw, same result shape)', async () => {
    const res = await testSftpConnection(sftpHost(), options({ knownHostsFile: knownHosts() }));
    expect(res.root.looksLikeWordPress).toBe(true);
  });
});

describe('testSftpConnection: job log (T114)', () => {
  const logs = (events: JobEvent[]): string[] => events.flatMap((e) => (e.type === 'log' ? [e.message] : []));

  it('enqueueSftpConnectionTest: kind sftp.test, title, one log line per step, the result, never the password', async () => {
    const jobs = new JobManager();
    const job = enqueueSftpConnectionTest(jobs, sftpHost(), options({ knownHostsFile: knownHosts() }));
    expect(SFTP_TEST_JOB_KIND).toBe('sftp.test');
    expect(job.kind).toBe('sftp.test');
    expect(job.title).toBe(`Test SFTP connection to u@127.0.0.1:${port}`);
    const snap = await job.done;
    expect(snap.status).toBe('succeeded');
    expect(snap.result).toMatchObject({ hostKey: { pinned: 'new' }, root: { path: '/wp', looksLikeWordPress: true }, secret: { provider: 'typed', value: 'ok' } });
    const lines = logs(job.getEvents());
    for (const step of [/Public URL: https:\/\/staging\.example\.test/, /Connecting to u@127\.0\.0\.1:\d+/, /Host key .*: pinned on first use/, /Logged in as u/, /Password: typed/]) {
      expect(lines.some((l) => step.test(l)), String(step)).toBe(true);
    }
    expect(JSON.stringify(job.getEvents())).not.toContain(PASSWORD);
  });

  it('a stored secret: its source is logged (T97 shape), never its value', async () => {
    vi.spyOn(defaultSecretResolver, 'resolve').mockResolvedValue(PASSWORD);
    const job = enqueueSftpConnectionTest(
      new JobManager(),
      sftpHost({ secretRef: `keychain:navette.sftp/u@127.0.0.1:${port}` }),
      options({ knownHostsFile: knownHosts(), password: undefined }),
    );
    const snap = await job.done;
    expect(snap.status).toBe('succeeded');
    expect(logs(job.getEvents()).some((l) => /Password: from the Keychain/.test(l))).toBe(true);
    expect(JSON.stringify(job.getEvents())).not.toContain(PASSWORD);
  });

  it('a failed test fails the job with the error (logged), never the password', async () => {
    const wrong = 'Wr0ng-Sftp-Password-Never-Logged';
    const job = enqueueSftpConnectionTest(new JobManager(), sftpHost(), options({ knownHostsFile: knownHosts(), password: wrong }));
    const snap = await job.done;
    expect(snap.status).toBe('failed');
    expect(snap.error).toMatchObject({ code: 'SFTP_AUTH_FAILED' });
    expect(logs(job.getEvents()).some((l) => /SFTP_AUTH_FAILED/.test(l))).toBe(true);
    const all = JSON.stringify([job.getEvents(), snap]);
    expect(all).not.toContain(wrong);
    expect(all).not.toContain(PASSWORD);
  });

  it('its key never waits for a site job', async () => {
    const jobs = new JobManager();
    let release!: () => void;
    const site = jobs.enqueue('site.sync', () => new Promise<void>((resolve) => (release = resolve)), { exclusiveKey: siteJobKey('site-1') });
    const test = enqueueSftpConnectionTest(jobs, sftpHost(), options({ knownHostsFile: knownHosts() }));
    expect((await test.done).status).toBe('succeeded');
    expect(site.status).toBe('running');
    release();
    await site.done;
  });
});
