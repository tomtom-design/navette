/*
 * SftpTransport: SFTP-only hosts (no shell, no WP-CLI).
 *
 * Files: manifest walk of both trees with the rsync filter rules, rsync quick-check diff (size + mtime),
 * transfers through temp names + rename (no partial file on either side after a cancel), deletes last.
 *
 * Database: a temporary PHP bridge (bridge-php.ts) uploaded into the WordPress root for ONE operation
 * (probe, table list, export, import, cache flush) and deleted over SFTP in a `finally`, cancel and
 * errors included (plus self-deletion by the bridge: `X-Navette-Final` and on expiry). Cleanup never
 * uses the job's abort signal and reconnects when the session was lost. Bridges are recorded locally
 * (bridge-journal.ts) until their deletion is verified; leftovers are deleted on the next connection.
 *
 * The bridge is reached over the environment's public URL: plain `http:` is refused except for loopback
 * hosts, or when the host sets `allowInsecureHttp` (never for a protected environment).
 */
import { createReadStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import type { TransformCallback } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import { createGunzip, gzipSync } from 'node:zlib';
import { NavetteError } from '../../errors.js';
import type { JobContext } from '../../jobs/index.js';
import { defaultSecretResolver } from '../../secrets/resolver.js';
import { isEnvironmentProtected } from '../../types/index.js';
import type { Environment, SftpHost } from '../../types/index.js';
import { createDumpSink } from '../../util/sql-dump.js';
import type {
  DbTableInfo,
  FileChange,
  FileChangeSet,
  FileTransferResult,
  FileTransferSpec,
  RemoteDbExportOptions,
  RemoteSiteInfo,
  Transport,
} from '../types.js';
import { assertBridgeResponse, BRIDGE_TTL_SECONDS, BridgeClient, BridgeError, generateBridge, MAX_CLOCK_SKEW_SECONDS, readBridgeJson } from './bridge.js';
import type { BridgeFile } from './bridge.js';
import { BridgeJournal, processAlive } from './bridge-journal.js';
import type { BridgeJournalEntry } from './bridge-journal.js';
import { bridgeStateFileName } from './bridge-php.js';
import { remoteJoin, RemoteTreeFs, SftpSession } from './sftp-client.js';
import type { HostKeyPolicy, SftpConnectOptions } from './sftp-client.js';
import { frameStatements, sqlChunks } from './sql-split.js';
import { applyDiff, countChanges, diffTrees, errMessage, isMissingError, LocalTreeFs, walkTree } from './tree.js';
import type { Manifest, TreeFs } from './tree.js';

export interface SftpTransportOptions {
  /** Base for default paths (`~/.navette/...`). */
  home?: string;
  /** Pinned host keys (default `~/.navette/sftp_known_hosts.json`). */
  knownHostsFile?: string;
  /** Record of the bridges currently uploaded (default `~/.navette/sftp_bridges.json`). */
  bridgeJournalFile?: string;
  /** `tofu` (default) pins a host key on first use; `strict` refuses unknown hosts. */
  hostKeyPolicy?: HostKeyPolicy;
  /** Resolves `secretRef` (default: the process-wide resolver: 1Password / Keychain). */
  secretResolver?: { resolve(ref: string, opts: { ctx?: JobContext }): Promise<string> };
  /** Files transferred in parallel (default 4). */
  concurrency?: number;
  /** Bridge lifetime in seconds (default 900). */
  bridgeTtlSeconds?: number;
  /** A long import moves to a fresh bridge after this many seconds (default 600). */
  bridgeRotateSeconds?: number;
  /** Uncompressed SQL bytes per import request (default 2 MiB, gzip-compressed on the wire). */
  importChunkBytes?: number;
  /** Timeout of one bridge request (default 30 min: an export streams in one request). */
  requestTimeoutMs?: number;
  /** HTTP client (tests). */
  fetch?: typeof fetch;
  /** Test hook: called once a bridge is in place (remote path), before it is used. */
  onBridgeDeployed?: (remotePath: string) => void | Promise<void>;
  /** Session factory (tests: a fake SFTP session over a local directory). */
  openSession?: (opts: SftpConnectOptions) => Promise<SftpSession>;
}

interface DeployedBridge {
  file: BridgeFile;
  remotePath: string;
  /** The bridge's request-state file next to it (docroot). */
  statePath: string;
  client: BridgeClient;
  deployedAt: number;
}

interface ProbeAnswer {
  home: string;
  siteurl: string;
  abspath: string;
  prefix: string;
  multisite: boolean;
  version?: string | null;
}

const CLEANUP_TIMEOUT_MS = 60_000;
const CLEANUP_REQUEST_TIMEOUT_MS = 20_000;
const LOG_LIMIT = 200;
/** Rounding of the Date header and of the bridge's time(), plus the 2 s skew dead band. */
const CLOCK_SLACK_SECONDS = 15;
const BRIDGE_FILE_RE = /^[a-z2-7]{32}\.php$/;
const STATE_FILE_RE = /^\.nvb-[a-f0-9]{32}$/;

/** Bridges uploaded by this process and not yet removed (`<endpoint label>|<remote path>`). */
const liveInProcess = new Set<string>();

/** Loopback hosts: the bridge traffic never leaves the machine (local test remotes). */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h);
}

/**
 * The remote root as used on the wire (no trailing slash; `/` stays `/`). Throws SFTP_UNSAFE_ROOT for a
 * relative root or one with a `..` segment. Shared by the transport and testSftpConnection.
 */
export function normalizeSftpRoot(root: string): string {
  const normalized = root.replace(/\/+$/, '') || '/';
  if (!normalized.startsWith('/') || normalized.split('/').includes('..')) {
    throw new NavetteError('SFTP_UNSAFE_ROOT', `Unsupported remote root ${root}`);
  }
  return normalized;
}

/**
 * The rule for the public URL the DB bridge is reached through (pure; shared by push/pull and
 * testSftpConnection). Plain `http:` is fine for loopback hosts; otherwise it throws SFTP_INSECURE_HTTP
 * for a protected environment, or unless the host sets `allowInsecureHttp`. Returns true when the URL is
 * plain HTTP and only allowed by that opt-in (the caller may warn), false otherwise.
 */
export function checkSftpPublicUrl(
  host: Pick<SftpHost, 'publicUrl' | 'allowInsecureHttp'>,
  opts: { protected: boolean; envName?: string },
): boolean {
  const u = new URL(host.publicUrl);
  if (u.protocol !== 'http:' || isLoopbackHost(u.hostname)) return false;
  if (opts.protected) {
    throw new NavetteError(
      'SFTP_INSECURE_HTTP',
      `${opts.envName ?? 'This environment'} is a protected environment and its public URL ${host.publicUrl} is plain HTTP: the database would travel unencrypted. Use an https:// public URL`,
    );
  }
  if (host.allowInsecureHttp !== true) {
    throw new NavetteError(
      'SFTP_INSECURE_HTTP',
      `The public URL ${host.publicUrl} of ${opts.envName ?? 'this environment'} is plain HTTP: the database would travel unencrypted (requests are signed, not encrypted). Use an https:// public URL, or allow insecure HTTP for this host explicitly`,
    );
  }
  return true;
}

/**
 * Plan blocker when the WordPress the bridge found (its home URL) is not the site of the environment's
 * public URL: the bridge would read or overwrite another site's database (a wp-config.php serving
 * several environments, a docroot shared between sites, a wrong root or URL in the settings).
 */
export function sftpHomeHostBlocker(host: SftpHost, remoteHome: string): string | undefined {
  let expected: string;
  let actual: string;
  try {
    expected = new URL(host.publicUrl).host.toLowerCase();
    actual = new URL(remoteHome).host.toLowerCase();
  } catch {
    return `The remote home URL "${remoteHome}" is not a valid URL: cannot check that the DB bridge reached the right site`;
  }
  if (expected === actual) return undefined;
  return (
    `The WordPress found at ${sftpEndpointLabel(host)} has its home URL on ${actual}, but this environment's public URL is on ${expected}. ` +
    'The DB bridge may be reading the database of another site or environment (wp-config.php shared by several environments, wrong remote root or public URL): fix the environment settings so both point at the same site'
  );
}

function stripTrailingSlash(u: string): string {
  return u.length > 1 ? u.replace(/\/+$/, '') : u;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new NavetteError('CANCELLED', 'Cancelled');
}

export function sftpEndpointLabel(host: SftpHost): string {
  return `sftp://${host.user}@${host.host}${host.port && host.port !== 22 ? `:${host.port}` : ''}${host.root}`;
}

export class SftpTransport implements Transport {
  readonly kind = 'sftp' as const;
  readonly label: string;
  readonly host: SftpHost;
  readonly root: string;
  private readonly opts: SftpTransportOptions;
  private session: SftpSession | undefined;
  private connecting: Promise<SftpSession> | undefined;
  private password: string | undefined;
  private closed = false;
  private info: RemoteSiteInfo | undefined;
  private skew: number | undefined;
  private bridgeMode: number | undefined;
  private warnedHttp = false;
  private swept = false;
  private readonly protectedEnv: boolean;
  private readonly envName: string;
  /** Bridges currently on the remote (removed in `finally`; `close()` retries any leftover). */
  private readonly live = new Map<string, DeployedBridge>();

  constructor(env: Environment, opts: SftpTransportOptions = {}) {
    if (env.host.type !== 'sftp') throw new NavetteError('TRANSPORT_UNSUPPORTED', `Environment "${env.name}" is not an SFTP host`);
    this.host = env.host;
    this.root = normalizeSftpRoot(env.host.root);
    this.label = sftpEndpointLabel(env.host);
    this.opts = opts;
    this.protectedEnv = isEnvironmentProtected(env);
    this.envName = env.name;
  }

  private knownHostsFile(): string {
    return this.opts.knownHostsFile ?? path.join(this.opts.home ?? homedir(), '.navette', 'sftp_known_hosts.json');
  }

  private journal(): BridgeJournal {
    return new BridgeJournal(this.opts.bridgeJournalFile ?? path.join(this.opts.home ?? homedir(), '.navette', 'sftp_bridges.json'));
  }

  // -------------------------------------------------------------------------
  // Connection
  // -------------------------------------------------------------------------

  async connect(ctx: JobContext): Promise<void> {
    await this.sftp(ctx, ctx.signal);
  }

  /** The live session, (re)connecting when needed. `signal` may differ from ctx.signal (cleanup). */
  private async sftp(ctx: JobContext | undefined, signal: AbortSignal): Promise<SftpSession> {
    if (this.closed) throw new NavetteError('TRANSPORT_CLOSED', 'SFTP transport already closed');
    if (this.session?.alive) return this.session;
    this.connecting ??= (async () => {
      const resolver = this.opts.secretResolver ?? defaultSecretResolver;
      this.password ??= await resolver.resolve(this.host.secretRef, ctx ? { ctx } : {});
      ctx?.addSecret(this.password);
      const first = this.session === undefined;
      ctx?.info(`${first ? 'Connecting to' : 'Reconnecting to'} ${this.label}`);
      const open = this.opts.openSession ?? ((o: SftpConnectOptions) => SftpSession.open(o));
      const session = await open({
        host: this.host.host,
        port: this.host.port ?? 22,
        username: this.host.user,
        password: this.password,
        knownHostsFile: this.knownHostsFile(),
        ...(this.opts.hostKeyPolicy ? { hostKeyPolicy: this.opts.hostKeyPolicy } : {}),
        signal,
        ...(ctx ? { log: (m: string) => ctx.info(m) } : {}),
      });
      const st = await session.stat(this.root).catch((err: unknown) => {
        if (isMissingError(err)) return undefined;
        throw err;
      });
      if (!st?.isDirectory()) {
        await session.end();
        throw new NavetteError('REMOTE_ROOT_MISSING', `Remote root ${this.root} does not exist on ${this.label}`);
      }
      this.session = session;
      if (!this.swept) {
        this.swept = true;
        await this.sweepLeftoverBridges(session, ctx);
      }
      return session;
    })();
    try {
      return await this.connecting;
    } finally {
      this.connecting = undefined;
    }
  }

  private tree(): RemoteTreeFs {
    return new RemoteTreeFs(
      () => {
        if (!this.session?.alive) throw new NavetteError('SFTP_DISCONNECTED', `SFTP connection to ${this.label} lost`);
        return this.session;
      },
      this.root,
      this.label,
    );
  }

  // -------------------------------------------------------------------------
  // Files
  // -------------------------------------------------------------------------

  private sides(spec: FileTransferSpec): { from: TreeFs; to: TreeFs; local: LocalTreeFs; remote: RemoteTreeFs } {
    const local = new LocalTreeFs(spec.localRoot);
    const remote = this.tree();
    return spec.direction === 'pull' ? { from: remote, to: local, local, remote } : { from: local, to: remote, local, remote };
  }

  private async manifests(spec: FileTransferSpec, ctx: JobContext): Promise<{ src: Manifest; dst: Manifest; from: TreeFs; to: TreeFs }> {
    await this.connect(ctx);
    const st = await stat(spec.localRoot).catch(() => undefined);
    if (!st?.isDirectory()) throw new NavetteError('SYNC_LOCAL_MISSING', `Local docroot ${spec.localRoot} does not exist`);
    const { from, to } = this.sides(spec);
    const [a, b] = await Promise.all([
      walkTree(from, spec.filters, { signal: ctx.signal }),
      walkTree(to, spec.filters, { signal: ctx.signal }),
    ]);
    for (const w of [...a.warnings, ...b.warnings]) ctx.warn(w);
    return { src: a.manifest, dst: b.manifest, from, to };
  }

  async planFiles(spec: FileTransferSpec, ctx: JobContext): Promise<FileChangeSet> {
    const { src, dst } = await this.manifests(spec, ctx);
    const diff = diffTrees(src, dst, { delete: spec.delete });
    for (const w of diff.warnings) ctx.warn(w);
    const { counts, bytes } = countChanges(diff.changes);
    return { changes: diff.changes, counts, bytes };
  }

  async transferFiles(spec: FileTransferSpec, ctx: JobContext, opts: { totalBytes?: number } = {}): Promise<FileTransferResult> {
    const { src, dst, from, to } = await this.manifests(spec, ctx);
    const diff = diffTrees(src, dst, { delete: spec.delete });
    let logged = 0;
    let total = 0;
    let lastEmit = 0;
    ctx.progress(0, opts.totalBytes, { unit: 'bytes' });
    const res = await applyDiff(diff, src, from, to, {
      signal: ctx.signal,
      ...(this.opts.concurrency !== undefined ? { concurrency: this.opts.concurrency } : {}),
      onProgress: (bytes) => {
        const t = Date.now();
        if (t - lastEmit > 250) {
          lastEmit = t;
          ctx.progress(bytes, opts.totalBytes, { unit: 'bytes' });
        }
      },
      onChange: (c: FileChange) => {
        if (c.kind === 'dir') return;
        total++;
        if (logged < LOG_LIMIT) {
          logged++;
          ctx.info(`${c.action === 'delete' ? 'deleted' : c.action === 'add' ? 'added' : 'updated'} ${c.path}`);
        }
      },
    });
    if (logged < total) ctx.info(`... and ${total - logged} more file change(s)`);
    ctx.progress(opts.totalBytes ?? res.bytes, opts.totalBytes, { unit: 'bytes' });
    for (const w of res.warnings) ctx.warn(w);
    return res;
  }

  async downloadFiles(paths: string[], destDir: string, ctx: JobContext): Promise<{ warnings: string[] }> {
    const files = paths.filter((p) => p && !p.endsWith('/'));
    if (files.length === 0) return { warnings: [] };
    const session = await this.sftp(ctx, ctx.signal);
    await mkdir(destDir, { recursive: true, mode: 0o700 });
    const remote = this.tree();
    const local = new LocalTreeFs(destDir);
    const warnings: string[] = [];
    let missing = 0;
    for (const rel of files) {
      ctx.throwIfCancelled();
      const st = await session.lstatMaybe(remote.abs(rel));
      if (!st) {
        missing++;
        continue;
      }
      const parts = rel.split('/');
      if (parts.length > 1) await mkdir(path.join(destDir, ...parts.slice(0, -1)), { recursive: true, mode: 0o700 });
      try {
        if (st.isSymbolicLink()) await local.symlink(rel, await session.readlink(remote.abs(rel)));
        else if (st.isFile()) await local.writeAtomic(rel, remote.read(rel, ctx.signal), { mode: st.mode & 0o7777, mtime: st.mtime }, ctx.signal, () => undefined);
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        warnings.push(`Could not back up ${rel}: ${errMessage(err)}`);
      }
    }
    if (missing > 0) ctx.info(`${missing} file(s) to back up no longer exist on ${this.label}`);
    return { warnings };
  }

  // -------------------------------------------------------------------------
  // DB bridge lifecycle
  // -------------------------------------------------------------------------

  private publicUrl(): string {
    return stripTrailingSlash(this.host.publicUrl);
  }

  /** Short form of a bridge path for messages (the random name is not printed in full). */
  private redactedPath(b: { file: BridgeFile } | { path: string }): string {
    const name = 'file' in b ? b.file.name : path.posix.basename(b.path, '.php');
    return remoteJoin(this.root, `${name.slice(0, 4)}….php`);
  }

  /**
   * Server clock - local clock (seconds), from the Date header of a static file. Cached. The header is
   * not authenticated: beyond ±1 h it is ignored (the bridge's own clock is checked after the upload).
   */
  private async serverSkew(ctx: JobContext): Promise<number> {
    if (this.skew !== undefined) return this.skew;
    let skew = 0;
    try {
      const res = await (this.opts.fetch ?? fetch)(`${this.publicUrl()}/wp-includes/images/blank.gif`, {
        method: 'HEAD',
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
      const date = res.headers.get('date');
      const t = date ? Date.parse(date) : NaN;
      if (Number.isFinite(t)) {
        const s = Math.round((t - Date.now()) / 1000);
        if (Math.abs(s) > MAX_CLOCK_SKEW_SECONDS) {
          ctx.warn(`The server's Date header is ${s} s away from our clock (more than ${MAX_CLOCK_SKEW_SECONDS} s): ignoring it`);
        } else if (Math.abs(s) > 2) {
          skew = s;
        }
      }
    } catch (err) {
      ctx.debug(`Could not read the server clock (${errMessage(err)}); assuming it matches ours`);
    }
    if (skew !== 0) ctx.info(`Server clock differs from ours by ${skew} s`);
    this.skew = skew;
    return skew;
  }

  /** Plain HTTP only for loopback hosts, or when the host allows it explicitly (never for a protected environment). */
  private checkPublicUrl(ctx: JobContext): void {
    if (!checkSftpPublicUrl(this.host, { protected: this.protectedEnv, envName: this.envName })) return;
    if (!this.warnedHttp) {
      this.warnedHttp = true;
      ctx.warn(`${this.host.publicUrl} is plain HTTP (allowed for this host): the database travels unencrypted`);
    }
  }

  /** Delete the bridges an earlier run recorded for this environment but could not verify as deleted. Never throws. */
  private async sweepLeftoverBridges(session: SftpSession, ctx: JobContext | undefined): Promise<void> {
    const journal = this.journal();
    let entries: BridgeJournalEntry[];
    try {
      entries = await journal.list(this.label);
    } catch (err) {
      ctx?.debug(`Could not read the DB bridge record ${journal.file}: ${errMessage(err)}`);
      return;
    }
    const now = Math.floor(Date.now() / 1000);
    for (const e of entries) {
      const name = path.posix.basename(e.path);
      // Only ever delete what a bridge record can name: <root>/<32 chars>.php and its .nvb- state file.
      if (e.path !== remoteJoin(this.root, name) || !BRIDGE_FILE_RE.test(name) || !STATE_FILE_RE.test(e.stateFile)) {
        await journal.remove(this.label, e.path).catch(() => undefined);
        continue;
      }
      if (liveInProcess.has(`${this.label}|${e.path}`)) continue;
      // Possibly in use by another Navette process (CLI and app at the same time) until it expires.
      if (e.pid !== process.pid && processAlive(e.pid) && e.expires + MAX_CLOCK_SKEW_SECONDS > now) continue;
      try {
        await session.unlinkMaybe(e.path).catch(() => undefined);
        await session.unlinkMaybe(remoteJoin(this.root, e.stateFile)).catch(() => undefined);
        if ((await session.lstatMaybe(e.path)) === undefined) {
          await journal.remove(this.label, e.path);
          ctx?.warn(`Deleted a DB bridge left behind by an earlier run on ${this.label} (${this.redactedPath(e)})`);
        } else {
          ctx?.error(`A DB bridge left behind by an earlier run is still on ${this.label} (${this.redactedPath(e)}): delete it manually`);
        }
      } catch (err) {
        ctx?.warn(`Could not delete a DB bridge left behind by an earlier run on ${this.label} (${this.redactedPath(e)}): ${errMessage(err)}`);
      }
    }
  }

  /**
   * The bridge must expire within its TTL by the server's own clock (X-Navette-Time of its answer): a
   * wrong skew (forged Date header) would otherwise leave it usable for longer.
   */
  private checkBridgeClock(res: Response, file: BridgeFile): void {
    const serverTime = Number(res.headers.get('x-navette-time'));
    const ttl = this.opts.bridgeTtlSeconds ?? BRIDGE_TTL_SECONDS;
    const left = file.expires - serverTime;
    if (!Number.isInteger(serverTime) || serverTime <= 0 || left <= 0 || left > ttl + CLOCK_SLACK_SECONDS) {
      throw new NavetteError(
        'BRIDGE_CLOCK_MISMATCH',
        `The DB bridge on ${this.label} reports a server time that does not match its expiry (${Number.isFinite(left) ? `${left} s left, expected at most ${ttl} s` : 'no server time'}): the server clock or its Date header is wrong; the bridge was removed`,
      );
    }
  }

  /** Upload a fresh bridge and return its client. The caller MUST remove it (removeBridge) in a finally. */
  private async deployBridge(ctx: JobContext, signal: AbortSignal): Promise<DeployedBridge> {
    this.checkPublicUrl(ctx);
    const session = await this.sftp(ctx, signal);
    const skew = await this.serverSkew(ctx);
    const file = generateBridge({
      serverNow: Math.floor(Date.now() / 1000) + skew,
      ...(this.opts.bridgeTtlSeconds !== undefined ? { ttlSeconds: this.opts.bridgeTtlSeconds } : {}),
    });
    ctx.addSecret(file.secret);
    const remotePath = remoteJoin(this.root, file.fileName);
    const stateFile = bridgeStateFileName(file.secret);
    const client = new BridgeClient(this.publicUrl(), file, { skewSeconds: skew, ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}) });
    const deployed: DeployedBridge = { file, remotePath, statePath: remoteJoin(this.root, stateFile), client, deployedAt: Date.now() };
    this.live.set(remotePath, deployed);
    liveInProcess.add(`${this.label}|${remotePath}`);
    try {
      // Recorded before the upload: a crash at any point leaves a record for the next connection.
      const journal = this.journal();
      await journal
        .add(this.label, { path: remotePath, stateFile, expires: file.expires, pid: process.pid, recordedAt: new Date().toISOString() })
        .catch((err: unknown) => ctx.warn(`Could not record the DB bridge in ${journal.file} (${errMessage(err)}): a leftover would not be cleaned up automatically`));
      // 0600 first (PHP running as the SFTP user, as on most shared hosts); 0644 when PHP runs as another
      // user and cannot read it. Decided once per transport with the first ping.
      await session.writeFileAtomic(remotePath, Buffer.from(file.source), this.bridgeMode ?? 0o600);
      ctx.debug(`DB bridge uploaded (${file.fileName.slice(0, 4)}…, expires ${new Date(file.expires * 1000).toISOString()})`);
      let res = await client.request('ping', { signal });
      let mode = this.bridgeMode ?? 0o600;
      if (this.bridgeMode === undefined && !res.headers.get('x-navette-bridge') && (res.status === 403 || res.status === 500)) {
        await res.body?.cancel().catch(() => undefined);
        await session.setstat(remotePath, { mode: 0o644 });
        res = await client.request('ping', { signal });
        mode = 0o644;
      }
      await readBridgeJson(res, client.redactedUrl());
      this.checkBridgeClock(res, file);
      this.bridgeMode = mode;
      await this.opts.onBridgeDeployed?.(remotePath);
      return deployed;
    } catch (err) {
      await this.removeBridge(deployed, ctx);
      throw err;
    }
  }

  /**
   * Delete a bridge. Never throws. A bridge still in place is first asked (signed `cleanup`) to delete
   * itself, which also removes its state from the server's temp dir (out of reach of a chrooted SFTP
   * user); its answer counts only when it reports `deleted: true`. SFTP then verifies and unlinks
   * whatever is left (reconnecting if needed).
   */
  private async removeBridge(b: DeployedBridge, ctx: JobContext | undefined): Promise<void> {
    const signal = AbortSignal.timeout(CLEANUP_TIMEOUT_MS);
    let removed = false;
    let cleanedByRequest = false;
    let seenPresent = false;
    let lastErr: unknown;
    // In the common case a final request already made the bridge delete itself (state included).
    const present = await this.sftp(undefined, signal)
      .then(async (s) => (await s.lstatMaybe(b.remotePath)) !== undefined)
      .catch(() => true);
    if (present) {
      try {
        const res = await b.client.request('cleanup', { final: true, signal: AbortSignal.any([signal, AbortSignal.timeout(CLEANUP_REQUEST_TIMEOUT_MS)]) });
        const answer = await readBridgeJson<{ deleted?: unknown }>(res, b.client.redactedUrl());
        if (answer.deleted === true) cleanedByRequest = true;
        else {
          lastErr = new NavetteError('BRIDGE_NOT_DELETED', 'the DB bridge could not delete itself (it now refuses all requests)');
          ctx?.debug('The DB bridge could not delete itself; deleting it over SFTP');
        }
      } catch (err) {
        lastErr = err;
      }
    }
    for (let attempt = 0; attempt < 2 && !removed; attempt++) {
      try {
        if (attempt > 0 && this.session) {
          await this.session.end().catch(() => undefined);
          this.session = undefined;
        }
        const s = await this.sftp(undefined, signal);
        let unlinkErr: unknown;
        await s.unlinkMaybe(b.remotePath).catch((err: unknown) => {
          unlinkErr = err;
        });
        await s.unlinkMaybe(b.statePath).catch(() => undefined);
        // Absent counts as removed even if unlink failed (the bridge deleted itself).
        removed = (await s.lstatMaybe(b.remotePath)) === undefined;
        if (!removed) {
          seenPresent = true;
          throw unlinkErr instanceof Error ? unlinkErr : new Error('still present after delete');
        }
      } catch (err) {
        lastErr = err;
      }
    }
    // SFTP unusable, but the bridge confirmed (deleted: true) that its file is gone.
    if (!removed && cleanedByRequest && !seenPresent) removed = true;
    liveInProcess.delete(`${this.label}|${b.remotePath}`);
    if (removed) {
      this.live.delete(b.remotePath);
      await this.journal()
        .remove(this.label, b.remotePath)
        .catch(() => undefined);
      ctx?.debug('DB bridge removed');
    } else {
      ctx?.error(
        `Could not delete the DB bridge ${this.redactedPath(b)} on ${this.label} (${errMessage(lastErr)}): Navette deletes it at the next connection to this environment; it refuses all requests after ${new Date(b.file.expires * 1000).toISOString()}.`,
      );
    }
  }

  /** Run `fn` with a freshly deployed bridge, removed afterwards whatever happens. */
  private async withBridge<T>(ctx: JobContext, fn: (b: DeployedBridge) => Promise<T>): Promise<T> {
    const b = await this.deployBridge(ctx, ctx.signal);
    try {
      return await fn(b);
    } finally {
      await this.removeBridge(b, ctx);
    }
  }

  private requestSignal(base: AbortSignal | undefined): AbortSignal {
    const timeout = AbortSignal.timeout(this.opts.requestTimeoutMs ?? 30 * 60_000);
    return base ? AbortSignal.any([base, timeout]) : timeout;
  }

  // -------------------------------------------------------------------------
  // Probe / DB
  // -------------------------------------------------------------------------

  async probe(ctx: JobContext, opts: { refresh?: boolean } = {}): Promise<RemoteSiteInfo> {
    if (this.info && !opts.refresh) return this.info;
    const p = await this.withBridge(ctx, async (b) => {
      try {
        return await b.client.json<ProbeAnswer & { ok: true }>('probe', { final: true, signal: this.requestSignal(ctx.signal) });
      } catch (err) {
        if (err instanceof BridgeError && err.bridgeCode === 'NOT_WORDPRESS') {
          throw new NavetteError('REMOTE_NOT_WORDPRESS', `${this.label}: ${err.message}`, { cause: err });
        }
        // BRIDGE_CONFIG_UNSUPPORTED: wp-config.php the bridge cannot read safely (multi-environment...).
        if (err instanceof BridgeError && err.bridgeCode === 'CONFIG_UNSUPPORTED') {
          throw new BridgeError(err.bridgeCode, `${this.label}: ${err.message}`, err.status, err.details);
        }
        throw err;
      }
    });
    if (typeof p.home !== 'string' || typeof p.abspath !== 'string') {
      throw new NavetteError('REMOTE_PROBE_FAILED', `Could not read WordPress settings from ${this.label}`);
    }
    this.info = {
      home: stripTrailingSlash(p.home),
      siteUrl: stripTrailingSlash(typeof p.siteurl === 'string' ? p.siteurl : p.home),
      absPath: stripTrailingSlash(p.abspath),
      root: this.root,
      tablePrefix: p.prefix,
      multisite: p.multisite === true,
      ...(typeof p.version === 'string' ? { wpVersion: p.version } : {}),
    };
    return this.info;
  }

  async dbTables(ctx: JobContext): Promise<DbTableInfo[]> {
    const res = await this.withBridge(ctx, (b) =>
      b.client.json<{ tables: Array<{ name: string; bytes: number }> }>('tables', { final: true, signal: this.requestSignal(ctx.signal) }),
    );
    return res.tables.filter((t) => typeof t.name === 'string').map((t) => ({ name: t.name, bytes: Number(t.bytes) || 0 }));
  }

  async dbExport(destFile: string, ctx: JobContext, opts: RemoteDbExportOptions = {}): Promise<void> {
    await mkdir(path.dirname(destFile), { recursive: true, mode: 0o700 });
    const params: { tables?: string[]; exclude?: string[] } = {};
    if (opts.tables?.length) params.tables = opts.tables;
    if (opts.excludeTables?.length) params.exclude = opts.excludeTables;
    ctx.info('Streaming remote database export through the DB bridge');
    await this.withBridge(ctx, async (b) => {
      const res = await b.client.request('export', {
        body: Buffer.from(JSON.stringify(params)),
        final: true,
        signal: this.requestSignal(ctx.signal),
      });
      if (!res.ok || !res.body || !res.headers.get('x-navette-bridge') || res.headers.get('content-type')?.startsWith('application/json')) {
        await assertBridgeResponse(res, b.client.redactedUrl());
        throw new NavetteError('DB_EXPORT_FAILED', 'The DB bridge returned no dump');
      }
      const gzip = res.headers.get('x-navette-encoding') === 'gzip';
      const sink = createDumpSink(destFile, { inputGzip: false, outputGzip: true });
      const tail = new TailCapture();
      let received = 0;
      let lastEmit = 0;
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- needed where the DOM lib types fetch (desktop compiles core from source)
      const body = Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>);
      body.on('data', (c: Buffer) => {
        received += c.length;
        const t = Date.now();
        if (t - lastEmit > 500) {
          lastEmit = t;
          ctx.progress(received, undefined, { unit: 'bytes' });
        }
      });
      const stages: NodeJS.ReadWriteStream[] = gzip ? [createGunzip(), tail] : [tail];
      try {
        await Promise.all([(pipeline as (...s: unknown[]) => Promise<void>)(body, ...stages, sink.input), sink.done]);
      } catch (err) {
        sink.input.destroy();
        await sink.done.catch(() => undefined);
        await rm(destFile, { force: true });
        if (ctx.signal.aborted) throw abortError(ctx.signal);
        throw new NavetteError('DB_EXPORT_FAILED', `Remote database export failed: ${errMessage(err)}`, { cause: err });
      }
      if (!sink.sanitizer.complete) {
        await rm(destFile, { force: true });
        const failure = /-- NAVETTE EXPORT FAILED: ([^\n]*)/.exec(tail.text)?.[1];
        throw new NavetteError(
          'DB_EXPORT_INCOMPLETE',
          `Remote database export is incomplete${failure ? ` (${failure})` : ' (no "Dump completed" trailer: PHP time or memory limit?)'}`,
        );
      }
      ctx.info(`Remote database exported (${formatBytes(sink.sanitizer.bytes)} of SQL)`);
    });
  }

  async dbImport(srcFile: string, ctx: JobContext): Promise<void> {
    const total = (await stat(srcFile)).size;
    const chunkBytes = this.opts.importChunkBytes ?? 2 * 1024 * 1024;
    const rotateMs = (this.opts.bridgeRotateSeconds ?? 600) * 1000;
    // No 'data' listener here: it would switch the stream to flowing mode and lose what is read
    // before the loop below starts consuming. Progress uses bytesRead instead.
    const input = createReadStream(srcFile, { highWaterMark: 1024 * 1024 });
    let source: AsyncIterable<Buffer> = input;
    if (srcFile.endsWith('.gz')) {
      const gunzip = createGunzip();
      pipeline(input, gunzip).catch(() => undefined); // errors surface through gunzip's iterator
      source = gunzip;
    }

    // Chunks of whole statements (session SETs replayed), framed and gzip-compressed.
    async function* chunks(): AsyncGenerator<{ body: Buffer; statements: number }> {
      for await (const c of sqlChunks(source, chunkBytes)) yield { body: gzipSync(frameStatements(c.statements)), statements: c.count };
    }

    ctx.info(`Importing ${formatBytes(total)} of SQL through the DB bridge`);
    let b: DeployedBridge;
    try {
      b = await this.deployBridge(ctx, ctx.signal);
    } catch (err) {
      input.destroy();
      throw err;
    }
    let started = false;
    let statements = 0;
    let sent = 0;
    try {
      const it = chunks()[Symbol.asyncIterator]();
      let next = await it.next();
      // Never report an empty import as a success.
      if (next.done) throw new NavetteError('DB_IMPORT_FAILED', `No SQL statements found in ${path.basename(srcFile)}: nothing was imported`);
      while (!next.done) {
        const chunk = next.value;
        const after = await it.next();
        if (!started) {
          ctx.throwIfCancelled();
          // Point of no return: an interrupted import would leave the remote DB half-written, so once the
          // first statements are sent the import is not cancellable (cancel takes effect when it ends).
          ctx.info('Importing database on the remote (cannot be cancelled once started)');
          started = true;
        }
        if (Date.now() - b.deployedAt > rotateMs) {
          const old = b;
          await this.removeBridge(old, ctx);
          b = await this.deployBridge(ctx, AbortSignal.timeout(CLEANUP_TIMEOUT_MS));
          ctx.debug('Moved the import to a fresh DB bridge');
        }
        const res = await b.client.request('import', {
          body: chunk.body,
          encoding: 'gzip',
          final: after.done === true,
          signal: this.requestSignal(undefined),
        });
        try {
          await readBridgeJson(res, b.client.redactedUrl());
        } catch (err) {
          if (res.status === 413) {
            throw new NavetteError('BRIDGE_BODY_TOO_LARGE', 'The web server refused an import request as too large: lower the import chunk size', { cause: err });
          }
          throw new NavetteError('DB_IMPORT_FAILED', `Remote database import failed after ${statements} statement(s): ${errMessage(err)}`, { cause: err });
        }
        statements += chunk.statements;
        sent += chunk.body.length;
        ctx.progress(Math.min(input.bytesRead, total), total, { unit: 'bytes' });
        next = after;
      }
      ctx.info(`Remote database imported (${statements} statements, ${formatBytes(sent)} sent)`);
    } finally {
      input.destroy();
      await this.removeBridge(b, ctx);
    }
  }

  async flushCaches(ctx: JobContext): Promise<string[]> {
    const warnings: string[] = [];
    try {
      const res = await this.withBridge(ctx, (b) =>
        b.client.json<{ flushed?: boolean; persistent?: boolean; reason?: string }>('flush', { final: true, signal: this.requestSignal(undefined) }),
      );
      if (res.reason) warnings.push(`Object cache not flushed: ${res.reason}`);
      else if (res.persistent && !res.flushed) warnings.push('Persistent object cache flush reported a failure (wp_cache_flush)');
      else ctx.info(res.persistent ? 'Persistent object cache flushed' : 'No persistent object cache to flush');
    } catch (err) {
      warnings.push(`Object cache flush through the DB bridge failed: ${errMessage(err)}`);
    }
    for (const w of warnings) ctx.warn(w);
    return warnings;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    for (const b of [...this.live.values()]) await this.removeBridge(b, undefined);
    this.closed = true;
    const s = this.session;
    this.session = undefined;
    this.password = undefined;
    await s?.end().catch(() => undefined);
  }

  /** Names of bridges this transport could not delete (should stay empty). */
  get leftoverBridges(): string[] {
    return [...this.live.keys()];
  }
}

/** Keeps the last few KB of a stream (to report the bridge's failure marker). */
class TailCapture extends Transform {
  text = '';
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.text = (this.text + chunk.toString('latin1', Math.max(0, chunk.length - 4096))).slice(-4096);
    cb(null, chunk);
  }
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 10 ? 0 : 1)} ${units[i]}`;
}
