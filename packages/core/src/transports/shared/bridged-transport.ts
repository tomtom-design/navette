/*
 * BridgedTransport: what the SFTP and FTP transports share (file access only: no shell, no WP-CLI).
 *
 * Files: manifest walk of both trees with the rsync filter rules, rsync quick-check diff (size + mtime),
 * transfers through temp names + rename (no partial file on either side after a cancel), deletes last.
 *
 * Database: a temporary PHP bridge (bridge-php.ts) uploaded into the WordPress root for ONE operation
 * (probe, table list, export, import, cache flush) and deleted over the file protocol in a `finally`,
 * cancel and errors included (plus self-deletion by the bridge: `X-Navette-Final` and on expiry). Cleanup
 * never uses the job's abort signal and reconnects when the session was lost. Bridges are recorded locally
 * (bridge-journal.ts), with the temp name they are uploaded under, before the upload starts and until their
 * deletion is verified; leftovers (a dropped upload's temp file included) are deleted on the next connection.
 *
 * The bridge is reached over the environment's public URL, or over its www alias when the remote home URL
 * is on it (setBridgeUrl, set by the sync engine from the plan): plain `http:` is refused for the URL
 * actually used except for loopback hosts, or when the host sets `allowInsecureHttp` (never for a
 * protected environment).
 *
 * Every step has its own named timeout (step-timeout.ts: connect, login, list, upload-bridge, call-bridge,
 * remove-bridge, transfer, db-export, db-import): SYNC_STEP_TIMEOUT says which one hung, and the timeout
 * closes the connection or aborts the request the step was using. The steps log to the job (a plan's too).
 * After an abort or a timeout, the bridge is removed over a fresh connection with its own budget (the
 * interrupted operation may still hold the old one); a bridge that still cannot be removed stays recorded.
 *
 * Files kept locally (bridge records, and the subclasses' pins and FTP modification times) default to
 * Navette's data dir: `dataDir`, else the default one (NAVETTE_DATA_DIR, else Application Support), the
 * same for the app and the CLI; migrated once from `~/.navette` (data-dir.ts, homeMigrationTarget).
 *
 * The bridge journal is keyed by `bridgeKey` (host + port + user + root, whatever the scheme: contract
 * ftp-real-host-followups), not by the display `label`, so a leftover recorded under one scheme (FTPS) is
 * still cleaned up on a later connection under another (plain FTP) at the same host, port, user and root.
 * Records under the old label keys are found too (`legacyKeys`, bridge-journal.ts). The in-process guard of
 * the bridges in use is keyed the same way, so another transport at the same endpoint under another label
 * never sweeps one. The sweep of those leftovers at connect is best effort: when it times out (or the
 * connection is lost), it stops at once, claims nothing about the entries it could not verify, the connection
 * is opened again and the sweep is tried at the next connection (the records are kept). The reconnects of a
 * cleanup (bridge removal, temp file removal, FTP put-back: cleanupRemote) never sweep.
 *
 * Subclasses (SftpTransport, FtpTransport) open the session (host key / TLS checks, login) and provide
 * the remote tree; error codes carry their protocol prefix (`SFTP_DISCONNECTED`, `FTP_INSECURE_HTTP`...).
 */
import { createReadStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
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
import type { Environment } from '../../types/index.js';
import { dbServerFromVersion } from '../../util/sql-collations.js';
import { createDumpSink } from '../../util/sql-dump.js';
import type {
  DbTableInfo,
  FileChange,
  FileChangeSet,
  FileTransferOptions,
  FileTransferResult,
  FileTransferSpec,
  NameCollisionGroup,
  RemoteDbExportOptions,
  RemoteSiteInfo,
  SkippedFileChange,
  Transport,
} from '../types.js';
import { assertBridgeResponse, BRIDGE_TTL_SECONDS, BridgeClient, BridgeError, generateBridge, MAX_CLOCK_SKEW_SECONDS, readBridgeJson } from './bridge.js';
import type { BridgeFile } from './bridge.js';
import { BridgeJournal, processAlive } from './bridge-journal.js';
import type { BridgeJournalEntry } from './bridge-journal.js';
import { bridgeStateFileName } from './bridge-php.js';
import { homeMigrationTarget, migrateTransportFilesFromHome, transportDataFile } from './data-dir.js';
import type { TransportDataFileName } from './data-dir.js';
import { checkBridgePublicUrl, publicUrlRelation, remoteJoin } from './remote-checks.js';
import { frameStatements, sqlChunks } from './sql-split.js';
import { reportsFileAside, STEP_SETTLE_MS, StepTimer, SYNC_STEP_TIMEOUTS_MS } from './step-timeout.js';
import type { SyncStepName } from './step-timeout.js';
import { collisionFolders, collisionsResolvable, excludedSpellings, keepNewest, localNameRules, nameCollisionError, nameCollisions, nameFold, plannedResolution } from './local-names.js';
import type { LocalNameRules } from './local-names.js';
import { applyDiff, countChanges, diffTrees, errMessage, isMissingError, leaveOut, LocalTreeFs, restrictDiff, tempNameFor, walkTree } from './tree.js';
import type { Manifest, TreeFs } from './tree.js';

/** File attributes of a remote path (lstat semantics for lstatMaybe). */
export interface RemoteStatsLike {
  mode: number;
  size: number;
  mtime: number;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

/** What the shared code needs from a protocol session (SftpSession, FtpSession). */
export interface RemoteSession {
  readonly alive: boolean;
  /** Throws an error that isMissingError() recognises when the path does not exist. */
  stat(p: string): Promise<RemoteStatsLike>;
  lstatMaybe(p: string): Promise<RemoteStatsLike | undefined>;
  readlink(p: string): Promise<string>;
  /** Delete a file; false when it did not exist. */
  unlinkMaybe(p: string): Promise<boolean>;
  /** Upload a small in-memory file atomically (temp name + rename; `opts.temp`: that temp path, next to `p`). */
  writeFileAtomic(p: string, data: Buffer, mode: number, opts?: { temp?: string }): Promise<void>;
  setstat(p: string, attrs: { mode?: number }): Promise<void>;
  end(): Promise<void>;
}

/** The remote side of the file trees, rooted at the remote root. */
export interface RemoteTree extends TreeFs {
  abs(rel: string): string;
}

/** The host fields the shared code reads. */
export interface BridgedHost {
  secretRef: string;
  publicUrl: string;
  allowInsecureHttp?: boolean | undefined;
}

export interface BridgedTransportOptions {
  /**
   * The user's home (tests): where `~/.navette` (the migration's source) is, and, without `dataDir`, the
   * default data dir `<home>/Library/Application Support/Navette` (NAVETTE_DATA_DIR is then not read).
   */
  home?: string;
  /**
   * Navette's data dir: default location of the transport files (bridge records, pins, known hosts, FTP
   * modification times). Default: the default data dir (NAVETTE_DATA_DIR, else Application Support), as
   * the app and the CLI resolve it. Explicit per-file options still win.
   */
  dataDir?: string;
  /**
   * Copy, once, the transport files of `~/.navette` that the data dir does not have (default true). Without
   * `dataDir`, only into the user's own default data dir (NAVETTE_DATA_DIR unset): homeMigrationTarget.
   */
  migrateFromHome?: boolean;
  /** Per-step timeouts in ms (default SYNC_STEP_TIMEOUTS_MS; 0: none). */
  stepTimeoutsMs?: Partial<Record<SyncStepName, number>>;
  /** Record of the bridges currently uploaded (default `<data dir>/<protocol>_bridges.json`). */
  bridgeJournalFile?: string;
  /**
   * Resolves `secretRef` (default: the process-wide resolver: 1Password / Keychain). `evict` is called
   * when the host refuses the login (the next connection resolves the reference again).
   */
  secretResolver?: { resolve(ref: string, opts: { ctx?: JobContext }): Promise<string>; evict?(ref: string): void };
  /** Files transferred in parallel (default 4 for SFTP, 1 for FTP). */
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
  /** How the local disk compares names (default: detected per volume with a probe file, see local-names.ts). */
  localNameRules?: LocalNameRules;
}

/** Protocol-specific names. */
export interface BridgedProtocol {
  /** `SFTP` / `FTP`, for messages. */
  name: string;
  /** Code when the session is lost mid-operation (`SFTP_DISCONNECTED`). */
  disconnectedCode: string;
  /** Code of the public URL rule (`SFTP_INSECURE_HTTP`). */
  insecureHttpCode: string;
  /** Default bridge record file name (`sftp_bridges.json`). */
  journalFileName: TransportDataFileName;
}

interface DeployedBridge {
  file: BridgeFile;
  remotePath: string;
  /** The bridge's request-state file next to it (docroot). */
  statePath: string;
  /** The temp name it is uploaded under, until the upload is renamed into place (a dropped upload's leftover). */
  tempPath?: string | undefined;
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
  /** mysqli `server_info` (see dbServerFromVersion). */
  mysql?: string | null;
}

const CLEANUP_TIMEOUT_MS = 60_000;
/** The bridge's own cleanup request: at most this, and half the removal budget. */
const CLEANUP_REQUEST_TIMEOUT_MS = 20_000;
const LOG_LIMIT = 200;
/** Rounding of the Date header and of the bridge's time(), plus the 2 s skew dead band. */
const CLOCK_SLACK_SECONDS = 15;
const BRIDGE_FILE_RE = /^[a-z2-7]{32}\.php$/;
const STATE_FILE_RE = /^\.nvb-[a-f0-9]{32}$/;
/** tempNameFor(<bridge file name>). */
const TEMP_FILE_RE = /^\.[a-z2-7]{32}_php\.navette-[0-9a-f]{8}\.tmp$/;

/**
 * Bridges uploaded by this process and not yet removed (`<bridgeKey>|<remote path>`: keyed like the journal,
 * so another transport at the same endpoint under another label never sweeps one in use).
 */
const liveInProcess = new Set<string>();

function stripTrailingSlash(u: string): string {
  return u.length > 1 ? u.replace(/\/+$/, '') : u;
}

/**
 * The host refused the password (FTP 530/331/332, SFTP client authentication). The DB bridge needs no
 * eviction: it authenticates with its own per-bridge key, never with the host's secret.
 */
function isLoginRefused(err: unknown): boolean {
  const code = (err as { code?: unknown } | undefined)?.code;
  return code === 'FTP_AUTH_FAILED' || code === 'SFTP_AUTH_FAILED';
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new NavetteError('CANCELLED', 'Cancelled');
}

/** The operation was cancelled or a step timed out: the session it used may be stuck. */
function interrupted(err: unknown, signal: AbortSignal | undefined): boolean {
  const code = (err as { code?: unknown } | undefined)?.code;
  return signal?.aborted === true || code === 'SYNC_STEP_TIMEOUT' || code === 'CANCELLED';
}

/**
 * T136: the error of a bridged import that stopped once its first statements were sent (a failed request,
 * BRIDGE_BODY_TOO_LARGE, the `db-import` step timeout, a lost link, a failed bridge rotation): same code and
 * message, plus "may be partially imported" and `details.importStarted` (as SshTransport's). Anything that is
 * not a NavetteError becomes DB_IMPORT_FAILED.
 */
function importInterrupted(err: unknown, label: string): NavetteError {
  const partial = `The database on ${label} may be partially imported`;
  if (err instanceof NavetteError) {
    return new NavetteError(err.code, `${err.message.replace(/\.$/, '')}. ${partial}`, { cause: err, details: { ...err.details, importStarted: true } });
  }
  return new NavetteError('DB_IMPORT_FAILED', `Remote database import failed: ${errMessage(err)}. ${partial}`, { cause: err, details: { importStarted: true } });
}

export abstract class BridgedTransport<H extends BridgedHost, S extends RemoteSession, O extends BridgedTransportOptions> implements Transport {
  abstract readonly kind: 'sftp' | 'ftp';
  readonly label: string;
  /** The bridge journal's key for this host (bridgeEndpointKey: host + port + user + root, scheme-independent). */
  private readonly bridgeKey: string;
  /** The exact pre-T108 journal keys of this host (legacyBridgeKeys), folded into `bridgeKey` when found. */
  private readonly legacyKeys: readonly string[];
  readonly host: H;
  readonly root: string;
  protected readonly opts: O;
  protected readonly protocol: BridgedProtocol;
  protected readonly protectedEnv: boolean;
  protected readonly envName: string;
  protected session: S | undefined;
  private connecting: Promise<S> | undefined;
  private password: string | undefined;
  private closed = false;
  private info: RemoteSiteInfo | undefined;
  private skew: number | undefined;
  private bridgeMode: number | undefined;
  private warnedHttp = false;
  /** The public URL's www alias the bridge is reached through instead of the public URL (setBridgeUrl). */
  private bridgeUrlOverride: string | undefined;
  private swept = false;
  private migrated = false;
  /** Bridges currently on the remote (removed in `finally`; `close()` retries any leftover). */
  private readonly live = new Map<string, DeployedBridge>();
  /** Step timers running now (activity() restarts those that count inactivity). */
  private readonly timers = new Set<StepTimer>();

  protected constructor(
    env: Environment,
    host: H,
    opts: O,
    init: { protocol: BridgedProtocol; root: string; label: string; bridgeKey: string; legacyKeys?: readonly string[] },
  ) {
    this.host = host;
    this.root = init.root;
    this.label = init.label;
    this.bridgeKey = init.bridgeKey;
    this.legacyKeys = init.legacyKeys ?? [];
    this.opts = opts;
    this.protocol = init.protocol;
    this.protectedEnv = isEnvironmentProtected(env);
    this.envName = env.name;
  }

  /**
   * Open an authenticated session (host key / certificate checks included). `onLogin` is called when the
   * login starts (the `login` step then replaces `connect`); `signal` aborts the attempt (closes it).
   */
  protected abstract openSession(password: string, ctx: JobContext | undefined, signal: AbortSignal, onLogin: () => void): Promise<S>;

  /** The remote tree over the live session (`session()` throws once the session is lost). */
  protected abstract remoteTree(session: () => S): RemoteTree;

  /** Checks and notes before each (re)connection, before the password is resolved. Throws to refuse. */
  protected beforeConnect(_ctx: JobContext | undefined): void {
    // nothing by default
  }

  /**
   * Last word on the walked manifests before they are compared (e.g. entries the protocol cannot write,
   * checks that may still abort). Runs for plans and transfers alike.
   */
  protected adjustManifests(_spec: FileTransferSpec, _src: Manifest, _dst: Manifest, _ctx: JobContext, _trees: { from: TreeFs; to: TreeFs }): void | Promise<void> {
    // nothing by default
  }

  /** Called after every transfer (success or not), e.g. to persist per-file state. Must not throw. */
  protected async afterTransfer(_ctx: JobContext): Promise<void> {
    // nothing by default
  }

  /**
   * Whether a bridge file is gone (lstat semantics). A protocol whose "missing" answer may also mean
   * "refused" overrides it to confirm (FTP: an MLST 550).
   */
  protected async bridgeGone(session: S, remotePath: string): Promise<boolean> {
    return (await session.lstatMaybe(remotePath)) === undefined;
  }

  /** Files transferred in parallel (undefined: applyDiff's default). */
  protected fileConcurrency(): number | undefined {
    return this.opts.concurrency;
  }

  /**
   * An upload error meaning nothing reached the server (FTP: no data connection, so STOR was never sent):
   * a bridge whose upload failed that way has nothing to remove.
   */
  protected uploadNeverStarted(_err: unknown): boolean {
    return false;
  }

  /** A transport file: `explicit`, else under the data dir (the default one without `dataDir`). */
  protected dataFile(explicit: string | undefined, name: TransportDataFileName): string {
    return explicit ?? transportDataFile(name, { dataDir: this.opts.dataDir, home: this.opts.home });
  }

  /** True when one of this transport's files is at its default location (no explicit path for it). */
  protected usesDefaultDataFiles(): boolean {
    return this.opts.bridgeJournalFile === undefined;
  }

  /** The timeout of a step, in ms (0: none). */
  protected stepMs(step: SyncStepName): number {
    return this.opts.stepTimeoutsMs?.[step] ?? SYNC_STEP_TIMEOUTS_MS[step];
  }

  /**
   * Run `fn` with a step timer (step-timeout.ts) under `parent`; `onTimeout` closes what the step was using
   * (its session), so that a command stuck on it fails too.
   */
  protected async stepped<T>(parent: AbortSignal | undefined, fn: (timer: StepTimer) => Promise<T>, onTimeout?: () => void): Promise<T> {
    const timer = new StepTimer(this.label, parent, onTimeout);
    this.timers.add(timer);
    try {
      return await fn(timer);
    } finally {
      timer.dispose();
      this.timers.delete(timer);
    }
  }

  /** The connection made progress (a command answered): restarts the steps that count inactivity. */
  protected activity(): void {
    for (const t of this.timers) t.touch();
  }

  /** Close a session a step timed out on: its stuck command fails, and the next use reconnects. */
  private kill(session: S | undefined): void {
    session?.end().catch(() => undefined);
  }

  private journal(): BridgeJournal {
    return new BridgeJournal(this.dataFile(this.opts.bridgeJournalFile, this.protocol.journalFileName));
  }

  /** Once per transport: the migration of the transport files from `~/.navette` to the data dir. Never throws. */
  private async prepareDataDir(ctx: JobContext | undefined): Promise<void> {
    if (this.migrated) return;
    this.migrated = true;
    const dataDir = homeMigrationTarget({
      dataDir: this.opts.dataDir,
      home: this.opts.home,
      migrateFromHome: this.opts.migrateFromHome,
      usesDefaultFiles: this.usesDefaultDataFiles(),
    });
    if (!dataDir) return;
    const res = await migrateTransportFilesFromHome(dataDir, { home: this.opts.home });
    for (const name of res.copied) ctx?.info(`Copied ~/.navette/${name} to ${dataDir}`);
    for (const name of res.merged) ctx?.info(`Merged ~/.navette/${name} into ${dataDir}`);
    for (const e of res.errors) ctx?.warn(`Could not move Navette's transport files from ~/.navette to ${dataDir} (${e}): tried again next time`);
  }

  // -------------------------------------------------------------------------
  // Connection
  // -------------------------------------------------------------------------

  async connect(ctx: JobContext): Promise<void> {
    await this.remote(ctx, ctx.signal);
  }

  /**
   * The live session, (re)connecting when needed. `signal` may differ from ctx.signal (cleanup).
   * `opts.sweep: false`: a new connection skips the leftover sweep (cleanupRemote).
   */
  protected async remote(ctx: JobContext | undefined, signal: AbortSignal, opts: { sweep?: boolean } = {}): Promise<S> {
    if (this.closed) throw new NavetteError('TRANSPORT_CLOSED', `${this.protocol.name} transport already closed`);
    if (this.session?.alive) return this.session;
    const sweep = opts.sweep !== false;
    this.connecting ??= (async () => {
      this.beforeConnect(ctx);
      await this.prepareDataDir(ctx);
      const resolver = this.opts.secretResolver ?? defaultSecretResolver;
      this.password ??= await resolver.resolve(this.host.secretRef, ctx ? { ctx } : {});
      const password = this.password;
      ctx?.addSecret(password);
      const first = this.session === undefined;
      ctx?.info(`${first ? 'Connecting to' : 'Reconnecting to'} ${this.label}`);
      let session = await this.openChecked(password, ctx, signal);
      this.session = session;
      if (!this.swept && sweep) {
        this.swept = true;
        let outcome: string | undefined;
        try {
          outcome = await this.sweepWithinBudget(session, ctx, signal);
        } catch (err) {
          this.swept = false; // cancelled: tried again at the next connection
          throw err;
        }
        if (outcome !== undefined) {
          // Best effort, never fatal: the records are kept, and the next connection tries again.
          this.swept = false;
          ctx?.warn(`Removing the DB bridges left behind by an earlier run on ${this.label} ${outcome}: they stay recorded and are removed at the next connection`);
          if (!session.alive) {
            ctx?.info(`Reconnecting to ${this.label}`);
            session = await this.openChecked(password, ctx, signal);
            this.session = session;
          }
        }
      }
      return session;
    })();
    try {
      return await this.connecting;
    } finally {
      this.connecting = undefined;
    }
  }

  /**
   * The live session for a cleanup (bridge removal, temp file removal, FTP put-back), within `signal`: a new
   * connection skips the leftover sweep, which would spend the cleanup's budget on another job's records.
   */
  protected cleanupRemote(signal: AbortSignal): Promise<S> {
    return this.remote(undefined, signal, { sweep: false });
  }

  /** Close a session (a cleanup that ran out of budget or was cancelled): its stuck command fails. */
  protected endSession(session: S | undefined): void {
    this.kill(session);
  }

  /** Open a session (connect and login steps) and check the remote root (list step); closed on failure. */
  private async openChecked(password: string, ctx: JobContext | undefined, signal: AbortSignal): Promise<S> {
    const session = await this.stepped(signal, async (timer) => {
      timer.enter('connect', this.stepMs('connect'));
      try {
        const login = (): void => timer.enter('login', this.stepMs('login'));
        return await timer.race(this.openSession(password, ctx, timer.signal, login), (late) => this.kill(late));
      } catch (err) {
        if (isLoginRefused(err)) {
          // The value may be stale (or from the wrong 1Password account): resolve it again next time.
          this.password = undefined;
          (this.opts.secretResolver ?? defaultSecretResolver).evict?.(this.host.secretRef);
        }
        throw err;
      }
    });
    try {
      await this.stepped(
        signal,
        async (timer) => {
          timer.enter('list', this.stepMs('list'));
          const st = await timer.race(
            session.stat(this.root).catch((err: unknown) => {
              if (isMissingError(err)) return undefined;
              throw err;
            }),
          );
          if (!st?.isDirectory()) throw new NavetteError('REMOTE_ROOT_MISSING', `Remote root ${this.root} does not exist on ${this.label}`);
        },
        () => this.kill(session),
      );
    } catch (err) {
      await session.end().catch(() => undefined);
      throw err;
    }
    return session;
  }

  /**
   * The leftover sweep at connect, within the `remove-bridge` budget (a timeout closes `session` and stops
   * the sweep): undefined when done, else what stopped it ('timed out', or the connection lost). A cancel is
   * rethrown.
   */
  private async sweepWithinBudget(session: S, ctx: JobContext | undefined, signal: AbortSignal): Promise<string | undefined> {
    let expired = false;
    try {
      await this.stepped(
        signal,
        async (timer) => {
          timer.enter('remove-bridge', this.stepMs('remove-bridge'));
          await timer.race(this.sweepLeftoverBridges(session, ctx, timer.signal));
          expired = timer.signal.aborted;
        },
        () => this.kill(session),
      );
    } catch (err) {
      if (signal.aborted) throw err;
      return (err as { code?: unknown }).code === 'SYNC_STEP_TIMEOUT' ? 'timed out' : `failed (${errMessage(err)})`;
    }
    if (signal.aborted) throw abortError(signal);
    if (expired) return 'timed out';
    return session.alive ? undefined : 'stopped: the connection was lost';
  }

  private tree(): RemoteTree {
    return this.remoteTree(() => {
      if (!this.session?.alive) throw new NavetteError(this.protocol.disconnectedCode, `${this.protocol.name} connection to ${this.label} lost`);
      return this.session;
    });
  }

  // -------------------------------------------------------------------------
  // Files
  // -------------------------------------------------------------------------

  private sides(spec: FileTransferSpec): { from: TreeFs; to: TreeFs } {
    const local = new LocalTreeFs(spec.localRoot);
    const remote = this.tree();
    return spec.direction === 'pull' ? { from: remote, to: local } : { from: local, to: remote };
  }

  /**
   * Both manifests, ready to compare: walked with the filter rules, adjusted by the protocol, and checked
   * against the local disk's name rules (case/normalization, detected per volume without writing in the
   * docroot). Names the local disk would merge refuse here (SYNC_NAME_COLLISION), before any write, for
   * plans and transfers alike; `resolvable` when it is a pull whose groups are all remote files.
   *
   * A pull onto a name-insensitive disk first leaves out, on both sides, every other spelling of a path the
   * rules excluded and everything below it (excludedSpellings, T126; one WARN each): never added, updated
   * or deleted, so remote `docs/a` next to an excluded `Docs/` never lands in the local `Docs/a`.
   *
   * A `keep-newest` pull (spec.collisions, T122) resolves such groups instead: each keeps its newest remote
   * file (the listing's times), or with `planned` (a planned apply: the plan's groups) the plan's `kept`,
   * and the other members are removed from the source manifest: never compared, transferred or counted, and
   * the local file of a group is never deleted (its kept member folds to it). A planned apply whose listing
   * has other groups than `planned` refuses with SYNC_PLAN_STALE before any write.
   */
  private async manifests(
    spec: FileTransferSpec,
    ctx: JobContext,
    planned?: readonly NameCollisionGroup[],
  ): Promise<{
    src: Manifest;
    dst: Manifest;
    from: TreeFs;
    to: TreeFs;
    fold: ((p: string) => string) | undefined;
    collisions?: { nameCollisions: NonNullable<FileChangeSet['nameCollisions']>; skipped: SkippedFileChange[] };
  }> {
    await this.connect(ctx);
    const st = await stat(spec.localRoot).catch(() => undefined);
    if (!st?.isDirectory()) throw new NavetteError('SYNC_LOCAL_MISSING', `Local docroot ${spec.localRoot} does not exist`);
    const fold = nameFold(this.opts.localNameRules ?? (await localNameRules(spec.localRoot)));
    const { from, to } = this.sides(spec);
    ctx.info(`Listing files on ${this.label}`);
    const [a, b] = await this.stepped(
      ctx.signal,
      (timer) => {
        // Counts inactivity: every directory listed (or command answered) restarts it.
        timer.enter('list', this.stepMs('list'));
        const walk = { signal: timer.signal, onDir: () => timer.touch() };
        return timer.race(
          (async () => {
            const both = await Promise.all([walkTree(from, spec.filters, walk), walkTree(to, spec.filters, walk)]);
            for (const w of [...both[0].warnings, ...both[1].warnings]) ctx.warn(w);
            await this.adjustManifests(spec, both[0].manifest, both[1].manifest, ctx, { from, to });
            return both;
          })(),
        );
      },
      () => this.kill(this.session),
    );
    ctx.info(`Listed ${(spec.direction === 'pull' ? a : b).manifest.size} entries on ${this.label}`);
    if (fold && spec.direction === 'pull') {
      const others = excludedSpellings([...a.excluded, ...b.excluded], [a.manifest, b.manifest], fold);
      leaveOut(others.map((o) => o.path), a.manifest, b.manifest);
      for (const o of others) ctx.warn(`${o.shown} is the same name on this Mac as the excluded ${o.excluded}: left out`);
    }
    const out = { src: a.manifest, dst: b.manifest, from, to, fold };
    const stale = (): NavetteError =>
      new NavetteError('SYNC_PLAN_STALE', `The names that are one file on this Mac changed on ${this.label} since the preview: nothing was changed, preview again`);
    if (!fold) {
      if (planned && planned.length > 0) throw stale();
      return out;
    }
    const pull = spec.direction === 'pull';
    const [remoteSide, localSide] = pull ? [a.manifest, b.manifest] : [b.manifest, a.manifest];
    const remoteGroups = nameCollisions(remoteSide, fold);
    const localGroups = nameCollisions(localSide, fold);
    if (remoteGroups.length + localGroups.length === 0) {
      if (planned && planned.length > 0) throw stale();
      return out;
    }
    const resolvable = pull && localGroups.length === 0 && collisionsResolvable(remoteGroups, remoteSide);
    if (!resolvable || spec.collisions !== 'keep-newest') {
      throw nameCollisionError(
        [
          { label: this.label, groups: remoteGroups, manifest: remoteSide },
          { label: 'The local site', groups: localGroups, manifest: localSide },
        ],
        resolvable,
      );
    }
    const resolution = planned ? plannedResolution(remoteGroups, planned) : keepNewest(remoteGroups, (p) => remoteSide.get(p)!.mtime);
    if (!resolution) throw stale();
    const localKeys = new Set([...localSide.keys()].map(fold));
    const skipped: SkippedFileChange[] = [];
    for (const [p, { kept }] of resolution.leftOut) {
      skipped.push({ path: p, action: localKeys.has(fold(p)) ? 'update' : 'add', kind: 'file', reason: 'name-collision', kept });
      remoteSide.delete(p);
    }
    const sameTime = [...resolution.leftOut].filter(([, l]) => l.sameTime).map(([p]) => p);
    return { ...out, collisions: { nameCollisions: { groups: resolution.groups, folders: collisionFolders(resolution.groups), sameTime }, skipped } };
  }

  async planFiles(spec: FileTransferSpec, ctx: JobContext): Promise<FileChangeSet> {
    const { src, dst, fold, collisions } = await this.manifests(spec, ctx);
    const diff = diffTrees(src, dst, { delete: spec.delete, fold });
    for (const w of diff.warnings) ctx.warn(w);
    const { counts, bytes } = countChanges(diff.changes);
    const set: FileChangeSet = { changes: diff.changes, counts, bytes };
    // A pull deleting the local files of a folder the server listed empty: shown in the preview.
    if (spec.direction === 'pull' && diff.emptySourceDirs.length > 0) set.emptySourceDirs = diff.emptySourceDirs;
    if (collisions) {
      set.nameCollisions = collisions.nameCollisions;
      set.skipped = collisions.skipped;
    }
    return set;
  }

  /**
   * Walk, compare and apply. With `opts.allowed` (the previewed plan), only those changes are made: the
   * rest is skipped and returned in `skipped` (this fresh listing may differ from the one that was
   * previewed and backed up). A `keep-newest` pull's planned apply keeps the plan's files
   * (`opts.nameCollisions`, see manifests).
   */
  async transferFiles(spec: FileTransferSpec, ctx: JobContext, opts: FileTransferOptions = {}): Promise<FileTransferResult> {
    const planned = opts.allowed && spec.direction === 'pull' ? (opts.nameCollisions ?? []) : undefined;
    const { src, dst, from, to, fold } = await this.manifests(spec, ctx, planned);
    let diff = diffTrees(src, dst, { delete: spec.delete, fold });
    let skipped: SkippedFileChange[] | undefined;
    if (opts.allowed) ({ diff, skipped } = restrictDiff(diff, opts.allowed));
    let logged = 0;
    let total = 0;
    let lastEmit = 0;
    ctx.progress(0, opts.totalBytes, { unit: 'bytes' });
    const concurrency = this.fileConcurrency();
    let res: FileTransferResult;
    try {
      // Counts inactivity: every byte or change restarts it, so a transfer that keeps moving is never cut.
      // After a timeout, the recovery over a fresh connection (a file put back, temp files removed) gets its
      // own budget before the step gives up on it, and its report is never dropped (StepTimer.race).
      res = await this.stepped(
        ctx.signal,
        (timer) => {
          timer.enter('transfer', this.stepMs('transfer'));
          return timer.race(
            applyDiff(diff, src, from, to, {
              signal: timer.signal,
              ...(concurrency !== undefined ? { concurrency } : {}),
              onProgress: (bytes) => {
                timer.touch();
                const t = Date.now();
                if (t - lastEmit > 250) {
                  lastEmit = t;
                  ctx.progress(bytes, opts.totalBytes, { unit: 'bytes' });
                }
              },
              onChange: (c: FileChange) => {
                timer.touch();
                if (c.kind === 'dir') return;
                total++;
                if (logged < LOG_LIMIT) {
                  logged++;
                  ctx.info(`${c.action === 'delete' ? 'deleted' : c.action === 'add' ? 'added' : 'updated'} ${c.path}`);
                }
              },
            }),
            undefined,
            {
              settleMs: CLEANUP_TIMEOUT_MS + STEP_SETTLE_MS,
              onLateError: (err) => {
                if (reportsFileAside(err)) ctx.warn(`After the transfer timed out: ${errMessage(err)}`);
              },
            },
          );
        },
        () => this.kill(this.session),
      );
    } finally {
      await this.afterTransfer(ctx);
    }
    if (logged < total) ctx.info(`... and ${total - logged} more file change(s)`);
    ctx.progress(opts.totalBytes ?? res.bytes, opts.totalBytes, { unit: 'bytes' });
    for (const w of res.warnings) ctx.warn(w);
    return skipped ? { ...res, skipped } : res;
  }

  /**
   * The destination backup of a push: every file must be copied, or the push stops before any write
   * (SYNC_BACKUP_FAILED, `details.path`). Files that no longer exist are listed in `missing`.
   */
  async downloadFiles(paths: string[], destDir: string, ctx: JobContext): Promise<{ warnings: string[]; missing: string[] }> {
    const files = paths.filter((p) => p && !p.endsWith('/'));
    const missing: string[] = [];
    if (files.length === 0) return { warnings: [], missing };
    const session = await this.remote(ctx, ctx.signal);
    await mkdir(destDir, { recursive: true, mode: 0o700 });
    const remote = this.tree();
    const local = new LocalTreeFs(destDir);
    // A `transfer` step: counts inactivity (each byte and each file restarts it).
    await this.stepped(
      ctx.signal,
      (timer) => {
        timer.enter('transfer', this.stepMs('transfer'));
        const signal = timer.signal;
        return timer.race(
          (async () => {
            for (const rel of files) {
              // The step's signal too (a timeout, not only a cancel): a loop the step gave up on goes no
              // further, and an answer that comes late never creates anything under destDir (which the
              // engine removes once the step failed) (T170).
              ctx.throwIfCancelled();
              signal.throwIfAborted();
              timer.touch();
              const st = await session.lstatMaybe(remote.abs(rel));
              signal.throwIfAborted();
              if (!st) {
                missing.push(rel);
                continue;
              }
              const parts = rel.split('/');
              if (parts.length > 1) await mkdir(path.join(destDir, ...parts.slice(0, -1)), { recursive: true, mode: 0o700 });
              try {
                if (st.isSymbolicLink()) await local.symlink(rel, await session.readlink(remote.abs(rel)));
                else if (st.isFile()) await local.writeAtomic(rel, remote.read(rel, signal), { mode: st.mode & 0o7777, mtime: st.mtime }, signal, () => timer.touch());
              } catch (err) {
                if (signal.aborted) throw err;
                // Gone between the check and the copy: nothing to back up (and nothing the push may overwrite).
                if (isMissingError(err) && (err as { side?: string }).side !== 'dest') {
                  missing.push(rel);
                  continue;
                }
                throw new NavetteError('SYNC_BACKUP_FAILED', `Could not back up ${rel} from ${this.label} (${errMessage(err)}): stopped before changing anything`, {
                  cause: err,
                  details: { path: rel },
                });
              }
            }
          })(),
        );
      },
      () => this.kill(session),
    );
    if (missing.length > 0) ctx.info(`${missing.length} file(s) to back up no longer exist on ${this.label}`);
    return { warnings: [], missing };
  }

  // -------------------------------------------------------------------------
  // DB bridge lifecycle
  // -------------------------------------------------------------------------

  /** Base URL of the bridge requests: the public URL, or its www alias (setBridgeUrl). */
  private publicUrl(): string {
    return this.bridgeUrlOverride ?? stripTrailingSlash(this.host.publicUrl);
  }

  setBridgeUrl(url: string | undefined): void {
    if (url !== undefined && publicUrlRelation(this.host.publicUrl, url) === 'mismatch') {
      throw new NavetteError(
        'SYNC_BAD_REQUEST',
        `The DB bridge is only reached through the public URL ${this.host.publicUrl} or its www alias, not ${url}`,
      );
    }
    const next = url === undefined ? undefined : stripTrailingSlash(url);
    if (next !== this.bridgeUrlOverride) this.warnedHttp = false; // the plain-HTTP warning names the URL used
    this.bridgeUrlOverride = next;
  }

  /** The in-process guard's key of a bridge (liveInProcess): the journal's key, not the display label. */
  private liveKey(remotePath: string): string {
    return `${this.bridgeKey}|${remotePath}`;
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

  /**
   * The URL actually used (public URL or its www alias): plain HTTP only for loopback hosts, or when the host
   * allows it explicitly (never for a protected environment).
   */
  private checkPublicUrl(ctx: JobContext): void {
    const url = this.bridgeUrlOverride ?? this.host.publicUrl;
    const target = { publicUrl: url, allowInsecureHttp: this.host.allowInsecureHttp };
    if (!checkBridgePublicUrl(target, { protected: this.protectedEnv, envName: this.envName }, this.protocol.insecureHttpCode)) return;
    if (!this.warnedHttp) {
      this.warnedHttp = true;
      ctx.warn(`${url} is plain HTTP (allowed for this host): the database travels unencrypted`);
    }
  }

  /**
   * Delete the bridges an earlier run recorded for this environment but could not verify as deleted. Never
   * throws. Stops as soon as `signal` aborts (its step timed out or the job was cancelled) or the session is
   * lost: the entries it could not verify stay recorded, and nothing is said about them here.
   */
  private async sweepLeftoverBridges(session: S, ctx: JobContext | undefined, signal: AbortSignal): Promise<void> {
    const journal = this.journal();
    let entries: BridgeJournalEntry[];
    try {
      entries = await journal.list(this.bridgeKey, this.legacyKeys);
    } catch (err) {
      ctx?.debug(`Could not read the DB bridge record ${journal.file}: ${errMessage(err)}`);
      return;
    }
    const now = Math.floor(Date.now() / 1000);
    const stopped = (): boolean => signal.aborted || !session.alive;
    for (const e of entries) {
      if (stopped()) return;
      const name = path.posix.basename(e.path);
      // Only ever delete what a bridge record can name: <root>/<32 chars>.php, its .nvb- state file and the
      // temp name it was uploaded under.
      const tempOk = e.tempFile === undefined || (TEMP_FILE_RE.test(e.tempFile) && e.tempFile.startsWith(`.${name.replace('.php', '_php')}.`));
      if (e.path !== remoteJoin(this.root, name) || !BRIDGE_FILE_RE.test(name) || !STATE_FILE_RE.test(e.stateFile) || !tempOk) {
        await journal.remove(this.bridgeKey, e.path).catch(() => undefined);
        continue;
      }
      if (liveInProcess.has(this.liveKey(e.path))) continue;
      // Possibly in use by another Navette process (CLI and app at the same time) until it expires.
      if (e.pid !== process.pid && processAlive(e.pid) && e.expires + MAX_CLOCK_SKEW_SECONDS > now) continue;
      try {
        await session.unlinkMaybe(e.path).catch(() => undefined);
        await session.unlinkMaybe(remoteJoin(this.root, e.stateFile)).catch(() => undefined);
        // A refused delete of the temp leftover keeps the record (tried again at the next connection).
        const tempGone = e.tempFile === undefined || (await session.unlinkMaybe(remoteJoin(this.root, e.tempFile)).then(() => true, () => false));
        if (stopped()) return; // unverified: kept as it is
        const gone = await this.bridgeGone(session, e.path);
        if (stopped()) return;
        if (tempGone && gone) {
          await journal.remove(this.bridgeKey, e.path);
          ctx?.warn(`Deleted a DB bridge left behind by an earlier run on ${this.label} (${this.redactedPath(e)})`);
        } else {
          ctx?.error(`A DB bridge left behind by an earlier run is still on ${this.label} (${this.redactedPath(e)}): delete it manually`);
        }
      } catch (err) {
        if (stopped()) return;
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
    const session = await this.remote(ctx, signal);
    const skew = await this.serverSkew(ctx);
    const file = generateBridge({
      serverNow: Math.floor(Date.now() / 1000) + skew,
      ...(this.opts.bridgeTtlSeconds !== undefined ? { ttlSeconds: this.opts.bridgeTtlSeconds } : {}),
    });
    ctx.addSecret(file.secret);
    const remotePath = remoteJoin(this.root, file.fileName);
    const stateFile = bridgeStateFileName(file.secret);
    const tempFile = tempNameFor(file.fileName);
    const tempPath = remoteJoin(this.root, tempFile);
    const client = new BridgeClient(this.publicUrl(), file, { skewSeconds: skew, ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}) });
    const deployed: DeployedBridge = { file, remotePath, statePath: remoteJoin(this.root, stateFile), tempPath, client, deployedAt: Date.now() };
    this.live.set(remotePath, deployed);
    liveInProcess.add(this.liveKey(remotePath));
    try {
      // Recorded before the upload, temp name included: a crash or a dropped connection at any point leaves
      // a record of everything to delete at the next connection.
      const journal = this.journal();
      await journal
        .add(this.bridgeKey, { path: remotePath, stateFile, tempFile, expires: file.expires, pid: process.pid, recordedAt: new Date().toISOString() })
        .catch((err: unknown) => ctx.warn(`Could not record the DB bridge in ${journal.file} (${errMessage(err)}): a leftover would not be cleaned up automatically`));
      // 0600 first (PHP running as the login user, as on most shared hosts); 0644 when PHP runs as another
      // user and cannot read it. Decided once per transport with the first ping.
      ctx.info(`Uploading the DB bridge to ${this.label}`);
      await this.stepped(
        signal,
        (timer) => {
          timer.enter('upload-bridge', this.stepMs('upload-bridge'));
          return timer.race(session.writeFileAtomic(remotePath, Buffer.from(file.source), this.bridgeMode ?? 0o600, { temp: tempPath }));
        },
        () => this.kill(session),
      );
      deployed.tempPath = undefined; // renamed into place
      ctx.info(`DB bridge uploaded (${file.fileName.slice(0, 4)}…, expires ${new Date(file.expires * 1000).toISOString()})`);
      await this.bridgeCall(signal, ctx, 'ping', async (s) => {
        let res = await client.request('ping', { signal: s });
        let mode = this.bridgeMode ?? 0o600;
        if (this.bridgeMode === undefined && !res.headers.get('x-navette-bridge') && (res.status === 403 || res.status === 500)) {
          await res.body?.cancel().catch(() => undefined);
          await session.setstat(remotePath, { mode: 0o644 });
          res = await client.request('ping', { signal: s });
          mode = 0o644;
        }
        await readBridgeJson(res, client.redactedUrl());
        this.checkBridgeClock(res, file);
        this.bridgeMode = mode;
      });
      await this.opts.onBridgeDeployed?.(remotePath);
      return deployed;
    } catch (err) {
      if (deployed.tempPath !== undefined && this.uploadNeverStarted(err)) {
        // Nothing reached the server (FTP: no data connection, STOR never sent): nothing to remove or record.
        this.live.delete(remotePath);
        liveInProcess.delete(this.liveKey(remotePath));
        await this.journal()
          .remove(this.bridgeKey, remotePath)
          .catch(() => undefined);
      } else {
        await this.removeBridge(deployed, ctx, { fresh: interrupted(err, signal) });
      }
      throw err;
    }
  }

  /**
   * One exchange with the DB bridge, as a `call-bridge` step: `fn` gets the request signal (`parent`, the
   * step's timeout and the overall request limit), which aborts the fetch on timeout.
   */
  private bridgeCall<T>(parent: AbortSignal | undefined, ctx: JobContext | undefined, action: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    ctx?.info(`Calling the DB bridge: ${action}`);
    return this.stepped(parent, (timer) => {
      timer.enter('call-bridge', this.stepMs('call-bridge'));
      return timer.race(fn(this.requestSignal(timer.signal)));
    });
  }

  /**
   * Delete a bridge. Never throws. A bridge still in place is first asked (signed `cleanup`) to delete
   * itself, which also removes its state from the server's temp dir (out of reach of a chrooted login);
   * its answer counts only when it reports `deleted: true`. The file protocol then verifies and unlinks
   * whatever is left (reconnecting if needed).
   */
  private async removeBridge(b: DeployedBridge, ctx: JobContext | undefined, opts: { fresh?: boolean } = {}): Promise<void> {
    const budgetMs = this.stepMs('remove-bridge');
    if (opts.fresh) ctx?.info('Removing the DB bridge over a new connection');
    let outcome: { removed: boolean; lastErr: unknown };
    try {
      // Its own budget (never the interrupted operation's), the whole removal included.
      outcome = await this.stepped(
        undefined,
        async (timer) => {
          timer.enter('remove-bridge', budgetMs);
          const o = await timer.race(this.deleteBridge(b, ctx, timer.signal, budgetMs, opts.fresh === true));
          // Out of budget: say so rather than how the cut-short attempt ended.
          return !o.removed && timer.signal.aborted ? { removed: false, lastErr: timer.signal.reason as unknown } : o;
        },
        () => this.kill(this.session),
      );
    } catch (err) {
      outcome = { removed: false, lastErr: err };
    }
    liveInProcess.delete(this.liveKey(b.remotePath));
    if (outcome.removed) {
      this.live.delete(b.remotePath);
      await this.journal()
        .remove(this.bridgeKey, b.remotePath)
        .catch(() => undefined);
      ctx?.info('DB bridge removed');
    } else {
      ctx?.error(
        `Could not delete the DB bridge ${this.redactedPath(b)} on ${this.label} (${errMessage(outcome.lastErr)}): Navette deletes it at the next connection to this environment; it refuses all requests after ${new Date(b.file.expires * 1000).toISOString()}.`,
      );
    }
  }

  /**
   * removeBridge's work, within its budget (`signal`). `fresh`: the current session is closed first, so the
   * removal never waits behind a command of the interrupted operation. Never throws.
   */
  private async deleteBridge(b: DeployedBridge, ctx: JobContext | undefined, signal: AbortSignal, budgetMs: number, fresh: boolean): Promise<{ removed: boolean; lastErr: unknown }> {
    let removed = false;
    let cleanedByRequest = false;
    let seenPresent = false;
    let lastErr: unknown;
    if (fresh) await this.session?.end().catch(() => undefined);
    // In the common case a final request already made the bridge delete itself (state included).
    const present = await this.cleanupRemote(signal)
      .then(async (s) => !(await this.bridgeGone(s, b.remotePath)))
      .catch(() => true);
    if (present) {
      const requestMs = budgetMs > 0 ? Math.min(CLEANUP_REQUEST_TIMEOUT_MS, Math.floor(budgetMs / 2)) : CLEANUP_REQUEST_TIMEOUT_MS;
      try {
        const res = await b.client.request('cleanup', { final: true, signal: AbortSignal.any([signal, AbortSignal.timeout(requestMs)]) });
        const answer = await readBridgeJson<{ deleted?: unknown }>(res, b.client.redactedUrl());
        if (answer.deleted === true) cleanedByRequest = true;
        else {
          lastErr = new NavetteError('BRIDGE_NOT_DELETED', 'the DB bridge could not delete itself (it now refuses all requests)');
          ctx?.debug(`The DB bridge could not delete itself; deleting it over ${this.protocol.name}`);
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
        const s = await this.cleanupRemote(signal);
        let unlinkErr: unknown;
        await s.unlinkMaybe(b.remotePath).catch((err: unknown) => {
          unlinkErr = err;
        });
        await s.unlinkMaybe(b.statePath).catch(() => undefined);
        // An upload that never completed (lost connection) may have left its temp file.
        if (b.tempPath !== undefined) {
          await s.unlinkMaybe(b.tempPath);
          b.tempPath = undefined;
        }
        // Absent counts as removed even if unlink failed (the bridge deleted itself).
        removed = await this.bridgeGone(s, b.remotePath);
        if (!removed) {
          seenPresent = true;
          throw unlinkErr instanceof Error ? unlinkErr : new Error('still present after delete');
        }
      } catch (err) {
        lastErr = err;
      }
    }
    // File protocol unusable, but the bridge confirmed (deleted: true) that its file is gone (and no temp
    // upload of it may be left).
    if (!removed && cleanedByRequest && !seenPresent && b.tempPath === undefined) removed = true;
    return { removed, lastErr };
  }

  /**
   * Run `fn` with a freshly deployed bridge, removed afterwards whatever happens (over a fresh connection
   * after a cancel or a timeout).
   */
  private async withBridge<T>(ctx: JobContext, fn: (b: DeployedBridge) => Promise<T>): Promise<T> {
    const b = await this.deployBridge(ctx, ctx.signal);
    let fresh = false;
    try {
      return await fn(b);
    } catch (err) {
      fresh = interrupted(err, ctx.signal);
      throw err;
    } finally {
      await this.removeBridge(b, ctx, { fresh });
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
        return await this.bridgeCall(ctx.signal, ctx, 'probe', (signal) => b.client.json<ProbeAnswer & { ok: true }>('probe', { final: true, signal }));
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
    const db = dbServerFromVersion(p.mysql);
    if (db) this.info.db = db;
    return this.info;
  }

  async dbTables(ctx: JobContext): Promise<DbTableInfo[]> {
    const res = await this.withBridge(ctx, (b) =>
      this.bridgeCall(ctx.signal, ctx, 'tables', (signal) => b.client.json<{ tables: Array<{ name: string; bytes: number }> }>('tables', { final: true, signal })),
    );
    return res.tables.filter((t) => typeof t.name === 'string').map((t) => ({ name: t.name, bytes: Number(t.bytes) || 0 }));
  }

  async dbExport(destFile: string, ctx: JobContext, opts: RemoteDbExportOptions = {}): Promise<void> {
    await mkdir(path.dirname(destFile), { recursive: true, mode: 0o700 });
    const params: { tables?: string[]; exclude?: string[] } = {};
    if (opts.tables?.length) params.tables = opts.tables;
    if (opts.excludeTables?.length) params.exclude = opts.excludeTables;
    ctx.info('Streaming remote database export through the DB bridge');
    // A `db-export` step: counts inactivity (every byte of the dump restarts it).
    await this.withBridge(ctx, (b) =>
      this.stepped(ctx.signal, (timer) => {
        timer.enter('db-export', this.stepMs('db-export'));
        return timer.race(this.streamExport(b, destFile, params, ctx, timer));
      }),
    );
  }

  private async streamExport(b: DeployedBridge, destFile: string, params: { tables?: string[]; exclude?: string[] }, ctx: JobContext, timer: StepTimer): Promise<void> {
    const res = await b.client.request('export', {
      body: Buffer.from(JSON.stringify(params)),
      final: true,
      signal: this.requestSignal(timer.signal),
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
    // A timed-out (or cancelled) export stops reading at once, whatever the response stream does.
    const stop = (): void => void body.destroy(abortError(timer.signal));
    if (timer.signal.aborted) stop();
    else timer.signal.addEventListener('abort', stop, { once: true });
    body.once('close', () => timer.signal.removeEventListener('abort', stop));
    body.on('data', (c: Buffer) => {
      timer.touch();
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
      if (timer.signal.aborted) throw abortError(timer.signal);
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
    let fresh = false;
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
        const bridge = b;
        // One `db-import` step per request: it shows no progress while the server runs it.
        await this.stepped(undefined, (timer) => {
          timer.enter('db-import', this.stepMs('db-import'));
          return timer.race(
            (async () => {
              const res = await bridge.client.request('import', {
                body: chunk.body,
                encoding: 'gzip',
                final: after.done === true,
                signal: this.requestSignal(timer.signal),
              });
              try {
                await readBridgeJson(res, bridge.client.redactedUrl());
              } catch (err) {
                if (res.status === 413) {
                  throw new NavetteError('BRIDGE_BODY_TOO_LARGE', 'The web server refused an import request as too large: lower the import chunk size', { cause: err });
                }
                throw new NavetteError('DB_IMPORT_FAILED', `Remote database import failed after ${statements} statement(s): ${errMessage(err)}`, { cause: err });
              }
            })(),
          );
        });
        statements += chunk.statements;
        sent += chunk.body.length;
        ctx.progress(Math.min(input.bytesRead, total), total, { unit: 'bytes' });
        next = after;
      }
      ctx.info(`Remote database imported (${statements} statements, ${formatBytes(sent)} sent)`);
    } catch (err) {
      fresh = interrupted(err, ctx.signal);
      // T136: past the point of no return (statements were sent), whatever stopped it may have left the
      // database half imported: said as over SSH (`details.importStarted`; the sync engine then names the
      // database backup taken before the push and the command that puts it back).
      throw started ? importInterrupted(err, this.label) : err;
    } finally {
      input.destroy();
      await this.removeBridge(b, ctx, { fresh });
    }
  }

  async flushCaches(ctx: JobContext): Promise<string[]> {
    const warnings: string[] = [];
    try {
      const res = await this.withBridge(ctx, (b) =>
        this.bridgeCall(undefined, ctx, 'flush', (signal) => b.client.json<{ flushed?: boolean; persistent?: boolean; reason?: string }>('flush', { final: true, signal })),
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

function formatBytes(n: number): string {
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
