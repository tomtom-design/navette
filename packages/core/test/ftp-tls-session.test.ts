/*
 * T98: TLS session reuse on FTPS data connections. The control socket's session tickets ('session'
 * events) are captured and the latest one is offered on every data connection; a 425/522 refusal after a
 * data connection that did not resume maps to FTP_TLS_SESSION_REUSE. The Electron runtime itself is
 * covered by ftp-session-reuse-electron.test.ts.
 */
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FtpCommandError, FtpSession, pinFtpTlsCertificate } from '../src/index.js';
import { offerLatestTlsSession, sessionReuseRefusal } from '../src/transports/ftp/ftp-tls-session.js';
import { makeSelfSignedCert, startMiniFtpServer, withoutDataSessionOffer } from './helpers/mini-ftp-server.js';
import type { MiniFtpOptions, MiniFtpServer, TestCert } from './helpers/mini-ftp-server.js';

class FakeTlsSocket extends EventEmitter {
  constructor(private readonly own: Buffer | undefined) {
    super();
  }
  getSession(): Buffer | undefined {
    return this.own;
  }
}

describe('offerLatestTlsSession', () => {
  const own = Buffer.from('getSession');
  const t1 = Buffer.from('ticket-1');
  const t2 = Buffer.from('ticket-2');

  it("offers the socket's own session until a ticket arrives, then always the latest ticket", () => {
    const sock = new FakeTlsSocket(own);
    const latest = offerLatestTlsSession(sock);
    expect(sock.getSession()).toBe(own);
    expect(latest()).toBeUndefined();
    sock.emit('session', t1);
    expect(sock.getSession()).toBe(t1);
    sock.emit('session', t2);
    expect(sock.getSession()).toBe(t2);
    expect(sock.getSession()).toBe(t2); // offered again on the next data connection
    expect(latest()).toBe(t2);
  });

  it("a ticket sent before the listener is not seen: the socket's own session until the next ticket", () => {
    const sock = new FakeTlsSocket(own);
    sock.emit('session', t1);
    const latest = offerLatestTlsSession(sock);
    expect(sock.getSession()).toBe(own);
    expect(latest()).toBeUndefined();
    sock.emit('session', t2);
    expect(sock.getSession()).toBe(t2);
  });

  it('no ticket and no session: nothing is offered', () => {
    const sock = new FakeTlsSocket(undefined);
    offerLatestTlsSession(sock);
    expect(sock.getSession()).toBeUndefined();
  });
});

describe('sessionReuseRefusal', () => {
  it('425 or 522 after a data connection that did not resume: FTP_TLS_SESSION_REUSE with the reply', () => {
    for (const code of [425, 522]) {
      const reply = `${code} refused`;
      expect(sessionReuseRefusal('u@h:21', code, reply, false)).toMatchObject({
        code: 'FTP_TLS_SESSION_REUSE',
        message: 'u@h:21: the server requires TLS session reuse on data connections, which this connection could not provide',
        details: { reply },
      });
    }
  });

  it('a resumed data connection, no TLS data connection, or another reply: not a session reuse refusal', () => {
    expect(sessionReuseRefusal('u@h:21', 425, '425 x', true)).toBeUndefined();
    expect(sessionReuseRefusal('u@h:21', 522, '522 x', undefined)).toBeUndefined();
    expect(sessionReuseRefusal('u@h:21', 550, '550 x', false)).toBeUndefined();
    expect(sessionReuseRefusal('u@h:21', 421, '421 x', false)).toBeUndefined();
  });
});

const PASSWORD = 'pw-session-reuse';
let cert: TestCert | undefined;
let dir: string;
let root: string;
const servers: MiniFtpServer[] = [];
const sessions: FtpSession[] = [];
const restores: (() => void)[] = [];

beforeAll(async () => {
  cert = await makeSelfSignedCert('ftp-reuse.test');
  dir = await mkdtemp(path.join(tmpdir(), 'navette-ftp-reuse-'));
  root = path.join(dir, 'root');
  await mkdir(path.join(root, 'public_html'), { recursive: true });
  await writeFile(path.join(root, 'public_html', 'index.php'), '<?php echo 1;\n');
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

afterEach(async () => {
  for (const r of restores.splice(0)) r();
  for (const s of sessions.splice(0)) await s.end();
  for (const s of servers.splice(0)) await s.close();
});

async function drain(it: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of it) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

/** As under Electron (BoringSSL) in TLS 1.3: getSession() gives nothing resumable; tickets still come as events. */
function withoutResumableGetSession(): () => void {
  const proto = tls.TLSSocket.prototype;
  const original = Object.getOwnPropertyDescriptor(proto, 'getSession')!;
  proto.getSession = () => undefined;
  return () => Object.defineProperty(proto, 'getSession', original);
}

describe.each(['explicit', 'implicit'] as const)('FtpSession against a server requiring TLS session reuse (%s FTPS)', (security) => {
  async function server(o: Partial<MiniFtpOptions> = {}): Promise<MiniFtpServer> {
    const s = await startMiniFtpServer({ root, user: 'ftpuser', password: PASSWORD, security, cert, mlsd: true, requireSessionReuse: 425, ...o });
    servers.push(s);
    return s;
  }

  async function open(s: MiniFtpServer): Promise<FtpSession> {
    const tlsPinsFile = path.join(dir, `pins-${s.port}.json`);
    await pinFtpTlsCertificate(tlsPinsFile, '127.0.0.1', s.port, cert!.fingerprint256);
    const session = await FtpSession.open({
      host: '127.0.0.1',
      port: s.port,
      username: 'ftpuser',
      password: PASSWORD,
      security: security === 'explicit' ? 'ftps-explicit' : 'ftps-implicit',
      tlsPinsFile,
      timeoutMs: 5000,
    });
    sessions.push(session);
    return session;
  }

  async function roundTrip(session: FtpSession, name: string): Promise<void> {
    expect((await session.list('/public_html')).map((e) => e.name)).toContain('index.php');
    await session.upload(`/public_html/${name}`, [Buffer.from('resumed')]);
    expect(await drain(session.download(`/public_html/${name}`))).toBe('resumed');
  }

  it('needs openssl for test certificates', () => {
    expect(cert, 'openssl could not generate a test certificate').toBeDefined();
  });

  it('every data connection resumes the control session: listing, upload and download succeed', async () => {
    const s = await server();
    const session = await open(s);
    expect(session.tls.protocol).toBe('TLSv1.3');
    await roundTrip(session, `ok-${security}.txt`);
    expect(s.dataSessionsReused).toEqual([true, true, true]);
  });

  it("getSession() not resumable (as under Electron's BoringSSL): the control connection's latest ticket is offered and resumed", async () => {
    restores.push(withoutResumableGetSession());
    const s = await server();
    const session = await open(s);
    await roundTrip(session, `ticket-${security}.txt`);
    await roundTrip(session, `ticket-again-${security}.txt`); // the same ticket, offered again
    expect(s.dataSessionsReused).toEqual([true, true, true, true, true, true]);
  });

  it.each([425, 522] as const)('a data connection that did not resume, refused with %i: FTP_TLS_SESSION_REUSE; the session stays usable', async (code) => {
    const s = await server({ requireSessionReuse: code });
    const session = await open(s);
    const restore = withoutDataSessionOffer();
    const name = `refused-${security}-${code}.txt`;
    let errors: unknown[];
    try {
      errors = await Promise.all([
        session.list('/public_html').catch((e: unknown) => e),
        session.upload(`/public_html/${name}`, [Buffer.from('never')]).catch((e: unknown) => e),
        drain(session.download('/public_html/index.php')).catch((e: unknown) => e),
      ]);
    } finally {
      restore();
    }
    const reply = code === 425 ? '425 Unable to build data connection: Operation not permitted' : '522 SSL connection failed: session reuse required';
    for (const err of errors) {
      expect(err).toMatchObject({
        code: 'FTP_TLS_SESSION_REUSE',
        message: `ftpuser@127.0.0.1:${s.port}: the server requires TLS session reuse on data connections, which this connection could not provide`,
        details: { reply },
      });
    }
    expect(s.dataSessionsReused).toEqual([false, false, false]);
    expect(existsSync(path.join(root, 'public_html', name))).toBe(false);
    expect(session.alive).toBe(true);
    // Offering the session again: the same control connection transfers.
    expect((await session.list('/public_html')).map((e) => e.name)).toContain('index.php');
  });

  it("a data connection that resumed, then refused with 425: the server's refusal as before (FtpCommandError)", async () => {
    const s = await server({ override: (verb) => (verb === 'MLSD' ? "425 Can't open data connection" : undefined) });
    const session = await open(s);
    const err = await session.list('/public_html').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FtpCommandError);
    expect(err).toMatchObject({ ftpCode: 425, message: "List /public_html: 425 Can't open data connection" });
    expect(session.alive).toBe(true);
  });
});

it('plain FTP: a 425 stays the server refusal (FtpCommandError)', async () => {
  const s = await startMiniFtpServer({ root, user: 'ftpuser', password: PASSWORD, security: 'plain', mlsd: true, override: (verb) => (verb === 'MLSD' ? "425 Can't open data connection" : undefined) });
  servers.push(s);
  const session = await FtpSession.open({ host: '127.0.0.1', port: s.port, username: 'ftpuser', password: PASSWORD, security: 'plain', tlsPinsFile: path.join(dir, 'plain-pins.json'), timeoutMs: 5000 });
  sessions.push(session);
  await expect(session.list('/public_html')).rejects.toMatchObject({ name: 'FtpCommandError', ftpCode: 425 });
});
