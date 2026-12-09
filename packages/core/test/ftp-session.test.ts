/*
 * FtpSession against an in-process FTP/FTPS server (test/helpers/mini-ftp-server.ts): certificate trust
 * before the password is sent, pins, implicit TLS, PROT P required, data connections bound to the control
 * certificate, MLSD and LIST listings, typed errors, the password never in an error.
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { forgetFtpTlsPin, FtpCommandError, FtpSession, pinFtpTlsCertificate, serializeError } from '../src/index.js';
import type { FtpConnectOptions } from '../src/index.js';
import { makeSelfSignedCert, startMiniFtpServer } from './helpers/mini-ftp-server.js';
import type { MiniFtpOptions, MiniFtpServer, TestCert } from './helpers/mini-ftp-server.js';

const PASSWORD = 'pw-s3cret-value';
let cert: TestCert | undefined;
let other: TestCert | undefined;
let dir: string;
let root: string;
const servers: MiniFtpServer[] = [];
const sessions: FtpSession[] = [];

beforeAll(async () => {
  [cert, other] = await Promise.all([makeSelfSignedCert('ftp-wp.test'), makeSelfSignedCert('other.test')]);
  dir = await mkdtemp(path.join(tmpdir(), 'navette-ftp-session-'));
  root = path.join(dir, 'root');
  await mkdir(path.join(root, 'public_html', 'wp-content'), { recursive: true });
  await writeFile(path.join(root, 'public_html', 'wp-config.php'), '<?php // config\n');
  await writeFile(path.join(root, 'public_html', 'index.php'), '<?php echo 1;\n');
  await utimes(path.join(root, 'public_html', 'index.php'), 1_600_000_123, 1_600_000_123);
});

afterEach(async () => {
  for (const s of sessions.splice(0)) await s.end();
  for (const s of servers.splice(0)) await s.close();
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function server(o: Partial<MiniFtpOptions> = {}): Promise<MiniFtpServer> {
  const s = await startMiniFtpServer({ root, user: 'ftpuser', password: PASSWORD, security: 'explicit', cert, mlsd: true, mdtm: true, mfmt: true, chmod: true, ...o });
  servers.push(s);
  return s;
}

function connectOpts(s: MiniFtpServer, o: Partial<FtpConnectOptions> = {}): FtpConnectOptions {
  return { host: '127.0.0.1', port: s.port, username: 'ftpuser', password: PASSWORD, security: 'ftps-explicit', tlsPinsFile: path.join(dir, 'pins.json'), timeoutMs: 5000, ...o };
}

async function open(s: MiniFtpServer, o: Partial<FtpConnectOptions> = {}): Promise<FtpSession> {
  const session = await FtpSession.open(connectOpts(s, o));
  sessions.push(session);
  return session;
}

const errorOf = (p: Promise<unknown>): Promise<unknown> => p.then(() => undefined, (e: unknown) => e);

describe('FtpSession (mini FTP server)', () => {
  it('needs openssl for test certificates', () => {
    expect(cert, 'openssl could not generate a test certificate').toBeDefined();
  });

  it('explicit FTPS: an unpinned self-signed certificate is refused before USER/PASS, with its details', async () => {
    const s = await server();
    const pinsFile = path.join(dir, 'untrusted.json');
    const err = await errorOf(FtpSession.open(connectOpts(s, { tlsPinsFile: pinsFile })));
    expect(err).toMatchObject({
      code: 'FTP_TLS_UNTRUSTED',
      details: { host: '127.0.0.1', port: s.port, fingerprint256: cert!.fingerprint256, subject: 'CN=ftp-wp.test', issuer: 'CN=ftp-wp.test', reason: 'self-signed' },
    });
    const details = (err as { details: { validFrom: string; validTo: string } }).details;
    expect(new Date(details.validTo).getTime()).toBeGreaterThan(Date.now());
    expect(details.validFrom).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(s.commands.some((c) => /^(USER|PASS)\b/.test(c))).toBe(false);
    expect(s.commands).toEqual(['AUTH TLS']);
    await expect(stat(pinsFile)).rejects.toMatchObject({ code: 'ENOENT' }); // nothing pinned implicitly
  });

  it('pinned certificate: logs in, PROT P, lists over a TLS data connection', async () => {
    const s = await server();
    const pinsFile = path.join(dir, 'pinned.json');
    await pinFtpTlsCertificate(pinsFile, '127.0.0.1', s.port, cert!.fingerprint256.toLowerCase());
    const session = await open(s, { tlsPinsFile: pinsFile });
    expect(session.tls).toMatchObject({ security: 'ftps-explicit', trust: 'pinned', fingerprint256: cert!.fingerprint256, subject: 'CN=ftp-wp.test' });
    expect(session.tls.protocol).toMatch(/^TLSv1\.[23]$/);
    expect(s.commands).toEqual(expect.arrayContaining(['PBSZ 0', 'PROT P', 'TYPE I']));
    expect(s.commands.indexOf('PROT P')).toBeGreaterThan(s.commands.findIndex((c) => c.startsWith('PASS')));
    const names = (await session.list('/public_html')).map((e) => e.name).sort();
    expect(names).toEqual(['index.php', 'wp-config.php', 'wp-content']);
    const idx = (await session.list('/public_html')).find((e) => e.name === 'index.php')!;
    expect(idx).toMatchObject({ kind: 'file', size: 14, mtime: 1_600_000_123, precise: true });
    expect(s.commands.some((c) => c.startsWith('MLSD'))).toBe(true);
    expect(await forgetFtpTlsPin(pinsFile, '127.0.0.1', s.port)).toBe(true);
  });

  it('a different pin gives FTP_TLS_PIN_MISMATCH (password never sent)', async () => {
    const s = await server();
    const pinsFile = path.join(dir, 'mismatch.json');
    await pinFtpTlsCertificate(pinsFile, '127.0.0.1', s.port, other!.fingerprint256);
    await expect(FtpSession.open(connectOpts(s, { tlsPinsFile: pinsFile }))).rejects.toMatchObject({
      code: 'FTP_TLS_PIN_MISMATCH',
      details: { host: '127.0.0.1', port: s.port, expectedFingerprint256: other!.fingerprint256, fingerprint256: cert!.fingerprint256, subject: 'CN=ftp-wp.test' },
    });
    expect(s.commands.some((c) => /^(USER|PASS)\b/.test(c))).toBe(false);
  });

  it('a data connection with another certificate is refused (FTP_TLS_DATA_MISMATCH) and the session dies', async () => {
    const s = await server({ dataCert: other });
    const pinsFile = path.join(dir, 'data.json');
    await pinFtpTlsCertificate(pinsFile, '127.0.0.1', s.port, cert!.fingerprint256);
    const session = await open(s, { tlsPinsFile: pinsFile });
    await expect(session.list('/public_html')).rejects.toMatchObject({
      code: 'FTP_TLS_DATA_MISMATCH',
      details: { host: '127.0.0.1', port: s.port, controlFingerprint256: cert!.fingerprint256, dataFingerprint256: other!.fingerprint256 },
    });
    expect(session.alive).toBe(false);
    await expect(session.list('/public_html')).rejects.toMatchObject({ code: 'FTP_TLS_DATA_MISMATCH' });
  });

  it('implicit FTPS', async () => {
    const s = await server({ security: 'implicit' });
    const pinsFile = path.join(dir, 'implicit.json');
    await expect(FtpSession.open(connectOpts(s, { security: 'ftps-implicit', tlsPinsFile: pinsFile }))).rejects.toMatchObject({ code: 'FTP_TLS_UNTRUSTED' });
    await pinFtpTlsCertificate(pinsFile, '127.0.0.1', s.port, cert!.fingerprint256);
    const session = await open(s, { security: 'ftps-implicit', tlsPinsFile: pinsFile });
    expect(session.tls).toMatchObject({ security: 'ftps-implicit', trust: 'pinned' });
    expect(s.commands).not.toContain('AUTH TLS');
    expect((await session.entry('/public_html/wp-config.php'))?.kind).toBe('file');
  });

  it('FTP_TLS_UNSUPPORTED: AUTH TLS refused, PROT P refused, implicit TLS against a plain server', async () => {
    const pinsFile = path.join(dir, 'unsupported.json');
    const noAuth = await server({ refuseAuthTls: true });
    await expect(FtpSession.open(connectOpts(noAuth, { tlsPinsFile: pinsFile }))).rejects.toMatchObject({ code: 'FTP_TLS_UNSUPPORTED' });
    expect(noAuth.commands.some((c) => /^(USER|PASS)\b/.test(c))).toBe(false);

    const noProt = await server({ refuseProt: true });
    await pinFtpTlsCertificate(pinsFile, '127.0.0.1', noProt.port, cert!.fingerprint256);
    await expect(FtpSession.open(connectOpts(noProt, { tlsPinsFile: pinsFile }))).rejects.toMatchObject({ code: 'FTP_TLS_UNSUPPORTED' });

    const plainServer = await server({ security: 'plain' });
    await expect(FtpSession.open(connectOpts(plainServer, { security: 'ftps-implicit', tlsPinsFile: pinsFile }))).rejects.toMatchObject({ code: 'FTP_TLS_UNSUPPORTED' });
  });

  it('plain FTP (when asked for): no TLS, trust none', async () => {
    const s = await server({ security: 'plain' });
    const session = await open(s, { security: 'plain' });
    expect(session.tls).toEqual({ security: 'plain', trust: 'none' });
    expect(s.commands).not.toContain('AUTH TLS');
    expect(s.commands).not.toContain('PROT P');
    expect((await session.list('/public_html')).length).toBe(3);
  });

  it('wrong password: FTP_AUTH_FAILED without the password; control characters refused before connecting', async () => {
    const s = await server({ security: 'plain' });
    const wrong = 'wrong-pass-value-123';
    const err = await errorOf(FtpSession.open(connectOpts(s, { security: 'plain', password: wrong })));
    expect(err).toMatchObject({ code: 'FTP_AUTH_FAILED' });
    expect(JSON.stringify(serializeError(err, { includeStack: true }))).not.toContain(wrong);

    const evil = 'pw\r\nDELE /public_html/index.php';
    const err2 = await errorOf(FtpSession.open(connectOpts(s, { security: 'plain', password: evil })));
    expect(err2).toMatchObject({ code: 'FTP_AUTH_FAILED' });
    expect(JSON.stringify(serializeError(err2, { includeStack: true }))).not.toContain('DELE');
    expect(s.commands.some((c) => c.startsWith('DELE'))).toBe(false);
  });

  it('connection refused: FTP_CONNECT_FAILED', async () => {
    const s = await server({ security: 'plain' });
    const port = s.port;
    await s.close();
    servers.splice(servers.indexOf(s), 1);
    await expect(FtpSession.open({ ...connectOpts(s, { security: 'plain' }), port })).rejects.toMatchObject({ code: 'FTP_CONNECT_FAILED' });
  });

  it('LIST fallback (no MLSD) with exact times from MDTM; missing paths; FTP_LIST_UNSUPPORTED on garbage', async () => {
    const s = await server({ security: 'plain', mlsd: false });
    const session = await open(s, { security: 'plain' });
    const entries = await session.list('/public_html');
    expect(entries.map((e) => e.name).sort()).toEqual(['index.php', 'wp-config.php', 'wp-content']);
    expect(entries.find((e) => e.name === 'index.php')).toMatchObject({ kind: 'file', size: 14, mtime: 1_600_000_123, precise: true, mode: 0o644 });
    expect(entries.find((e) => e.name === 'wp-content')).toMatchObject({ kind: 'dir' });
    expect(s.commands).toContain('LIST -a /public_html');
    expect(await session.entry('/public_html/nope.txt')).toBeUndefined();
    expect(await session.lstatMaybe('/public_html/nope.txt')).toBeUndefined();
    await expect(session.stat('/public_html/nope.txt')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await session.unlinkMaybe('/public_html/nope.txt')).toBe(false);

    const bad = await server({ security: 'plain', mlsd: false, listOverride: 'this is not a listing\r\n' });
    const s2 = await open(bad, { security: 'plain' });
    await expect(s2.list('/public_html')).rejects.toMatchObject({ code: 'FTP_LIST_UNSUPPORTED' });
  });

  it('a listing the server reports as successful but failed, truncated or cut short is FTP_LIST_FAILED {path, reply}', async () => {
    const failedOpen = '226 Transfer done (but failed to open directory).';
    const vsftpd = await server({ security: 'plain', mlsd: false, listing: (d) => (d === '/public_html' ? { keep: 0, final: failedOpen } : undefined) });
    const a = await open(vsftpd, { security: 'plain' });
    await expect(a.list('/public_html')).rejects.toMatchObject({ code: 'FTP_LIST_FAILED', details: { path: '/public_html', reply: failedOpen } });
    expect(a.alive).toBe(true);
    // A missing directory (vsftpd answers its LIST the same way) is still a missing path, not an error.
    expect(await a.entry('/missing-dir/file.txt')).toBeUndefined();

    const pure = await server({ security: 'plain', listing: () => ({ keep: 1, final: `226-Output truncated to 1 matches (${PASSWORD})\r\n226 1 matches total` }) });
    const b = await open(pure, { security: 'plain' });
    const err = await errorOf(b.list('/public_html'));
    expect(err).toMatchObject({ code: 'FTP_LIST_FAILED', details: { path: '/public_html', reply: expect.stringContaining('Output truncated to 1 matches') } });
    expect(JSON.stringify(serializeError(err, { includeStack: true }))).not.toContain(PASSWORD);

    const cut = await server({ security: 'plain', listing: () => ({ cut: true }) });
    const c = await open(cut, { security: 'plain' });
    await expect(c.list('/public_html')).rejects.toMatchObject({ code: 'FTP_LIST_FAILED', details: { path: '/public_html' } });
  });

  it('the final-reply check ignores quoted strings and the echoed path (FileZilla-style 226), but still catches failures', async () => {
    const replies: Record<string, string> = {
      '/public_html': '226 Successfully transferred "/public_html/wp-content/plugins/error-log-monitor"',
      '/public_html/wp-content': "226 Transfer OK for '/public_html/wp-content' (folder 'partial-backups failed')",
    };
    const echo = await server({ security: 'plain', mlsd: false, listing: (d) => (replies[d] ? { final: replies[d] } : undefined) });
    const a = await open(echo, { security: 'plain' });
    expect((await a.list('/public_html')).map((e) => e.name)).toContain('wp-content');
    expect(await a.list('/public_html/wp-content')).toBeDefined();
    // The same words outside quotes and paths still fail the listing.
    for (const final of ['226 Transfer done (but failed to open directory).', '226-Output truncated to 2000 matches\r\n226 2000 matches total', '226 Partial listing of "/public_html"']) {
      const bad = await server({ security: 'plain', mlsd: false, listing: (d) => (d === '/public_html' ? { final } : undefined) });
      const b = await open(bad, { security: 'plain' });
      await expect(b.list('/public_html'), final).rejects.toMatchObject({ code: 'FTP_LIST_FAILED', details: { path: '/public_html' } });
    }
  });

  it('upload, download, chmod, mtime, rename over, delete', async () => {
    const s = await server();
    const pinsFile = path.join(dir, 'files.json');
    await pinFtpTlsCertificate(pinsFile, '127.0.0.1', s.port, cert!.fingerprint256);
    const session = await open(s, { tlsPinsFile: pinsFile });
    const data = Buffer.alloc(300_000, 7);
    await session.upload('/public_html/big.bin', [data]);
    expect(await session.setMtime('/public_html/big.bin', 1_500_000_000)).toBe(true);
    expect(await session.chmod('/public_html/big.bin', 0o600)).toBe(true);
    expect((await stat(path.join(root, 'public_html/big.bin'))).mtimeMs / 1000).toBe(1_500_000_000);
    const chunks: Buffer[] = [];
    for await (const c of session.download('/public_html/big.bin')) chunks.push(c);
    expect(Buffer.concat(chunks).equals(data)).toBe(true);
    await session.writeFileAtomic('/public_html/small.txt', Buffer.from('hello'), 0o640);
    expect(await readFile(path.join(root, 'public_html/small.txt'), 'utf8')).toBe('hello');
    await session.writeFileAtomic('/public_html/small.txt', Buffer.from('again'), 0o640);
    expect(await readFile(path.join(root, 'public_html/small.txt'), 'utf8')).toBe('again');
    expect(((await stat(path.join(root, 'public_html/small.txt'))).mode & 0o777).toString(8)).toBe('640');
    await expect(async () => {
      for await (const c of session.download('/public_html/missing.bin')) chunks.push(c);
    }).rejects.toMatchObject({ code: 'ENOENT' });
    expect(session.alive).toBe(true);
    expect(await session.unlinkMaybe('/public_html/big.bin')).toBe(true);
    expect(await session.unlinkMaybe('/public_html/small.txt')).toBe(true);
    await session.mkdir('/public_html/newdir');
    await session.mkdir('/public_html/newdir');
    expect(await session.rmdirMaybe('/public_html/newdir')).toBe(true);
    expect(await session.rmdirMaybe('/public_html/newdir')).toBe(false);
  });
});

describe('FtpSession.renameOver (temp file over an existing target)', () => {
  const dirRel = '/public_html/rn';
  const local = (p: string): string => path.join(root, ...p.split('/').filter(Boolean));
  /** A temp file of ours (as tempNameFor names them), not a `.navette-old-` copy. */
  const isTemp = (p: string | undefined): boolean => p !== undefined && /\/\.[^/]*\.navette-[0-9a-f]+\.tmp$/.test(p);

  async function files(name: string): Promise<{ target: string; tmp: string }> {
    await mkdir(local(dirRel), { recursive: true });
    for (const n of await readdir(local(dirRel))) await rm(path.join(local(dirRel), n), { force: true });
    const target = `${dirRel}/${name}`;
    const tmp = `${dirRel}/.${name.replace(/\./g, '_')}.navette-0a1b2c3d.tmp`;
    await writeFile(local(target), 'previous version');
    await writeFile(local(tmp), 'new version');
    return { target, tmp };
  }

  const leftovers = async (): Promise<string[]> => (await readdir(local(dirRel))).filter((n) => n.includes('navette-old'));

  it.each([450, 552])('RNTO refused with %i: the target is untouched (never deleted), typed error', async (code) => {
    const s = await server({ security: 'plain', override: (verb, _arg, st) => (verb === 'RNTO' && isTemp(st.renameFrom) ? `${code} Refused (test)` : undefined) });
    const session = await open(s, { security: 'plain' });
    const { target, tmp } = await files('index.php');
    const err = await errorOf(session.renameOver(tmp, target));
    expect(await readFile(local(target), 'utf8').catch(() => 'missing')).toBe('previous version');
    expect(await readFile(local(tmp), 'utf8')).toBe('new version');
    expect(err).toBeInstanceOf(FtpCommandError);
    expect(err).toMatchObject({ ftpCode: code, details: { target, temp: tmp } });
    expect((err as Error).message).toContain(`${target} is unchanged`);
    expect(s.commands.filter((c) => c.startsWith('DELE') || c.includes('navette-old'))).toEqual([]);
    expect(session.alive).toBe(true);
  });

  it.each([{ mlsd: true }, { mlsd: false }])('RNTO refused because the target exists: moved aside, replaced, old copy deleted (MLSD: $mlsd)', async ({ mlsd }) => {
    const s = await server({ security: 'plain', mlsd, override: (verb, arg, st) => (verb === 'RNTO' && isTemp(st.renameFrom) && existsSync(local(arg)) ? '553 Rename failed: file exists' : undefined) });
    const session = await open(s, { security: 'plain' });
    const { target, tmp } = await files('index.php');
    expect(await session.renameOver(tmp, target)).toBeUndefined();
    expect(await readFile(local(target), 'utf8')).toBe('new version');
    expect(existsSync(local(tmp))).toBe(false);
    expect(await leftovers()).toEqual([]);
    // The target was renamed aside (never deleted while it was the only copy), the aside copy deleted last.
    const aside = s.commands.find((c) => c.startsWith('RNTO') && c.includes('/.navette-old-'));
    expect(aside).toMatch(/^RNTO \/public_html\/rn\/\.navette-old-[0-9a-f]{8}-index_php$/);
    expect(s.commands).not.toContain(`DELE ${target}`);
    expect(s.commands.at(-1)).toBe(`DELE ${aside!.slice(5)}`);
    expect(s.commands).toContain(mlsd ? `MLST ${target}` : `SIZE ${target}`);
  });

  it('the second rename fails too: the previous version is put back, typed error', async () => {
    const s = await server({
      security: 'plain',
      override: (verb, arg, st) => {
        if (verb !== 'RNTO' || !isTemp(st.renameFrom)) return undefined;
        return existsSync(local(arg)) ? '553 Rename failed: file exists' : '553 Permission denied';
      },
    });
    const session = await open(s, { security: 'plain' });
    const { target, tmp } = await files('style.css');
    const err = await errorOf(session.renameOver(tmp, target));
    expect(await readFile(local(target), 'utf8').catch(() => 'missing')).toBe('previous version');
    expect(await readFile(local(tmp), 'utf8')).toBe('new version');
    expect(err).toBeInstanceOf(FtpCommandError);
    expect(err).toMatchObject({ ftpCode: 553, details: { target, temp: tmp } });
    expect((err as Error).message).toContain(`${target} is unchanged`);
    expect(await leftovers()).toEqual([]);
    expect(s.commands).not.toContain(`DELE ${target}`);
    expect(session.alive).toBe(true);
  });

  it('connection lost once the target is moved aside: the error says it may be missing and names the aside copy (targetMissing)', async () => {
    const s = await server({
      security: 'plain',
      override: (verb, arg, st) => (verb === 'RNTO' && isTemp(st.renameFrom) && existsSync(local(arg)) ? '553 Rename failed: file exists' : undefined),
      // The server renames the target aside, then the connection drops before its reply.
      dropAfter: (verb, arg) => verb === 'RNTO' && arg.includes('/.navette-old-'),
    });
    const session = await open(s, { security: 'plain' });
    const { target, tmp } = await files('index.php');
    const err = await errorOf(session.renameOver(tmp, target));
    const aside = s.commands.find((c) => c.startsWith('RNTO') && c.includes('/.navette-old-'))!.slice(5);
    expect(err).toMatchObject({ details: { target, temp: tmp, previous: aside, targetMissing: true } });
    expect((err as Error).message).toMatch(/may be missing/);
    expect((err as Error).message).toContain(aside);
    // Nothing was deleted: the previous version is the aside copy, the new one the temp file.
    expect(existsSync(local(target))).toBe(false);
    expect(await readFile(local(aside), 'utf8')).toBe('previous version');
    expect(await readFile(local(tmp), 'utf8')).toBe('new version');
    expect(s.commands.filter((c) => c.startsWith('DELE'))).toEqual([]);
  });

  it('RNFR refused (source missing): no second try, the target is untouched', async () => {
    const s = await server({ security: 'plain' });
    const session = await open(s, { security: 'plain' });
    const { target } = await files('index.php');
    const err = await errorOf(session.renameOver(`${dirRel}/.gone.navette-0a1b2c3d.tmp`, target));
    expect(await readFile(local(target), 'utf8').catch(() => 'missing')).toBe('previous version');
    expect(err).toBeInstanceOf(FtpCommandError);
    expect(s.commands.filter((c) => c.startsWith('DELE') || c.includes('navette-old'))).toEqual([]);
  });
});
