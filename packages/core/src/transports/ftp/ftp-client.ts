/*
 * FTP session over basic-ftp (pure JS, one control connection per transport, passive mode only).
 *
 * Security: FTPS explicit (AUTH TLS right after connecting) or implicit (TLS from the first byte), with
 * the data channel protected too (PBSZ 0 + PROT P are required, not best effort). The certificate is
 * checked by Navette (ftp-tls.ts) once the handshake completes and before USER/PASS are sent; every data
 * connection is checked against the control connection's certificate (checkFtpDataChannel). Data
 * connections always go to the control connection's address (EPSV, or PASV with the advertised address
 * ignored: no FTP bounce). Plain FTP only when the caller asked for it.
 *
 * One command at a time: every operation takes the session lock (a download holds it until its stream is
 * consumed). Paths are absolute. Errors: FTP_CONNECT_FAILED, FTP_AUTH_FAILED, FTP_TLS_UNSUPPORTED,
 * FTP_TLS_UNTRUSTED, FTP_TLS_PIN_MISMATCH, FTP_TLS_PINS_INVALID, FTP_DISCONNECTED, FTP_LIST_UNSUPPORTED;
 * a missing path is an error with code ENOENT (isMissingError); other server refusals are FtpCommandError.
 * The password is only held by basic-ftp for the login and never appears in an error.
 */
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { TLSSocket } from 'node:tls';
import type { ConnectionOptions } from 'node:tls';
import { Client, FTPError } from 'basic-ftp';
import type { FTPContext, FTPResponse } from 'basic-ftp';
import { NavetteError } from '../../errors.js';
import { errMessage, tempNameFor } from '../shared/tree.js';
import type { RemoteSession, RemoteStatsLike } from '../shared/bridged-transport.js';
import { formatFtpTimeval, parseFtpListing, parseFtpTimeval, parseMlsdLine } from './ftp-list.js';
import type { FtpListEntry, FtpListFormat } from './ftp-list.js';
import { certificateInfo, checkFtpDataChannel, decideFtpTlsTrust, ftpTlsPin } from './ftp-tls.js';
import type { FtpCertificateInfo, FtpSecurity, FtpTlsInfo, FtpTlsTrust } from './ftp-tls.js';

export interface FtpConnectOptions {
  host: string;
  port: number;
  username: string;
  password: string;
  security: FtpSecurity;
  /** Pinned certificates (read only: a session never pins). */
  tlsPinsFile: string;
  /** Inactivity timeout of the control and data connections (default 30 s). */
  timeoutMs?: number;
  signal?: AbortSignal;
  log?: (message: string) => void;
}

/** What the server announced (FEAT) and what Navette found out while using it. */
export interface FtpFeatures {
  /** MLST/MLSD (RFC 3659): exact listings. */
  mlst: boolean;
  /** MDTM: exact modification time of one file. */
  mdtm: boolean;
  /** MFMT: set the modification time of one file. */
  mfmt: boolean;
}

/** A server refusal (4xx/5xx) of one command (`details`: after a failed renameOver, what each name holds). */
export class FtpCommandError extends Error {
  readonly details?: Record<string, unknown>;
  constructor(
    message: string,
    readonly ftpCode: number,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'FtpCommandError';
    if (details) this.details = details;
  }
}

/**
 * renameOver left its target missing (the previous version could not be put back): where each version
 * is. The caller keeps both files.
 */
export function renameLeftTargetMissing(err: unknown): { target: string; temp: string; previous: string } | undefined {
  const d = (err as { details?: Record<string, unknown> } | undefined)?.details;
  if (d?.targetMissing !== true || typeof d.target !== 'string' || typeof d.temp !== 'string' || typeof d.previous !== 'string') return undefined;
  return { target: d.target, temp: d.temp, previous: d.previous };
}

/** The path does not exist (code ENOENT, as isMissingError expects). */
export class FtpPathMissingError extends Error {
  readonly code = 'ENOENT';
  constructor(p: string) {
    super(`${p}: no such file or directory`);
    this.name = 'FtpPathMissingError';
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;
/** Server answers meaning "this command is not implemented / not understood". */
const NOT_IMPLEMENTED = new Set([500, 501, 502, 504]);

/** RNTO refusals that may mean "the target exists" (the only case renameOver tries again). */
const RNTO_EXISTS_CODES = new Set([550, 553]);

type ListCommand = 'MLSD' | 'LIST -a' | 'LIST';

/** The server's text of a refusal, without its code. */
function ftpText(err: FTPError): string {
  return err.message.replace(/^\d{3}[ -]?/, '').trim();
}

/** A unique hidden name next to `p` for its previous version while it is replaced (no extension: never run as PHP). */
function asideNameFor(p: string): string {
  const dir = path.posix.dirname(p);
  const base = path.posix.basename(p).slice(0, 160).replace(/\./g, '_');
  return `${dir === '/' ? '' : dir}/.navette-old-${randomBytes(4).toString('hex')}-${base}`;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new NavetteError('CANCELLED', 'Cancelled');
}

function authorizationCode(e: unknown): string | undefined {
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object') {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    const message = (e as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return undefined;
}

function isTlsFailure(err: unknown): boolean {
  const code = (err as { code?: unknown }).code;
  const message = errMessage(err);
  return (typeof code === 'string' && (code.startsWith('ERR_SSL') || code === 'EPROTO' || code.startsWith('ERR_TLS'))) || /\b(SSL|TLS)\b|wrong version number/i.test(message);
}

/** basic-ftp's Client with raw listings (Navette parses them itself, strictly). */
class RawListClient extends Client {
  private captured: string | undefined;

  constructor(timeout: number) {
    super(timeout, { allowSeparateTransferHost: false });
    this.parseList = (text: string) => {
      this.captured = text;
      return [];
    };
  }

  async rawList(command: string): Promise<string> {
    this.captured = undefined;
    await this.prepareTransfer(this.ftp);
    await this._requestListWithCommand(command);
    return this.captured ?? '';
  }
}

/** The verdict on one data connection's TLS (settled once: resolved when verified, rejected otherwise). */
interface DataGate {
  readonly promise: Promise<void>;
  settle(err?: Error): void;
}

function dataGate(): DataGate {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => undefined); // transfers that never wait on it (downloads, listings)
  let settled = false;
  return {
    promise,
    settle(err?: Error) {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    },
  };
}

function entryStats(e: FtpListEntry): RemoteStatsLike {
  const typeBits = e.kind === 'dir' ? 0o040000 : e.kind === 'file' ? 0o100000 : e.kind === 'symlink' ? 0o120000 : 0;
  const perms = e.mode ?? (e.kind === 'dir' ? 0o755 : 0o644);
  return {
    mode: typeBits | perms,
    size: e.size,
    mtime: e.mtime,
    isDirectory: () => e.kind === 'dir',
    isFile: () => e.kind === 'file',
    isSymbolicLink: () => e.kind === 'symlink',
  };
}

export class FtpSession implements RemoteSession {
  readonly tls: FtpTlsInfo;
  readonly features: FtpFeatures;
  private dead = false;
  private fatal: Error | undefined;
  private queue: Promise<void> = Promise.resolve();
  private listCommand: ListCommand | undefined;
  private chmodSupported = true;
  /** How modification times are set: MFMT, `MDTM <time> <path>` (vsftpd), or not at all. */
  private mtimeMode: 'mfmt' | 'mdtm' | 'none' | undefined;
  private mtimeVerified = false;
  /** Verdict on the current transfer's data connection (FTPS only; set by guardDataChannels). */
  private dataGate: DataGate | undefined;

  private constructor(
    private readonly client: RawListClient,
    private readonly endpoint: string,
    tls: FtpTlsInfo,
    features: FtpFeatures,
  ) {
    this.tls = tls;
    this.features = features;
  }

  get alive(): boolean {
    return !this.dead && !this.fatal && !this.client.closed;
  }

  /**
   * True once listings come from a plain LIST (no MLSD, `LIST -a` refused): servers often leave dot-files
   * (`.htaccess`...) out of those, so a listing says nothing about them.
   */
  get listingMayHideDotFiles(): boolean {
    return this.listCommand === 'LIST';
  }

  /** True when listings give exact modification times (MLSD, or LIST completed by MDTM). */
  get preciseListing(): boolean {
    return this.features.mlst || this.features.mdtm;
  }

  static async open(opts: FtpConnectOptions): Promise<FtpSession> {
    const endpoint = `${opts.username}@${opts.host}:${opts.port}`;
    if (opts.signal?.aborted) throw abortError(opts.signal);
    if (/[\r\n\0]/.test(opts.username) || /[\r\n\0]/.test(opts.password)) {
      throw new NavetteError('FTP_AUTH_FAILED', `${endpoint}: the user name or password contains a line break or NUL character`);
    }
    const tlsOn = opts.security !== 'plain';
    const pin = tlsOn ? await ftpTlsPin(opts.tlsPinsFile, opts.host, opts.port) : undefined;
    const client = new RawListClient(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    client.ftp.verbose = false;
    const onAbort = (): void => client.close();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const failed = (err: unknown): unknown => (opts.signal?.aborted ? abortError(opts.signal) : err);
    try {
      const tlsOptions: ConnectionOptions = {
        host: opts.host,
        // Navette decides (decideFtpTlsTrust) once the handshake is done, before anything is sent.
        rejectUnauthorized: false,
        ...(isIP(opts.host) === 0 ? { servername: opts.host } : {}),
      };

      // 1. Connect (implicit: TLS from the first byte).
      let tcpUp = false;
      let secured = false;
      try {
        let connecting: Promise<FTPResponse>;
        if (opts.security === 'ftps-implicit') {
          connecting = client.connectImplicitTLS(opts.host, opts.port, tlsOptions);
          client.ftp.socket.once('connect', () => {
            tcpUp = true;
          });
          client.ftp.socket.once('secureConnect', () => {
            secured = true;
          });
        } else {
          connecting = client.connect(opts.host, opts.port);
        }
        await connecting;
      } catch (err) {
        if (opts.signal?.aborted) throw abortError(opts.signal);
        if (opts.security === 'ftps-implicit' && tcpUp && !secured) {
          throw new NavetteError('FTP_TLS_UNSUPPORTED', `${endpoint}: implicit TLS handshake failed (${errMessage(err)}): is this port really implicit FTPS?`, { cause: err });
        }
        throw new NavetteError('FTP_CONNECT_FAILED', `Cannot connect to ${endpoint}: ${errMessage(err)}`, { cause: err });
      }

      // 2. Explicit FTPS: AUTH TLS before anything else.
      if (opts.security === 'ftps-explicit') {
        try {
          await client.useTLS(tlsOptions);
        } catch (err) {
          if (opts.signal?.aborted) throw abortError(opts.signal);
          if (err instanceof FTPError) {
            throw new NavetteError('FTP_TLS_UNSUPPORTED', `${endpoint} refused AUTH TLS (${err.code} ${err.message.trim()}): the server does not offer explicit FTPS`, { cause: err });
          }
          if (isTlsFailure(err) || !client.closed) {
            throw new NavetteError('FTP_TLS_UNSUPPORTED', `${endpoint}: TLS handshake failed (${errMessage(err)})`, { cause: err });
          }
          throw new NavetteError('FTP_CONNECT_FAILED', `Connection to ${endpoint} lost during the TLS handshake (${errMessage(err)})`, { cause: err });
        }
      }

      // 3. Certificate check, before USER/PASS.
      let tls: FtpTlsInfo = { security: opts.security, trust: 'none' };
      let control: { host: string; port: number; trust: FtpTlsTrust; cert: FtpCertificateInfo } | undefined;
      if (tlsOn) {
        const sock = client.ftp.socket;
        if (!(sock instanceof TLSSocket)) throw new NavetteError('FTP_TLS_UNSUPPORTED', `${endpoint}: the control connection is not encrypted`);
        const cert = certificateInfo(sock.getPeerCertificate());
        const trust = decideFtpTlsTrust({
          host: opts.host,
          port: opts.port,
          authorized: sock.authorized,
          authorizationError: authorizationCode(sock.authorizationError),
          cert,
          pin,
        });
        const protocol = sock.getProtocol();
        tls = {
          security: opts.security,
          trust,
          ...(protocol ? { protocol } : {}),
          ...(cert ? { fingerprint256: cert.fingerprint256, subject: cert.subject, validTo: cert.validTo } : {}),
        };
        control = { host: opts.host, port: opts.port, trust, cert: cert! };
        opts.log?.(
          `${protocol ?? 'TLS'}: certificate of ${opts.host}:${opts.port} ${trust === 'ca' ? 'valid (system CAs)' : `matches the pinned fingerprint ${cert!.fingerprint256}`}`,
        );
      }

      // 4. Login.
      try {
        await client.login(opts.username, opts.password);
      } catch (err) {
        if (opts.signal?.aborted) throw abortError(opts.signal);
        if (err instanceof FTPError && (err.code === 530 || err.code === 331 || err.code === 332)) {
          throw new NavetteError('FTP_AUTH_FAILED', `${endpoint}: login refused (${err.code} ${err.message.replace(/^\d{3}[ -]?/, '').trim()})`, { cause: err });
        }
        throw new NavetteError('FTP_CONNECT_FAILED', `${endpoint}: login failed (${errMessage(err)})`, { cause: err });
      }

      // 5. Session settings.
      const feat = new Map([...(await client.features())].map(([k, v]) => [k.toUpperCase(), v]));
      const features: FtpFeatures = { mlst: feat.has('MLST'), mdtm: feat.has('MDTM'), mfmt: feat.has('MFMT') };
      await client.send('TYPE I');
      await client.sendIgnoringError('STRU F');
      await client.sendIgnoringError('OPTS UTF8 ON');
      if (features.mlst) await client.sendIgnoringError('OPTS MLST type;size;modify;unix.mode;');
      if (tlsOn) {
        try {
          await client.send('PBSZ 0');
          await client.send('PROT P');
        } catch (err) {
          if (err instanceof FTPError) {
            throw new NavetteError('FTP_TLS_UNSUPPORTED', `${endpoint} refuses to encrypt the data connections (PROT P: ${err.code} ${err.message.trim()})`, { cause: err });
          }
          throw err;
        }
      }
      const session = new FtpSession(client, endpoint, tls, features);
      if (control) session.guardDataChannels(control);
      return session;
    } catch (err) {
      client.close();
      throw failed(err);
    } finally {
      opts.signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Every data connection opened from now on must be bound to the control connection's certificate,
   * checked as soon as its TLS handshake completes. Its verdict settles the transfer's data gate: an
   * upload hands no byte to the data socket before it (basic-ftp starts writing on the 150 reply as soon
   * as the socket has a cipher, which a socket offering the control session for resumption has before its
   * handshake). A download reads nothing before it either: the check runs before the first record is
   * read. basic-ftp swaps `prepareTransfer` after its first use: the setter keeps our wrapper.
   */
  private guardDataChannels(control: { host: string; port: number; trust: FtpTlsTrust; cert: FtpCertificateInfo }): void {
    const client = this.client;
    let inner = client.prepareTransfer;
    const guarded = async (ftp: FTPContext): Promise<FTPResponse> => {
      const res = await inner(ftp);
      const ds = ftp.dataSocket;
      if (!(ds instanceof TLSSocket)) {
        const err = new NavetteError('FTP_TLS_UNSUPPORTED', `${this.endpoint}: a data connection is not encrypted`);
        this.fatal = err;
        ftp.closeWithError(err);
        throw err;
      }
      const gate = dataGate();
      this.dataGate = gate;
      ds.once('secureConnect', () => {
        // Runs inside the socket's event: nothing may throw from here.
        try {
          const fingerprint256 = (ds.getPeerCertificate() as { fingerprint256?: string }).fingerprint256;
          checkFtpDataChannel({ reused: ds.isSessionReused(), authorized: ds.authorized, fingerprint256 }, control);
          gate.settle();
        } catch (err) {
          const e = err instanceof Error ? err : new Error(errMessage(err));
          this.fatal = e;
          gate.settle(e);
          // basic-ftp may have its own `secureConnect` listener still to run in this dispatch (an upload
          // waiting for the handshake: it pipes the source into the socket, and Node's pipeline throws on a
          // destroyed one). Then the socket is destroyed on the next tick: the rejected gate already keeps
          // every byte from it. Otherwise it is destroyed now (a download reads nothing more).
          const pending = ds.listenerCount('secureConnect') > 0;
          if (!pending) ds.destroy();
          // The context closes on the next tick too, so that listener still finds its data socket.
          process.nextTick(() => {
            try {
              ds.destroy();
              ftp.closeWithError(e);
            } catch {
              // already closed
            }
          });
        }
      });
      return res;
    };
    Object.defineProperty(client, 'prepareTransfer', {
      configurable: true,
      get: () => guarded,
      set: (strategy: typeof inner) => {
        inner = strategy;
      },
    });
  }

  /** A transfer ended: a source still waiting for a verdict (lost connection) is released with an error. */
  private releaseDataGate(): void {
    this.dataGate?.settle(new NavetteError('FTP_DISCONNECTED', `FTP data connection to ${this.endpoint} closed before its TLS was verified`));
  }

  /** Resolves once the current transfer's data connection is verified (at once in plain FTP). */
  private dataChannelVerified(): Promise<void> {
    if (this.tls.security === 'plain') return Promise.resolve();
    const gate = this.dataGate;
    if (!gate) return Promise.reject(this.fatal ?? new NavetteError('FTP_TLS_UNSUPPORTED', `${this.endpoint}: a data connection was not checked`));
    return gate.promise;
  }

  // -------------------------------------------------------------------------
  // Lock and errors
  // -------------------------------------------------------------------------

  private async lock(): Promise<() => void> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.queue;
    this.queue = prev.then(() => next);
    await prev;
    return release;
  }

  private guard(): void {
    if (this.fatal) throw this.fatal;
    if (this.dead || this.client.closed) throw new NavetteError('FTP_DISCONNECTED', `FTP connection to ${this.endpoint} lost`);
  }

  /** A basic-ftp error as a Navette one (server refusal, lost connection, TLS refusal of a data connection). */
  private translate(err: unknown, what: string): unknown {
    if (this.fatal) return this.fatal;
    if (err instanceof NavetteError || err instanceof FtpPathMissingError || err instanceof FtpCommandError) return err;
    if (err instanceof FTPError) return new FtpCommandError(`${what}: ${err.code} ${ftpText(err)}`, err.code);
    if (this.client.closed) return new NavetteError('FTP_DISCONNECTED', `FTP connection to ${this.endpoint} lost (${errMessage(err)})`, { cause: err });
    return err;
  }

  private async run<T>(what: string, fn: () => Promise<T>): Promise<T> {
    const release = await this.lock();
    try {
      this.guard();
      return await fn();
    } catch (err) {
      throw this.translate(err, what);
    } finally {
      release();
    }
  }

  // -------------------------------------------------------------------------
  // Listings and stats (unlocked helpers run inside `run`)
  // -------------------------------------------------------------------------

  private async listUnlocked(dir: string, preciseFiles: boolean): Promise<FtpListEntry[]> {
    const candidates: ListCommand[] = this.listCommand ? [this.listCommand] : this.features.mlst ? ['MLSD', 'LIST -a', 'LIST'] : ['LIST -a', 'LIST'];
    let raw: string | undefined;
    let used: ListCommand | undefined;
    let lastErr: unknown;
    for (const cmd of candidates) {
      try {
        raw = await this.client.rawList(`${cmd} ${dir}`);
        used = cmd;
        break;
      } catch (err) {
        // Only "not implemented" moves on to the next command; a 550 (missing, refused) is the answer.
        if (err instanceof FTPError && NOT_IMPLEMENTED.has(err.code) && !this.listCommand) {
          lastErr = err;
          continue;
        }
        throw err;
      }
    }
    if (raw === undefined || used === undefined) {
      throw new NavetteError('FTP_LIST_UNSUPPORTED', `${this.endpoint} supports neither MLSD nor LIST (${errMessage(lastErr)})`, { cause: lastErr });
    }
    this.listCommand = used;
    const format: FtpListFormat = used === 'MLSD' ? 'mlsd' : 'list';
    const entries = parseFtpListing(raw, format, { where: dir });
    if (format === 'list' && preciseFiles && this.features.mdtm) {
      for (const e of entries) {
        if (e.kind !== 'file') continue;
        const t = await this.mdtmUnlocked(dir === '/' ? `/${e.name}` : `${dir}/${e.name}`);
        if (t !== undefined) {
          e.mtime = t;
          e.precise = true;
        }
      }
    }
    return entries;
  }

  private async mdtmUnlocked(p: string): Promise<number | undefined> {
    try {
      const res = await this.client.send(`MDTM ${p}`);
      return parseFtpTimeval(res.message.slice(4));
    } catch (err) {
      if (err instanceof FTPError) return undefined;
      throw err;
    }
  }

  private async statUnlocked(p: string): Promise<FtpListEntry | undefined> {
    if (p === '/') return { name: '/', kind: 'dir', size: 0, mtime: 0, precise: false };
    if (this.features.mlst) {
      let res: FTPResponse;
      try {
        res = await this.client.send(`MLST ${p}`);
      } catch (err) {
        if (err instanceof FTPError && err.code === 550) return undefined;
        throw err;
      }
      const line = res.message.split(/\r?\n/).find((l) => /^ ?\S*=\S*;/.test(l));
      const entry = line === undefined ? null : parseMlsdLine(line.startsWith(' ') ? line.slice(1) : line);
      if (!entry) throw new NavetteError('FTP_LIST_UNSUPPORTED', `Cannot read the MLST answer for ${p}: ${JSON.stringify(res.message.slice(0, 200))}`);
      return { ...entry, name: path.posix.basename(p) };
    }
    const parent = path.posix.dirname(p);
    const name = path.posix.basename(p);
    let entries: FtpListEntry[];
    try {
      entries = await this.listUnlocked(parent, false);
    } catch (err) {
      if (err instanceof FTPError && err.code === 550) return undefined;
      throw err;
    }
    const entry = entries.find((e) => e.name === name);
    if (entry?.kind === 'file' && this.features.mdtm) {
      const t = await this.mdtmUnlocked(p);
      if (t !== undefined) return { ...entry, mtime: t, precise: true };
    }
    return entry;
  }

  /** Entries of a directory (exact mtimes for files when the server can give them). */
  list(dir: string): Promise<FtpListEntry[]> {
    return this.run(`List ${dir}`, () => this.listUnlocked(dir, true));
  }

  /** The entry at `p`, or undefined when it does not exist. */
  entry(p: string): Promise<FtpListEntry | undefined> {
    return this.run(`Stat ${p}`, () => this.statUnlocked(p));
  }

  async stat(p: string): Promise<RemoteStatsLike> {
    const e = await this.entry(p);
    if (!e) throw new FtpPathMissingError(p);
    return entryStats(e);
  }

  async lstatMaybe(p: string): Promise<RemoteStatsLike | undefined> {
    const e = await this.entry(p);
    return e ? entryStats(e) : undefined;
  }

  /**
   * True only when `p` is confirmed gone: MLST says missing (a 550 may also be a refusal) AND the
   * parent's listing has no such name. A listing that may hide dot-files cannot confirm a dot-file; a
   * failed listing throws.
   */
  absent(p: string): Promise<boolean> {
    return this.run(`Check ${p}`, async () => {
      if (this.features.mlst) {
        try {
          await this.client.send(`MLST ${p}`);
          return false;
        } catch (err) {
          if (!(err instanceof FTPError && err.code === 550)) throw err;
        }
      }
      const name = path.posix.basename(p);
      const entries = await this.listUnlocked(path.posix.dirname(p), false);
      if (entries.some((e) => e.name === name)) return false;
      return !(name.startsWith('.') && this.listingMayHideDotFiles);
    });
  }

  async readlink(p: string): Promise<string> {
    const e = await this.entry(p);
    if (!e) throw new FtpPathMissingError(p);
    if (e.kind !== 'symlink' || e.target === undefined) throw new Error(`${p}: the server does not show this symlink's target`);
    return e.target;
  }

  // -------------------------------------------------------------------------
  // Changes
  // -------------------------------------------------------------------------

  /** A 550 on `p`: missing (ENOENT) when the path is indeed gone, else the refusal itself. */
  private async missingOr(err: unknown, p: string): Promise<unknown> {
    if (err instanceof FTPError && err.code === 550 && (await this.statUnlocked(p).catch(() => null)) === undefined) return new FtpPathMissingError(p);
    return err;
  }

  /** Delete a file; false when it did not exist. */
  unlinkMaybe(p: string): Promise<boolean> {
    return this.run(`Delete ${p}`, async () => {
      try {
        await this.client.send(`DELE ${p}`);
        return true;
      } catch (err) {
        const e = await this.missingOr(err, p);
        if (e instanceof FtpPathMissingError) return false;
        throw e;
      }
    });
  }

  /** Remove an empty directory; false when it did not exist. */
  rmdirMaybe(p: string): Promise<boolean> {
    return this.run(`Remove directory ${p}`, async () => {
      try {
        await this.client.send(`RMD ${p}`);
        return true;
      } catch (err) {
        const e = await this.missingOr(err, p);
        if (e instanceof FtpPathMissingError) return false;
        throw e;
      }
    });
  }

  /** Create a directory (fine when it already exists as a directory). */
  mkdir(p: string): Promise<void> {
    return this.run(`Create directory ${p}`, async () => {
      try {
        await this.client.send(`MKD ${p}`);
      } catch (err) {
        if (err instanceof FTPError && (await this.statUnlocked(p).catch(() => undefined))?.kind === 'dir') return;
        throw err;
      }
    });
  }

  /** SITE CHMOD; false when the server refuses or does not offer it (not asked again once unsupported). */
  chmod(p: string, mode: number): Promise<boolean> {
    if (!this.chmodSupported) return Promise.resolve(false);
    return this.run(`Chmod ${p}`, async () => {
      try {
        await this.client.send(`SITE CHMOD ${(mode & 0o7777).toString(8).padStart(3, '0')} ${p}`);
        return true;
      } catch (err) {
        if (!(err instanceof FTPError)) throw err;
        if (NOT_IMPLEMENTED.has(err.code)) this.chmodSupported = false;
        return false;
      }
    });
  }

  async setstat(p: string, attrs: { mode?: number }): Promise<void> {
    if (attrs.mode !== undefined && !(await this.chmod(p, attrs.mode))) {
      throw new FtpCommandError(`Chmod ${p}: the server refused SITE CHMOD`, 550);
    }
  }

  /**
   * Set the modification time of a file (MFMT, else vsftpd's `MDTM <time> <path>`), checked once per
   * session by reading it back when MDTM is available. False when the server cannot do it.
   */
  setMtime(p: string, seconds: number): Promise<boolean> {
    if (this.mtimeMode === 'none') return Promise.resolve(false);
    return this.run(`Set modification time of ${p}`, async () => {
      const stamp = formatFtpTimeval(seconds);
      const attempt = async (mode: 'mfmt' | 'mdtm'): Promise<boolean> => {
        try {
          await this.client.send(mode === 'mfmt' ? `MFMT ${stamp} ${p}` : `MDTM ${stamp} ${p}`);
          return true;
        } catch (err) {
          if (err instanceof FTPError) return false;
          throw err;
        }
      };
      let ok: boolean;
      if (this.mtimeMode === undefined) {
        if (this.features.mfmt && (await attempt('mfmt'))) this.mtimeMode = 'mfmt';
        else if (this.features.mdtm && (await attempt('mdtm'))) this.mtimeMode = 'mdtm';
        else this.mtimeMode = 'none';
        ok = this.mtimeMode !== 'none';
      } else {
        ok = this.mtimeMode !== 'none' && (await attempt(this.mtimeMode));
      }
      if (ok && !this.mtimeVerified && this.features.mdtm) {
        // A server applying another time zone would make every later comparison fail: check once.
        this.mtimeVerified = true;
        const back = await this.mdtmUnlocked(p);
        if (back !== undefined && back !== seconds) {
          this.mtimeMode = 'none';
          return false;
        }
      }
      return ok;
    });
  }

  /** RNFR/RNTO. */
  rename(from: string, to: string): Promise<void> {
    return this.run(`Rename ${from}`, async () => {
      await this.client.rename(from, to);
    });
  }

  private async renameUnlocked(from: string, to: string): Promise<void> {
    await this.client.send(`RNFR ${from}`);
    await this.client.send(`RNTO ${to}`);
  }

  /**
   * Whether `p` exists: MLST, else SIZE (files), else its parent's listing. Undefined when it cannot be
   * told (a dot-file the listing may hide, a failed listing).
   */
  private async existsUnlocked(p: string): Promise<boolean | undefined> {
    if (this.features.mlst) {
      try {
        await this.client.send(`MLST ${p}`);
        return true;
      } catch (err) {
        if (!(err instanceof FTPError)) throw err;
        return err.code === 550 ? false : undefined;
      }
    }
    try {
      await this.client.send(`SIZE ${p}`);
      return true;
    } catch (err) {
      if (!(err instanceof FTPError)) throw err;
      if (!NOT_IMPLEMENTED.has(err.code)) return err.code === 550 ? false : undefined;
    }
    const name = path.posix.basename(p);
    try {
      const entries = await this.listUnlocked(path.posix.dirname(p), false);
      if (entries.some((e) => e.name === name)) return true;
      return name.startsWith('.') && this.listingMayHideDotFiles ? undefined : false;
    } catch (err) {
      if (err instanceof FTPError) return undefined;
      throw err;
    }
  }

  /** A failed rename as a typed error (FtpCommandError for a server refusal), with what each name holds. */
  private renameError(err: unknown, message: string, details: Record<string, unknown>): unknown {
    if (err instanceof FTPError) return new FtpCommandError(`${message} (${err.code} ${ftpText(err)})`, err.code, details);
    const t = this.translate(err, message);
    if (t instanceof NavetteError) return new NavetteError(t.code, `${message} (${t.message})`, { cause: t, details: { ...t.details, ...details } });
    return t;
  }

  /**
   * Rename `from` (a temp file) over the existing file `to`. Some servers refuse RNTO onto an existing
   * file: only that case gets a second try (an "exists"-like refusal of RNTO, with `from` and `to` both
   * still there); any other refusal (quota, busy, source missing...) is the answer, `to` untouched. The
   * second try moves `to` aside to a unique hidden `.navette-old-…` name, renames `from` into place, then
   * deletes the aside copy; if `from` cannot be renamed, the aside copy is renamed back. `to` is only
   * missing if that fails too: the error then says which name holds which version (details
   * `targetMissing`, `previous`), and both are kept.
   *
   * Returns the aside copy's path when it could not be deleted afterwards (undefined normally).
   */
  renameOver(from: string, to: string): Promise<string | undefined> {
    const what = `Rename ${from} over ${to}`;
    const details = { target: to, temp: from };
    return this.run(what, async () => {
      await this.client.send(`RNFR ${from}`).catch((err: unknown) => {
        throw this.renameError(err, `${what}: refused, ${to} is unchanged`, details);
      });
      let refused: FTPError;
      try {
        await this.client.send(`RNTO ${to}`);
        return undefined;
      } catch (err) {
        if (!(err instanceof FTPError)) throw this.renameError(err, `${what} failed, ${to} is unchanged`, details);
        refused = err;
      }
      if (!RNTO_EXISTS_CODES.has(refused.code) || (await this.existsUnlocked(from)) !== true || (await this.existsUnlocked(to)) !== true) {
        throw this.renameError(refused, `${what}: refused, ${to} is unchanged`, details);
      }

      const aside = asideNameFor(to);
      try {
        await this.renameUnlocked(to, aside);
      } catch (err) {
        throw this.renameError(err, `${what}: refused (${refused.code} ${ftpText(refused)}), and ${to} could not be moved aside: ${to} is unchanged`, details);
      }
      try {
        await this.renameUnlocked(from, to);
      } catch (err) {
        try {
          await this.renameUnlocked(aside, to);
        } catch {
          throw this.renameError(err, `${what} failed and ${to} could not be put back: ${to} is missing, its previous version is ${aside} and the new one ${from}`, {
            ...details,
            previous: aside,
            targetMissing: true,
          });
        }
        throw this.renameError(err, `${what}: refused even with ${to} moved aside, ${to} is unchanged (put back)`, details);
      }
      try {
        await this.client.send(`DELE ${aside}`);
        return undefined;
      } catch {
        return aside;
      }
    });
  }

  /**
   * STOR `data` to `p`. A cancel or a failing source ends the upload early (a short file stays at `p`:
   * the caller writes to a temp name and removes it) instead of breaking the connection.
   */
  async upload(p: string, data: AsyncIterable<Buffer> | Iterable<Buffer>, signal?: AbortSignal, onBytes?: (n: number) => void): Promise<void> {
    let sourceError: unknown;
    const verified = (): Promise<void> => this.dataChannelVerified();
    async function* guarded(): AsyncGenerator<Buffer> {
      // Nothing is read from the source (so nothing reaches the data socket) before its TLS is verified;
      // a refused data connection fails the transfer (its error is the session's fatal one).
      await verified();
      try {
        for await (const chunk of data) {
          if (signal?.aborted) return;
          yield chunk;
          onBytes?.(chunk.length);
        }
      } catch (err) {
        sourceError = err;
      }
    }
    await this.run(`Upload ${p}`, async () => {
      this.dataGate = undefined;
      try {
        await this.client.uploadFrom(Readable.from(guarded(), { objectMode: false }), p);
      } finally {
        this.releaseDataGate();
      }
    });
    if (sourceError !== undefined) throw sourceError instanceof Error ? sourceError : new Error(errMessage(sourceError));
    if (signal?.aborted) throw abortError(signal);
  }

  /**
   * RETR `p` as a stream (holds the session lock until consumed). Stopping early (cancel, consumer error)
   * closes the connection: FTP cannot abort a transfer and keep the control connection in a known state.
   */
  async *download(p: string, signal?: AbortSignal): AsyncGenerator<Buffer> {
    const release = await this.lock();
    let settled = false;
    let failure: unknown;
    let done: Promise<void> | undefined;
    try {
      this.guard();
      const pass = new PassThrough({ highWaterMark: 256 * 1024 });
      done = this.client.downloadTo(pass, p).then(
        () => {
          settled = true;
        },
        (err: unknown) => {
          settled = true;
          failure = err;
        },
      );
      try {
        for await (const chunk of pass) {
          if (signal?.aborted) throw abortError(signal);
          yield chunk as Buffer;
        }
      } catch (err) {
        if (signal?.aborted) throw abortError(signal);
        await done;
        if (failure === undefined) throw err;
      }
      await done;
      if (failure !== undefined) throw this.translate(await this.missingOr(failure, p), `Download ${p}`);
    } finally {
      if (!settled) {
        this.dead = true;
        this.client.close();
      }
      await done;
      release();
    }
  }

  /** Upload a small in-memory file atomically (temp name + rename), mode applied when the server allows it. */
  async writeFileAtomic(p: string, data: Buffer, mode: number): Promise<void> {
    const dir = path.posix.dirname(p);
    const tmp = `${dir === '/' ? '' : dir}/${tempNameFor(path.posix.basename(p))}`;
    let renamed = false;
    try {
      await this.upload(tmp, [data]);
      await this.chmod(tmp, mode);
      await this.renameOver(tmp, p);
      renamed = true;
    } catch (err) {
      // `p` missing: the temp file is one of the two versions the error names.
      if (renameLeftTargetMissing(err)) renamed = true;
      throw err;
    } finally {
      if (!renamed && this.alive) await this.unlinkMaybe(tmp).catch(() => undefined);
    }
  }

  async end(): Promise<void> {
    if (this.dead) return;
    this.dead = true;
    this.client.close();
    await Promise.resolve();
  }
}
