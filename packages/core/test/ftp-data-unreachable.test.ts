/*
 * T108 criterion 1: a passive data port that cannot be reached (refused, or no answer at all) fails fast
 * as FTP_DATA_UNREACHABLE { host, port, security } with plain text, in a plan, a sync and the connection
 * test alike; basic-ftp's raw "None of the available transfer strategies work" never reaches the user.
 * T120: under FTPS the details gain `hint: 'plain-ftp-possible'` (never under plain FTP), and nothing ever
 * retries without TLS.
 * In-process FTP server (test/helpers/mini-ftp-server.ts) advertising passive ports nothing answers on.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  FTP_DATA_CONNECT_TIMEOUT_MS,
  ftpDataUnreachable,
  FtpSession,
  FtpTransport,
  pinFtpTlsCertificate,
  planSync,
  SiteSchema,
  SYNC_STEP_TIMEOUTS_MS,
  testFtpConnection,
  transportDataFile,
} from '../src/index.js';
import type { Environment, FtpHost, FtpTransportOptions, Site } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { FakeLocal } from './helpers/fake-sync.js';
import { makeSelfSignedCert, startMiniFtpServer } from './helpers/mini-ftp-server.js';
import type { MiniFtpServer, TestCert } from './helpers/mini-ftp-server.js';

const PASSWORD = 'Data-Port-Test-Pw';
/** A port Socket#connect never completes on (SYN dropped), see blackhole(). */
const BLACKHOLE_PORT = 1;
const DATA_TIMEOUT_MS = 300;
const PLAIN_MESSAGE =
  "The server accepted the login but its transfer ports can't be reached over FTP. This is usually the host's firewall: ask them to open the passive port range for FTPS, or use SFTP.";
const FTPS_MESSAGE =
  "The server accepted the login but its transfer ports can't be reached over encrypted FTP. This is usually the host's firewall: ask them to open the passive port range for FTPS, or use SFTP.";

let base: string;
let remoteFs: string;
let localDir: string;
let refusedPort: number;
let cert: TestCert | undefined;
const servers: MiniFtpServer[] = [];

/** A local port nothing listens on (connect: ECONNREFUSED). */
async function closedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 0));
    });
  });
}

/** Connections to BLACKHOLE_PORT never complete (no SYN-ACK, no error): the client's own timeout must end them. */
function blackhole(): void {
  const connect = Object.getOwnPropertyDescriptor(Socket.prototype, 'connect')!.value as (this: Socket, ...a: unknown[]) => Socket;
  vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (this: Socket, ...args: unknown[]) {
    const o = args[0] as { port?: unknown } | undefined;
    if (o && typeof o === 'object' && Number(o.port) === BLACKHOLE_PORT) return this;
    return connect.apply(this, args);
  });
}

/** A server whose EPSV and PASV both advertise `port` (nothing listening there). */
async function unreachableServer(port: number, security: 'plain' | 'explicit' | 'implicit' = 'plain'): Promise<MiniFtpServer> {
  const srv = await startMiniFtpServer({
    root: remoteFs,
    user: 'u',
    password: PASSWORD,
    security,
    ...(cert ? { cert } : {}),
    mlsd: true,
    mdtm: true,
    mfmt: true,
    chmod: true,
    pasv: true,
    override: (verb) =>
      verb === 'EPSV' ? `229 Entering Extended Passive Mode (|||${port}|)` : verb === 'PASV' ? `227 Entering Passive Mode (127,0,0,1,${port >> 8},${port & 255})` : undefined,
  });
  servers.push(srv);
  return srv;
}

function ftpEnv(srv: MiniFtpServer, security: 'plain' | 'ftps-explicit' | 'ftps-implicit' = 'plain'): Environment {
  const host: FtpHost = {
    type: 'ftp',
    host: '127.0.0.1',
    port: srv.port,
    user: 'u',
    root: '/public_html',
    secretRef: 'keychain:navette.ftp/u@127.0.0.1:21',
    publicUrl: 'https://staging.example.test',
    security,
    ...(security === 'plain' ? { allowInsecureFtp: true } : {}),
  };
  return { id: 'env-ftp', name: 'staging', host };
}

/** No network for the DB bridge: the server clock read fails (ignored), any bridge request would too. */
const noNetwork: typeof fetch = () => Promise.reject(new TypeError('fetch failed (test: no network)'));

async function transportOpts(extra: Partial<FtpTransportOptions> = {}): Promise<FtpTransportOptions> {
  const home = await mkdtemp(path.join(base, 'home-'));
  return {
    home,
    tlsPinsFile: path.join(base, 'pins.json'),
    secretResolver: { resolve: () => Promise.resolve(PASSWORD) },
    timeoutMs: 10_000,
    dataConnectTimeoutMs: DATA_TIMEOUT_MS,
    fetch: noNetwork,
    ...extra,
  };
}

function expectUnreachable(err: unknown, port: number, security: 'plain' | 'ftps-explicit'): void {
  expect(err).toMatchObject({ code: 'FTP_DATA_UNREACHABLE', details: { host: '127.0.0.1', port, security } });
  expect((err as Error).message).toBe(security === 'plain' ? PLAIN_MESSAGE : FTPS_MESSAGE);
  expect(JSON.stringify({ m: (err as Error).message, d: (err as { details?: unknown }).details })).not.toMatch(/transfer strategies|passive mode:/i);
}

async function failure(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error('expected a failure');
    },
    (err: unknown) => err,
  );
}

beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'navette-ftp-data-unreachable-'));
  remoteFs = path.join(base, 'remote');
  localDir = path.join(base, 'local');
  await mkdir(path.join(remoteFs, 'public_html/wp-content'), { recursive: true });
  await writeFile(path.join(remoteFs, 'public_html/index.php'), '<?php // remote\n');
  await mkdir(path.join(localDir, 'wp-content'), { recursive: true });
  await writeFile(path.join(localDir, 'index.php'), '<?php // local\n');
  await writeFile(path.join(localDir, 'wp-content/new.txt'), 'new');
  refusedPort = await closedPort();
  cert = await makeSelfSignedCert('ftp-wp.test');
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  for (const s of servers) await s.close();
  if (base) await rm(base, { recursive: true, force: true });
});

describe('FtpSession: an unreachable passive data port (T108)', () => {
  it('refused (ECONNREFUSED): FTP_DATA_UNREACHABLE after EPSV and PASV, in plain words; the session stops retrying', async () => {
    const srv = await unreachableServer(refusedPort);
    const session = await FtpSession.open({
      host: '127.0.0.1',
      port: srv.port,
      username: 'u',
      password: PASSWORD,
      security: 'plain',
      tlsPinsFile: path.join(base, 'pins.json'),
      timeoutMs: 10_000,
      dataConnectTimeoutMs: DATA_TIMEOUT_MS,
    });
    try {
      expectUnreachable(await failure(session.list('/public_html')), refusedPort, 'plain');
      expect(srv.commands.filter((c) => c === 'EPSV' || c === 'PASV')).toEqual(['EPSV', 'PASV']);
      // The ports are blocked: the next transfer of this session fails at once, without trying again.
      const t0 = Date.now();
      expectUnreachable(await failure(session.list('/public_html/wp-content')), refusedPort, 'plain');
      expect(Date.now() - t0).toBeLessThan(DATA_TIMEOUT_MS);
      expect(srv.commands.filter((c) => c === 'EPSV' || c === 'PASV')).toHaveLength(2);
      expect(session.alive).toBe(true); // the control connection is fine
    } finally {
      await session.end();
    }
  });

  it('no answer at all (FTPS): each attempt has its own short timeout, then FTP_DATA_UNREACHABLE (encrypted wording)', async () => {
    if (!cert) return; // no openssl: no certificate for the FTPS server
    blackhole();
    const srv = await unreachableServer(BLACKHOLE_PORT, 'explicit');
    const tlsPinsFile = path.join(base, 'pins-ftps.json');
    await pinFtpTlsCertificate(tlsPinsFile, '127.0.0.1', srv.port, cert.fingerprint256);
    const session = await FtpSession.open({
      host: '127.0.0.1',
      port: srv.port,
      username: 'u',
      password: PASSWORD,
      security: 'ftps-explicit',
      tlsPinsFile,
      timeoutMs: 10_000,
      dataConnectTimeoutMs: DATA_TIMEOUT_MS,
    });
    try {
      const t0 = Date.now();
      const err = await failure(session.list('/public_html'));
      const elapsed = Date.now() - t0;
      expectUnreachable(err, BLACKHOLE_PORT, 'ftps-explicit');
      expect(srv.commands).toContain('EPSV');
      expect(srv.commands).toContain('PASV');
      expect(elapsed).toBeGreaterThanOrEqual(2 * DATA_TIMEOUT_MS - 50);
      expect(elapsed).toBeLessThan(2 * DATA_TIMEOUT_MS + 2_000);
    } finally {
      await session.end();
    }
  });

  it('by default, both attempts fit in the per-step timeouts of the steps that open data connections', () => {
    expect(FTP_DATA_CONNECT_TIMEOUT_MS).toBe(15_000);
    for (const step of ['list', 'upload-bridge', 'transfer'] as const) expect(2 * FTP_DATA_CONNECT_TIMEOUT_MS).toBeLessThan(SYNC_STEP_TIMEOUTS_MS[step]);
  });
});

describe('FtpTransport: plan and sync (T108)', () => {
  const spec = (direction: 'push' | 'pull') => ({ direction, localRoot: localDir, filters: [], delete: false });

  it('a files plan (listing) fails with FTP_DATA_UNREACHABLE', async () => {
    const srv = await unreachableServer(refusedPort);
    const t = new FtpTransport(ftpEnv(srv), await transportOpts());
    try {
      expectUnreachable(await failure(t.planFiles(spec('pull'), createTestContext())), refusedPort, 'plain');
    } finally {
      await t.close();
    }
  });

  it('a sync (push and pull transfers) fails with FTP_DATA_UNREACHABLE', async () => {
    blackhole();
    const srv = await unreachableServer(BLACKHOLE_PORT);
    for (const direction of ['push', 'pull'] as const) {
      const t = new FtpTransport(ftpEnv(srv), await transportOpts());
      try {
        expectUnreachable(await failure(t.transferFiles(spec(direction), createTestContext())), BLACKHOLE_PORT, 'plain');
      } finally {
        await t.close();
      }
    }
  });

  it('planSync (files + database): FTP_DATA_UNREACHABLE from the bridge upload, nothing left behind or reported as left behind', async () => {
    const srv = await unreachableServer(refusedPort);
    const env = ftpEnv(srv);
    const site: Site = SiteSchema.parse({
      id: 'site-acme',
      slug: 'acme',
      name: 'Acme',
      root: base,
      docroot: localDir,
      localUrl: 'https://acme.ddev.site:8443',
      runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
      environments: [env],
    });
    const opts = await transportOpts();
    const ctx = createTestContext();
    const t0 = Date.now();
    const err = await failure(
      planSync(
        { siteId: site.id, envId: env.id, direction: 'pull', files: { paths: [] }, db: { mode: 'full' } },
        { site, env: site.environments[0]!, local: new FakeLocal(site, localDir), dataDir: path.join(base, 'data'), transportOptions: { ftp: opts } },
        ctx,
      ),
    );
    expectUnreachable(err, refusedPort, 'plain');
    expect(Date.now() - t0).toBeLessThan(5_000);
    const log = ctx.lines.join('\n');
    expect(log).not.toMatch(/transfer strategies/i);
    expect(log).not.toMatch(/Could not delete the DB bridge/);
    // The upload never started (no data connection): nothing on the server, nothing left in the record.
    expect((await readdir(path.join(remoteFs, 'public_html'))).sort()).toEqual(['index.php', 'wp-content']);
    const journal = await readFile(transportDataFile('ftp_bridges.json', { home: opts.home }), 'utf8').catch(() => '{"endpoints":{}}');
    expect(JSON.parse(journal)).toMatchObject({ endpoints: {} });
  });
});

describe('testFtpConnection (T108)', () => {
  it('an unreachable data port is FTP_DATA_UNREACHABLE within the budget, not a generic timeout', async () => {
    blackhole();
    const srv = await unreachableServer(BLACKHOLE_PORT);
    const t0 = Date.now();
    const err = await failure(
      testFtpConnection(
        { type: 'ftp', host: '127.0.0.1', port: srv.port, user: 'u', root: '/public_html', publicUrl: 'https://staging.example.test', security: 'plain', allowInsecureFtp: true },
        { tlsPinsFile: path.join(base, 'pins.json'), protected: false, password: PASSWORD, timeoutMs: 3_000 },
      ),
    );
    expectUnreachable(err, BLACKHOLE_PORT, 'plain');
    expect(Date.now() - t0).toBeLessThan(3_000);
  });
});

describe('FTP_DATA_UNREACHABLE under FTPS: the plain-FTP hint, never a downgrade (T120)', () => {
  const spec = { direction: 'pull' as const, localRoot: '', filters: [], delete: false };

  it("hint 'plain-ftp-possible' under ftps-explicit and ftps-implicit, none under plain; the message is unchanged", () => {
    for (const security of ['ftps-explicit', 'ftps-implicit'] as const) {
      const err = ftpDataUnreachable('127.0.0.1', 50_000, security);
      expect(err.details).toEqual({ host: '127.0.0.1', port: 50_000, security, hint: 'plain-ftp-possible' });
      expect(err.message).toBe(FTPS_MESSAGE);
    }
    const plain = ftpDataUnreachable('127.0.0.1', 50_000, 'plain');
    expect(plain.details).toEqual({ host: '127.0.0.1', port: 50_000, security: 'plain' });
    expect(plain.message).toBe(PLAIN_MESSAGE);
  });

  it('plain FTP: a plan with unreachable data ports gives no hint', async () => {
    const srv = await unreachableServer(refusedPort);
    const t = new FtpTransport(ftpEnv(srv), await transportOpts());
    try {
      const err = await failure(t.planFiles({ ...spec, localRoot: localDir }, createTestContext()));
      expectUnreachable(err, refusedPort, 'plain');
      expect((err as { details: Record<string, unknown> }).details).not.toHaveProperty('hint');
    } finally {
      await t.close();
    }
  });

  for (const mode of ['explicit', 'implicit'] as const) {
    const security = mode === 'explicit' ? 'ftps-explicit' : 'ftps-implicit';
    it(`${security}: a plan and a connection test fail with the hint; only TLS connections were ever attempted`, async () => {
      if (!cert) return; // no openssl: no certificate for the FTPS server
      const srv = await unreachableServer(refusedPort, mode);
      const tlsPinsFile = path.join(base, `pins-t120-${mode}.json`);
      await pinFtpTlsCertificate(tlsPinsFile, '127.0.0.1', srv.port, cert.fingerprint256);
      const opened: string[] = [];
      const openSession = (o: Parameters<typeof FtpSession.open>[0]): Promise<FtpSession> => {
        opened.push(o.security);
        return FtpSession.open(o);
      };
      const t = new FtpTransport(ftpEnv(srv, security), await transportOpts({ tlsPinsFile, openSession }));
      try {
        const err = await failure(t.planFiles({ ...spec, localRoot: localDir }, createTestContext()));
        expect(err).toMatchObject({ code: 'FTP_DATA_UNREACHABLE', details: { host: '127.0.0.1', port: refusedPort, security, hint: 'plain-ftp-possible' } });
        expect((err as Error).message).toBe(FTPS_MESSAGE);
      } finally {
        await t.close();
      }
      const open = vi.spyOn(FtpSession, 'open');
      const err2 = await failure(
        testFtpConnection(
          { type: 'ftp', host: '127.0.0.1', port: srv.port, user: 'u', root: '/public_html', publicUrl: 'https://staging.example.test', security },
          { tlsPinsFile, protected: true, password: PASSWORD, timeoutMs: 5_000 },
        ),
      );
      expect(err2).toMatchObject({ code: 'FTP_DATA_UNREACHABLE', details: { port: refusedPort, security, hint: 'plain-ftp-possible' } });
      // Nothing retried without TLS: every session asked for was this FTPS mode, and every control
      // connection the server accepted was one of them (explicit: each one sent AUTH TLS first).
      const sessions = [...opened, ...open.mock.calls.map(([o]) => o.security)];
      expect(sessions.length).toBeGreaterThanOrEqual(2);
      expect(new Set(sessions)).toEqual(new Set([security]));
      expect(srv.controlConnections.total).toBe(sessions.length);
      if (mode === 'explicit') {
        expect(srv.commands.filter((c) => c === 'AUTH TLS')).toHaveLength(sessions.length);
        expect(srv.commands.filter((c) => c.startsWith('USER '))).toHaveLength(sessions.length);
      }
    });
  }
});
