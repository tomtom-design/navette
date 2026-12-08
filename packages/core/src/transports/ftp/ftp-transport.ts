/*
 * FtpTransport: FTP / FTPS hosts (contract #ftp-transport), the same design as SftpTransport.
 *
 * Files by manifest diff and the database through the temporary PHP bridge (uploaded over FTP, called over
 * the public URL, always deleted): see BridgedTransport (shared/bridged-transport.ts). This class opens the
 * FTP session (ftp-client.ts: FTPS explicit by default, certificate checked by Navette, pins never added
 * implicitly) and provides the remote tree (ftp-tree.ts).
 *
 * Plain FTP is opt-in (`security: 'plain'` + `allowInsecureFtp: true`), refused for a protected
 * environment (FTP_INSECURE, before the password is even resolved), and every job using it logs one
 * warning line.
 */
import { homedir } from 'node:os';
import path from 'node:path';
import { NavetteError } from '../../errors.js';
import type { JobContext } from '../../jobs/index.js';
import type { Environment, FtpHost } from '../../types/index.js';
import type { FileTransferSpec } from '../types.js';
import { BridgedTransport } from '../shared/bridged-transport.js';
import type { BridgedTransportOptions, RemoteTree } from '../shared/bridged-transport.js';
import { bridgeHomeHostBlocker, checkBridgePublicUrl, normalizeRemoteRoot } from '../shared/remote-checks.js';
import { errMessage } from '../shared/tree.js';
import type { Manifest, TreeFs } from '../shared/tree.js';
import { FtpSession } from './ftp-client.js';
import type { FtpConnectOptions } from './ftp-client.js';
import type { FtpSecurity } from './ftp-tls.js';
import { FtpMtimeRecord, FtpTreeFs } from './ftp-tree.js';

export interface FtpTransportOptions extends BridgedTransportOptions {
  /** Pinned TLS certificates (default `~/.navette/ftp_tls_pins.json`). */
  tlsPinsFile?: string;
  /** Record of the bridges currently uploaded (default `~/.navette/ftp_bridges.json`). */
  bridgeJournalFile?: string;
  /** Modification times the server cannot keep (default `~/.navette/ftp_mtimes.json`, see ftp-tree.ts). */
  mtimeRecordFile?: string;
  /** Inactivity timeout of the FTP connections (default 30 s). */
  timeoutMs?: number;
  /** Session factory (tests). */
  openSession?: (opts: FtpConnectOptions) => Promise<FtpSession>;
}

/** The warning every job on a plain FTP host logs once. */
export const PLAIN_FTP_WARNING = 'Plain FTP: the password and files travel unencrypted';

/** Jobs that already logged PLAIN_FTP_WARNING. */
const warnedJobs = new WeakSet<JobContext>();

/** 21, or 990 for implicit FTPS. */
export function ftpDefaultPort(security: FtpSecurity | undefined): number {
  return security === 'ftps-implicit' ? 990 : 21;
}

export function ftpPort(host: Pick<FtpHost, 'port' | 'security'>): number {
  return host.port ?? ftpDefaultPort(host.security);
}

/** `ftpes://` (explicit FTPS), `ftps://` (implicit) or `ftp://` (plain) + `user@host[:port]/root`. */
export function ftpEndpointLabel(host: FtpHost): string {
  const security = host.security ?? 'ftps-explicit';
  const scheme = security === 'plain' ? 'ftp' : security === 'ftps-implicit' ? 'ftps' : 'ftpes';
  const port = ftpPort(host);
  return `${scheme}://${host.user}@${host.host}${port !== ftpDefaultPort(security) ? `:${port}` : ''}${host.root}`;
}

/** The remote root as used on the wire; FTP_UNSAFE_ROOT for a relative root or a `..` segment. */
export function normalizeFtpRoot(root: string): string {
  return normalizeRemoteRoot(root, 'FTP_UNSAFE_ROOT');
}

/** The public URL rule of SFTP with FTP's code (FTP_INSECURE_HTTP). True when plain HTTP is allowed by the opt-in. */
export function checkFtpPublicUrl(host: Pick<FtpHost, 'publicUrl' | 'allowInsecureHttp'>, opts: { protected: boolean; envName?: string }): boolean {
  return checkBridgePublicUrl(host, opts, 'FTP_INSECURE_HTTP');
}

/**
 * Plain FTP rule (pure): throws FTP_INSECURE for a protected environment, or when the host does not set
 * `allowInsecureFtp`. Returns true when the connection will be plain FTP (the caller warns).
 */
export function checkFtpSecurity(host: Pick<FtpHost, 'security' | 'allowInsecureFtp'>, opts: { protected: boolean; envName?: string }): boolean {
  if (host.security !== 'plain') return false;
  if (opts.protected) {
    throw new NavetteError(
      'FTP_INSECURE',
      `${opts.envName ?? 'This environment'} is a protected environment: plain FTP (password and files unencrypted) is refused. Use FTPS`,
    );
  }
  if (host.allowInsecureFtp !== true) {
    throw new NavetteError('FTP_INSECURE', `Plain FTP sends the password and files unencrypted: use FTPS, or allow insecure FTP for this host explicitly`);
  }
  return true;
}

/** Plan blocker when the DB bridge reached another site than the environment's public URL (see SFTP). */
export function ftpHomeHostBlocker(host: FtpHost, remoteHome: string): string | undefined {
  return bridgeHomeHostBlocker(ftpEndpointLabel(host), host.publicUrl, remoteHome);
}

/** `p` is a dot-name, or under one, that the (dot-file hiding) source listing did not show. */
function underUnseenDotName(p: string, src: Manifest): boolean {
  const parts = p.split('/');
  for (let i = 0; i < parts.length; i++) {
    if (parts[i]!.startsWith('.') && !src.has(parts.slice(0, i + 1).join('/'))) return true;
  }
  return false;
}

function ftpHostOf(env: Environment): FtpHost {
  if (env.host.type !== 'ftp') throw new NavetteError('TRANSPORT_UNSUPPORTED', `Environment "${env.name}" is not an FTP host`);
  return env.host;
}

export class FtpTransport extends BridgedTransport<FtpHost, FtpSession, FtpTransportOptions> {
  readonly kind = 'ftp' as const;
  private mtimeRecord: FtpMtimeRecord | undefined;
  private readonly notes = { chmodRefused: false };

  constructor(env: Environment, opts: FtpTransportOptions = {}) {
    const host = ftpHostOf(env);
    super(env, host, opts, {
      protocol: { name: 'FTP', disconnectedCode: 'FTP_DISCONNECTED', insecureHttpCode: 'FTP_INSECURE_HTTP', journalFileName: 'ftp_bridges.json' },
      root: normalizeFtpRoot(host.root),
      label: ftpEndpointLabel(host),
    });
  }

  private dataFile(option: string | undefined, name: string): string {
    return option ?? path.join(this.opts.home ?? homedir(), '.navette', name);
  }

  private mtimes(): FtpMtimeRecord {
    this.mtimeRecord ??= new FtpMtimeRecord(this.dataFile(this.opts.mtimeRecordFile, 'ftp_mtimes.json'), this.label);
    return this.mtimeRecord;
  }

  protected override beforeConnect(ctx: JobContext | undefined): void {
    if (!checkFtpSecurity(this.host, { protected: this.protectedEnv, envName: this.envName })) return;
    if (ctx && !warnedJobs.has(ctx)) {
      warnedJobs.add(ctx);
      ctx.warn(PLAIN_FTP_WARNING);
    }
  }

  protected openSession(password: string, ctx: JobContext | undefined, signal: AbortSignal): Promise<FtpSession> {
    const open = this.opts.openSession ?? ((o: FtpConnectOptions) => FtpSession.open(o));
    return open({
      host: this.host.host,
      port: ftpPort(this.host),
      username: this.host.user,
      password,
      security: this.host.security ?? 'ftps-explicit',
      tlsPinsFile: this.dataFile(this.opts.tlsPinsFile, 'ftp_tls_pins.json'),
      ...(this.opts.timeoutMs !== undefined ? { timeoutMs: this.opts.timeoutMs } : {}),
      signal,
      ...(ctx ? { log: (m: string) => ctx.info(m) } : {}),
    });
  }

  protected remoteTree(session: () => FtpSession): RemoteTree {
    return new FtpTreeFs(session, this.root, this.label, {
      mtimes: this.mtimes(),
      cleanupSession: () => this.remote(undefined, AbortSignal.timeout(60_000)),
      notes: this.notes,
    });
  }

  /** An MLST 550 may be a refusal: the bridge counts as gone only once its directory listing confirms it. */
  protected override bridgeGone(session: FtpSession, remotePath: string): Promise<boolean> {
    return session.absent(remotePath);
  }

  /** One control connection: transfers run one at a time anyway. */
  protected override fileConcurrency(): number | undefined {
    return this.opts.concurrency ?? 1;
  }

  /**
   * Pull from a server whose listings may hide dot-files: local dot-files (and whatever is under a dot
   * directory) the remote listing did not show are kept out of the comparison, so a delete never removes
   * them. Push: FTP cannot create symlinks, they are left out (like an exclude: nothing at that path is
   * touched). A push never deletes a remote dot-file it cannot see anyway (only listed entries are).
   */
  protected override adjustManifests(spec: FileTransferSpec, src: Manifest, dst: Manifest, ctx: JobContext, trees: { from: TreeFs; to: TreeFs }): void {
    if (spec.direction === 'pull') {
      if (trees.from instanceof FtpTreeFs && trees.from.dotFilesUnknown) this.keepUnseenDotFiles(spec, src, dst, ctx);
      return;
    }
    const links = [...src].filter(([, e]) => e.kind === 'symlink').map(([p]) => p);
    if (links.length === 0) return;
    for (const p of links) {
      for (const m of [src, dst]) {
        m.delete(p);
        for (const k of [...m.keys()]) if (k.startsWith(`${p}/`)) m.delete(k);
      }
    }
    const shown = links.slice(0, 5).join(', ');
    ctx.warn(`FTP cannot create symlinks: ${links.length} skipped (${shown}${links.length > 5 ? ', …' : ''})`);
  }

  private keepUnseenDotFiles(spec: FileTransferSpec, src: Manifest, dst: Manifest, ctx: JobContext): void {
    let kept = 0;
    if (spec.delete) {
      for (const p of [...dst.keys()]) {
        if (src.has(p) || !underUnseenDotName(p, src)) continue;
        dst.delete(p);
        kept++;
      }
    }
    const keptNote = kept > 0 ? `; ${kept} local dot-file path(s) kept instead of deleted` : spec.delete ? '; local dot-files are never deleted by this pull' : '';
    ctx.warn(`${this.label} lists files without dot-files (no MLSD, LIST -a refused): dot-files on the server (.htaccess...) cannot be seen and are not pulled${keptNote}`);
  }

  protected override async afterTransfer(ctx: JobContext): Promise<void> {
    try {
      await this.mtimeRecord?.save();
    } catch (err) {
      ctx.warn(`Could not save the FTP modification time record (${errMessage(err)}): unchanged files may be sent again next time`);
    }
  }
}
