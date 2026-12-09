/*
 * FTPS data connections in the vsftpd order (150 is sent before the data connection's TLS handshake), with
 * and without TLS session resumption offered by the client: no upload byte reaches a data connection
 * before its certificate is checked, and a refused data connection rejects the transfer
 * (FTP_TLS_DATA_MISMATCH) without an uncaught exception.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import type { ConnectionOptions, TLSSocket } from 'node:tls';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FtpSession, pinFtpTlsCertificate } from '../src/index.js';
import { makeSelfSignedCert, startMiniFtpServer, withoutTlsResumption } from './helpers/mini-ftp-server.js';
import type { MiniFtpOptions, MiniFtpServer, TestCert } from './helpers/mini-ftp-server.js';

const PASSWORD = 'pw-data-channel';
let cert: TestCert | undefined;
let other: TestCert | undefined;
let dir: string;
let root: string;
const servers: MiniFtpServer[] = [];
const sessions: FtpSession[] = [];

beforeAll(async () => {
  [cert, other] = await Promise.all([makeSelfSignedCert('ftp-wp.test'), makeSelfSignedCert('other.test')]);
  dir = await mkdtemp(path.join(tmpdir(), 'navette-ftp-data-'));
  root = path.join(dir, 'root');
  await mkdir(path.join(root, 'public_html'), { recursive: true });
  await writeFile(path.join(root, 'public_html', 'index.php'), '<?php echo 1;\n');
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 100));
const errorOf = (p: Promise<unknown>): Promise<unknown> => p.then(() => undefined, (e: unknown) => e);

async function drain(it: AsyncIterable<Buffer>): Promise<void> {
  for await (const chunk of it) void chunk;
}

/** Data connections opened from now on: whether each offered a session, and when its handshake completed. */
function watchDataConnections(log: string[]): { offered: boolean[]; stop: () => void } {
  const offered: boolean[] = [];
  const original = tls.connect.bind(tls) as (o: ConnectionOptions) => TLSSocket;
  const spy = vi.spyOn(tls, 'connect').mockImplementation(((o: ConnectionOptions) => {
    offered.push(o.session !== undefined);
    const sock = original(o);
    // Registered before FtpSession's own check, so it logs first.
    sock.once('secureConnect', () => log.push('data handshake'));
    return sock;
  }) as unknown as typeof tls.connect);
  return { offered, stop: () => spy.mockRestore() };
}

describe.each([{ resumption: true }, { resumption: false }])('FTPS data connection, 150 before its TLS handshake (session offered: $resumption)', ({ resumption }) => {
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown): void => {
    uncaught.push(err);
  };
  let restoreResumption: (() => void) | undefined;

  beforeEach(() => {
    uncaught.length = 0;
    process.on('uncaughtException', onUncaught);
    if (!resumption) restoreResumption = withoutTlsResumption();
  });

  afterEach(async () => {
    for (const s of sessions.splice(0)) await s.end();
    for (const s of servers.splice(0)) await s.close();
    restoreResumption?.();
    restoreResumption = undefined;
    process.off('uncaughtException', onUncaught);
  });

  async function server(o: Partial<MiniFtpOptions> = {}): Promise<MiniFtpServer> {
    const s = await startMiniFtpServer({ root, user: 'ftpuser', password: PASSWORD, security: 'explicit', cert, mlsd: true, lateDataTls: true, ...o });
    servers.push(s);
    return s;
  }

  async function open(s: MiniFtpServer): Promise<FtpSession> {
    const tlsPinsFile = path.join(dir, `pins-${s.port}.json`);
    await pinFtpTlsCertificate(tlsPinsFile, '127.0.0.1', s.port, cert!.fingerprint256);
    const session = await FtpSession.open({ host: '127.0.0.1', port: s.port, username: 'ftpuser', password: PASSWORD, security: 'ftps-explicit', tlsPinsFile, timeoutMs: 5000 });
    sessions.push(session);
    return session;
  }

  it('needs openssl for test certificates', () => {
    expect(cert, 'openssl could not generate a test certificate').toBeDefined();
  });

  it('upload: the source is read only once the data connection is verified', async () => {
    const s = await server();
    const session = await open(s);
    const log: string[] = [];
    const watch = watchDataConnections(log);
    try {
      await session.upload(
        '/public_html/ok.txt',
        (function* () {
          log.push('source read');
          yield Buffer.from('hello');
          yield Buffer.from(' world');
        })(),
      );
    } finally {
      watch.stop();
    }
    expect(watch.offered).toEqual([resumption]);
    expect(log).toEqual(['data handshake', 'source read']);
    expect(await readFile(path.join(root, 'public_html', 'ok.txt'), 'utf8')).toBe('hello world');
    expect(s.dataBytesReceived).toBe(11);
    expect(session.alive).toBe(true);
    // Listing and download in the same order still work.
    expect((await session.list('/public_html')).map((e) => e.name)).toContain('ok.txt');
    const chunks: Buffer[] = [];
    for await (const c of session.download('/public_html/ok.txt')) chunks.push(c);
    expect(Buffer.concat(chunks).toString()).toBe('hello world');
  });

  it('upload to a data connection with another certificate: refused before any byte, typed error, no uncaught exception', async () => {
    const s = await server({ dataCert: other });
    const session = await open(s);
    let read = false;
    const log: string[] = [];
    const watch = watchDataConnections(log);
    let err: unknown;
    try {
      err = await errorOf(
        session.upload(
          '/public_html/refused.txt',
          (function* () {
            read = true;
            yield Buffer.from('must never leave');
          })(),
        ),
      );
      await settle();
    } finally {
      watch.stop();
    }
    expect(watch.offered).toEqual([resumption]);
    expect(uncaught).toEqual([]);
    expect(err).toMatchObject({ code: 'FTP_TLS_DATA_MISMATCH', details: { dataFingerprint256: other!.fingerprint256, controlFingerprint256: cert!.fingerprint256 } });
    expect(read).toBe(false);
    expect(s.dataBytesReceived).toBe(0);
    expect(session.alive).toBe(false);
    await expect(session.list('/public_html')).rejects.toMatchObject({ code: 'FTP_TLS_DATA_MISMATCH' });
  });

  it('download and listing from a data connection with another certificate: typed rejection, no uncaught exception', async () => {
    const s = await server({ dataCert: other });
    const s1 = await open(s);
    await expect(drain(s1.download('/public_html/index.php'))).rejects.toMatchObject({ code: 'FTP_TLS_DATA_MISMATCH' });
    expect(s1.alive).toBe(false);
    const s2 = await open(s);
    await expect(s2.list('/public_html')).rejects.toMatchObject({ code: 'FTP_TLS_DATA_MISMATCH' });
    expect(s2.alive).toBe(false);
    await settle();
    expect(uncaught).toEqual([]);
  });
});
