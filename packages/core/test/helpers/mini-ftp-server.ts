/*
 * A tiny in-process FTP / FTPS server for FtpSession and FtpTransport tests, serving a local directory.
 * Just enough of RFC 959/2228/3659 for basic-ftp: AUTH TLS (explicit) or implicit TLS, USER/PASS, FEAT,
 * PBSZ/PROT, EPSV (and PASV when asked; data connections TLS when PROT P), CWD/PWD, MLSD/MLST or LIST (of a
 * path, or of the working directory), MDTM (read, and the vsftpd `MDTM <time> <path>` form), MFMT, SIZE, RETR/STOR,
 * DELE/RMD/MKD, RNFR/RNTO, SITE CHMOD. Every command is recorded (`commands`), so tests can check what the
 * client sent (and when). `LIST` without `-a` hides dot-files (like `ls -l`), and a LIST of a directory it
 * cannot open answers like vsftpd (an empty listing, then `226 Transfer done (but failed to open
 * directory).`). `override` answers any command in place of the server (refusals, dropped connections),
 * `dropAfter` lets the server run a command and then drops the connection instead of its final reply,
 * `listing` alters a listing (truncated, final reply replaced). `requireSessionReuse` refuses TLS data
 * connections that do not resume a session (proftpd/vsftpd default).
 */
import { execFile } from 'node:child_process';
import { randomBytes, X509Certificate } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, rmdir, unlink, utimes, writeFile } from 'node:fs/promises';
import net from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface TestCert {
  key: string;
  cert: string;
  fingerprint256: string;
}

/** A self-signed certificate (openssl CLI); undefined when openssl is not available. */
export async function makeSelfSignedCert(cn: string): Promise<TestCert | undefined> {
  const dir = await mkdtemp(path.join(tmpdir(), 'navette-ftp-cert-'));
  try {
    const key = path.join(dir, 'key.pem');
    const cert = path.join(dir, 'cert.pem');
    await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', `/CN=${cn}`]);
    const pem = await readFile(cert, 'utf8');
    return { key: await readFile(key, 'utf8'), cert: pem, fingerprint256: new X509Certificate(pem).fingerprint256 };
  } catch {
    return undefined;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Clients in this process see no resumable TLS session, as with a server that issues neither session
 * tickets nor session IDs (Node's TLS server always issues one): no `session` event, no getSession().
 * Data connections then offer no session, and basic-ftp waits for their handshake before an upload.
 * Returns the restore function.
 */
export function withoutTlsResumption(): () => void {
  const proto = tls.TLSSocket.prototype;
  const original = Object.getOwnPropertyDescriptor(proto, 'getSession');
  const emit = Object.getOwnPropertyDescriptor(proto, 'emit');
  proto.getSession = () => undefined;
  const ownEmit = Reflect.get(proto, 'emit') as (this: tls.TLSSocket, event: string | symbol, ...args: unknown[]) => boolean;
  proto.emit = function (this: tls.TLSSocket, event: string | symbol, ...args: unknown[]): boolean {
    return event === 'session' ? false : ownEmit.call(this, event, ...args);
  } as typeof proto.emit;
  return () => {
    if (original) Object.defineProperty(proto, 'getSession', original);
    if (emit) Object.defineProperty(proto, 'emit', emit);
    else Reflect.deleteProperty(proto, 'emit');
  };
}

/**
 * Data connections opened in this process offer no TLS session (their `session` option is dropped), as
 * when the session offered cannot be resumed (BoringSSL's getSession() in TLS 1.3): a full handshake,
 * which a server requiring session reuse refuses. Control connections are untouched. Returns the restore
 * function.
 */
export function withoutDataSessionOffer(): () => void {
  const original = Object.getOwnPropertyDescriptor(tls, 'connect')!;
  const connect = tls.connect;
  tls.connect = function (...args: unknown[]): tls.TLSSocket {
    const o = args[0];
    // basic-ftp's data connections are the ones that pass a `session` (possibly undefined).
    if (o && typeof o === 'object' && 'session' in o) {
      const { session: _dropped, ...rest } = o as tls.ConnectionOptions;
      return (connect as (...a: unknown[]) => tls.TLSSocket)(rest, ...args.slice(1));
    }
    return (connect as (...a: unknown[]) => tls.TLSSocket)(...args);
  };
  return () => {
    Object.defineProperty(tls, 'connect', original);
  };
}

export interface MiniFtpOptions {
  /** Directory served as `/`. */
  root: string;
  user: string;
  password: string;
  security: 'plain' | 'explicit' | 'implicit';
  cert?: TestCert;
  /** Certificate of the data connections (default: `cert`). */
  dataCert?: TestCert;
  mlsd?: boolean;
  mdtm?: boolean;
  /** vsftpd's `MDTM <YYYYMMDDHHMMSS> <path>` sets the time. */
  mdtmSet?: boolean;
  mfmt?: boolean;
  chmod?: boolean;
  refuseAuthTls?: boolean;
  refuseProt?: boolean;
  /** LIST answers this text instead of a listing. */
  listOverride?: string;
  /** `LIST -a` is refused (501): clients fall back to a plain LIST, which hides dot-files. */
  refuseListA?: boolean;
  /**
   * vsftpd order: 150 is sent first, the data connection's TLS handshake happens after it (default: the
   * handshake completes before 150).
   */
  lateDataTls?: boolean;
  /**
   * Answer a command in place of the server: a reply line (e.g. `553 File exists`), `CLOSE` to drop the
   * control connection, or `HANG` to never answer it (the connection stays open); undefined lets the server
   * handle it. `renameFrom` is the pending RNFR path.
   */
  override?: (verb: string, arg: string, state: { renameFrom: string | undefined }) => string | undefined;
  /** RETR sends the file in `chunk`-byte pieces, `delayMs` apart (a slow but steadily progressing download). */
  slowRetr?: { chunk: number; delayMs: number };
  /**
   * The server runs the command, then drops the control connection instead of sending its final reply
   * (the reply lost on the way back: a STOR whose file is written, an RNTO that renamed).
   */
  dropAfter?: (verb: string, arg: string, state: { renameFrom: string | undefined }) => boolean;
  /**
   * Alter the listing of `dir` (absolute server path; `viaCwd` when the working directory is listed, no
   * path argument): `keep` lines only (entries, after `.`/`..`/`total`), `cut` the text mid-line, `final`
   * replaces the `226` reply (may be multi-line).
   */
  listing?: (dir: string, info: { verb: string; viaCwd: boolean }) => { keep?: number; cut?: boolean; final?: string } | undefined;
  /** PASV works too (default: `502 Use EPSV`, EPSV only). */
  pasv?: boolean;
  /** Symlinks are listed without their target (MLSD `type=OS.unix=slink;`, LIST without ` -> target`). */
  hideLinkTargets?: boolean;
  /**
   * A data connection must resume the control connection's TLS session (proftpd, vsftpd and FileZilla
   * Server by default): otherwise it is closed and the transfer refused with this reply code (proftpd 425,
   * vsftpd 522), before any 150. Control and data connections then share their session ticket keys (else
   * nothing could be resumed). Not with `lateDataTls`.
   */
  requireSessionReuse?: 425 | 522;
  /**
   * Name shown for `name` in the MLSD/LIST of `dir` (absolute server path): e.g. two names that differ only
   * by case, which a case-insensitive test disk cannot hold.
   */
  listName?: (dir: string, name: string) => string;
}

export interface MiniFtpServer {
  port: number;
  commands: string[];
  /** Bytes received over STOR data connections (after TLS). */
  readonly dataBytesReceived: number;
  /** With requireSessionReuse: whether each TLS data connection resumed a session, as the server saw it. */
  readonly dataSessionsReused: boolean[];
  /** Control connections accepted so far, and those still open (a client that gave up closes its own). */
  readonly controlConnections: { total: number; open: number };
  close(): Promise<void>;
}

/** Server replies refusing a data connection that did not resume the session (requireSessionReuse). */
const REUSE_REFUSALS = {
  425: '425 Unable to build data connection: Operation not permitted',
  522: '522 SSL connection failed: session reuse required',
} as const;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number, w = 2): string => String(n).padStart(w, '0');

function timeval(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function parseTimeval(v: string): number | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(v);
  if (!m) return undefined;
  return Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) / 1000;
}

function permString(mode: number, kind: string): string {
  const t = kind === 'dir' ? 'd' : kind === 'link' ? 'l' : '-';
  const bits = 'rwxrwxrwx';
  let s = '';
  for (let i = 0; i < 9; i++) s += mode & (1 << (8 - i)) ? bits[i] : '-';
  return t + s;
}

function listTime(ms: number): string {
  const d = new Date(ms);
  const recent = Math.abs(Date.now() - ms) < 180 * 86400_000;
  return `${MONTHS[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, ' ')} ${recent ? `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}` : ` ${d.getUTCFullYear()}`}`;
}

export async function startMiniFtpServer(opts: MiniFtpOptions): Promise<MiniFtpServer> {
  const commands: string[] = [];
  let dataBytesReceived = 0;
  const dataSessionsReused: boolean[] = [];
  const controlConnections = { total: 0, open: 0 };
  // Session reuse needs every TLS context to accept the others' tickets: same ticket keys and session id context.
  const resumable = opts.requireSessionReuse !== undefined ? { ticketKeys: randomBytes(48), sessionIdContext: 'navette-mini-ftp' } : {};
  const sockets = new Set<Socket>();
  const servers = new Set<net.Server>();
  const localOf = (p: string): string => {
    const clean = path.posix.normalize(`/${p}`);
    return path.join(opts.root, ...clean.split('/').filter(Boolean));
  };

  const handle = (initial: Socket): void => {
    let sock: Socket = initial;
    let buf = '';
    let authed = false;
    let user = '';
    let prot = false;
    let renameFrom: string | undefined;
    let pending: Promise<Socket> | undefined;
    let queue = Promise.resolve();
    let cwd = '/';
    /** Drop the connection instead of the current command's final reply (dropAfter). */
    let dropFinal = false;
    const reply = (text: string): void => {
      if (dropFinal && /^[2-5]\d\d/.test(text)) {
        sock.destroy();
        return;
      }
      if (!sock.destroyed) sock.write(`${text}\r\n`);
    };
    /** A command's path argument as an absolute server path (relative ones from the working directory). */
    const serverPath = (p: string): string => path.posix.normalize(p.startsWith('/') ? p : `${cwd}/${p}`);
    const local = (p: string): string => localOf(serverPath(p));
    let lateTls = false;
    const takeData = async (): Promise<Socket> => {
      if (!pending) throw new Error('no data connection');
      const p = pending;
      pending = undefined;
      return p;
    };
    /** requireSessionReuse: a TLS data connection that did not resume a session is closed and refused (true). */
    const reuseRefused = (ds: Socket): boolean => {
      if (opts.requireSessionReuse === undefined || !(ds instanceof tls.TLSSocket)) return false;
      const reused = ds.isSessionReused();
      dataSessionsReused.push(reused);
      if (reused) return false;
      ds.end(); // close_notify, like proftpd/vsftpd: the client sees no error on the data connection
      reply(REUSE_REFUSALS[opts.requireSessionReuse]);
      return true;
    };
    /** The data connection once 150 is sent: TLS starts now in the vsftpd order. */
    const afterPreliminary = (ds: Socket): Socket => {
      if (!lateTls) return ds;
      const dataCert = (opts.dataCert ?? opts.cert)!;
      const secure = new tls.TLSSocket(ds, { isServer: true, secureContext: tls.createSecureContext({ key: dataCert.key, cert: dataCert.cert }) });
      secure.on('error', () => undefined);
      sockets.add(secure);
      return secure;
    };
    const sendData = async (data: Buffer | string, final = '226 Transfer complete', slow?: { chunk: number; delayMs: number }): Promise<void> => {
      const raw = await takeData();
      if (reuseRefused(raw)) return;
      reply('150 Opening data connection');
      const ds = afterPreliminary(raw);
      if (slow) {
        const buf = Buffer.from(data);
        for (let at = 0; at < buf.length - slow.chunk && !ds.destroyed; at += slow.chunk) {
          ds.write(buf.subarray(at, at + slow.chunk));
          await new Promise((r) => setTimeout(r, slow.delayMs));
        }
        data = buf.subarray(Math.max(0, buf.length - (buf.length % slow.chunk || slow.chunk)));
      }
      await new Promise<void>((resolve) => {
        ds.once('close', () => resolve());
        ds.end(data, () => resolve());
      });
      await new Promise((r) => setTimeout(r, 5));
      reply(final);
    };
    const entryLine = async (dir: string, name: string, format: 'mlsd' | 'list', shown = name): Promise<string> => {
      const p = path.join(dir, name);
      const st = await lstat(p);
      const kind = st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'link' : 'file';
      const linkTarget = kind === 'link' && !opts.hideLinkTargets ? await readlink(p) : undefined;
      if (format === 'mlsd') {
        const type = kind === 'dir' ? 'dir' : kind === 'link' ? `OS.unix=slink${linkTarget !== undefined ? `:${linkTarget}` : ''}` : 'file';
        return `type=${type};size=${st.size};modify=${timeval(st.mtimeMs)};unix.mode=0${(st.mode & 0o7777).toString(8)}; ${shown}`;
      }
      const tail = linkTarget !== undefined ? ` -> ${linkTarget}` : '';
      return `${permString(st.mode, kind)}    1 1000     1000     ${String(st.size).padStart(8, ' ')} ${listTime(st.mtimeMs)} ${shown}${tail}`;
    };

    const onCommand = async (line: string): Promise<void> => {
      const sp = line.indexOf(' ');
      const verb = (sp < 0 ? line : line.slice(0, sp)).toUpperCase();
      const arg = sp < 0 ? '' : line.slice(sp + 1);
      commands.push(line);
      dropFinal = false;
      const needAuth = !['USER', 'PASS', 'AUTH', 'FEAT', 'QUIT', 'PBSZ', 'PROT', 'OPTS', 'SYST'].includes(verb);
      if (needAuth && !authed) return reply('530 Please login');
      const forced = opts.override?.(verb, arg, { renameFrom });
      if (forced === 'HANG') return;
      if (forced !== undefined) {
        if (verb === 'RNTO') renameFrom = undefined;
        if (['RETR', 'STOR', 'LIST', 'MLSD', 'NLST'].includes(verb)) await takeData().then((d) => d.destroy()).catch(() => undefined);
        if (forced === 'CLOSE') {
          sock.destroy();
          return;
        }
        return reply(forced);
      }
      dropFinal = opts.dropAfter?.(verb, arg, { renameFrom }) ?? false;
      try {
        switch (verb) {
          case 'AUTH': {
            if (opts.security !== 'explicit' || opts.refuseAuthTls || !opts.cert) return reply('502 AUTH not supported');
            initial.removeAllListeners('data');
            reply('234 Proceed with negotiation');
            const secure = new tls.TLSSocket(initial, { isServer: true, secureContext: tls.createSecureContext({ key: opts.cert.key, cert: opts.cert.cert, ...resumable }) });
            secure.on('error', () => undefined);
            sock = secure;
            sock.on('data', onData);
            return;
          }
          case 'USER':
            user = arg;
            return reply('331 Password required');
          case 'PASS':
            if (user === opts.user && arg === opts.password) {
              authed = true;
              return reply('230 Logged in');
            }
            return reply('530 Login incorrect');
          case 'FEAT': {
            const f = [' EPSV', ' PASV', ' SIZE', ' UTF8'];
            if (opts.security !== 'plain') f.push(' AUTH TLS', ' PBSZ', ' PROT');
            if (opts.mlsd) f.push(' MLST type*;size*;modify*;unix.mode*;');
            if (opts.mdtm) f.push(' MDTM');
            if (opts.mfmt) f.push(' MFMT');
            return reply(`211-Features:\r\n${f.join('\r\n')}\r\n211 End`);
          }
          case 'TYPE':
          case 'STRU':
          case 'OPTS':
          case 'NOOP':
            return reply('200 OK');
          case 'PBSZ':
            return reply(opts.security === 'plain' ? '502 No TLS' : '200 PBSZ=0');
          case 'PROT':
            if (opts.refuseProt || opts.security === 'plain') return reply('536 PROT not supported');
            prot = arg.toUpperCase() === 'P';
            return reply('200 PROT now Private');
          case 'PWD':
            return reply(`257 "${cwd}"`);
          case 'CWD': {
            const st = await lstat(local(arg)).catch(() => undefined);
            if (!st?.isDirectory()) return reply('550 Failed to change directory');
            cwd = serverPath(arg);
            return reply('250 Directory successfully changed');
          }
          case 'EPSV':
          case 'PASV': {
            if (verb === 'PASV' && !opts.pasv) return reply('502 Use EPSV');
            const dataCert = opts.dataCert ?? opts.cert;
            lateTls = prot && !!dataCert && opts.lateDataTls === true;
            const server = prot && dataCert && !lateTls ? tls.createServer({ key: dataCert.key, cert: dataCert.cert, ...resumable }) : net.createServer();
            servers.add(server);
            const event = prot && !lateTls ? 'secureConnection' : 'connection';
            pending = new Promise<Socket>((resolve) => {
              server.once(event, (ds: Socket) => {
                ds.on('error', () => undefined);
                sockets.add(ds);
                server.close();
                resolve(ds);
              });
            });
            await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
            const dataPort = (server.address() as AddressInfo).port;
            if (verb === 'PASV') return reply(`227 Entering Passive Mode (127,0,0,1,${dataPort >> 8},${dataPort & 255})`);
            return reply(`229 Entering Extended Passive Mode (|||${dataPort}|)`);
          }
          case 'MLSD':
          case 'LIST': {
            if (verb === 'MLSD' && !opts.mlsd) return reply('500 Unknown command');
            let target = arg;
            const all = verb === 'MLSD' || /^-a\b/.test(target);
            if (verb === 'LIST' && /^-a\b/.test(target)) {
              if (opts.refuseListA) {
                await takeData().then((d) => d.destroy()).catch(() => undefined);
                return reply('501 Invalid option -a');
              }
              target = target.replace(/^-a\s*/, '');
            }
            const where = serverPath(target || '.');
            const dir = localOf(where);
            const st = await lstat(dir).catch(() => undefined);
            if (verb === 'LIST' && opts.listOverride !== undefined) return sendData(opts.listOverride);
            if (!st?.isDirectory()) {
              if (verb === 'MLSD') {
                await takeData().then((d) => d.destroy()).catch(() => undefined);
                return reply('550 No such directory');
              }
              return sendData('', '226 Transfer done (but failed to open directory).'); // vsftpd
            }
            const names = (await readdir(dir)).filter((n) => all || !n.startsWith('.')).sort();
            const head: string[] = [];
            const lines: string[] = [];
            if (verb === 'MLSD') head.push(`type=cdir;modify=${timeval(st.mtimeMs)}; .`, `type=pdir;modify=${timeval(st.mtimeMs)}; ..`);
            else head.push(`total ${names.length}`);
            for (const n of names) lines.push(await entryLine(dir, n, verb === 'MLSD' ? 'mlsd' : 'list', opts.listName?.(where, n)));
            const alter = opts.listing?.(where, { verb, viaCwd: target === '' });
            let text = [...head, ...lines.slice(0, alter?.keep ?? lines.length)].map((l) => `${l}\r\n`).join('');
            if (alter?.cut) text = text.slice(0, text.length - 6);
            return sendData(text, alter?.final);
          }
          case 'MLST': {
            if (!opts.mlsd) return reply('500 Unknown command');
            const p = local(arg);
            const st = await lstat(p).catch(() => undefined);
            if (!st) return reply('550 No such file');
            const lineFor = await entryLine(path.dirname(p), path.basename(p), 'mlsd');
            return reply(`250-Listing ${arg}\r\n ${lineFor.replace(/ [^ ]*$/, ` ${arg}`)}\r\n250 End`);
          }
          case 'MDTM': {
            if (!opts.mdtm) return reply('500 Unknown command');
            const m = /^(\d{14}) (.+)$/.exec(arg);
            if (m) {
              if (!opts.mdtmSet) return reply('550 Could not get file modification time');
              const t = parseTimeval(m[1]!)!;
              await utimes(local(m[2]!), t, t);
              return reply('213 File modification time set');
            }
            const st = await lstat(local(arg)).catch(() => undefined);
            if (!st?.isFile()) return reply('550 Could not get file modification time');
            return reply(`213 ${timeval(st.mtimeMs)}`);
          }
          case 'MFMT': {
            if (!opts.mfmt) return reply('500 Unknown command');
            const m = /^(\d{14}) (.+)$/.exec(arg);
            if (!m) return reply('501 Bad syntax');
            const t = parseTimeval(m[1]!)!;
            await utimes(local(m[2]!), t, t);
            return reply(`213 Modify=${m[1]}; ${m[2]}`);
          }
          case 'SIZE': {
            const st = await lstat(local(arg)).catch(() => undefined);
            if (!st?.isFile()) return reply('550 Could not get file size');
            return reply(`213 ${st.size}`);
          }
          case 'RETR': {
            const p = local(arg);
            const st = await lstat(p).catch(() => undefined);
            if (!st?.isFile()) {
              await takeData().then((d) => d.destroy()).catch(() => undefined);
              return reply('550 Failed to open file');
            }
            return sendData(await readFile(p), undefined, opts.slowRetr);
          }
          case 'STOR': {
            const raw = await takeData();
            if (reuseRefused(raw)) return;
            reply('150 Ok to send data');
            const ds = afterPreliminary(raw);
            const chunks: Buffer[] = [];
            ds.on('data', (c: Buffer) => {
              chunks.push(c);
              dataBytesReceived += c.length;
            });
            await new Promise<void>((resolve) => {
              let done = false;
              const end = (): void => {
                if (done) return;
                done = true;
                resolve();
              };
              ds.once('end', end);
              ds.once('close', end);
            });
            await writeFile(local(arg), Buffer.concat(chunks));
            return reply('226 Transfer complete');
          }
          case 'DELE': {
            const st = await lstat(local(arg)).catch(() => undefined);
            if (!st || st.isDirectory()) return reply('550 Delete operation failed');
            await unlink(local(arg));
            return reply('250 Delete operation successful');
          }
          case 'RMD':
            await rmdir(local(arg)).then(
              () => reply('250 Remove directory operation successful'),
              () => reply('550 Remove directory operation failed'),
            );
            return;
          case 'MKD':
            await mkdir(local(arg)).then(
              () => reply(`257 "${arg}" created`),
              () => reply('550 Create directory operation failed'),
            );
            return;
          case 'RNFR':
            if (!(await lstat(local(arg)).catch(() => undefined))) return reply('550 RNFR command failed');
            renameFrom = arg;
            return reply('350 Ready for RNTO');
          case 'RNTO':
            if (!renameFrom) return reply('503 RNFR required first');
            await rename(local(renameFrom), local(arg));
            renameFrom = undefined;
            return reply('250 Rename successful');
          case 'SITE': {
            const m = /^CHMOD ([0-7]{3,4}) (.+)$/i.exec(arg);
            if (!m || !opts.chmod) return reply('500 Unknown SITE command');
            await chmod(local(m[2]!), parseInt(m[1]!, 8));
            return reply('200 SITE CHMOD command ok');
          }
          case 'QUIT':
            reply('221 Goodbye');
            sock.end();
            return;
          default:
            return reply('502 Command not implemented');
        }
      } catch (err) {
        return reply(`451 ${(err as Error).message.replace(/[\r\n]/g, ' ')}`);
      }
    };

    function onData(chunk: Buffer): void {
      buf += chunk.toString('utf8');
      let i: number;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        queue = queue.then(() => onCommand(line));
      }
    }

    sockets.add(initial);
    controlConnections.total++;
    controlConnections.open++;
    initial.once('close', () => controlConnections.open--);
    initial.on('error', () => undefined);
    sock.on('data', onData);
    reply('220 mini-ftp ready');
  };

  const control =
    opts.security === 'implicit' && opts.cert
      ? tls.createServer({ key: opts.cert.key, cert: opts.cert.cert, ...resumable }, (s) => handle(s))
      : net.createServer((s) => handle(s));
  control.on('tlsClientError', () => undefined);
  await new Promise<void>((resolve) => control.listen(0, '127.0.0.1', resolve));
  return {
    port: (control.address() as AddressInfo).port,
    commands,
    get dataBytesReceived() {
      return dataBytesReceived;
    },
    dataSessionsReused,
    controlConnections,
    async close() {
      for (const s of sockets) s.destroy();
      for (const s of servers) s.close();
      await new Promise<void>((resolve) => control.close(() => resolve()));
    },
  };
}
