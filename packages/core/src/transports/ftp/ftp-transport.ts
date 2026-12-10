/*
 * FtpTransport: FTP / FTPS hosts (contract #ftp-transport), the same design as SftpTransport.
 *
 * Files by manifest diff and the database through the temporary PHP bridge (uploaded over FTP, called over
 * the public URL, always deleted): see BridgedTransport (shared/bridged-transport.ts). This class opens the
 * FTP session (ftp-client.ts: FTPS explicit by default, certificate checked by Navette, pins never added
 * implicitly) and provides the remote tree (ftp-tree.ts).
 *
 * Plain FTP is opt-in (`security: 'plain'` + `allowInsecureFtp: true`), on any environment, protected ones
 * included (T120; refused without the opt-in: FTP_INSECURE, before the password is even resolved). Every job
 * using it logs one warning line, and plans, results, history entries and connection tests carry it as
 * `securityWarnings`. Nothing ever falls back from FTPS to plain FTP.
 */
import { NavetteError } from '../../errors.js';
import type { JobContext } from '../../jobs/index.js';
import type { Environment, FtpHost, SecurityWarning } from '../../types/index.js';
import type { FileTransferSpec } from '../types.js';
import { legacyBridgeKeys } from '../shared/bridge-journal.js';
import { BridgedTransport } from '../shared/bridged-transport.js';
import type { BridgedTransportOptions, RemoteTree } from '../shared/bridged-transport.js';
import { bridgeEndpointKey, bridgeHomeHostBlocker, checkBridgePublicUrl, normalizeRemoteRoot } from '../shared/remote-checks.js';
import { errMessage } from '../shared/tree.js';
import type { Manifest, TreeFs } from '../shared/tree.js';
import { FtpSession, ftpUploadNeverStarted } from './ftp-client.js';
import type { FtpConnectOptions } from './ftp-client.js';
import type { FtpSecurity } from './ftp-tls.js';
import { FtpMtimeRecord, FtpTreeFs } from './ftp-tree.js';

export interface FtpTransportOptions extends BridgedTransportOptions {
  /** Pinned TLS certificates (default `<data dir>/ftp_tls_pins.json`). */
  tlsPinsFile?: string;
  /** Record of the bridges currently uploaded (default `<data dir>/ftp_bridges.json`). */
  bridgeJournalFile?: string;
  /** Modification times the server cannot keep (default `<data dir>/ftp_mtimes.json`, see ftp-tree.ts). */
  mtimeRecordFile?: string;
  /** Inactivity timeout of the FTP connections (default 30 s). */
  timeoutMs?: number;
  /** Connect timeout of each passive data connection (default FTP_DATA_CONNECT_TIMEOUT_MS, 15 s). */
  dataConnectTimeoutMs?: number;
  /** Session factory (tests). */
  openSession?: (opts: FtpConnectOptions) => Promise<FtpSession>;
}

/** The warning every job on a plain FTP host logs once. */
export const PLAIN_FTP_WARNING = 'Plain FTP: the password and files travel unencrypted';

/** Jobs that already logged PLAIN_FTP_WARNING. */
const warnedJobs = new WeakSet<JobContext>();

/**
 * Log PLAIN_FTP_WARNING (WARN) unless this job already did: the sync engine (plan and sync jobs, even on a
 * session that is already connected), the transport (when it connects) and the connection test share it.
 */
export function warnPlainFtpOnce(ctx: JobContext): void {
  if (warnedJobs.has(ctx)) return;
  warnedJobs.add(ctx);
  ctx.warn(PLAIN_FTP_WARNING);
}

/**
 * Contract T120: `[{ code: 'PLAIN_FTP', message: PLAIN_FTP_WARNING }]` for an FTP host using plain FTP,
 * else undefined (the optional `securityWarnings` of plans, results, history entries and connection tests).
 */
export function plainFtpSecurityWarnings(host: { type: string; security?: FtpSecurity | undefined }): SecurityWarning[] | undefined {
  return host.type === 'ftp' && host.security === 'plain' ? [{ code: 'PLAIN_FTP', message: PLAIN_FTP_WARNING }] : undefined;
}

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

/**
 * The DB bridge journal's key for this host (bridgeEndpointKey: host + port + user + root, whatever the
 * scheme): FTP, explicit FTPS and implicit FTPS at the same port share one key.
 */
export function ftpEndpointKey(host: FtpHost): string {
  return bridgeEndpointKey({ host: host.host, port: ftpPort(host), user: host.user, root: host.root });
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
 * Plain FTP rule (pure): throws FTP_INSECURE when the host does not set `allowInsecureFtp`, whatever the
 * environment (T120: with the opt-in, a protected environment may use plain FTP too; its confirmation and
 * backups are unchanged). Returns true when the connection will be plain FTP (the caller warns).
 */
export function checkFtpSecurity(host: Pick<FtpHost, 'security' | 'allowInsecureFtp'>): boolean {
  if (host.security !== 'plain') return false;
  if (host.allowInsecureFtp !== true) {
    throw new NavetteError('FTP_INSECURE', `Plain FTP sends the password and files unencrypted: use FTPS, or allow insecure FTP for this host explicitly`);
  }
  return true;
}

/** Plan blocker when the DB bridge reached another site than the environment's public URL (see SFTP). */
export function ftpHomeHostBlocker(host: FtpHost, remoteHome: string): string | undefined {
  return bridgeHomeHostBlocker(ftpEndpointLabel(host), host.publicUrl, remoteHome);
}

/** `p` is a dot-name, or under one, that the (dot-file hiding) remote listing behind `listedSide` did not show. */
function underUnseenDotName(p: string, listedSide: Manifest): boolean {
  const parts = p.split('/');
  for (let i = 0; i < parts.length; i++) {
    if (parts[i]!.startsWith('.') && !listedSide.has(parts.slice(0, i + 1).join('/'))) return true;
  }
  return false;
}

/** Remove each path and everything under it from both manifests (nothing there is compared or touched). */
function leaveOut(paths: readonly string[], src: Manifest, dst: Manifest): void {
  for (const p of paths) {
    for (const m of [src, dst]) {
      m.delete(p);
      for (const k of [...m.keys()]) if (k.startsWith(`${p}/`)) m.delete(k);
    }
  }
}

/** The first few paths, for a warning. */
function listed(paths: readonly string[]): string {
  return `${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ', …' : ''}`;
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
      bridgeKey: ftpEndpointKey(host),
      legacyKeys: legacyBridgeKeys(host),
    });
  }

  protected override usesDefaultDataFiles(): boolean {
    return super.usesDefaultDataFiles() || this.opts.tlsPinsFile === undefined || this.opts.mtimeRecordFile === undefined;
  }

  private mtimes(): FtpMtimeRecord {
    this.mtimeRecord ??= new FtpMtimeRecord(this.dataFile(this.opts.mtimeRecordFile, 'ftp_mtimes.json'), this.label);
    return this.mtimeRecord;
  }

  protected override beforeConnect(ctx: JobContext | undefined): void {
    if (checkFtpSecurity(this.host) && ctx) warnPlainFtpOnce(ctx);
  }

  protected openSession(password: string, ctx: JobContext | undefined, signal: AbortSignal, onLogin: () => void): Promise<FtpSession> {
    const open = this.opts.openSession ?? ((o: FtpConnectOptions) => FtpSession.open(o));
    return open({
      host: this.host.host,
      port: ftpPort(this.host),
      username: this.host.user,
      password,
      security: this.host.security ?? 'ftps-explicit',
      tlsPinsFile: this.dataFile(this.opts.tlsPinsFile, 'ftp_tls_pins.json'),
      ...(this.opts.timeoutMs !== undefined ? { timeoutMs: this.opts.timeoutMs } : {}),
      ...(this.opts.dataConnectTimeoutMs !== undefined ? { dataConnectTimeoutMs: this.opts.dataConnectTimeoutMs } : {}),
      signal,
      onLogin,
      onActivity: () => this.activity(),
      ...(ctx ? { log: (m: string) => ctx.info(m) } : {}),
    });
  }

  /** An upload that never got a data connection (FTP_DATA_UNREACHABLE) sent no STOR: nothing was created. */
  protected override uploadNeverStarted(err: unknown): boolean {
    return ftpUploadNeverStarted(err);
  }

  protected remoteTree(session: () => FtpSession): RemoteTree {
    return new FtpTreeFs(session, this.root, this.label, {
      mtimes: this.mtimes(),
      cleanupSession: () => this.cleanupRemote(AbortSignal.timeout(60_000)),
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
   * Before the manifests are compared (plan and transfer alike, so the preview and the backup list match
   * what is applied):
   *   - every remote directory listed empty is confirmed by other means (CWD, MLST, a second listing)
   *     when that emptiness could justify deletions (pull with delete) or overwrites without a backup
   *     (push): FTP_LIST_FAILED otherwise;
   *   - pull: a remote entry of kind 'other' (a symlink the listing shows without its target, a device)
   *     keeps the local path and everything under it out of the comparison: nothing there is deleted;
   *     local dot-files the remote listing cannot show are kept too (see keepUnseenDotFiles);
   *   - push: FTP cannot create symlinks, they are left out (like an exclude: nothing at that path is
   *     touched); on a server whose listing hides dot-files, every local file at or under a dot-name the
   *     listing did not show is asked for directly (probeUnseenDotFiles). A push never deletes a remote
   *     dot-file it cannot see (only listed entries are).
   */
  protected override async adjustManifests(spec: FileTransferSpec, src: Manifest, dst: Manifest, ctx: JobContext, trees: { from: TreeFs; to: TreeFs }): Promise<void> {
    const remote = spec.direction === 'pull' ? trees.from : trees.to;
    if (remote instanceof FtpTreeFs && (spec.direction === 'push' || spec.delete)) await remote.confirmEmptyListings();
    if (spec.direction === 'pull') {
      this.keepUnderUntyped(src, dst, ctx);
      if (trees.from instanceof FtpTreeFs && trees.from.dotFilesUnknown) this.keepUnseenDotFiles(spec, src, dst, ctx);
      return;
    }
    const links = [...src].filter(([, e]) => e.kind === 'symlink').map(([p]) => p);
    if (links.length > 0) {
      leaveOut(links, src, dst);
      ctx.warn(`FTP cannot create symlinks: ${links.length} skipped (${listed(links)})`);
    }
    if (trees.to instanceof FtpTreeFs && trees.to.dotFilesUnknown) await this.probeUnseenDotFiles(src, dst, ctx, trees.to);
  }

  /** Pull: remote entries of kind 'other' protect the local path and everything under it (one warning). */
  private keepUnderUntyped(src: Manifest, dst: Manifest, ctx: JobContext): void {
    const others = [...src].filter(([, e]) => e.kind === 'other').map(([p]) => p);
    if (others.length === 0) return;
    leaveOut(others, src, dst);
    ctx.warn(
      `${this.label} lists ${others.length} entr${others.length === 1 ? 'y' : 'ies'} Navette cannot copy (symlinks shown without their target, devices): not pulled, and the local files at and under ${others.length === 1 ? 'it' : 'them'} are kept as they are (${listed(others)})`,
    );
  }

  /**
   * Push to a server whose listing hides dot-files: each local file at or under a dot-name the remote
   * listing did not show is asked for directly (MLST / SIZE + MDTM). One that exists joins the remote
   * manifest, so the quick check makes it an update (in the preview, backed up before it is overwritten)
   * or leaves it alone when unchanged; one the server cannot tell about is left out of the push.
   */
  private async probeUnseenDotFiles(src: Manifest, dst: Manifest, ctx: JobContext, remote: FtpTreeFs): Promise<void> {
    const unknown: string[] = [];
    for (const [p, e] of [...src]) {
      if (e.kind !== 'file' || dst.has(p) || !underUnseenDotName(p, dst)) continue;
      ctx.throwIfCancelled();
      const found = await remote.probe(p);
      if (found === null) unknown.push(p);
      else if (found) dst.set(p, found);
    }
    if (unknown.length === 0) return;
    for (const p of unknown) src.delete(p);
    ctx.warn(
      `${this.label} hides dot-files from its listings and answers neither MLST, SIZE nor MDTM: ${unknown.length} local dot-file(s) not pushed, since they could overwrite a server file without a backup (${listed(unknown)})`,
    );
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
