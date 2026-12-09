/*
 * T97: a login refused by the host evicts the host's secret reference from the in-memory secret cache, so
 * the next connection reads 1Password again (the cached value may be stale or from the wrong account).
 * FtpTransport against the in-process FTP server, SftpTransport over a stub session, both resolving through
 * a SecretResolver whose `op` is the fake one (test/helpers/fake-secret-tools.ts). Only authentication
 * failures evict.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSecretResolver, FtpTransport, NavetteError, SftpTransport } from '../src/index.js';
import type { Environment, FtpHost, SecretResolver, SftpConnectOptions, SftpHost, SftpSession } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { createFakeSecretTools } from './helpers/fake-secret-tools.js';
import type { FakeSecretTools } from './helpers/fake-secret-tools.js';
import { startMiniFtpServer } from './helpers/mini-ftp-server.js';
import type { MiniFtpServer } from './helpers/mini-ftp-server.js';

const PASSWORD = 'Ftp-Right-Password-T97';
const STALE = 'Ftp-Stale-Password-T97';
const REF = 'op://Hosting/Example FTP/password?account=my';
const OP_READ = 'read --account my --no-newline op://Hosting/Example FTP/password';

let base: string;
let tools: FakeSecretTools;
let secretFile: string;
let resolver: SecretResolver;

beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'navette-secret-evict-'));
  await mkdir(path.join(base, 'remote', 'public_html'), { recursive: true });
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});
beforeEach(async () => {
  tools = await createFakeSecretTools();
  secretFile = path.join(tools.dir, 'value');
  // `op read` prints the content of secretFile: the test edits the "1Password item" between attempts.
  resolver = createSecretResolver({ env: tools.env({ FAKE_OP_MODE: 'file', FAKE_SECRET_FILE: secretFile }), fallbackDirs: { op: [], security: [] } });
});
afterEach(async () => {
  await tools.cleanup();
});

describe('FtpTransport: a refused login (530) evicts the secret reference', () => {
  let srv: MiniFtpServer;
  beforeAll(async () => {
    srv = await startMiniFtpServer({ root: path.join(base, 'remote'), user: 'ftpuser', password: PASSWORD, security: 'plain', mlsd: true });
  });
  afterAll(async () => {
    await srv.close();
  });

  const env = (port: number): Environment => {
    const host: FtpHost = {
      type: 'ftp',
      host: '127.0.0.1',
      port,
      user: 'ftpuser',
      root: '/public_html',
      secretRef: REF,
      publicUrl: 'https://staging.example.test',
      security: 'plain',
      allowInsecureFtp: true,
    };
    return { id: 'env-ftp', name: 'staging', host };
  };
  const transport = (port = srv.port): FtpTransport =>
    new FtpTransport(env(port), { home: base, bridgeJournalFile: path.join(base, 'ftp_bridges.json'), secretResolver: resolver, timeoutMs: 5000 });

  it('530 with a stale value, the item is fixed, the next attempt reads 1Password again and logs in', async () => {
    await writeFile(secretFile, STALE);
    const first = transport();
    await expect(first.connect(createTestContext())).rejects.toMatchObject({ code: 'FTP_AUTH_FAILED' });
    await first.close();

    await writeFile(secretFile, PASSWORD);
    const second = transport();
    await second.connect(createTestContext()); // would be 530 again with the cached stale value
    await second.close();
    expect(await tools.calls()).toEqual([OP_READ, OP_READ]);

    // a successful login keeps the value cached
    const third = transport();
    await third.connect(createTestContext());
    await third.close();
    expect(await tools.calls()).toHaveLength(2);
  });

  it('the same transport retries with a fresh value too', async () => {
    await writeFile(secretFile, STALE);
    const t = transport();
    try {
      await expect(t.connect(createTestContext())).rejects.toMatchObject({ code: 'FTP_AUTH_FAILED' });
      await writeFile(secretFile, PASSWORD);
      await t.connect(createTestContext());
    } finally {
      await t.close();
    }
    expect(await tools.calls()).toEqual([OP_READ, OP_READ]);
  });

  it('a connection failure that is not about the login keeps the cached value', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));

    await writeFile(secretFile, PASSWORD);
    for (let i = 0; i < 2; i++) {
      const t = transport(port);
      await expect(t.connect(createTestContext())).rejects.toMatchObject({ code: 'FTP_CONNECT_FAILED' });
      await t.close();
    }
    expect(await tools.calls()).toEqual([OP_READ]);
  });
});

describe('SftpTransport: an authentication failure evicts the secret reference', () => {
  const host: SftpHost = {
    type: 'sftp',
    host: '127.0.0.1',
    port: 2299,
    user: 'deploy',
    root: '/var/www/site',
    secretRef: REF,
    publicUrl: 'https://staging.example.test',
  };
  const env: Environment = { id: 'env-sftp', name: 'staging', host };

  it('SFTP_AUTH_FAILED evicts; SFTP_CONNECT_FAILED does not', async () => {
    const tried: string[] = [];
    const failures = [
      new NavetteError('SFTP_AUTH_FAILED', 'deploy@127.0.0.1:2299: authentication failed (check the password)'),
      new NavetteError('SFTP_CONNECT_FAILED', 'Cannot connect to deploy@127.0.0.1:2299: connection reset'),
      new NavetteError('SFTP_CONNECT_FAILED', 'Cannot connect to deploy@127.0.0.1:2299: connection reset'),
      new NavetteError('SFTP_CONNECT_FAILED', 'Cannot connect to deploy@127.0.0.1:2299: connection reset'),
    ];
    const openSession = (o: SftpConnectOptions): Promise<SftpSession> => {
      tried.push(o.password);
      return Promise.reject(failures.shift()!);
    };
    const transport = (): SftpTransport => new SftpTransport(env, { home: base, secretResolver: resolver, openSession });

    await writeFile(secretFile, STALE);
    const t = transport();
    await expect(t.connect(createTestContext())).rejects.toMatchObject({ code: 'SFTP_AUTH_FAILED' });
    await writeFile(secretFile, PASSWORD);
    await expect(t.connect(createTestContext())).rejects.toMatchObject({ code: 'SFTP_CONNECT_FAILED' });
    await expect(t.connect(createTestContext())).rejects.toMatchObject({ code: 'SFTP_CONNECT_FAILED' });
    await t.close();
    const other = transport();
    await expect(other.connect(createTestContext())).rejects.toMatchObject({ code: 'SFTP_CONNECT_FAILED' });
    await other.close();

    expect(tried).toEqual([STALE, PASSWORD, PASSWORD, PASSWORD]);
    expect(await tools.calls()).toEqual([OP_READ, OP_READ]);
  });
});
