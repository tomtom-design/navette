/*
 * A tiny in-process FTP / FTPS server for FtpSession and FtpTransport tests, serving a local directory.
 * Just enough of RFC 959/2228/3659 for basic-ftp: AUTH TLS (explicit) or implicit TLS, USER/PASS, FEAT,
 * PBSZ/PROT, EPSV (data connections TLS when PROT P), MLSD/MLST or LIST, MDTM (read, and the vsftpd
 * `MDTM <time> <path>` form), MFMT, RETR/STOR, DELE/RMD/MKD, RNFR/RNTO, SITE CHMOD. Every command is
 * recorded (`commands`), so tests can check what the client sent (and when).
 */
import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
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
}

export interface MiniFtpServer {
  port: number;
  commands: string[];
  close(): Promise<void>;
}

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
  const sockets = new Set<Socket>();
  const servers = new Set<net.Server>();
  const local = (p: string): string => {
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
    const reply = (text: string): void => {
      if (!sock.destroyed) sock.write(`${text}\r\n`);
    };
    const takeData = async (): Promise<Socket> => {
      if (!pending) throw new Error('no data connection');
      const p = pending;
      pending = undefined;
      return p;
    };
    const sendData = async (data: Buffer | string): Promise<void> => {
      const ds = await takeData();
      reply('150 Opening data connection');
      await new Promise<void>((resolve) => {
        ds.end(data, () => resolve());
      });
      await new Promise((r) => setTimeout(r, 5));
      reply('226 Transfer complete');
    };
    const entryLine = async (dir: string, name: string, format: 'mlsd' | 'list'): Promise<string> => {
      const p = path.join(dir, name);
      const st = await lstat(p);
      const kind = st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'link' : 'file';
      if (format === 'mlsd') {
        const type = kind === 'dir' ? 'dir' : kind === 'link' ? `OS.unix=slink:${await readlink(p)}` : 'file';
        return `type=${type};size=${st.size};modify=${timeval(st.mtimeMs)};unix.mode=0${(st.mode & 0o7777).toString(8)}; ${name}`;
      }
      const tail = kind === 'link' ? ` -> ${await readlink(p)}` : '';
      return `${permString(st.mode, kind)}    1 1000     1000     ${String(st.size).padStart(8, ' ')} ${listTime(st.mtimeMs)} ${name}${tail}`;
    };

    const onCommand = async (line: string): Promise<void> => {
      const sp = line.indexOf(' ');
      const verb = (sp < 0 ? line : line.slice(0, sp)).toUpperCase();
      const arg = sp < 0 ? '' : line.slice(sp + 1);
      commands.push(line);
      const needAuth = !['USER', 'PASS', 'AUTH', 'FEAT', 'QUIT', 'PBSZ', 'PROT', 'OPTS', 'SYST'].includes(verb);
      if (needAuth && !authed) return reply('530 Please login');
      try {
        switch (verb) {
          case 'AUTH': {
            if (opts.security !== 'explicit' || opts.refuseAuthTls || !opts.cert) return reply('502 AUTH not supported');
            initial.removeAllListeners('data');
            reply('234 Proceed with negotiation');
            const secure = new tls.TLSSocket(initial, { isServer: true, secureContext: tls.createSecureContext({ key: opts.cert.key, cert: opts.cert.cert }) });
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
            return reply('257 "/"');
          case 'EPSV': {
            const dataCert = opts.dataCert ?? opts.cert;
            const server = prot && dataCert ? tls.createServer({ key: dataCert.key, cert: dataCert.cert }) : net.createServer();
            servers.add(server);
            const event = prot ? 'secureConnection' : 'connection';
            pending = new Promise<Socket>((resolve) => {
              server.once(event, (ds: Socket) => {
                ds.on('error', () => undefined);
                sockets.add(ds);
                server.close();
                resolve(ds);
              });
            });
            await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
            return reply(`229 Entering Extended Passive Mode (|||${(server.address() as AddressInfo).port}|)`);
          }
          case 'PASV':
            return reply('502 Use EPSV');
          case 'MLSD':
          case 'LIST': {
            if (verb === 'MLSD' && !opts.mlsd) return reply('500 Unknown command');
            let target = arg;
            if (verb === 'LIST' && /^-a\b/.test(target)) target = target.replace(/^-a\s*/, '');
            const dir = local(target || '/');
            const st = await lstat(dir).catch(() => undefined);
            if (verb === 'LIST' && opts.listOverride !== undefined) return sendData(opts.listOverride);
            if (!st?.isDirectory()) {
              if (verb === 'MLSD') {
                await takeData().then((d) => d.destroy()).catch(() => undefined);
                return reply('550 No such directory');
              }
              return sendData(''); // vsftpd: an empty listing
            }
            const names = (await readdir(dir)).sort();
            const lines: string[] = [];
            if (verb === 'MLSD') lines.push(`type=cdir;modify=${timeval(st.mtimeMs)}; .`, `type=pdir;modify=${timeval(st.mtimeMs)}; ..`);
            else lines.push(`total ${names.length}`);
            for (const n of names) lines.push(await entryLine(dir, n, verb === 'MLSD' ? 'mlsd' : 'list'));
            return sendData(lines.map((l) => `${l}\r\n`).join(''));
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
          case 'RETR': {
            const p = local(arg);
            const st = await lstat(p).catch(() => undefined);
            if (!st?.isFile()) {
              await takeData().then((d) => d.destroy()).catch(() => undefined);
              return reply('550 Failed to open file');
            }
            return sendData(await readFile(p));
          }
          case 'STOR': {
            const ds = await takeData();
            reply('150 Ok to send data');
            const chunks: Buffer[] = [];
            ds.on('data', (c: Buffer) => chunks.push(c));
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
    initial.on('error', () => undefined);
    sock.on('data', onData);
    reply('220 mini-ftp ready');
  };

  const control =
    opts.security === 'implicit' && opts.cert
      ? tls.createServer({ key: opts.cert.key, cert: opts.cert.cert }, (s) => handle(s))
      : net.createServer((s) => handle(s));
  control.on('tlsClientError', () => undefined);
  await new Promise<void>((resolve) => control.listen(0, '127.0.0.1', resolve));
  return {
    port: (control.address() as AddressInfo).port,
    commands,
    async close() {
      for (const s of sockets) s.destroy();
      for (const s of servers) s.close();
      await new Promise<void>((resolve) => control.close(() => resolve()));
    },
  };
}
