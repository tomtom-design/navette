/*
 * SshTransport: WP Engine (SSH Gateway) and generic SSH hosts with WP-CLI.
 *
 * One multiplexed ssh master per transport instance (unique ControlPath under ~/.navette/cm), so a whole
 * plan + execute session costs one authentication (one 1Password approval). Every rsync/ssh child runs
 * in its own process group and is killed as a group on cancel. Cleanup commands (remote temp files,
 * master shutdown) run without the job's abort signal so they still happen after a cancel.
 * In `navette` identity mode (WP Engine by default) every ssh/rsync runs with `-F ~/.navette/ssh/config`,
 * checked (preflight) and written before the first command (see identity.ts).
 * Remote command lines are plain words only (WP Engine's gateway parses them once more than sshd, see
 * remoteCommand in connection.ts); PHP payloads go on stdin (`wp eval-file -`).
 * An apply of a previewed plan (`transferFiles` with `allowed`) makes exactly the planned changes: each
 * path re-checked on both sides first, writes through `rsync --files-from`, then deletions from the
 * explicit list (see planned.ts); rsync never compares or deletes on its own then.
 *
 * Every plan/sync step has its own named timeout (T111, step-timeout.ts; defaults SSH_STEP_TIMEOUTS_MS):
 * connect, probe (and the verify probe), list (rsync dry run, the remote helper's checks), backup (the
 * push backup download), transfer, remote-delete (the remote helper's deletions), db-export, db-import and
 * cache-flush. The streaming ones count only time without progress: any byte rsync, ssh or the remote
 * command writes on stdout/stderr (rsync runs with `--progress`: a moving transfer prints at least once a
 * second; the paths helper answers each path as it goes), the dump bytes of a streamed export, the growing
 * remote file of an export through a file. Two commands legitimately say nothing for long and get a fixed
 * ceiling instead: the rsync dry run of a plan (silent while it compares unchanged files: a push itemizes
 * only changes, a pull first builds the whole file list), SSH_DRY_RUN_CEILING_MS; and the remote
 * `wp db import`, past the point of no return, at least SSH_IMPORT_MIN_CEILING_MS (sshImportBudgetMs). Both
 * log a heartbeat line every minute (heartbeat.ts: "Still comparing files (12 min)…"); the dry run stays
 * cancellable, and has no ceiling when the `list` step has none (stepTimeoutsMs.list = 0). A dead link
 * still fails within about a minute: ssh's own keepalive (ServerAliveInterval 15 s, ServerAliveCountMax 4,
 * SSH_DEFAULT_OPTIONS) ends the connection. A timeout kills the ssh/rsync child (its process group) and
 * fails with SYNC_STEP_TIMEOUT. Whatever ends the remote import once it started (its ceiling, a dropped link,
 * the ssh client killed, WP-CLI's own error) says the database may be partially imported
 * (details.importStarted; the engine adds its backup). The master that child used may be stuck: cleanup
 * (remote temp files) reuses it only once a round trip over it answers, else the master is stopped and
 * cleanup opens a fresh connection.
 */
import { randomBytes } from 'node:crypto';
import { access, lstat, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { NavetteError } from '../../errors.js';
import type { JobContext, LogSink } from '../../jobs/index.js';
import type { Environment, SshIdentityMode } from '../../types/index.js';
import { exec, ExecError } from '../../util/exec.js';
import type { ExecOptions, ExecResult } from '../../util/exec.js';
import { isPathInside, tildify } from '../../util/paths.js';
import { dbServerFromVersion } from '../../util/sql-collations.js';
import { createDumpSink, sanitizeDumpFile } from '../../util/sql-dump.js';
import { compileFilters } from '../shared/filter.js';
import { isStepTimeout, StepTimer, SYNC_STEP_TIMEOUTS_MS } from '../shared/step-timeout.js';
import type { SyncStepName } from '../shared/step-timeout.js';
import { SSH_HEARTBEAT_MS, startHeartbeat } from './heartbeat.js';
import { localNameRules, nameFold } from '../shared/local-names.js';
import type { LocalNameRules } from '../shared/local-names.js';
import type {
  DbTableInfo,
  FileChange,
  FileChangeSet,
  FileKind,
  FileTransferOptions,
  FileTransferResult,
  FileTransferSpec,
  FilterRule,
  PlannedFileChanges,
  RemoteDbExportOptions,
  RemoteSiteInfo,
  SkippedFileChange,
  Transport,
} from '../types.js';
import {
  assertPlainRemoteWord,
  assertSafeRemotePath,
  buildSshArgs,
  endpointLabel,
  remoteCommand,
  remoteWpCommand,
  remoteWpWords,
  resolveSshEndpoint,
  rsyncRemoteShell,
  sshDestination,
  sshIdentityMode,
} from './connection.js';
import type { SshEndpoint } from './connection.js';
import { NAVETTE_SSH_KEY_ITEM, prepareNavetteSshIdentity } from './identity.js';
import type { ResolvedSshIdentity, SshIdentitySettings } from './identity.js';
import {
  assertPushNameRules,
  blockedWrites,
  deleteReport,
  foldPullChanges,
  listingManifest,
  LocalPaths,
  localSpelling,
  planApply,
  planFolders,
  plannedKind,
  RemotePathsReader,
  remotePathsPhp,
  runPathBatches,
  stripSlash,
} from './planned.js';
import type { PathState, PlannedStates, RemotePathAnswer, RemotePathsOp } from './planned.js';
import {
  buildFilesFromArgs,
  buildRsyncArgs,
  countChange,
  describeRsyncExit,
  detectRsync,
  emptyCounts,
  filesFromList,
  parseItemizeLine,
  rsyncLiteral,
  rsyncStderrClassifier,
  summarizeChanges,
  TransferProgress,
} from './rsync.js';
import type { RsyncInfo } from './rsync.js';

export interface SshTransportOptions {
  /** ssh binary (default /usr/bin/ssh, else `ssh` from PATH). */
  sshPath?: string;
  /** rsync binary to use (default: detected, Homebrew rsync preferred). */
  rsyncPath?: string;
  /** Directory for ssh control sockets (default ~/.navette/cm; keep it short: socket paths max ~104 chars). */
  controlDir?: string;
  /** Seconds the ssh master survives without clients (default 300); `close()` ends it explicitly. */
  controlPersist?: number;
  /** Extra rsync args for transfers (tests: `--bwlimit=...`). */
  extraRsyncArgs?: string[];
  /** Local scratch directory for downloads (default os.tmpdir()/navette). */
  tmpDir?: string;
  /**
   * Remote DB export: `stream` (`wp db export - | gzip` over ssh), `file` (export to a private remote
   * file, rsync it down, delete it: for restricted shells), `auto` (stream, fall back to file). Default auto.
   */
  dbExportStrategy?: 'auto' | 'stream' | 'file';
  /** Timeout for short remote commands (default 120 s). */
  commandTimeoutMs?: number;
  /** Navette's own ssh identity (environments in `navette` identity mode); defaults: `DEFAULT_SSH_IDENTITY`. */
  identity?: SshIdentitySettings;
  home?: string;
  /** How the local disk compares names, for pulls (default: detected per volume, see local-names.ts). */
  localNameRules?: LocalNameRules;
  /** Per-step timeouts in ms (default SSH_STEP_TIMEOUTS_MS; 0: none). */
  stepTimeoutsMs?: Partial<Record<SyncStepName, number>>;
  /**
   * Fixed ceiling of the rsync dry run of a plan (a `list` step), in ms (default SSH_DRY_RUN_CEILING_MS, or
   * none when the `list` step has no timeout; 0: none). Not an inactivity countdown: the dry run is silent
   * while it compares unchanged files.
   */
  dryRunCeilingMs?: number;
  /** Least ceiling of the remote `wp db import`, in ms (default SSH_IMPORT_MIN_CEILING_MS; see sshImportBudgetMs). */
  importMinCeilingMs?: number;
  /**
   * Interval of the heartbeat lines logged while the dry run or the remote import runs (default
   * SSH_HEARTBEAT_MS, a minute; 0: none).
   */
  heartbeatMs?: number;
}

/**
 * Default step timeouts of SshTransport: SYNC_STEP_TIMEOUTS_MS, except `connect` (90 s: the first
 * connection may wait for a 1Password approval; ssh's own ConnectTimeout of 20 s bounds the TCP connect).
 */
export const SSH_STEP_TIMEOUTS_MS: Readonly<Record<SyncStepName, number>> = { ...SYNC_STEP_TIMEOUTS_MS, connect: 90_000 };

/**
 * Fixed ceiling of the rsync dry run of a plan (and of the file list refreshed before an apply): 6 h. It
 * prints nothing while it compares unchanged files (a push itemizes only changes; a pull, protocol 29,
 * first builds the whole file list), so an inactivity countdown would cut a large site's plan; a dead link
 * is ended by ssh's keepalive within about a minute, this only bounds a remote rsync that hangs for good.
 */
export const SSH_DRY_RUN_CEILING_MS = 6 * 3600_000;

/**
 * Slowest import rate assumed for the remote `wp db import` (it reports no progress): 256 KiB/s of SQL,
 * far below what MySQL imports a WordPress dump at (several MB/s, even with heavy indexes).
 */
export const SSH_IMPORT_MIN_BYTES_PER_S = 256 * 1024;

/**
 * Least ceiling of the remote `wp db import`: 6 h, the limit before T111. The import is past the point of
 * no return (it replaces tables as it goes) and may legitimately wait long (a lock behind a host backup, a
 * throttled host): it is never cut on a guessed rate alone.
 */
export const SSH_IMPORT_MIN_CEILING_MS = 6 * 3600_000;

/**
 * Ceiling of the remote `wp db import` of a `bytes` dump: the most of the `db-import` step's budget,
 * `minCeilingMs` (default SSH_IMPORT_MIN_CEILING_MS) and the time the dump needs at
 * SSH_IMPORT_MIN_BYTES_PER_S (a 10 GiB dump: about 11 h). A step budget of 0 (or not finite): no timeout.
 */
export function sshImportBudgetMs(stepMs: number, bytes: number, minCeilingMs: number = SSH_IMPORT_MIN_CEILING_MS): number {
  if (!(stepMs > 0) || !Number.isFinite(stepMs)) return stepMs;
  return Math.max(stepMs, minCeilingMs, Math.ceil((bytes / SSH_IMPORT_MIN_BYTES_PER_S) * 1000));
}

/** Longest round trip that proves a master still works before cleanup reuses it (after a step timed out). */
const MASTER_CHECK_MS = 15_000;
/** How often an export into a remote file checks that the file grows (at most; less for short budgets). */
const EXPORT_POLL_MS = 15_000;

/** What a step gives the operation it runs (see SshTransport.inStep). */
interface StepRun {
  /** Aborts on the step's timeout (and on cancel, when cancellable): give it to exec. */
  signal: AbortSignal;
  /** Progress: restarts the countdown of a step that counts inactivity. */
  touch: () => void;
}

/** How a step runs (SshTransport.inStep): `cancellable` (default true), another budget `ms`, `idle`, `heartbeat`. */
interface StepOptions {
  cancellable?: boolean;
  ms?: number;
  /** false: `ms` is a fixed ceiling that progress does not restart (StepTimer.enter). */
  idle?: boolean;
  /** What the step does, for its heartbeat lines while it runs ("comparing files": `Still comparing files (12 min)…`). */
  heartbeat?: string;
}

const MARK_JSON = 'NAVETTE_JSON:';
const MARK_HOME = 'NAVETTE_HOME:';
const CLEANUP_TIMEOUT_MS = 60_000;
/** Paths per remote stat/delete helper call (keeps each PHP payload around a megabyte at most). */
const REMOTE_PATHS_BATCH = 2000;
/** Local lstat calls in flight while re-checking a plan. */
const LOCAL_STAT_CONCURRENCY = 32;
/** Per-file lines in the job log for one transfer. */
const LOG_LIMIT = 200;

/**
 * PHP evaluated remotely (and locally) to learn URLs, paths, prefix and the database server
 * (`SELECT VERSION()`, read-only) in one round trip.
 */
export const PROBE_PHP =
  'echo "\\n' +
  MARK_JSON +
  '" . json_encode(array("home" => get_option("home"), "siteurl" => get_option("siteurl"), ' +
  '"abspath" => untrailingslashit(ABSPATH), "prefix" => $GLOBALS["wpdb"]->prefix, ' +
  '"multisite" => is_multisite(), "version" => get_bloginfo("version"), ' +
  '"dbserver" => $GLOBALS["wpdb"]->get_var("SELECT VERSION()"))) . "\\n";';

/**
 * PROBE_PHP as a file for `wp eval-file -` (code read from stdin, so it never goes through the remote
 * command line: WP Engine's gateway strips its quotes, see remoteCommand).
 */
export const PROBE_PHP_FILE = `<?php\n${PROBE_PHP}\n`;

/**
 * Remote probe command: `cd <root> && wp --skip-plugins --skip-themes eval-file -` (PROBE_PHP_FILE on
 * stdin). Generic SSH hosts first print `$HOME` after a NAVETTE_HOME: marker line (`cd && pwd`: shell
 * builtins, no `$` on the command line).
 */
export function probeCommand(ep: SshEndpoint): string {
  const home = ep.hostType === 'ssh' ? ['echo', MARK_HOME, ';', 'cd', '&&', 'pwd', ';'] : [];
  return remoteCommand([...home, ...remoteWpWords(ep, ['--skip-plugins', '--skip-themes', 'eval-file', '-'])]);
}

/** `$HOME` printed by probeCommand: the line after the NAVETTE_HOME: marker line. */
export function parseProbeHome(stdout: string): string | undefined {
  const lines = stdout.split(/\r?\n/);
  const i = lines.findIndex((l) => l.trim() === MARK_HOME);
  const home = i === -1 ? undefined : lines[i + 1]?.trim();
  return home?.startsWith('/') ? home : undefined;
}

export interface ProbeJson {
  home: string;
  siteurl: string;
  abspath: string;
  prefix: string;
  multisite: boolean;
  version?: string;
  /** `SELECT VERSION()` (see dbServerFromVersion). */
  dbserver?: string;
}

export function parseProbeOutput(stdout: string): ProbeJson | undefined {
  const line = stdout
    .split(/\r?\n/)
    .reverse()
    .find((l) => l.startsWith(MARK_JSON));
  if (!line) return undefined;
  try {
    const v = JSON.parse(line.slice(MARK_JSON.length)) as Partial<ProbeJson>;
    if (typeof v.home !== 'string' || typeof v.abspath !== 'string') return undefined;
    return {
      home: v.home,
      siteurl: typeof v.siteurl === 'string' ? v.siteurl : v.home,
      abspath: v.abspath,
      prefix: typeof v.prefix === 'string' ? v.prefix : 'wp_',
      multisite: v.multisite === true,
      ...(typeof v.version === 'string' ? { version: v.version } : {}),
      ...(typeof v.dbserver === 'string' ? { dbserver: v.dbserver } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Parse `wp db size --tables --size_format=b --format=json`. */
export function parseDbSizeJson(stdout: string): DbTableInfo[] {
  const start = stdout.indexOf('[');
  if (start === -1) throw new NavetteError('DB_SIZE_PARSE', 'Could not read the table list (wp db size)');
  const rows = JSON.parse(stdout.slice(start, stdout.lastIndexOf(']') + 1)) as Array<{ Name?: string; Size?: string | number }>;
  return rows
    .filter((r) => typeof r.Name === 'string')
    .map((r) => ({ name: r.Name!, bytes: Number.parseInt(String(r.Size ?? '0'), 10) || 0 }));
}

export function stripTrailingSlash(u: string): string {
  return u.length > 1 ? u.replace(/\/+$/, '') : u;
}

function timestamp(d = new Date()): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

/** What `rsync --files-from` runs did with the listed paths (bare, source spelling), see runFilesFrom. */
interface FilesFromResult {
  exitCodes: number[];
  changed: Set<string>;
  seen: Set<string>;
  vanished: Set<string>;
}

/** Log sink that forwards everything except rsync's per-file stdout chatter. */
function stderrOnly(ctx: LogSink): LogSink {
  return {
    log: (level, message, opts) => {
      if (opts?.stream === 'stdout') return;
      ctx.log(level, message, opts);
    },
  };
}

export class SshTransport implements Transport {
  readonly kind = 'ssh' as const;
  readonly endpoint: SshEndpoint;
  readonly label: string;
  private readonly opts: SshTransportOptions;
  /** Control socket of the ssh master; a new one after a stuck master is retired (retireMaster). */
  private controlPath: string;
  private readonly controlDir: string;
  /** A step timed out since the master last answered: cleanup checks it first (cleanupConnection). */
  private suspect = false;
  /**
   * Last pull plan onto an insensitive local disk: local spelling -> remote spelling of the paths whose
   * names differ (case / Unicode form only). The apply sends the remote names, rsync writes them in place.
   */
  private pullSpelling: { localRoot: string; sourceOf: Map<string, string> } | undefined;
  private connected = false;
  private closed = false;
  private rsyncInfo: Promise<RsyncInfo> | undefined;
  private info: RemoteSiteInfo | undefined;
  private remoteHome: string | undefined;
  /** `navette`: Navette's own key through `-F ~/.navette/ssh/config`; `system`: the user's ssh config. */
  readonly identityMode: SshIdentityMode;
  private identityReady: Promise<ResolvedSshIdentity | undefined> | undefined;

  constructor(env: Environment, opts: SshTransportOptions = {}) {
    this.endpoint = resolveSshEndpoint(env);
    this.label = endpointLabel(this.endpoint);
    this.opts = opts;
    this.identityMode = sshIdentityMode(this.endpoint);
    this.controlDir = opts.controlDir ?? path.join(opts.home ?? homedir(), '.navette', 'cm');
    this.controlPath = this.newControlPath();
  }

  private newControlPath(): string {
    return path.join(this.controlDir, randomBytes(5).toString('hex'));
  }

  /** The timeout of a step, in ms (0: none). */
  stepMs(step: SyncStepName): number {
    return this.opts.stepTimeoutsMs?.[step] ?? SSH_STEP_TIMEOUTS_MS[step];
  }

  /**
   * Run `work` as the named step (step-timeout.ts): its countdown starts now; `touch` restarts it (steps
   * that count inactivity); a timeout aborts `signal` (exec kills the ssh/rsync process group) and fails
   * with SYNC_STEP_TIMEOUT. Not `cancellable`: the job's cancel does not reach it. `ms`: another budget;
   * `idle: false`: a fixed ceiling, whatever the step (StepTimer.enter); `heartbeat`: an info line every
   * heartbeatMs while it runs.
   */
  private async inStep<T>(step: SyncStepName, ctx: JobContext | undefined, work: (s: StepRun) => Promise<T>, opts: StepOptions = {}): Promise<T> {
    const timer = new StepTimer(this.label, opts.cancellable === false ? undefined : ctx?.signal);
    timer.enter(step, opts.ms ?? this.stepMs(step), opts.idle !== undefined ? { idle: opts.idle } : {});
    const what = opts.heartbeat;
    const stopHeartbeat =
      what !== undefined && ctx
        ? startHeartbeat((m) => ctx.info(m), this.opts.heartbeatMs ?? SSH_HEARTBEAT_MS, (elapsed) => `Still ${what} (${elapsed})…`)
        : undefined;
    try {
      return await timer.race(work({ signal: timer.signal, touch: () => timer.touch() }));
    } catch (err) {
      if (isStepTimeout(err)) this.suspect = true;
      throw err;
    } finally {
      stopHeartbeat?.();
      timer.dispose();
    }
  }

  /** A remote command as the named step: no timeout of its own (the step's), its output is progress. */
  private stepRun(
    step: SyncStepName,
    command: string,
    ctx: JobContext | undefined,
    opts: Partial<ExecOptions> & StepOptions = {},
  ): Promise<ExecResult> {
    const { cancellable, ms, idle, heartbeat, ...rest } = opts;
    return this.inStep(
      step,
      ctx,
      (s) =>
        this.run(command, ctx, {
          ...rest,
          timeoutMs: undefined,
          signal: s.signal,
          onData: (n, stream) => {
            s.touch();
            rest.onData?.(n, stream);
          },
        }),
      {
        ...(cancellable !== undefined ? { cancellable } : {}),
        ...(ms !== undefined ? { ms } : {}),
        ...(idle !== undefined ? { idle } : {}),
        ...(heartbeat !== undefined ? { heartbeat } : {}),
      },
    );
  }

  /** rsync as the named step: its output (itemized lines, `--progress`, errors) is progress. */
  private rsyncStep(step: SyncStepName, args: string[], ctx: JobContext, opts: Partial<ExecOptions> = {}, stepOpts: StepOptions = {}): Promise<ExecResult> {
    return this.inStep(step, ctx, (s) => this.rsyncExec(args, ctx, { ...opts, signal: s.signal, onData: () => s.touch() }), stepOpts);
  }

  /**
   * `navette` mode: preflight (SSH_IDENTITY_MISSING / SSH_AGENT_UNAVAILABLE) and write the Navette ssh
   * config before the first ssh/rsync. Done once per transport; a failure is retried on the next call.
   */
  private prepareIdentity(): Promise<ResolvedSshIdentity | undefined> {
    if (this.identityMode !== 'navette') return Promise.resolve(undefined);
    if (!this.identityReady) {
      const p = prepareNavetteSshIdentity(this.opts.identity, this.opts.home !== undefined ? { home: this.opts.home } : {});
      this.identityReady = p;
      void p.catch(() => {
        if (this.identityReady === p) this.identityReady = undefined;
      });
    }
    return this.identityReady;
  }

  /** ssh argv (options only) shared by direct ssh calls and rsync's -e. */
  sshArgs(controlPath: string = this.controlPath): string[] {
    return buildSshArgs(this.endpoint, {
      controlPath,
      ...(this.opts.controlPersist !== undefined ? { controlPersist: this.opts.controlPersist } : {}),
      ...(this.opts.home !== undefined ? { home: this.opts.home } : {}),
    });
  }

  private sshPath(): string {
    return this.opts.sshPath ?? '/usr/bin/ssh';
  }

  rsync(): Promise<RsyncInfo> {
    this.rsyncInfo ??= detectRsync(this.opts.rsyncPath);
    return this.rsyncInfo;
  }

  private remoteShell(): string {
    return rsyncRemoteShell(this.sshPath(), this.sshArgs());
  }

  private remoteSpec(p: string): string {
    return `${sshDestination(this.endpoint)}:${p}`;
  }

  /**
   * Run a remote shell command over the multiplexed connection. Build `command` with remoteCommand
   * (plain words only: WP Engine's gateway re-parses the command line); payloads go through `input`.
   */
  async run(command: string, ctx: JobContext | undefined, opts: Partial<ExecOptions> & { cancellable?: boolean } = {}): Promise<ExecResult> {
    if (this.closed) throw new NavetteError('TRANSPORT_CLOSED', 'ssh transport already closed');
    await this.prepareIdentity();
    const { cancellable = true, ...rest } = opts;
    const execOpts: ExecOptions = {
      timeoutMs: this.opts.commandTimeoutMs ?? 120_000,
      killProcessGroup: true,
      stderrLevel: 'warn',
      ...rest,
    };
    if (ctx) {
      execOpts.log ??= ctx;
      // A step's signal (inStep) already follows the job's cancel when the step is cancellable.
      if (cancellable) execOpts.signal ??= ctx.signal;
    }
    // `--`: the destination is never read as an option (resolveSshEndpoint refuses a leading `-` too).
    return exec(this.sshPath(), [...this.sshArgs(), '-T', '--', sshDestination(this.endpoint), command], execOpts);
  }

  /** Run WP-CLI in the remote root (every argument must be a plain word, see remoteCommand). */
  wp(args: string[], ctx: JobContext | undefined, opts: Partial<ExecOptions> & { cancellable?: boolean } = {}): Promise<ExecResult> {
    return this.run(remoteWpCommand(this.endpoint, args), ctx, opts);
  }

  async connect(ctx: JobContext): Promise<void> {
    if (this.connected) return;
    await mkdir(path.dirname(this.controlPath), { recursive: true, mode: 0o700 });
    const identity = await this.prepareIdentity();
    ctx.info(`Connecting to ${this.label}`);
    if (identity) {
      const home = this.opts.home ?? homedir();
      ctx.info(`SSH identity: Navette's key ${tildify(identity.publicKeyPath, home)} (ssh -F ${tildify(identity.configPath, home)})`);
    }
    try {
      // The `connect` step (90 s by default: the first connection may wait for a 1Password approval).
      // `echo` is a shell builtin, so it also works on restricted shells (WP Engine gateway).
      await this.stepRun('connect', 'echo navette-ok', ctx, { stdoutLevel: 'debug', logCommand: false });
    } catch (err) {
      if (isStepTimeout(err)) {
        // The master may be half-way up (authenticated, or still waiting for an approval): it goes too.
        await this.retireMaster();
        throw err;
      }
      if (err instanceof ExecError && err.code === 'EXEC_NONZERO') {
        const stderr = err.result?.stderr.trim() ?? '';
        const hint =
          identity && /permission denied/i.test(stderr)
            ? ` (Navette uses its own key, 1Password item "${NAVETTE_SSH_KEY_ITEM}": check that its public key is added to this host and that 1Password approved the request)`
            : '';
        throw new NavetteError(
          'SSH_CONNECT_FAILED',
          `Cannot connect to ${this.label}: ${stderr.split('\n').slice(-3).join(' ') || err.message}${hint}`,
          { cause: err },
        );
      }
      throw err;
    }
    this.connected = true;
  }

  async probe(ctx: JobContext, opts: { refresh?: boolean; step?: 'probe' | 'verify' } = {}): Promise<RemoteSiteInfo> {
    if (this.info && !opts.refresh) return this.info;
    await this.connect(ctx);
    const ep = this.endpoint;
    let res: ExecResult;
    try {
      res = await this.stepRun(opts.step ?? 'probe', probeCommand(ep), ctx, { input: PROBE_PHP_FILE, logCommand: false, stdoutLevel: 'debug' });
    } catch (err) {
      const stderr = err instanceof ExecError ? (err.result?.stderr ?? '') : '';
      if (/does not seem to be a WordPress installation|wp-config\.php/i.test(stderr)) {
        throw new NavetteError('REMOTE_NOT_WORDPRESS', `${this.label} is not a WordPress installation`, { cause: err });
      }
      if (/No such file or directory/i.test(stderr) && /cd/.test(stderr)) {
        throw new NavetteError('REMOTE_ROOT_MISSING', `Remote root ${ep.root} does not exist on ${this.label}`, { cause: err });
      }
      if (/command not found|not a registered wp command/i.test(stderr)) {
        throw new NavetteError('REMOTE_NO_WPCLI', `WP-CLI (${ep.wpCliPath}) is not available on ${this.label}`, { cause: err });
      }
      if (/'-' does not exist/.test(stderr)) {
        throw new NavetteError(
          'REMOTE_NO_WPCLI',
          `WP-CLI (${ep.wpCliPath}) on ${this.label} is too old to read PHP from stdin (wp eval-file -): update WP-CLI`,
          { cause: err },
        );
      }
      throw err;
    }
    const probe = parseProbeOutput(res.stdout);
    if (!probe) {
      throw new NavetteError('REMOTE_PROBE_FAILED', `Could not read WordPress settings from ${this.label}`);
    }
    if (ep.hostType === 'ssh') {
      const home = parseProbeHome(res.stdout);
      if (home) this.remoteHome = home;
    }
    const db = dbServerFromVersion(probe.dbserver);
    this.info = {
      home: stripTrailingSlash(probe.home),
      siteUrl: stripTrailingSlash(probe.siteurl),
      absPath: stripTrailingSlash(probe.abspath),
      root: ep.root,
      tablePrefix: probe.prefix,
      multisite: probe.multisite,
      ...(probe.version ? { wpVersion: probe.version } : {}),
      ...(db ? { db } : {}),
    };
    return this.info;
  }

  /**
   * Remote directory for DB temp files, outside the web root: WP Engine `_wpeprivate` (not served),
   * else `$HOME/.navette-tmp` (refused when $HOME is inside the WordPress root).
   */
  async privateDir(ctx: JobContext): Promise<string> {
    const ep = this.endpoint;
    if (ep.hostType === 'wpengine') return `${ep.root}/_wpeprivate`;
    await this.probe(ctx);
    if (!this.remoteHome) throw new NavetteError('REMOTE_NO_HOME', `Cannot determine $HOME on ${this.label}`);
    const home = assertSafeRemotePath(this.remoteHome, 'remote $HOME');
    if (isPathInside(home, ep.root)) {
      throw new NavetteError(
        'REMOTE_TMP_PUBLIC',
        `Remote $HOME (${home}) is inside the WordPress root: DB temp files would be web-accessible`,
      );
    }
    return `${home}/.navette-tmp`;
  }

  private async ensureRemoteDir(dir: string, ctx: JobContext, step: SyncStepName): Promise<void> {
    // WP Engine's _wpeprivate already exists and is protected (and not ours to chmod).
    const mode = this.endpoint.hostType === 'wpengine' ? [] : ['-m', '700'];
    await this.stepRun(step, remoteCommand(['mkdir', '-p', ...mode, dir]), ctx);
  }

  private async rsyncExec(args: string[], ctx: JobContext, opts: Partial<ExecOptions> = {}): Promise<ExecResult> {
    await this.prepareIdentity();
    const r = await this.rsync();
    return exec(r.path, args, {
      killProcessGroup: true,
      signal: ctx.signal,
      log: stderrOnly(ctx),
      stderrLevel: 'warn',
      okExitCodes: [0, 24],
      ...opts,
    });
  }

  private transferEnds(spec: FileTransferSpec): { source: string; dest: string } {
    const local = spec.localRoot.replace(/\/+$/, '') + '/';
    const remote = this.remoteSpec(this.endpoint.root + '/');
    return spec.direction === 'pull' ? { source: remote, dest: local } : { source: local, dest: remote };
  }

  /**
   * rsync dry run. On a case/normalization-insensitive local disk, T62's name rules: pulls also list
   * unchanged entries (`-ii`, foldPullChanges: SYNC_NAME_COLLISION before any write, case-only pairs as
   * updates in place with the local spelling); pushes refuse a plan touching remote names the local disk
   * would merge (assertPushNames). A `keep-newest` pull (spec.collisions, T122) resolves groups of files
   * instead: the remote times of their members only come from the paths helper's `mtime` (one batched
   * call, paths as data on stdin), and the set carries the groups and the left-out files.
   */
  async planFiles(spec: FileTransferSpec, ctx: JobContext): Promise<FileChangeSet> {
    await this.connect(ctx);
    const rsync = await this.rsync();
    const { source, dest } = this.transferEnds(spec);
    const fold = nameFold(this.opts.localNameRules ?? (await localNameRules(spec.localRoot)));
    const pullFold = spec.direction === 'pull' ? fold : undefined;
    const changes: FileChange[] = [];
    const entries: Array<{ path: string; kind: FileKind }> = [];
    const args = buildRsyncArgs({
      rsync,
      remoteShell: this.remoteShell(),
      source,
      dest,
      filters: spec.filters,
      delete: spec.delete,
      dryRun: true,
      itemizeUnchanged: pullFold !== undefined,
    });
    try {
      // The `list` step with a fixed ceiling (dryRunCeilingMs), not an inactivity countdown: the dry run prints
      // nothing while it compares unchanged files (a heartbeat line every minute says it still runs). A dead
      // link is ended by ssh's keepalive. Cancellable, like every step of a plan.
      await this.rsyncStep(
        'list',
        args,
        ctx,
        {
          capture: false,
          onLine: (line, stream) => {
            if (stream !== 'stdout') return;
            const { change, entry } = parseItemizeLine(line);
            if (change) changes.push(change);
            if (pullFold && entry) entries.push(entry);
          },
        },
        { ms: this.dryRunCeilingMs(), idle: false, heartbeat: 'comparing files' },
      );
    } catch (err) {
      throw this.rsyncError(err, 'File comparison (dry run) failed');
    }
    if (spec.direction === 'push') {
      if (fold && changes.length > 0) await this.assertPushNames(spec, changes, fold, ctx);
      return summarizeChanges(changes);
    }
    this.pullSpelling = undefined;
    if (!fold) return summarizeChanges(changes);
    const folded = await foldPullChanges(changes, entries, fold, localSpelling(spec.localRoot, fold), this.label, {
      collisions: spec.collisions,
      mtimes: (paths) => this.remoteMtimes(paths, ctx),
    });
    this.pullSpelling = { localRoot: spec.localRoot, sourceOf: folded.sourceOf };
    const set = summarizeChanges(folded.changes);
    if (folded.nameCollisions) {
      set.nameCollisions = folded.nameCollisions;
      set.skipped = folded.skipped;
    }
    return set;
  }

  /** Modification times of remote files (the paths helper's `mtime`, as the `list` step), by path; files only. */
  private async remoteMtimes(paths: readonly string[], ctx: JobContext): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    await this.remoteHelper('mtime', paths, ctx, 'list', (p, a) => {
      if (a.r === 'file' && a.m !== undefined) out.set(p, a.m);
    });
    return out;
  }

  /**
   * Fixed ceiling of the rsync dry run: `dryRunCeilingMs` when set, else SSH_DRY_RUN_CEILING_MS, or none (0)
   * when the `list` step itself has no timeout (stepTimeoutsMs.list = 0, or not finite).
   */
  private dryRunCeilingMs(): number {
    if (this.opts.dryRunCeilingMs !== undefined) return this.opts.dryRunCeilingMs;
    const list = this.stepMs('list');
    return list > 0 && Number.isFinite(list) ? SSH_DRY_RUN_CEILING_MS : 0;
  }

  /**
   * Push name rules (decision logged in T69): remote hosts are Linux (case-sensitive), so local names never
   * collide there; but the local APFS source cannot represent two remote names that fold together, so a
   * push whose plan touches such a remote pair refuses with SYNC_NAME_COLLISION before any write (T62's
   * rule for SFTP/FTP pushes). Only the remote folders along the plan's paths are listed (the paths
   * helper's `list`, one call per batch), filtered like the transfer.
   */
  private async assertPushNames(spec: FileTransferSpec, changes: readonly FileChange[], fold: (p: string) => string, ctx: JobContext): Promise<void> {
    const listing = new Map<string, string[]>();
    await this.remoteHelper('list', planFolders(changes), ctx, 'list', (dir, a) => {
      if (a.n) listing.set(dir, a.n);
    });
    assertPushNameRules(changes, listingManifest(listing, compileFilters(spec.filters)), fold, this.label);
  }

  /**
   * With `opts.allowed` (the previewed plan, as the sync engine always passes it): exactly those changes,
   * re-checked first (transferPlanned). Without it: rsync compares and applies on its own (`--delete` when
   * `spec.delete`). A `keep-newest` pull's left-out remote spellings (`opts.nameCollisions`: every member
   * but `kept`) are excluded from every rsync run of the apply, by exact anchored rules: rsync never writes
   * a second spelling into the kept file's local file.
   */
  async transferFiles(spec: FileTransferSpec, ctx: JobContext, opts: FileTransferOptions = {}): Promise<FileTransferResult> {
    await this.connect(ctx);
    const leftOut = spec.direction === 'pull' ? (opts.nameCollisions ?? []).flatMap((g) => g.paths.filter((p) => p !== g.kept)) : [];
    if (opts.allowed) return this.transferPlanned(spec, ctx, opts.allowed, opts.totalBytes, leftOut);
    const rsync = await this.rsync();
    const { source, dest } = this.transferEnds(spec);
    const counts = emptyCounts();
    const progress = new TransferProgress();
    let bytes = 0;
    let logged = 0;
    let lastEmit = 0;
    const args = buildRsyncArgs({
      rsync,
      remoteShell: this.remoteShell(),
      source,
      dest,
      filters: [...leftOut.map((p): FilterRule => ({ type: 'exclude', pattern: `/${rsyncLiteral(p)}` })), ...spec.filters],
      delete: spec.delete,
      progress: true,
      ...(this.opts.extraRsyncArgs ? { extra: this.opts.extraRsyncArgs } : {}),
    });
    const warnings: string[] = [];
    ctx.progress(0, opts.totalBytes, { unit: 'bytes' });
    let res: ExecResult;
    try {
      res = await this.rsyncStep('transfer', args, ctx, {
        capture: false,
        onLine: (line, stream) => {
          if (stream !== 'stdout') return;
          const now = progress.push(line);
          if (now !== undefined) {
            const t = Date.now();
            if (t - lastEmit > 250) {
              lastEmit = t;
              ctx.progress(now, opts.totalBytes, { unit: 'bytes' });
            }
            return;
          }
          const { change } = parseItemizeLine(line);
          if (!change) return;
          countChange(counts, change);
          bytes += change.bytes;
          if (logged < LOG_LIMIT) {
            logged++;
            ctx.info(`${change.action === 'delete' ? 'deleted' : change.action === 'add' ? 'added' : 'updated'} ${change.path}`);
          }
        },
      });
    } catch (err) {
      throw this.rsyncError(err, 'File transfer failed');
    }
    const total = counts.add + counts.update + counts.delete;
    if (logged < total) ctx.info(`... and ${total - logged} more file change(s)`);
    ctx.progress(opts.totalBytes ?? progress.bytes, opts.totalBytes, { unit: 'bytes' });
    if (res.exitCode === 24) warnings.push('Some source files vanished during the transfer (rsync exit 24)');
    return { counts, bytes, warnings };
  }

  /**
   * Apply exactly the planned changes (`allowed`: FileChange paths, destination spelling), in this order
   * (planned.ts planApply):
   * 1. every planned path is checked again on both sides (local lstat, the remote helper in batches); a
   *    change that no longer applies is skipped and reported;
   * 2. the writes that replace nothing: adds with `--ignore-existing` (an entry that appeared since step 1
   *    is never replaced), then updates, each through `rsync --files-from` with exactly those paths (no
   *    `-r`: rsync discovers nothing else; `-ii`: a planned write rsync did not make is reported);
   * 3. kind changes (a file becoming a folder...): the old entry is deleted right before the write that
   *    replaces it, and only for those paths;
   * 4. every other planned deletion, from the explicit list, deepest first, a folder only when empty: fs
   *    calls for a pull, the remote helper for a push. Never `rsync --delete`. A failed write (steps 2-3)
   *    stops the apply here: no plain deletion is made.
   * `leftOut` (a `keep-newest` pull): remote paths no rsync run may transfer (anchored excludes).
   */
  private async transferPlanned(
    spec: FileTransferSpec,
    ctx: JobContext,
    allowed: PlannedFileChanges,
    totalBytes: number | undefined,
    leftOut: readonly string[] = [],
  ): Promise<FileTransferResult> {
    const pull = spec.direction === 'pull';
    const spelled = pull && this.pullSpelling?.localRoot === spec.localRoot ? this.pullSpelling.sourceOf : undefined;
    /** Source spelling of a destination path (FileChange form). */
    const src = (p: string): string => {
      const s = spelled?.get(stripSlash(p));
      return s === undefined ? p : p.endsWith('/') ? `${s}/` : s;
    };
    const local = new LocalPaths(spec.localRoot);
    const writes = [...allowed.add, ...allowed.update];
    const all = [...writes, ...allowed.delete];

    // 1. Re-check every planned path, right before acting.
    const remoteStates = await this.remoteStates(pull ? [...new Set([...writes.map(src), ...allowed.delete])] : all, ctx, 'list');
    const localStates = await localStatesOf(local, all, ctx.signal);
    const states: PlannedStates = pull
      ? { source: (p) => remoteStates.get(src(p)) ?? 'none', dest: (p) => localStates.get(p) ?? 'none' }
      : { source: (p) => localStates.get(p) ?? 'none', dest: (p) => remoteStates.get(p) ?? 'none' };
    const plan = planApply(allowed, states);

    const skipped: SkippedFileChange[] = [...plan.skipped];
    const warnings: string[] = [];
    const counts = emptyCounts();
    let bytes = 0;
    let logged = 0;
    const note = (c: FileChange): void => {
      countChange(counts, c);
      bytes += c.bytes;
      if (logged++ < LOG_LIMIT) ctx.info(`${c.action === 'delete' ? 'deleted' : c.action === 'add' ? 'added' : 'updated'} ${c.path}`);
    };
    const progress = new TransferProgress();
    ctx.progress(0, totalBytes, { unit: 'bytes' });
    const destOf = new Map(writes.map((p) => [stripSlash(src(p)), stripSlash(p)]));
    const onChange = (c: FileChange): void => {
      const d = destOf.get(stripSlash(c.path));
      note(d === undefined ? c : { ...c, path: c.path.endsWith('/') ? `${d}/` : d });
    };
    const write = (paths: readonly string[], action: 'add' | 'update'): Promise<void> =>
      this.writePlanned(spec, paths, action, ctx, { src, states, progress, totalBytes, onChange, skipped, warnings, exclude: leftOut });
    /** Deletes `paths` (deepest first); returns those still there afterwards (refused or failed). */
    const remove = async (paths: readonly string[]): Promise<string[]> => {
      const left: string[] = [];
      const onOutcome = (p: string, o: string): void => {
        const r = deleteReport(p, o);
        if ('deleted' in r) note({ path: p, action: 'delete', kind: plannedKind(p, states.dest(p)), bytes: 0 });
        else if ('skipped' in r) {
          skipped.push(r.skipped);
          if (r.skipped.reason !== 'gone') left.push(p);
        } else {
          warnings.push(r.error);
          left.push(p);
        }
      };
      if (pull) await local.delete(paths, ctx.signal, onOutcome);
      else await this.remoteHelper('delete', paths, ctx, 'remote-delete', (p, a) => onOutcome(p, a.r));
      return left;
    };

    // 2. The writes that replace nothing: exactly those paths.
    await write(plan.writes.adds, 'add');
    await write(plan.writes.updates, 'update');
    // 3. Kind changes: the old entry goes right before the write that replaces it (and only it).
    if (plan.kindChange.deletes.length > 0) {
      const kc = plan.kindChange;
      const blocked = blockedWrites([...kc.adds, ...kc.updates], await remove(kc.deletes));
      for (const p of blocked) skipped.push({ path: p, action: kc.adds.includes(p) ? 'add' : 'update', kind: plannedKind(p, states.source(p)), reason: 'exists' });
      await write(kc.adds.filter((p) => !blocked.has(p)), 'add');
      await write(kc.updates.filter((p) => !blocked.has(p)), 'update');
    }
    // 4. Every other planned deletion, now that every write succeeded; withheld (reported `blocked`, not
    // applied) when a planned write (add/update, steps 2-3) was skipped as `gone` or `changed` in this
    // apply: the source changed during the sync, and a plain deletion then could lose the old side of a
    // rename whose add never happened. Kind-change deletions (3) already ran before their write and are
    // unaffected.
    if (plan.deletes.length > 0) {
      const unsettled = skipped.some((s) => s.action !== 'delete' && (s.reason === 'gone' || s.reason === 'changed'));
      if (unsettled) {
        for (const p of plan.deletes) skipped.push({ path: p, action: 'delete', kind: plannedKind(p, states.dest(p)), reason: 'blocked' });
        warnings.push(`Skipped ${plan.deletes.length} deletion(s): source changed during the sync: run it again`);
      } else {
        await remove(plan.deletes);
      }
    }

    if (logged > LOG_LIMIT) ctx.info(`... and ${logged - LOG_LIMIT} more file change(s)`);
    ctx.progress(totalBytes ?? progress.bytes, totalBytes, { unit: 'bytes' });
    for (const m of warnings) ctx.warn(m);
    return { counts, bytes, warnings: [...new Set(warnings)], skipped };
  }

  /**
   * Planned writes (`paths`: FileChange form, destination spelling) through `rsync --files-from`, then a
   * report of every one rsync did not make: `gone` (the source vanished: rsync exit 23/24, the rest is
   * applied), `exists` (an add `--ignore-existing` left alone: the destination got an entry there),
   * `unchanged` (an update rsync found nothing to transfer for: same size and time), `changed` (an update
   * rsync never listed).
   */
  private async writePlanned(
    spec: FileTransferSpec,
    paths: readonly string[],
    action: 'add' | 'update',
    ctx: JobContext,
    o: {
      src: (p: string) => string;
      states: PlannedStates;
      progress: TransferProgress;
      totalBytes: number | undefined;
      onChange: (c: FileChange) => void;
      skipped: SkippedFileChange[];
      warnings: string[];
      /** Source paths rsync must never transfer (runFilesFrom). */
      exclude: readonly string[];
    },
  ): Promise<void> {
    if (paths.length === 0) return;
    const sources = paths.map(o.src);
    const run = (list: readonly string[]): Promise<FilesFromResult> =>
      this.runFilesFrom(spec, list, ctx, { ignoreExisting: action === 'add', progress: o.progress, totalBytes: o.totalBytes, onChange: o.onChange, exclude: o.exclude });
    const r = await run(sources);
    if (r.vanished.size > 0) {
      // After a missing listed entry, an openrsync sender silently drops others (locally: the entries in
      // subfolders; as the remote server: the rest of its list): what it did not list goes once more.
      const again = sources.filter((p) => !r.seen.has(stripSlash(p)) && !r.vanished.has(stripSlash(p)));
      if (again.length > 0) {
        const r2 = await run(again);
        for (const k of ['changed', 'seen', 'vanished'] as const) for (const p of r2[k]) r[k].add(p);
        r.exitCodes.push(...r2.exitCodes);
      }
    }
    if (r.vanished.size > 0) {
      // A false report (exit 23, a transient error whose wording matches "vanished") must not be silently
      // accepted as gone: re-check every such path on the source before it is reported that way.
      const stillThere = await this.vanishedStillOnSource(spec, [...r.vanished], ctx);
      if (stillThere !== undefined) {
        throw new NavetteError('RSYNC_FAILED', `File transfer failed: ${stillThere} is still on the source (rsync reported it vanished)`, { details: { exitCode: 23, path: stillThere } });
      }
    }
    if (r.vanished.size > 0 || r.exitCodes.includes(24)) {
      o.warnings.push(`Some source files vanished during the transfer (rsync exit ${r.exitCodes.find((c) => c !== 0) ?? 24}): ${r.vanished.size} reported as skipped`);
    }
    for (const p of paths) {
      const b = stripSlash(o.src(p));
      if (r.changed.has(b)) continue;
      const kind = plannedKind(p, o.states.source(p));
      if (r.vanished.has(b)) o.skipped.push({ path: p, action, kind, reason: 'gone' });
      else if (action === 'update') o.skipped.push({ path: p, action, kind, reason: r.seen.has(b) ? 'unchanged' : 'changed' });
      // --ignore-existing left it alone: the destination got an entry there after the check.
      else if (!p.endsWith('/')) o.skipped.push({ path: p, action, kind, reason: 'exists' });
    }
  }

  /**
   * Re-checks paths rsync reported vanished (exit 23) on the source, right before they are accepted as
   * `gone`: local `lstat` for a push, the remote helper's `stat` (one batched call) for a pull. Returns the
   * first one still there, if any.
   */
  private async vanishedStillOnSource(spec: FileTransferSpec, paths: readonly string[], ctx: JobContext): Promise<string | undefined> {
    if (spec.direction === 'pull') {
      const states = await this.remoteStates(paths, ctx, 'list');
      return paths.find((p) => {
        const s = states.get(p);
        return s !== undefined && s !== 'none' && s !== 'unsafe';
      });
    }
    for (const p of paths) {
      try {
        await lstat(path.join(spec.localRoot, p));
        return p;
      } catch (err) {
        if ((err as { code?: string }).code !== 'ENOENT' && (err as { code?: string }).code !== 'ENOTDIR') throw err;
      }
    }
    return undefined;
  }

  /**
   * One `rsync --files-from` run over `paths` (source spelling) with `-ii`: the listed paths rsync
   * transferred (`changed`), listed at all (`seen`), and reported missing on the source (`vanished`).
   * Exit 23 is accepted only when every rsync error is a vanished listed file (openrsync never uses 24);
   * any other 23 fails (RSYNC_FAILED). `exclude`: source paths never transferred (anchored exact rules).
   */
  private async runFilesFrom(
    spec: FileTransferSpec,
    paths: readonly string[],
    ctx: JobContext,
    o: { ignoreExisting: boolean; progress: TransferProgress; totalBytes: number | undefined; onChange: (c: FileChange) => void; exclude?: readonly string[] },
  ): Promise<FilesFromResult> {
    const rsync = await this.rsync();
    const { source, dest } = this.transferEnds(spec);
    const list = path.join(await this.scratchDir(), `files-from-${randomBytes(4).toString('hex')}`);
    await writeFile(list, filesFromList(paths), { mode: 0o600 });
    const out: FilesFromResult = { exitCodes: [], changed: new Set(), seen: new Set(), vanished: new Set() };
    const classify = rsyncStderrClassifier(paths);
    const errors: string[] = [];
    let lastEmit = 0;
    const args = buildFilesFromArgs({
      rsync,
      remoteShell: this.remoteShell(),
      source,
      dest,
      listFile: list,
      ignoreExisting: o.ignoreExisting,
      itemizeUnchanged: true,
      progress: true,
      ...(o.exclude && o.exclude.length > 0 ? { exclude: o.exclude } : {}),
      ...(this.opts.extraRsyncArgs ? { extra: this.opts.extraRsyncArgs } : {}),
    });
    let res: ExecResult;
    try {
      res = await this.rsyncStep('transfer', args, ctx, {
        capture: false,
        okExitCodes: [0, 23, 24],
        onLine: (line, stream) => {
          if (stream === 'stderr') {
            const c = classify(line);
            if (c && 'vanished' in c) out.vanished.add(c.vanished);
            else if (c && errors.length < 20) errors.push(line);
            return;
          }
          const now = o.progress.push(line);
          if (now !== undefined) {
            const t = Date.now();
            if (t - lastEmit > 250) {
              lastEmit = t;
              ctx.progress(now, o.totalBytes, { unit: 'bytes' });
            }
            return;
          }
          const { change, entry } = parseItemizeLine(line);
          if (entry) out.seen.add(stripSlash(entry.path));
          if (entry && change) out.changed.add(stripSlash(entry.path));
          if (change) o.onChange(change);
        },
      });
    } catch (err) {
      throw this.rsyncError(err, 'File transfer failed');
    } finally {
      await rm(list, { force: true });
    }
    if (res.exitCode === 23 && (out.vanished.size === 0 || errors.length > 0)) {
      const tail = errors.slice(-3).join(' ');
      throw new NavetteError('RSYNC_FAILED', `File transfer failed: ${describeRsyncExit(23)}${tail ? ` (${tail})` : ''}`, { details: { exitCode: 23 } });
    }
    out.exitCodes.push(res.exitCode ?? 0);
    return out;
  }

  /** PathState of each remote path (the paths helper's `stat`, in batches, each call as `step`), by path. */
  private async remoteStates(paths: readonly string[], ctx: JobContext, step: SyncStepName): Promise<Map<string, PathState>> {
    const out = new Map<string, PathState>();
    await this.remoteHelper('stat', paths, ctx, step, (p, a) => out.set(p, a.r as PathState));
    return out;
  }

  /**
   * T136: the permission bits of these remote folders (the paths helper's `mode`, `list` step), by path;
   * a path that is not a folder there is left out. rsync gives the folders above each file it writes the
   * local folders' attributes: a remote restore gives its scratch copy these modes first, so an existing
   * folder keeps its own (a 0700 folder is never widened).
   */
  async folderModes(paths: readonly string[], ctx: JobContext): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const asked = [...new Set(paths.map(stripSlash).filter(Boolean))];
    if (asked.length === 0) return out;
    await this.connect(ctx);
    await this.remoteHelper('mode', asked, ctx, 'list', (p, a) => {
      if (a.r === 'dir' && a.p !== undefined) out.set(p, a.p);
    });
    return out;
  }

  /**
   * Run the remote paths helper over `paths` in batches (REMOTE_PATHS_BATCH per call). `onAnswer` gets
   * each answer as soon as its line arrives, so what a helper did before it died or a later batch failed is
   * never lost; that failure is REMOTE_HELPER_FAILED listing the paths in an unknown state (runPathBatches).
   * Each call is one `step` (`remote-delete`, `list`, `backup`: each answer is progress); a step timeout
   * fails with SYNC_STEP_TIMEOUT carrying the same report (done / unknown / notTried).
   */
  private async remoteHelper(
    op: RemotePathsOp,
    paths: readonly string[],
    ctx: JobContext,
    step: SyncStepName,
    onAnswer: (p: string, a: RemotePathAnswer) => void,
  ): Promise<void> {
    await runPathBatches<RemotePathAnswer>({
      paths,
      size: REMOTE_PATHS_BATCH,
      what: `Could not ${op === 'stat' || op === 'mtime' || op === 'mode' ? 'check' : op} files on ${this.label}`,
      signal: ctx.signal,
      onAnswer,
      run: (chunk, answer) => this.remoteHelperCall(op, chunk, ctx, step, answer),
    });
  }

  /**
   * One helper call: `cd <root> && wp eval-file - --skip-wordpress`, remotePathsPhp on stdin (with the
   * expected root: the helper does nothing unless realpath(getcwd()) is that root), answers read line by
   * line. Resolves once every path has an answer; else throws (the answers already given stay given).
   */
  private async remoteHelperCall(
    op: RemotePathsOp,
    chunk: readonly string[],
    ctx: JobContext,
    step: SyncStepName,
    answer: (j: number, a: RemotePathAnswer) => void,
  ): Promise<void> {
    const reader = new RemotePathsReader(op, chunk.length);
    let failure: unknown;
    try {
      await this.stepRun(step, remoteWpCommand(this.endpoint, ['eval-file', '-', '--skip-wordpress']), ctx, {
        input: remotePathsPhp(op, this.endpoint.root, chunk),
        logCommand: false,
        log: stderrOnly(ctx),
        onLine: (line, stream) => {
          if (stream !== 'stdout') return;
          const a = reader.push(line);
          if (a) answer(a.i, a);
        },
      });
    } catch (err) {
      if (ctx.signal.aborted || isStepTimeout(err)) throw err;
      failure = err;
    }
    const refusal = reader.refusal;
    if (refusal) {
      const why =
        refusal.reason === 'root'
          ? `the remote helper ran in ${refusal.cwd ?? 'an unknown directory'}, which is not the site root ${this.endpoint.root}`
          : `the remote helper refused its input (${refusal.reason})`;
      throw new NavetteError('REMOTE_HELPER_FAILED', `${why}: nothing was changed`, { details: { nothingDone: true, ...refusal } });
    }
    if (failure !== undefined) {
      const silent = failure instanceof ExecError && failure.code === 'EXEC_NONZERO' && !failure.result?.stderr.trim();
      const why = silent ? `the remote helper stopped (exit code ${(failure as ExecError).result?.exitCode ?? '?'})` : firstLine(failure);
      throw new NavetteError('REMOTE_HELPER_FAILED', why, { cause: failure });
    }
    if (!reader.complete) throw new NavetteError('REMOTE_HELPER_FAILED', 'unexpected answer from the remote file helper (wp eval-file)');
  }

  /**
   * The destination backup of a push: `rsync --files-from` of the listed files into `destDir`. Every file
   * must arrive, or the push stops before any write (SYNC_BACKUP_FAILED, `details.path`); files the remote
   * no longer has (or that are no longer files) are listed in `missing`, and the apply leaves them alone.
   */
  async downloadFiles(paths: string[], destDir: string, ctx: JobContext): Promise<{ warnings: string[]; missing: string[] }> {
    const files = paths.filter((p) => p && !p.endsWith('/'));
    const missing: string[] = [];
    if (files.length === 0) return { warnings: [], missing };
    await this.connect(ctx);
    await mkdir(destDir, { recursive: true, mode: 0o700 });
    const notCopied = async (list: readonly string[]): Promise<string[]> => {
      const out: string[] = [];
      for (const p of list) if (!(await lstat(path.join(destDir, p)).catch(() => undefined))) out.push(p);
      return out;
    };
    await this.downloadList(files, destDir, ctx);
    const left = await notCopied(files);
    if (left.length > 0) {
      // Gone from the remote (missing), or copied once more: one missing entry can make an openrsync sender
      // skip others.
      const states = await this.remoteStates(left, ctx, 'backup');
      const retry = left.filter((p) => ['file', 'symlink', 'other'].includes(states.get(p) ?? 'none'));
      const again = new Set(retry);
      missing.push(...left.filter((p) => !again.has(p)));
      if (retry.length > 0) {
        await this.downloadList(retry, destDir, ctx);
        const [failed] = await notCopied(retry);
        if (failed !== undefined) {
          throw new NavetteError('SYNC_BACKUP_FAILED', `Could not back up ${failed} from ${this.label}: stopped before changing anything`, {
            details: { path: failed },
          });
        }
      }
      if (missing.length > 0) ctx.info(`${missing.length} file(s) to back up no longer exist on ${this.label}`);
    }
    return { warnings: [], missing };
  }

  /** The `backup` step: `--progress` makes a moving download print (its lines are progress, never logged). */
  private async downloadList(files: readonly string[], destDir: string, ctx: JobContext): Promise<void> {
    const list = path.join(await this.scratchDir(), `files-from-${randomBytes(4).toString('hex')}`);
    await writeFile(list, filesFromList(files), { mode: 0o600 });
    try {
      await this.rsyncStep(
        'backup',
        ['-lptz', '--progress', '--from0', `--files-from=${list}`, '-e', this.remoteShell(), this.remoteSpec(this.endpoint.root + '/'), destDir.replace(/\/+$/, '') + '/'],
        ctx,
        { okExitCodes: [0, 23, 24] },
      );
    } catch (err) {
      throw this.rsyncError(err, 'Downloading remote files for the backup failed');
    } finally {
      await rm(list, { force: true });
    }
  }

  async dbTables(ctx: JobContext): Promise<DbTableInfo[]> {
    // --all-tables: exactly what a full `wp db export` contains (plugin and unprefixed tables too).
    await this.connect(ctx);
    const command = remoteWpCommand(this.endpoint, ['db', 'size', '--tables', '--all-tables', '--size_format=b', '--format=json']);
    const res = await this.stepRun('probe', command, ctx, { stdoutLevel: 'debug', logCommand: false });
    return parseDbSizeJson(res.stdout);
  }

  async dbExport(destFile: string, ctx: JobContext, opts: RemoteDbExportOptions = {}): Promise<void> {
    await this.connect(ctx);
    const strategy = this.opts.dbExportStrategy ?? 'auto';
    if (strategy !== 'file') {
      // --replace (mysqldump): REPLACE INTO, see fileExport.
      const args = ['db', 'export', '-', '--replace', ...exportTableArgs(opts)];
      ctx.info('Streaming remote database export (wp db export | gzip)');
      try {
        await this.streamExport(remoteCommand([...remoteWpWords(this.endpoint, args), '|', 'gzip', '-c']), destFile, ctx);
        return;
      } catch (err) {
        // A stalled export is no restricted shell: no second (as long) attempt through a file.
        if (ctx.signal.aborted || strategy === 'stream' || isStepTimeout(err)) throw err;
        ctx.warn(`Streaming export failed (${err instanceof Error ? err.message.split('\n')[0] : String(err)}); retrying through a temporary file`);
      }
    }
    await this.fileExport(destFile, ctx, opts);
  }

  /** The `db-export` step: every byte of the dump (or of stderr) is progress. */
  private async streamExport(command: string, destFile: string, ctx: JobContext): Promise<void> {
    await mkdir(path.dirname(destFile), { recursive: true, mode: 0o700 });
    const sink = createDumpSink(destFile, { inputGzip: true, outputGzip: true });
    try {
      await this.inStep('db-export', ctx, (s) =>
        Promise.all([this.run(command, ctx, { stdoutTo: sink.input, timeoutMs: undefined, signal: s.signal, onData: () => s.touch() }), sink.done]),
      );
    } catch (err) {
      sink.input.destroy();
      await sink.done.catch(() => undefined);
      await rm(destFile, { force: true });
      throw err;
    }
    if (!sink.sanitizer.complete) {
      await rm(destFile, { force: true });
      throw new NavetteError('DB_EXPORT_INCOMPLETE', 'Remote database export is incomplete (no "Dump completed" trailer)');
    }
    ctx.info(`Remote database exported (${formatBytes(sink.sanitizer.bytes)} of SQL)`);
  }

  /** Fallback for restricted shells: export to a private remote file, rsync it down, delete it. */
  private async fileExport(destFile: string, ctx: JobContext, opts: RemoteDbExportOptions): Promise<void> {
    const dir = await this.privateDir(ctx);
    const remoteFile = `${dir}/navette-${timestamp()}-${randomBytes(3).toString('hex')}.sql`;
    const scratch = await this.scratchDir();
    const localPlain = path.join(scratch, path.basename(remoteFile));
    try {
      await this.ensureRemoteDir(dir, ctx, 'db-export');
      // --replace (mysqldump): REPLACE INTO instead of INSERT, like the push export. While a pull's dump is
      // imported, the live local WordPress can re-create rows (transients) between CREATE TABLE and the data;
      // a plain INSERT would then abort the import with a duplicate key.
      const exportCommand = remoteWpCommand(this.endpoint, ['db', 'export', remoteFile, '--replace', ...exportTableArgs(opts)]);
      await this.inStep('db-export', ctx, async (s) => {
        // The export writes nothing on the wire while it runs: its growing file is the progress.
        const watching = new AbortController();
        const watch = this.watchGrowth(remoteFile, s, watching.signal, ctx);
        try {
          return await this.run(exportCommand, ctx, { timeoutMs: undefined, signal: s.signal, onData: () => s.touch() });
        } finally {
          watching.abort();
          await watch;
        }
      });
      await this.rsyncStep('db-export', ['-tz', '--progress', '-e', this.remoteShell(), this.remoteSpec(remoteFile), localPlain], ctx, {
        okExitCodes: [0],
      });
      const { complete, bytes } = await sanitizeDumpFile(localPlain, destFile, { outputGzip: true });
      if (!complete) {
        await rm(destFile, { force: true });
        throw new NavetteError('DB_EXPORT_INCOMPLETE', 'Remote database export is incomplete (no "Dump completed" trailer)');
      }
      ctx.info(`Remote database exported through ${remoteFile} (${formatBytes(bytes)} of SQL)`);
    } finally {
      await rm(localPlain, { force: true });
      await this.removeRemote(remoteFile, ctx);
    }
  }

  /**
   * The `db-import` step: the upload counts time without progress (`--progress`); the remote `wp db import`
   * says nothing while it runs, so it gets a fixed ceiling of at least 6 h that grows with the dump
   * (sshImportBudgetMs) and a heartbeat line every minute. Whatever ends the import once it started is past
   * the point of no return and says the database may be partially imported (`details.importStarted`, see
   * importInterrupted): its ceiling (SYNC_STEP_TIMEOUT), a dropped link or a killed ssh client, WP-CLI's own
   * error (DB_IMPORT_FAILED).
   */
  async dbImport(srcFile: string, ctx: JobContext): Promise<void> {
    await this.connect(ctx);
    const dir = await this.privateDir(ctx);
    const remoteFile = `${dir}/navette-${timestamp()}-${randomBytes(3).toString('hex')}.sql`;
    const bytes = (await stat(srcFile)).size;
    try {
      await this.ensureRemoteDir(dir, ctx, 'db-import');
      ctx.info(`Uploading database to ${remoteFile}`);
      await this.rsyncStep('db-import', ['-tz', '--progress', '-e', this.remoteShell(), srcFile, this.remoteSpec(remoteFile)], ctx, {
        okExitCodes: [0],
        capture: false,
      });
      ctx.throwIfCancelled();
      // Point of no return: an interrupted import would leave the remote DB half-written, so the import
      // itself is not cancellable (cancel takes effect once it finishes).
      ctx.info('Importing database on the remote (cannot be cancelled once started)');
      try {
        // A fixed ceiling of at least 6 h (sshImportBudgetMs): `wp db import` says nothing while it runs.
        await this.stepRun('db-import', remoteWpCommand(this.endpoint, ['db', 'import', remoteFile]), ctx, {
          cancellable: false,
          ms: sshImportBudgetMs(this.stepMs('db-import'), bytes, this.opts.importMinCeilingMs),
          idle: false,
          heartbeat: 'importing the database on the remote',
        });
      } catch (err) {
        // Past the point of no return: never a bare error (the engine adds the database backup).
        throw this.importInterrupted(err, ctx);
      }
    } finally {
      await this.removeRemote(remoteFile, ctx);
    }
  }

  /**
   * The error of a remote `wp db import` that did not finish once started (dbImport): the database may be
   * partially imported (`details.importStarted`; the engine adds the database backup). Its ceiling: the
   * SYNC_STEP_TIMEOUT with that report. ssh ending on its own failure (exit 255: the link dropped and the
   * keepalive ended it) or killed (no exit code): DB_IMPORT_FAILED, and the import may also still be running
   * (the master is checked before cleanup reuses it). WP-CLI's own error (any other exit code):
   * DB_IMPORT_FAILED. An error that never ran the command (ssh could not start, the transport closed) as is.
   */
  private importInterrupted(err: unknown, ctx: JobContext): unknown {
    const partial = `The database on ${this.label} may be partially imported`;
    const stillRunning = `The import may still be running on ${this.label}: check the site before syncing again`;
    if (isStepTimeout(err)) {
      ctx.warn(stillRunning);
      return new NavetteError('SYNC_STEP_TIMEOUT', `${err.message}. ${partial} (the import may also still be running): check the site before syncing again`, {
        cause: err,
        details: { ...err.details, importStarted: true },
      });
    }
    if (!(err instanceof ExecError) || err.code === 'EXEC_SPAWN_FAILED') return err;
    const exitCode = err.result?.exitCode ?? null;
    const stderr = err.result?.stderr.trim().split('\n').at(-1)?.trim() ?? '';
    if (exitCode === null || exitCode === 255 || err.code !== 'EXEC_NONZERO') {
      this.suspect = true;
      ctx.warn(stillRunning);
      const signal = err.result?.signal;
      const how = exitCode === 255 ? `ssh exit code 255${stderr ? `: ${stderr}` : ''}` : exitCode === null && signal ? `ssh ended by ${signal}` : firstLine(err);
      return new NavetteError(
        'DB_IMPORT_FAILED',
        `The ssh connection to ${this.label} ended during the database import (${how}). ${partial} (the import may also still be running): check the site before syncing again`,
        { cause: err, details: { importStarted: true } },
      );
    }
    return new NavetteError(
      'DB_IMPORT_FAILED',
      `The database import on ${this.label} failed (exit code ${exitCode}${stderr ? `: ${stderr}` : ''}). ${partial}: check the site before syncing again`,
      { cause: err, details: { importStarted: true } },
    );
  }

  async flushCaches(ctx: JobContext): Promise<string[]> {
    const warnings: string[] = [];
    const flush = (args: string[]): Promise<ExecResult> => this.stepRun('cache-flush', remoteWpCommand(this.endpoint, args), ctx, { cancellable: false });
    try {
      await flush(['cache', 'flush']);
    } catch (err) {
      warnings.push(`Object cache flush failed: ${firstLine(err)}`);
    }
    if (this.endpoint.hostType === 'wpengine') {
      try {
        await flush(['page-cache', 'flush']);
      } catch (err) {
        warnings.push(`WP Engine page cache flush unavailable (wp page-cache flush): ${firstLine(err)}`);
      }
    }
    for (const w of warnings) ctx.warn(w);
    return warnings;
  }

  /**
   * Remove a remote temp file; never throws, ignores cancellation. After a step timed out it runs over the
   * master only once that answers, else over a fresh connection (cleanupConnection).
   */
  async removeRemote(remoteFile: string, ctx: JobContext | undefined): Promise<void> {
    if (this.closed) return;
    try {
      await this.cleanupConnection(ctx);
      await this.run(remoteCommand(['rm', '-f', remoteFile]), ctx, { cancellable: false, timeoutMs: CLEANUP_TIMEOUT_MS });
    } catch (err) {
      ctx?.warn(`Could not remove remote temp file ${remoteFile}: ${firstLine(err)}`);
    }
  }

  /**
   * Before a cleanup command, when a step timed out since the master last answered: reuse the master only
   * if a round trip over it answers within MASTER_CHECK_MS (or the `connect` budget, if shorter); else stop
   * it (retireMaster), and the cleanup command opens a fresh connection (ControlMaster=auto).
   */
  private async cleanupConnection(ctx: JobContext | undefined): Promise<void> {
    if (!this.suspect) return;
    const connectMs = this.stepMs('connect');
    const ms = connectMs > 0 && Number.isFinite(connectMs) ? Math.min(connectMs, MASTER_CHECK_MS) : MASTER_CHECK_MS;
    try {
      await this.run('echo navette-ok', undefined, { cancellable: false, timeoutMs: ms, logCommand: false, capture: false });
      this.suspect = false;
      ctx?.debug(`The ssh connection to ${this.label} still answers: cleaning up over it`);
    } catch {
      ctx?.info(`The ssh connection to ${this.label} no longer answers: cleaning up over a fresh connection`);
      await this.retireMaster();
    }
  }

  /**
   * Stop the current ssh master, if any (`ssh -O exit`, then its socket is removed), and move to a new
   * control path: the next command opens a fresh connection.
   */
  private async retireMaster(): Promise<void> {
    const old = this.controlPath;
    const args = this.sshArgs(old);
    this.controlPath = this.newControlPath();
    this.suspect = false;
    try {
      await access(old);
    } catch {
      return; // no master there
    }
    await exec(this.sshPath(), [...args, '-O', 'exit', '--', sshDestination(this.endpoint)], {
      logCommand: false,
      timeoutMs: 5_000,
      okExitCodes: [0, 255],
    }).catch(() => undefined);
    await rm(old, { force: true }).catch(() => undefined);
  }

  /**
   * While a remote command writes `remoteFile`: its size, polled over the master (`wc -c`, at most every
   * EXPORT_POLL_MS), restarts the step's countdown whenever it grew. Failed polls (no file yet, no `wc`) are
   * ignored: the step then counts as before. Resolves once `stop` aborts.
   */
  private async watchGrowth(remoteFile: string, s: StepRun, stop: AbortSignal, ctx: JobContext): Promise<void> {
    const budget = this.stepMs('db-export');
    const every = budget > 0 && Number.isFinite(budget) ? Math.max(50, Math.min(EXPORT_POLL_MS, Math.floor(budget / 4))) : EXPORT_POLL_MS;
    const wait = (): Promise<void> =>
      new Promise((resolve) => {
        const done = (): void => {
          clearTimeout(t);
          stop.removeEventListener('abort', done);
          resolve();
        };
        const t = setTimeout(done, every);
        stop.addEventListener('abort', done, { once: true });
      });
    let last = -1;
    for (;;) {
      if (stop.aborted || s.signal.aborted) return;
      await wait();
      if (stop.aborted || s.signal.aborted) return;
      try {
        const res = await this.run(remoteCommand(['wc', '-c', remoteFile]), ctx, {
          cancellable: false,
          signal: AbortSignal.any([stop, s.signal]),
          timeoutMs: Math.max(every * 2, 1_000),
          logCommand: false,
          log: { log: () => undefined },
        });
        const size = Number.parseInt(res.stdout.trim(), 10);
        if (Number.isFinite(size) && size > last) {
          if (last >= 0) s.touch();
          last = size;
        }
      } catch {
        // no file yet, or no `wc` on a restricted shell: not progress
      }
    }
  }

  private async scratchDir(): Promise<string> {
    const dir = this.opts.tmpDir ?? path.join(tmpdir(), 'navette');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  private rsyncError(err: unknown, what: string): unknown {
    if (err instanceof ExecError && err.code === 'EXEC_NONZERO') {
      const code = err.result?.exitCode ?? null;
      const tail = err.result?.stderr.trim().split('\n').slice(-3).join(' ') ?? '';
      return new NavetteError('RSYNC_FAILED', `${what}: ${describeRsyncExit(code)}${tail ? ` (${tail})` : ''}`, {
        cause: err,
        details: { exitCode: code },
      });
    }
    return err;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (!this.connected) return;
    try {
      await access(this.controlPath);
    } catch {
      return; // master never started or already gone
    }
    await exec(this.sshPath(), [...this.sshArgs(), '-O', 'exit', '--', sshDestination(this.endpoint)], {
      logCommand: false,
      timeoutMs: 15_000,
      okExitCodes: [0, 255],
    }).catch(() => undefined);
    await rm(this.controlPath, { force: true }).catch(() => undefined);
  }
}

/** `--tables=` / `--exclude_tables=` for `wp db export` (table names must be plain remote words). */
export function exportTableArgs(opts: RemoteDbExportOptions): string[] {
  const out: string[] = [];
  const list = (names: readonly string[]): string => {
    for (const n of names) {
      if (n.includes(',')) throw new NavetteError('SSH_UNSAFE_REMOTE_ARG', `Unsupported table name "${n}" (contains a comma)`);
      assertPlainRemoteWord(n, 'table name');
    }
    return names.join(',');
  };
  if (opts.tables?.length) out.push(`--tables=${list(opts.tables)}`);
  if (opts.excludeTables?.length) out.push(`--exclude_tables=${list(opts.excludeTables)}`);
  return out;
}

/** LocalPaths.state of every path (a few lstat calls in flight at a time), by path. */
async function localStatesOf(local: LocalPaths, paths: readonly string[], signal: AbortSignal): Promise<Map<string, PathState>> {
  const out = new Map<string, PathState>();
  for (let i = 0; i < paths.length; i += LOCAL_STAT_CONCURRENCY) {
    signal.throwIfAborted();
    const chunk = paths.slice(i, i + LOCAL_STAT_CONCURRENCY);
    const states = await Promise.all(chunk.map((p) => local.state(p)));
    chunk.forEach((p, j) => out.set(p, states[j]!));
  }
  return out;
}

function firstLine(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const stderr = err instanceof ExecError ? err.result?.stderr.trim().split('\n').slice(-1)[0] : undefined;
  return stderr || msg.split('\n')[0] || msg;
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
