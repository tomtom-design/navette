// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- ambient ssh2 types (no @types dep), also needed by consumers compiling core from source
/// <reference path="./ssh2.d.ts" />
/*
 * SFTP session over ssh2 (pure JS, one connection per transport) + the remote side of the file trees.
 *
 * Why ssh2 rather than the system `sftp` binary: `sftp -b` forces BatchMode (no password, even through
 * SSH_ASKPASS), `ls -l` only shows minute-precision mtimes (useless for a size + mtime manifest), and
 * there is no byte progress, no per-file cancel and no reliable exit status per operation.
 *
 * Host keys: trust on first use, pinned in a Navette-owned file (never ~/.ssh): a changed key refuses
 * the connection. Passwords are only held in memory for the connection (keyboard-interactive too).
 */
import { createHash } from 'node:crypto';
import { Client } from 'ssh2';
import type { SFTPWrapper, SftpError } from 'ssh2';
import { z } from 'zod';
import { NavetteError } from '../../errors.js';
import { pinId, readPinFile, writePinFile } from '../shared/pins.js';
import { remoteAbs } from '../shared/remote-checks.js';
import type { EntryKind, ListedEntry, TreeFs, WriteAttrs } from '../shared/tree.js';
import { errMessage, isMissingError, kindFromMode, tempNameFor } from '../shared/tree.js';

export type HostKeyPolicy = 'tofu' | 'strict';

/** File attributes as returned by the server (lstat semantics for readdir/lstat). */
export interface RemoteStats {
  mode: number;
  size: number;
  atime: number;
  mtime: number;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

/** Attributes sent with mkdir/open/setstat (times in unix seconds). */
export interface RemoteAttrs {
  mode?: number;
  atime?: number;
  mtime?: number;
}

export interface SftpConnectOptions {
  host: string;
  port: number;
  username: string;
  password: string;
  /** JSON file with pinned host key fingerprints. */
  knownHostsFile: string;
  /** `tofu` (default): pin unknown keys on first use; `strict`: refuse unknown hosts. */
  hostKeyPolicy?: HostKeyPolicy;
  readyTimeoutMs?: number;
  signal?: AbortSignal;
  log?: (message: string) => void;
  /** Called once the key exchange is done, when the login starts. */
  onLogin?: () => void;
}

const KnownHostsSchema = z.object({
  version: z.literal(1),
  hosts: z.record(z.string(), z.object({ fingerprint: z.string(), addedAt: z.string() })),
});
type KnownHosts = z.infer<typeof KnownHostsSchema>;

export function hostKeyFingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

function hostKeyId(host: string, port: number): string {
  return pinId(host, port);
}

/** Details of SFTP_HOSTKEY_MISMATCH / SFTP_HOSTKEY_UNKNOWN errors (fingerprints as `SHA256:<base64>`). */
export interface HostKeyErrorDetails {
  host: string;
  port: number;
  /** The pinned fingerprint (mismatch only). */
  expectedFingerprint?: string;
  actualFingerprint: string;
}

/** The server's host key as verified when a session opened. */
export interface SftpHostKeyInfo {
  /** `SHA256:<base64>`. */
  fingerprint: string;
  /** `new`: this connection pinned it (TOFU); `known`: it matched the pin already in the known-hosts file. */
  pinned: 'new' | 'known';
}

/**
 * Drop the pinned host key of host:port (after the user confirmed that the server really changed), so the
 * next connection pins the new key. Resolves true when a key was removed, false when none was pinned.
 */
export async function forgetSftpHostKey(knownHostsFile: string, host: string, port = 22): Promise<boolean> {
  const known = await loadKnownHosts(knownHostsFile);
  const id = hostKeyId(host, port);
  if (!Object.hasOwn(known.hosts, id)) return false;
  const hosts = Object.fromEntries(Object.entries(known.hosts).filter(([k]) => k !== id));
  await writePinFile(knownHostsFile, { ...known, hosts });
  return true;
}

function loadKnownHosts(file: string): Promise<KnownHosts> {
  return readPinFile(
    file,
    KnownHostsSchema,
    () => ({ version: 1, hosts: {} }),
    (err) => new NavetteError('SFTP_KNOWN_HOSTS_INVALID', `Cannot read pinned host keys from ${file}: ${errMessage(err)}`, { cause: err }),
  );
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new NavetteError('CANCELLED', 'Cancelled');
}

/** Mark an error as raised by the destination side of a transfer (see applyDiff). */
function destError(err: unknown): unknown {
  if (err && typeof err === 'object') (err as { side?: string }).side = 'dest';
  return err;
}

type Cb<T> = (err: SftpError | undefined | null, value: T) => void;

function call<T>(fn: (cb: Cb<T>) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    fn((err, value) => (err ? reject(err) : resolve(value)));
  });
}

function call0(fn: (cb: (err: SftpError | undefined | null) => void) => void): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    fn((err) => (err ? reject(err) : resolve()));
  });
}

export class SftpSession {
  private dead = false;
  readonly maxReadLen: number;
  readonly maxWriteLen: number;

  private constructor(
    private readonly conn: Client,
    private readonly sftp: SFTPWrapper,
    /** The host key checked during the handshake (always set once `open` resolved). */
    readonly hostKey: SftpHostKeyInfo | undefined,
  ) {
    this.maxReadLen = Math.max(4096, sftp._maxReadLen ?? 32_768);
    this.maxWriteLen = Math.max(4096, sftp._maxWriteLen ?? 32_768);
    const markDead = (): void => {
      this.dead = true;
    };
    conn.on('close', markDead);
    conn.on('end', markDead);
    // Errors after the handshake (connection reset...) fail the pending calls; never crash the process.
    conn.on('error', markDead);
    sftp.on('close', markDead);
  }

  get alive(): boolean {
    return !this.dead;
  }

  static async open(opts: SftpConnectOptions): Promise<SftpSession> {
    const endpoint = `${opts.username}@${opts.host}:${opts.port}`;
    const hostId = hostKeyId(opts.host, opts.port);
    if (opts.signal?.aborted) throw abortError(opts.signal);
    const known = await loadKnownHosts(opts.knownHostsFile);
    const pinned = known.hosts[hostId]?.fingerprint;
    let seen: string | undefined;
    let refused: NavetteError | undefined;

    const conn = new Client();
    const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        opts.signal?.removeEventListener('abort', onAbort);
        conn.end();
        reject(err);
      };
      const onAbort = (): void => fail(abortError(opts.signal!));
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      conn.on('keyboard-interactive', (_name: string, _instr: string, _lang: string, prompts: unknown[], finish: (r: string[]) => void) => {
        finish(prompts.map(() => opts.password));
      });
      conn.on('ready', () => {
        conn.sftp((err, s) => {
          if (err) {
            fail(new NavetteError('SFTP_SUBSYSTEM_FAILED', `${endpoint}: the server refused the SFTP subsystem (${err.message})`, { cause: err }));
            return;
          }
          if (settled) {
            s.end();
            return;
          }
          settled = true;
          opts.signal?.removeEventListener('abort', onAbort);
          resolve(s);
        });
      });
      conn.on('error', (err: Error & { level?: string }) => {
        if (refused) {
          fail(refused);
        } else if (err.level === 'client-authentication') {
          fail(new NavetteError('SFTP_AUTH_FAILED', `${endpoint}: authentication failed (check the password)`, { cause: err }));
        } else {
          fail(new NavetteError('SFTP_CONNECT_FAILED', `Cannot connect to ${endpoint}: ${err.message}`, { cause: err }));
        }
      });
      conn.on('close', () => fail(new NavetteError('SFTP_CONNECT_FAILED', `Connection to ${endpoint} closed during the handshake`)));
      conn.once('handshake', () => opts.onLogin?.());
      conn.connect({
        host: opts.host,
        port: opts.port,
        username: opts.username,
        password: opts.password,
        tryKeyboard: true,
        readyTimeout: opts.readyTimeoutMs ?? 30_000,
        keepaliveInterval: 15_000,
        keepaliveCountMax: 4,
        hostVerifier: (key: Buffer) => {
          const actual = hostKeyFingerprint(key);
          seen = actual;
          if (!pinned) {
            if ((opts.hostKeyPolicy ?? 'tofu') === 'strict') {
              const details: HostKeyErrorDetails = { host: opts.host, port: opts.port, actualFingerprint: actual };
              refused = new NavetteError('SFTP_HOSTKEY_UNKNOWN', `Host key of ${hostId} (${actual}) is not pinned in ${opts.knownHostsFile}`, {
                details: { ...details },
              });
              return false;
            }
            return true;
          }
          if (pinned !== actual) {
            const details: HostKeyErrorDetails = { host: opts.host, port: opts.port, expectedFingerprint: pinned, actualFingerprint: actual };
            refused = new NavetteError(
              'SFTP_HOSTKEY_MISMATCH',
              `Host key of ${hostId} changed (now ${actual}, pinned ${pinned}). If the server was really reinstalled, forget the pinned key (it is in ${opts.knownHostsFile}) and connect again`,
              { details: { ...details } },
            );
            return false;
          }
          return true;
        },
      });
    });
    if (!pinned && seen) {
      known.hosts[hostId] = { fingerprint: seen, addedAt: new Date().toISOString() };
      try {
        await writePinFile(opts.knownHostsFile, known);
      } catch (err) {
        conn.end(); // no session object to close yet: never leave the connection open
        throw err;
      }
      opts.log?.(`Pinned the host key of ${hostId} on first use (${seen})`);
    }
    // The verifier accepted `seen`: it equals the pin read above ('known'), or was pinned just now ('new').
    return new SftpSession(conn, sftp, seen ? { fingerprint: seen, pinned: pinned ? 'known' : 'new' } : undefined);
  }

  private guard(): void {
    if (this.dead) throw new NavetteError('SFTP_DISCONNECTED', 'SFTP connection lost');
  }

  readdir(p: string): Promise<Array<{ filename: string; attrs: RemoteStats }>> {
    this.guard();
    return call((cb) => this.sftp.readdir(p, cb));
  }

  lstat(p: string): Promise<RemoteStats> {
    this.guard();
    return call((cb) => this.sftp.lstat(p, cb));
  }

  stat(p: string): Promise<RemoteStats> {
    this.guard();
    return call((cb) => this.sftp.stat(p, cb));
  }

  /** lstat, or undefined when the path does not exist. */
  async lstatMaybe(p: string): Promise<RemoteStats | undefined> {
    try {
      return await this.lstat(p);
    } catch (err) {
      if (isMissingError(err)) return undefined;
      throw err;
    }
  }

  readlink(p: string): Promise<string> {
    this.guard();
    return call((cb) => this.sftp.readlink(p, cb));
  }

  symlink(target: string, linkPath: string): Promise<void> {
    this.guard();
    return call0((cb) => this.sftp.symlink(target, linkPath, cb));
  }

  mkdir(p: string, attrs: RemoteAttrs = {}): Promise<void> {
    this.guard();
    return call0((cb) => this.sftp.mkdir(p, attrs, cb));
  }

  rmdir(p: string): Promise<void> {
    this.guard();
    return call0((cb) => this.sftp.rmdir(p, cb));
  }

  unlink(p: string): Promise<void> {
    this.guard();
    return call0((cb) => this.sftp.unlink(p, cb));
  }

  /** unlink that ignores missing files. */
  async unlinkMaybe(p: string): Promise<boolean> {
    try {
      await this.unlink(p);
      return true;
    } catch (err) {
      if (isMissingError(err)) return false;
      throw err;
    }
  }

  setstat(p: string, attrs: RemoteAttrs): Promise<void> {
    this.guard();
    return call0((cb) => this.sftp.setstat(p, attrs, cb));
  }

  open(p: string, flags: string, attrs: RemoteAttrs = {}): Promise<Buffer> {
    this.guard();
    return call((cb) => this.sftp.open(p, flags, attrs, cb));
  }

  close(handle: Buffer): Promise<void> {
    this.guard();
    return call0((cb) => this.sftp.close(handle, cb));
  }

  fsetstat(handle: Buffer, attrs: RemoteAttrs): Promise<void> {
    this.guard();
    return call0((cb) => this.sftp.fsetstat(handle, attrs, cb));
  }

  writeAt(handle: Buffer, buf: Buffer, off: number, len: number, pos: number): Promise<void> {
    this.guard();
    return call0((cb) => this.sftp.write(handle, buf, off, len, pos, cb));
  }

  /** Read up to `len` bytes at `pos`, looping over short reads; fewer bytes only at end of file. */
  async readAt(handle: Buffer, pos: number, len: number): Promise<Buffer> {
    const buf = Buffer.allocUnsafe(len);
    let got = 0;
    while (got < len) {
      this.guard();
      const n = await new Promise<number>((resolve, reject) => {
        this.sftp.read(handle, buf, got, len - got, pos + got, (err, bytesRead) => (err ? reject(err) : resolve(bytesRead)));
      });
      if (n <= 0) break;
      got += n;
    }
    return got === len ? buf : buf.subarray(0, got);
  }

  /** Rename, replacing the target (posix-rename@openssh.com when offered, else unlink + rename). */
  async renameOver(from: string, to: string): Promise<void> {
    this.guard();
    if (this.sftp._extensions?.['posix-rename@openssh.com'] === '1') {
      await call0((cb) => this.sftp.ext_openssh_rename(from, to, cb));
      return;
    }
    try {
      await call0((cb) => this.sftp.rename(from, to, cb));
    } catch {
      await this.unlinkMaybe(to);
      await call0((cb) => this.sftp.rename(from, to, cb));
    }
  }

  /** Upload a small in-memory file atomically (temp name + rename; `opts.temp`: the temp path, recorded by the caller first). */
  async writeFileAtomic(p: string, data: Buffer, mode: number, opts: { temp?: string } = {}): Promise<void> {
    const dir = p.slice(0, p.lastIndexOf('/')) || '/';
    const tmp = opts.temp ?? `${dir === '/' ? '' : dir}/${tempNameFor(p.slice(p.lastIndexOf('/') + 1))}`;
    const handle = await this.open(tmp, 'wx', { mode });
    let ok = false;
    try {
      for (let off = 0; off < data.length; off += this.maxWriteLen) {
        await this.writeAt(handle, data, off, Math.min(this.maxWriteLen, data.length - off), off);
      }
      await this.fsetstat(handle, { mode }).catch(() => undefined);
      await this.close(handle);
      ok = true;
    } finally {
      if (!ok) {
        await this.close(handle).catch(() => undefined);
        await this.unlinkMaybe(tmp).catch(() => undefined);
      }
    }
    try {
      await this.renameOver(tmp, p);
    } catch (err) {
      await this.unlinkMaybe(tmp).catch(() => undefined);
      throw err;
    }
  }

  async end(): Promise<void> {
    if (this.dead) return;
    this.dead = true;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 5_000);
      this.conn.once('close', () => {
        clearTimeout(t);
        resolve();
      });
      try {
        this.sftp.end();
      } catch {
        // already closed
      }
      this.conn.end();
    });
  }
}

const READ_DEPTH = 16;
const WRITE_DEPTH = 16;

/** The remote tree (SFTP) rooted at `root`. */
export class RemoteTreeFs implements TreeFs {
  readonly label: string;

  /**
   * `opts.onTempLeft`: a temp file a failed write could not remove (its session lost, e.g. closed by a
   * step timeout): the transport removes it over a fresh connection (SftpTransport.afterTransfer).
   */
  constructor(
    private readonly session: () => SftpSession,
    readonly root: string,
    label = 'remote',
    private readonly opts: { onTempLeft?: (tmp: string) => void } = {},
  ) {
    this.label = label;
  }

  abs(rel: string): string {
    return remoteAbs(this.root, rel);
  }

  async list(rel: string): Promise<ListedEntry[]> {
    const entries = await this.session().readdir(this.abs(rel));
    return entries.map((e) => {
      const kind = kindFromMode(e.attrs.mode);
      return { name: e.filename, kind, size: kind === 'file' ? e.attrs.size : 0, mtime: e.attrs.mtime, mode: e.attrs.mode & 0o7777 };
    });
  }

  readlink(rel: string): Promise<string> {
    return this.session().readlink(this.abs(rel));
  }

  async *read(rel: string, signal: AbortSignal): AsyncIterable<Buffer> {
    const s = this.session();
    const handle = await s.open(this.abs(rel), 'r');
    const chunk = s.maxReadLen;
    type Result = { buf: Buffer } | { err: unknown };
    const pending: Array<Promise<Result>> = [];
    let next = 0;
    const issue = (): void => {
      const pos = next;
      next += chunk;
      pending.push(s.readAt(handle, pos, chunk).then((buf) => ({ buf }), (err: unknown) => ({ err })));
    };
    try {
      for (let i = 0; i < READ_DEPTH; i++) issue();
      while (pending.length > 0) {
        if (signal.aborted) throw abortError(signal);
        const r = await pending.shift()!;
        if ('err' in r) throw r.err instanceof Error ? r.err : new Error(String(r.err));
        if (r.buf.length > 0) yield r.buf;
        if (r.buf.length < chunk) break; // end of file
        issue();
      }
    } finally {
      await Promise.allSettled(pending);
      await s.close(handle).catch(() => undefined);
    }
  }

  async writeAtomic(rel: string, data: AsyncIterable<Buffer>, attrs: WriteAttrs, signal: AbortSignal, onBytes: (n: number) => void): Promise<string[]> {
    const s = this.session();
    const target = this.abs(rel);
    const tmp = this.abs(tempNameFor(rel));
    const warnings: string[] = [];
    const handle = await s.open(tmp, 'wx', { mode: 0o600 }).catch((err: unknown) => {
      throw destError(err);
    });
    const inflight = new Set<Promise<void>>();
    let writeErr: unknown;
    let closed = false;
    let renamed = false;
    try {
      let pos = 0;
      for await (const buf of data) {
        if (signal.aborted) throw abortError(signal);
        for (let off = 0; off < buf.length; off += s.maxWriteLen) {
          const len = Math.min(s.maxWriteLen, buf.length - off);
          const p: Promise<void> = s.writeAt(handle, buf, off, len, pos).then(
            () => onBytes(len),
            (err: unknown) => {
              writeErr ??= err;
            },
          );
          pos += len;
          const tracked: Promise<void> = p.finally(() => inflight.delete(tracked));
          inflight.add(tracked);
          if (inflight.size >= WRITE_DEPTH) await Promise.race(inflight);
          if (writeErr !== undefined) throw destError(writeErr);
        }
      }
      await Promise.all(inflight);
      if (writeErr !== undefined) throw destError(writeErr);
      if (signal.aborted) throw abortError(signal);
      const mode = attrs.mode & 0o7777 || 0o644;
      try {
        await s.fsetstat(handle, { mode, atime: attrs.mtime, mtime: attrs.mtime });
      } catch {
        try {
          await s.fsetstat(handle, { atime: attrs.mtime, mtime: attrs.mtime });
          warnings.push(`${rel}: the server refused to set permissions`);
        } catch (err) {
          warnings.push(`${rel}: could not set the modification time (${errMessage(err)}): it will be compared again next time`);
        }
      }
      await s.close(handle);
      closed = true;
      await s.renameOver(tmp, target).catch((err: unknown) => {
        throw destError(err);
      });
      renamed = true;
    } finally {
      await Promise.allSettled(inflight);
      if (!closed && s.alive) await s.close(handle).catch(() => undefined);
      if (!renamed) await this.removeTemp(s, tmp);
    }
    return warnings;
  }

  /** Never throws: a temp file its own session cannot remove (lost) is handed to `onTempLeft`. */
  private async removeTemp(s: SftpSession, tmp: string): Promise<void> {
    if (s.alive) {
      try {
        await s.unlinkMaybe(tmp);
        return;
      } catch {
        if (s.alive) return; // refused on a live session: as before, best effort
      }
    }
    this.opts.onTempLeft?.(tmp);
  }

  async mkdir(rel: string, mode: number): Promise<void> {
    const s = this.session();
    const p = this.abs(rel);
    try {
      await s.mkdir(p, { mode: mode & 0o7777 || 0o755 });
    } catch (err) {
      const st = await s.lstatMaybe(p).catch(() => undefined);
      if (st && kindFromMode(st.mode) === 'dir') return;
      throw err;
    }
  }

  async symlink(rel: string, target: string): Promise<void> {
    const s = this.session();
    await s.unlinkMaybe(this.abs(rel));
    await s.symlink(target, this.abs(rel));
  }

  async remove(rel: string, kind: EntryKind): Promise<void> {
    const s = this.session();
    try {
      if (kind === 'dir') await s.rmdir(this.abs(rel));
      else await s.unlink(this.abs(rel));
    } catch (err) {
      if (!isMissingError(err)) throw err;
    }
  }
}
