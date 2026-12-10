/*
 * FTP session over basic-ftp (pure JS, one control connection per transport, passive mode only).
 *
 * Security: FTPS explicit (AUTH TLS right after connecting) or implicit (TLS from the first byte), with
 * the data channel protected too (PBSZ 0 + PROT P are required, not best effort). The certificate is
 * checked by Navette (ftp-tls.ts) once the handshake completes and before USER/PASS are sent; every data
 * connection is checked against the control connection's certificate (checkFtpDataChannel), and offers the
 * control connection's latest TLS session ticket for resumption (ftp-tls-session.ts: servers may require
 * it, and Electron's BoringSSL cannot resume TLS 1.3 from getSession()). Data connections always go to the
 * control connection's address (EPSV, or PASV with the advertised address ignored: no FTP bounce). Plain
 * FTP only when the caller asked for it.
 *
 * One command at a time: every operation takes the session lock (a download holds it until its stream is
 * consumed). Paths are absolute. Errors: FTP_CONNECT_FAILED, FTP_AUTH_FAILED, FTP_TLS_UNSUPPORTED,
 * FTP_TLS_UNTRUSTED, FTP_TLS_PIN_MISMATCH, FTP_TLS_DATA_MISMATCH (a data connection's certificate differs
 * from the control connection's), FTP_TLS_PINS_INVALID, FTP_DISCONNECTED, FTP_LIST_UNSUPPORTED,
 * FTP_LIST_FAILED (a listing the server reported as successful but that failed or is incomplete: details
 * `{path, reply}`), FTP_TLS_SESSION_REUSE (a transfer refused with 425/522 after a data connection that did
 * not resume the control session: details `{reply}`), FTP_DATA_UNREACHABLE (no passive data connection
 * could be opened, EPSV then PASV, each within its own short timeout: details `{host, port, security, hint?}`; the
 * session then fails its later transfers at once); a missing path is an error with code ENOENT
 * (isMissingError); other server refusals are FtpCommandError. The password is only sent by basic-ftp for
 * the login and never appears in an error (a server reply quoted in an error has it redacted).
 */
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import type { Socket } from 'node:net';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import nodeTls, { connect as tlsConnect, TLSSocket } from 'node:tls';
import type { ConnectionOptions } from 'node:tls';
import { Client, FTPError } from 'basic-ftp';
import type { FTPContext, FTPResponse } from 'basic-ftp';
import { NavetteError } from '../../errors.js';
import { createRedactor } from '../../util/redact.js';
import type { Redactor } from '../../util/redact.js';
import { errMessage, tempNameFor } from '../shared/tree.js';
import type { RemoteSession, RemoteStatsLike } from '../shared/bridged-transport.js';
import { formatFtpTimeval, parseFtpListing, parseFtpTimeval, parseMlsdLine } from './ftp-list.js';
import type { FtpListEntry, FtpListFormat } from './ftp-list.js';
import { certificateInfo, checkFtpDataChannel, decideFtpTlsTrust, ftpTlsPin, untrustedReason } from './ftp-tls.js';
import type { FtpCertificateInfo, FtpSecurity, FtpTlsInfo, FtpTlsTrust, FtpTlsUntrustedReason } from './ftp-tls.js';
import { offerLatestTlsSession, sessionReuseRefusal } from './ftp-tls-session.js';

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
  /**
   * How long opening one passive data connection may take (default FTP_DATA_CONNECT_TIMEOUT_MS, never more
   * than `timeoutMs`): EPSV then PASV are tried, so a blocked port range fails within twice this.
   */
  dataConnectTimeoutMs?: number;
  signal?: AbortSignal;
  log?: (message: string) => void;
  /** Called once the TLS check is done, right before the login (the caller's `login` step starts). */
  onLogin?: () => void;
  /** Called whenever a command completes (a step timer counting inactivity restarts on it). */
  onActivity?: () => void;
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

/** How long one passive data connection may take to open (EPSV, then PASV: twice at most). */
export const FTP_DATA_CONNECT_TIMEOUT_MS = 15_000;

/**
 * FTP_DATA_UNREACHABLE (contract ftp-real-host-followups): the login worked, but no passive data connection
 * could be opened (refused, or no answer in time), usually because a firewall blocks the passive port range.
 * Details `{ host, port, security, hint? }`: the address and port last tried; under FTPS `hint:
 * 'plain-ftp-possible'` (T120: the UI may suggest plain FTP as the user's explicit choice). Nothing ever
 * retries without TLS.
 */
export function ftpDataUnreachable(host: string, port: number, security: FtpSecurity, cause?: unknown): NavetteError {
  const over = security === 'plain' ? 'FTP' : 'encrypted FTP';
  return new NavetteError(
    'FTP_DATA_UNREACHABLE',
    `The server accepted the login but its transfer ports can't be reached over ${over}. This is usually the host's firewall: ask them to open the passive port range for FTPS, or use SFTP.`,
    { ...(cause !== undefined ? { cause } : {}), details: { host, port, security, ...(security !== 'plain' ? { hint: 'plain-ftp-possible' } : {}) } },
  );
}

/** A passive data connection that could not be opened (refused, unreachable, no answer in time). */
class DataConnectError extends Error {
  constructor(
    readonly host: string,
    readonly port: number,
    cause: Error,
  ) {
    super(`Cannot open the data connection to ${host}:${port}: ${cause.message}`, { cause });
    this.name = 'DataConnectError';
  }
}

/**
 * Open the passive data connection to host:port: basic-ftp's connectForPassiveTransfer with a connect
 * timeout of its own (a dropped SYN fails after `timeoutMs`, not after the system's minutes). Over FTPS the
 * data connection offers the control connection's TLS session (ftp-tls-session.ts).
 */
function openPassiveData(ftp: FTPContext, host: string, port: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const raw = ftp._newSocket();
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      raw.destroy();
      reject(new DataConnectError(host, port, err));
    };
    const timer = setTimeout(() => {
      fail(Object.assign(new Error(`connect ETIMEDOUT ${host}:${port} (no answer within ${timeoutMs} ms)`), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    raw.on('error', fail);
    raw.connect({ port, host, ...(ftp.ipFamily !== undefined ? { family: ftp.ipFamily } : {}) }, () => {
      if (settled) {
        raw.destroy();
        return;
      }
      settled = true;
      clearTimeout(timer);
      raw.removeListener('error', fail);
      if (ftp.closed) {
        raw.destroy();
        reject(new Error('FTP connection closed while a data connection was opened'));
        return;
      }
      // nodeTls.connect (not a named import): looked up at call time, like basic-ftp does.
      ftp.dataSocket = ftp.socket instanceof TLSSocket ? nodeTls.connect({ ...ftp.tlsOptions, socket: raw, session: ftp.socket.getSession() }) : raw;
      resolve();
    });
  });
}

/** basic-ftp's transfer strategy type. */
type TransferStrategy = Client['prepareTransfer'];

/** FTP_DATA_UNREACHABLE errors of uploads whose STOR was never sent (see ftpUploadNeverStarted). */
const uploadsNeverStarted = new WeakSet<Error>();

/**
 * True when `err` is an upload's FTP_DATA_UNREACHABLE: no data connection could be opened, so STOR was
 * never sent and nothing was created on the server (no temp file, no bridge to remove).
 */
export function ftpUploadNeverStarted(err: unknown): boolean {
  return err instanceof Error && uploadsNeverStarted.has(err);
}
/** Server answers meaning "this command is not implemented / not understood". */
const NOT_IMPLEMENTED = new Set([500, 501, 502, 504]);

/** RNTO refusals that may mean "the target exists" (the only case renameOver tries again). */
const RNTO_EXISTS_CODES = new Set([550, 553]);

/**
 * A listing's final reply that reports a failure or an incomplete listing behind a success code (vsftpd
 * `226 Transfer done (but failed to open directory).`, Pure-FTPd `226-Output truncated to 2000 matches`).
 */
const LISTING_FAILED_RE = /\b(?:fail(?:ed|ure|s)?|truncat\w*|incomplete|partial|abort(?:ed)?|denied|error|unable|cannot|can't|could ?not|couldn't)\b/i;

/**
 * What a listing's final reply says, for LISTING_FAILED_RE: without its codes, quoted strings and paths
 * (the listed `dir`, `/…` tokens), which may hold any name (FileZilla's `226 Successfully transferred
 * "/wp-content/plugins/error-log-monitor"`).
 */
function listingReplyWords(reply: string, dir: string): string {
  let said = reply.replace(/^\d{3}[ -]?/gm, '');
  said = said.replace(/"[^"\r\n]*"/g, ' ');
  said = said.replace(/(^|[\s([])'[^'\r\n]*'(?=$|[\s.,;:)\]])/gm, '$1 '); // not the apostrophe of "can't"
  if (dir.length > 1) said = said.split(dir).join(' '); // `/` itself: the `/…` tokens below
  return said.replace(/(^|[\s([])\/\S*/gm, '$1 ');
}

/** Size of a file a probe found without learning its size (never equal to a real size). */
const UNKNOWN_SIZE = -1;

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

/**
 * basic-ftp's TLS upgrade of the control socket (netUtils.upgradeSocket), with the session tickets
 * captured from the TLS socket's creation, before any handshake byte is read (offerLatestTlsSession).
 */
function upgradeCapturingTickets(socket: Socket, options: ConnectionOptions): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const secure = tlsConnect({ ...options, socket }, () => {
      if (options.rejectUnauthorized !== false && !secure.authorized) {
        reject(secure.authorizationError);
        return;
      }
      secure.removeListener('error', reject);
      resolve(secure);
    });
    offerLatestTlsSession(secure);
    secure.once('error', reject);
  });
}

/** A listing as received: its text and the server's final reply (a 2xx reply may still report a failure). */
interface RawListing {
  text: string;
  reply: string;
}

/** basic-ftp's Client with raw listings (Navette parses them itself, strictly) and their final reply. */
class RawListClient extends Client {
  private captured: string | undefined;
  /** Set once no passive data connection could be opened: this session's later transfers fail at once. */
  private unreachable: DataConnectError | undefined;

  constructor(
    timeout: number,
    private readonly data: { connectTimeoutMs: number; security: FtpSecurity },
  ) {
    super(timeout, { allowSeparateTransferHost: false });
    this.parseList = (text: string) => {
      this.captured = text;
      return [];
    };
    this.prepareTransfer = this.firstWorkingPassiveMode();
  }

  /**
   * basic-ftp's strategy search (EPSV, then PASV, both on the control connection's address) with a short
   * connect timeout per attempt, and no raw "None of the available transfer strategies work" error: when a
   * data connection could not be opened, FTP_DATA_UNREACHABLE; otherwise the last refusal (EPSV/PASV not
   * offered). The strategy that worked is kept for the session's later transfers, as basic-ftp does.
   */
  private firstWorkingPassiveMode(): TransferStrategy {
    return async (ftp) => {
      this.throwIfUnreachable();
      let unreachable: DataConnectError | undefined;
      let last: unknown;
      for (const strategy of [this.epsv, this.pasv]) {
        try {
          const res = await strategy(ftp);
          this.prepareTransfer = this.kept(strategy);
          return res;
        } catch (err) {
          if (ftp.closed) throw err;
          if (err instanceof DataConnectError) unreachable = err;
          last = err;
        }
      }
      if (unreachable) throw this.markUnreachable(unreachable);
      throw last;
    };
  }

  private kept(strategy: TransferStrategy): TransferStrategy {
    return async (ftp) => {
      this.throwIfUnreachable();
      try {
        return await strategy(ftp);
      } catch (err) {
        throw err instanceof DataConnectError ? this.markUnreachable(err) : err;
      }
    };
  }

  private markUnreachable(err: DataConnectError): NavetteError {
    this.unreachable = err;
    return ftpDataUnreachable(err.host, err.port, this.data.security, err.cause);
  }

  /** A fresh error each time (a caller may mark the one it got). */
  private throwIfUnreachable(): void {
    const u = this.unreachable;
    if (u) throw ftpDataUnreachable(u.host, u.port, this.data.security, u.cause);
  }

  private async openData(ftp: FTPContext, port: number): Promise<void> {
    const host = ftp.socket.remoteAddress;
    if (host === undefined) throw new Error('The control connection is closed: no address for the data connection');
    await openPassiveData(ftp, host, port, this.data.connectTimeoutMs);
  }

  /** EPSV: the port only, on the control connection's address. */
  private readonly epsv: TransferStrategy = async (ftp) => {
    const res = await ftp.request('EPSV');
    const port = Number(/[|!]{3}(\d+)[|!]/.exec(res.message)?.[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Cannot read the answer to EPSV: ${res.message.slice(0, 200)}`);
    await this.openData(ftp, port);
    return res;
  };

  /** PASV: its port, on the control connection's address (the address it advertises is ignored: no FTP bounce). */
  private readonly pasv: TransferStrategy = async (ftp) => {
    const res = await ftp.request('PASV');
    const m = /(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)/.exec(res.message);
    if (!m) throw new Error(`Cannot read the answer to PASV: ${res.message.slice(0, 200)}`);
    await this.openData(ftp, (Number(m[5]) & 255) * 256 + (Number(m[6]) & 255));
    return res;
  };

  /**
   * Implicit TLS. basic-ftp creates the control TLS socket synchronously: its session tickets are captured
   * from the start, and data connections offer the latest one (offerLatestTlsSession).
   */
  override connectImplicitTLS(host?: string, port?: number, tlsOptions?: ConnectionOptions): Promise<FTPResponse> {
    const connecting = super.connectImplicitTLS(host, port, tlsOptions);
    offerLatestTlsSession(this.ftp.socket as TLSSocket);
    return connecting;
  }

  /** Explicit TLS: AUTH TLS, then basic-ftp's upgrade with the session tickets captured from the start. */
  override async useTLS(options: ConnectionOptions = {}, command = 'AUTH TLS'): Promise<FTPResponse> {
    const res = await this.send(command);
    this.ftp.socket = await upgradeCapturingTickets(this.ftp.socket, options);
    this.ftp.tlsOptions = options;
    return res;
  }

  async rawList(command: string): Promise<RawListing> {
    this.captured = undefined;
    await this.prepareTransfer(this.ftp);
    // basic-ftp resolves a listing on its final reply without returning it: read it on the way.
    const ftp = this.ftp;
    const own = Object.getOwnPropertyDescriptor(ftp, 'handle');
    const handle = ftp.handle.bind(ftp);
    let reply = '';
    ftp.handle = (cmd, handler) =>
      handle(cmd, (res, task) => {
        if (!(res instanceof Error) && res.code >= 200) reply = res.message;
        handler(res, task);
      }) as Promise<unknown>;
    try {
      await this._requestListWithCommand(command);
    } finally {
      if (own) Object.defineProperty(ftp, 'handle', own);
      else Reflect.deleteProperty(ftp, 'handle');
    }
    return { text: this.captured ?? '', reply };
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
  /**
   * Whether the current transfer's data connection resumed the control session (FTPS only; undefined
   * until its handshake completes). A 425/522 refusal after `false` is FTP_TLS_SESSION_REUSE.
   */
  private dataResumed: boolean | undefined;

  private constructor(
    private readonly client: RawListClient,
    private readonly endpoint: string,
    tls: FtpTlsInfo,
    features: FtpFeatures,
    /** Removes the password from server replies quoted in errors. */
    private readonly redact: Redactor,
    /** Called whenever a command completes (FtpConnectOptions.onActivity). */
    private readonly onActivity?: () => void,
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
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const dataConnectTimeoutMs = Math.min(opts.dataConnectTimeoutMs ?? FTP_DATA_CONNECT_TIMEOUT_MS, timeoutMs > 0 ? timeoutMs : Infinity);
    const client = new RawListClient(timeoutMs, { connectTimeoutMs: dataConnectTimeoutMs, security: opts.security });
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
      opts.onLogin?.();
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
      const session = new FtpSession(client, endpoint, tls, features, createRedactor([opts.password]), opts.onActivity);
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
      this.dataResumed = undefined;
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
          this.dataResumed = ds.isSessionReused();
          checkFtpDataChannel({ reused: this.dataResumed, authorized: ds.authorized, fingerprint256 }, control);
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

  /**
   * A basic-ftp error as a Navette one (server refusal, lost connection, TLS refusal of a data connection,
   * data connection refused because its TLS session was not resumed).
   */
  private translate(err: unknown, what: string): unknown {
    if (this.fatal) return this.fatal;
    if (err instanceof NavetteError || err instanceof FtpPathMissingError || err instanceof FtpCommandError) return err;
    if (err instanceof FTPError) {
      return sessionReuseRefusal(this.endpoint, err.code, this.replyText(err.message), this.dataResumed) ?? new FtpCommandError(`${what}: ${err.code} ${ftpText(err)}`, err.code);
    }
    if (this.client.closed) return new NavetteError('FTP_DISCONNECTED', `FTP connection to ${this.endpoint} lost (${errMessage(err)})`, { cause: err });
    return err;
  }

  private async run<T>(what: string, fn: () => Promise<T>): Promise<T> {
    const release = await this.lock();
    try {
      this.dataResumed = undefined;
      this.guard();
      return await fn();
    } catch (err) {
      throw this.translate(err, what);
    } finally {
      release();
      this.onActivity?.();
    }
  }

  // -------------------------------------------------------------------------
  // Listings and stats (unlocked helpers run inside `run`)
  // -------------------------------------------------------------------------

  private async listUnlocked(dir: string, preciseFiles: boolean): Promise<FtpListEntry[]> {
    const candidates: ListCommand[] = this.listCommand ? [this.listCommand] : this.features.mlst ? ['MLSD', 'LIST -a', 'LIST'] : ['LIST -a', 'LIST'];
    let raw: RawListing | undefined;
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
    const entries = this.checkedListing(dir, raw, format);
    if (format === 'list' && preciseFiles && this.features.mdtm) {
      for (const e of entries) {
        if (e.kind !== 'file') continue;
        const t = await this.mdtmUnlocked(dir === '/' ? `/${e.name}` : `${dir}/${e.name}`);
        this.onActivity?.(); // one MDTM per file: a long listing is still progressing
        if (t !== undefined) {
          e.mtime = t;
          e.precise = true;
        }
      }
    }
    return entries;
  }

  /** A server reply for an error: one line, printable, bounded, without the password. */
  private replyText(reply: string): string {
    const line = reply
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .join(' ')
      .replace(/\p{Cc}/gu, '');
    return this.redact(line).slice(0, 500);
  }

  private listFailed(dir: string, reply: string, why: string): NavetteError {
    const text = this.replyText(reply);
    return new NavetteError('FTP_LIST_FAILED', `${this.endpoint}: the listing of ${dir} cannot be trusted: ${why}${text ? ` (server: ${text})` : ''}`, {
      details: { path: dir, reply: text },
    });
  }

  /**
   * The entries of a listing, or FTP_LIST_FAILED when the server's final reply says it failed or is
   * incomplete (whatever its code), when the text stops mid-line, or when it names an entry twice.
   */
  private checkedListing(dir: string, raw: RawListing, format: FtpListFormat): FtpListEntry[] {
    if (LISTING_FAILED_RE.test(listingReplyWords(raw.reply, dir))) {
      throw this.listFailed(dir, raw.reply, 'the server reported the transfer as complete, but its reply says the listing failed or is incomplete');
    }
    if (raw.text !== '' && !raw.text.endsWith('\n')) throw this.listFailed(dir, raw.reply, 'the listing stops in the middle of a line (cut short)');
    const entries = parseFtpListing(raw.text, format, { where: dir });
    const seen = new Set<string>();
    for (const e of entries) {
      if (seen.has(e.name)) throw this.listFailed(dir, raw.reply, `the listing names ${JSON.stringify(e.name)} twice`);
      seen.add(e.name);
    }
    return entries;
  }

  /** The entry an MLST answer describes; FTP_LIST_UNSUPPORTED when it cannot be read. */
  private mlstEntry(p: string, res: FTPResponse): FtpListEntry {
    const line = res.message.split(/\r?\n/).find((l) => /^ ?\S*=\S*;/.test(l));
    const entry = line === undefined ? null : parseMlsdLine(line.startsWith(' ') ? line.slice(1) : line);
    if (!entry) throw new NavetteError('FTP_LIST_UNSUPPORTED', `Cannot read the MLST answer for ${p}: ${JSON.stringify(res.message.slice(0, 200))}`);
    return { ...entry, name: path.posix.basename(p) };
  }

  /**
   * `dir` was listed empty: confirm it by other means before that can justify deletions or overwrites.
   * CWD into it (it can be opened), MLST when offered (it is a directory), then a second listing, of the
   * working directory this time (no path argument), which must be empty too. FTP_LIST_FAILED otherwise.
   */
  confirmEmpty(dir: string): Promise<void> {
    return this.run(`Check ${dir}`, async () => {
      try {
        await this.client.send(`CWD ${dir}`);
      } catch (err) {
        if (err instanceof FTPError) throw this.listFailed(dir, err.message, 'it was listed empty, but it cannot be opened (CWD refused)');
        throw err;
      }
      if (this.features.mlst) {
        let res: FTPResponse | undefined;
        try {
          res = await this.client.send(`MLST ${dir}`);
        } catch (err) {
          if (!(err instanceof FTPError)) throw err;
          if (!NOT_IMPLEMENTED.has(err.code)) throw this.listFailed(dir, err.message, 'it was listed empty, but MLST cannot read it');
        }
        if (res && this.mlstEntry(dir, res).kind !== 'dir') throw this.listFailed(dir, res.message, 'it was listed empty, but MLST does not show a directory');
      }
      const cmd: ListCommand = this.listCommand ?? (this.features.mlst ? 'MLSD' : 'LIST -a');
      const second = this.checkedListing(dir, await this.client.rawList(cmd), cmd === 'MLSD' ? 'mlsd' : 'list');
      if (second.length > 0) throw this.listFailed(dir, '', `it was listed empty, but a second listing shows ${second.length} entr${second.length === 1 ? 'y' : 'ies'}`);
    });
  }

  /**
   * What `p` is when listings may not show it (a dot-file a plain LIST hides): MLST, else SIZE (a file and
   * its size) and MDTM (its time), else CWD (a directory). Undefined when MLST, SIZE or MDTM answer that
   * no file is there (and it is no directory); null when the server cannot tell (none of them available).
   */
  private async probeUnlocked(p: string): Promise<FtpListEntry | null | undefined> {
    const name = path.posix.basename(p);
    let toldAbsent = false;
    const refusal = (err: unknown): void => {
      if (!(err instanceof FTPError)) throw err;
      if (!NOT_IMPLEMENTED.has(err.code)) toldAbsent = true;
    };
    if (this.features.mlst) {
      try {
        return this.mlstEntry(p, await this.client.send(`MLST ${p}`));
      } catch (err) {
        refusal(err); // a 550 may also be a refusal: SIZE and MDTM get their say
      }
    }
    let size: number | undefined;
    let found = false;
    try {
      const n = Number((await this.client.send(`SIZE ${p}`)).message.slice(4).trim());
      found = true;
      if (Number.isSafeInteger(n) && n >= 0) size = n;
    } catch (err) {
      refusal(err);
    }
    let mtime: number | undefined;
    if (this.features.mdtm) {
      try {
        mtime = parseFtpTimeval((await this.client.send(`MDTM ${p}`)).message.slice(4));
        found = true;
      } catch (err) {
        refusal(err);
      }
    }
    if (found) return { name, kind: 'file', size: size ?? UNKNOWN_SIZE, mtime: mtime ?? 0, precise: mtime !== undefined };
    try {
      await this.client.send(`CWD ${p}`);
      return { name, kind: 'dir', size: 0, mtime: 0, precise: false };
    } catch (err) {
      if (!(err instanceof FTPError)) throw err; // a refused CWD says nothing about a file
    }
    return toldAbsent ? undefined : null;
  }

  /**
   * Whether a path the listings may not show exists (see probeUnlocked): the entry, undefined when it does
   * not exist, null when the server cannot tell.
   */
  probe(p: string): Promise<FtpListEntry | null | undefined> {
    return this.run(`Check ${p}`, () => this.probeUnlocked(p));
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
      return this.mlstEntry(p, res);
    }
    const parent = path.posix.dirname(p);
    const name = path.posix.basename(p);
    let entries: FtpListEntry[];
    try {
      entries = await this.listUnlocked(parent, false);
    } catch (err) {
      if (err instanceof FTPError && err.code === 550) return undefined;
      // vsftpd answers the LIST of a missing directory like a failed one: `p` is missing when its parent is.
      if (err instanceof NavetteError && err.code === 'FTP_LIST_FAILED' && (await this.statUnlocked(parent)) === undefined) return undefined;
      throw err;
    }
    const entry = entries.find((e) => e.name === name);
    // A dot-file the listing may hide: asked for directly (a backup must not take it for missing).
    if (!entry && name.startsWith('.') && this.listingMayHideDotFiles) return (await this.probeUnlocked(p)) ?? undefined;
    if (entry?.kind === 'file' && this.features.mdtm) {
      const t = await this.mdtmUnlocked(p);
      if (t !== undefined) return { ...entry, mtime: t, precise: true };
    }
    return entry;
  }

  /**
   * Entries of a directory (exact mtimes for files when the server can give them). `exactTimes: false`
   * skips the one MDTM per file a LIST needs for that (a quick look, as the connection test takes).
   */
  list(dir: string, opts: { exactTimes?: boolean } = {}): Promise<FtpListEntry[]> {
    return this.run(`List ${dir}`, () => this.listUnlocked(dir, opts.exactTimes ?? true));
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
      if (err instanceof FTPError || (err instanceof NavetteError && err.code === 'FTP_LIST_FAILED')) return undefined;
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
   * `targetMissing`, `previous`), and both are kept. The same error, saying `to` MAY be missing, when the
   * connection is lost once the RNTO moving `to` aside was sent (the server may have renamed it) or while
   * `from` is renamed into place: nothing can be put back over a lost connection (the caller does it over
   * a new one, see FtpTreeFs.writeAtomic).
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
      const missingDetails = { ...details, previous: aside, targetMissing: true };
      const notMoved = `${what}: refused (${refused.code} ${ftpText(refused)}), and ${to} could not be moved aside: ${to} is unchanged`;
      try {
        await this.client.send(`RNFR ${to}`);
      } catch (err) {
        throw this.renameError(err, notMoved, details);
      }
      try {
        await this.client.send(`RNTO ${aside}`);
      } catch (err) {
        if (err instanceof FTPError) throw this.renameError(err, notMoved, details);
        // RNTO was sent: the server may have renamed `to` before the connection dropped.
        throw this.renameError(
          err,
          `${what}: the connection was lost while ${to} was being moved aside: ${to} may be missing, its previous version would then be ${aside} (the new one is ${from})`,
          missingDetails,
        );
      }
      try {
        await this.renameUnlocked(from, to);
      } catch (err) {
        if (!(err instanceof FTPError)) {
          throw this.renameError(
            err,
            `${what}: the connection was lost while ${from} was being renamed to ${to}: ${to} may be missing, its previous version is ${aside} and the new one ${from} (unless it was renamed)`,
            missingDetails,
          );
        }
        try {
          await this.renameUnlocked(aside, to);
        } catch {
          throw this.renameError(err, `${what} failed and ${to} could not be put back: ${to} is missing, its previous version is ${aside} and the new one ${from}`, missingDetails);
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
    }).catch((err: unknown) => {
      // No data connection: STOR was never sent, so nothing was created at `p`.
      if ((err as { code?: unknown } | undefined)?.code === 'FTP_DATA_UNREACHABLE' && err instanceof Error) uploadsNeverStarted.add(err);
      throw err;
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
      this.dataResumed = undefined;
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

  /**
   * Upload a small in-memory file atomically (temp name + rename), mode applied when the server allows it.
   * `opts.temp`: the temp path to use (next to `p`), when the caller records it before the upload.
   */
  async writeFileAtomic(p: string, data: Buffer, mode: number, opts: { temp?: string } = {}): Promise<void> {
    const dir = path.posix.dirname(p);
    const tmp = opts.temp ?? `${dir === '/' ? '' : dir}/${tempNameFor(path.posix.basename(p))}`;
    let renamed = false;
    try {
      await this.upload(tmp, [data]);
      await this.chmod(tmp, mode);
      await this.renameOver(tmp, p);
      renamed = true;
    } catch (err) {
      // `p` missing: the temp file is one of the two versions the error names.
      if (renameLeftTargetMissing(err)) renamed = true;
      // The upload never started: there is no temp file to remove.
      if (ftpUploadNeverStarted(err)) renamed = true;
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

/** What `navette ftp trust` shows before pinning (inspectFtpCertificate). */
export interface FtpCertificateInspection {
  host: string;
  port: number;
  security: 'ftps-explicit' | 'ftps-implicit';
  cert: FtpCertificateInfo;
  /** Valid through the system CAs, host name included (nothing to pin). */
  authorized: boolean;
  /** Why it is not trusted through the system CAs (when `authorized` is false). */
  reason?: FtpTlsUntrustedReason;
  /** Negotiated TLS version (`TLSv1.3`...). */
  protocol?: string;
}

/**
 * Connect TLS-only (AUTH TLS, or implicit TLS) and read the server's certificate, without logging in (no
 * USER, no PASS), then disconnect. Throws FTP_CONNECT_FAILED, FTP_TLS_UNSUPPORTED (plain FTP, AUTH TLS
 * refused, handshake failure) or FTP_TLS_UNTRUSTED (no certificate).
 */
export async function inspectFtpCertificate(opts: {
  host: string;
  port: number;
  security: FtpSecurity;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<FtpCertificateInspection> {
  const endpoint = `${opts.host}:${opts.port}`;
  const security = opts.security;
  if (security === 'plain') throw new NavetteError('FTP_TLS_UNSUPPORTED', `${endpoint} uses plain FTP: there is no certificate to trust`);
  if (opts.signal?.aborted) throw abortError(opts.signal);
  const client = new Client(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  client.ftp.verbose = false;
  const onAbort = (): void => client.close();
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  const tlsOptions: ConnectionOptions = { host: opts.host, rejectUnauthorized: false, ...(isIP(opts.host) === 0 ? { servername: opts.host } : {}) };
  try {
    try {
      if (security === 'ftps-implicit') await client.connectImplicitTLS(opts.host, opts.port, tlsOptions);
      else await client.connect(opts.host, opts.port);
    } catch (err) {
      if (opts.signal?.aborted) throw abortError(opts.signal);
      if (security === 'ftps-implicit' && isTlsFailure(err)) {
        throw new NavetteError('FTP_TLS_UNSUPPORTED', `${endpoint}: implicit TLS handshake failed (${errMessage(err)}): is this port really implicit FTPS?`, { cause: err });
      }
      throw new NavetteError('FTP_CONNECT_FAILED', `Cannot connect to ${endpoint}: ${errMessage(err)}`, { cause: err });
    }
    if (security === 'ftps-explicit') {
      try {
        await client.useTLS(tlsOptions);
      } catch (err) {
        if (opts.signal?.aborted) throw abortError(opts.signal);
        if (err instanceof FTPError) {
          throw new NavetteError('FTP_TLS_UNSUPPORTED', `${endpoint} refused AUTH TLS (${err.code} ${err.message.trim()}): the server does not offer explicit FTPS`, { cause: err });
        }
        throw new NavetteError('FTP_TLS_UNSUPPORTED', `${endpoint}: TLS handshake failed (${errMessage(err)})`, { cause: err });
      }
    }
    const sock = client.ftp.socket;
    if (!(sock instanceof TLSSocket)) throw new NavetteError('FTP_TLS_UNSUPPORTED', `${endpoint}: the control connection is not encrypted`);
    const cert = certificateInfo(sock.getPeerCertificate());
    if (!cert) {
      throw new NavetteError('FTP_TLS_UNTRUSTED', `${endpoint}: the server presented no certificate`, {
        details: { host: opts.host, port: opts.port, fingerprint256: '', subject: '', issuer: '', validFrom: '', validTo: '', reason: 'untrusted-ca' },
      });
    }
    const authorized = sock.authorized;
    const protocol = sock.getProtocol();
    return {
      host: opts.host,
      port: opts.port,
      security,
      cert,
      authorized,
      ...(authorized ? {} : { reason: untrustedReason(authorizationCode(sock.authorizationError)) }),
      ...(protocol ? { protocol } : {}),
    };
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    client.close();
  }
}
