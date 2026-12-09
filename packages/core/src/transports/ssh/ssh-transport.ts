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
 * path re-checked on both sides first, deletions from the explicit list, writes through `rsync
 * --files-from` (see planned.ts); rsync never compares or deletes on its own then.
 */
import { randomBytes } from 'node:crypto';
import { access, lstat, mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { NavetteError } from '../../errors.js';
import type { JobContext, LogSink } from '../../jobs/index.js';
import type { Environment, SshIdentityMode } from '../../types/index.js';
import { exec, ExecError } from '../../util/exec.js';
import type { ExecOptions, ExecResult } from '../../util/exec.js';
import { isPathInside, tildify } from '../../util/paths.js';
import { createDumpSink, sanitizeDumpFile } from '../../util/sql-dump.js';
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
  decideDeletes,
  decideWrites,
  deleteOutcomesSkipped,
  foldPullChanges,
  LocalPaths,
  localSpelling,
  parseRemotePathsOutput,
  remotePathsPhp,
  stripSlash,
} from './planned.js';
import type { DeleteOutcome, PathState, PlannedStates } from './planned.js';
import {
  buildFilesFromArgs,
  buildRsyncArgs,
  countChange,
  describeRsyncExit,
  detectRsync,
  emptyCounts,
  filesFromList,
  parseItemizeLine,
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

/** PHP evaluated remotely (and locally) to learn URLs, paths and prefix in one round trip. */
export const PROBE_PHP =
  'echo "\\n' +
  MARK_JSON +
  '" . json_encode(array("home" => get_option("home"), "siteurl" => get_option("siteurl"), ' +
  '"abspath" => untrailingslashit(ABSPATH), "prefix" => $GLOBALS["wpdb"]->prefix, ' +
  '"multisite" => is_multisite(), "version" => get_bloginfo("version"))) . "\\n";';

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
  private readonly controlPath: string;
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
    const dir = opts.controlDir ?? path.join(opts.home ?? homedir(), '.navette', 'cm');
    this.controlPath = path.join(dir, randomBytes(5).toString('hex'));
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
  sshArgs(): string[] {
    return buildSshArgs(this.endpoint, {
      controlPath: this.controlPath,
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
      if (cancellable) execOpts.signal = ctx.signal;
    }
    return exec(this.sshPath(), [...this.sshArgs(), '-T', sshDestination(this.endpoint), command], execOpts);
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
      // 90 s: the first connection may wait for a 1Password approval. `echo` is a shell builtin, so it
      // also works on restricted shells (WP Engine gateway).
      await this.run('echo navette-ok', ctx, { timeoutMs: 90_000, stdoutLevel: 'debug', logCommand: false });
    } catch (err) {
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

  async probe(ctx: JobContext, opts: { refresh?: boolean } = {}): Promise<RemoteSiteInfo> {
    if (this.info && !opts.refresh) return this.info;
    await this.connect(ctx);
    const ep = this.endpoint;
    let res: ExecResult;
    try {
      res = await this.run(probeCommand(ep), ctx, { input: PROBE_PHP_FILE, logCommand: false, stdoutLevel: 'debug' });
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
    this.info = {
      home: stripTrailingSlash(probe.home),
      siteUrl: stripTrailingSlash(probe.siteurl),
      absPath: stripTrailingSlash(probe.abspath),
      root: ep.root,
      tablePrefix: probe.prefix,
      multisite: probe.multisite,
      ...(probe.version ? { wpVersion: probe.version } : {}),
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

  private async ensureRemoteDir(dir: string, ctx: JobContext): Promise<void> {
    // WP Engine's _wpeprivate already exists and is protected (and not ours to chmod).
    const mode = this.endpoint.hostType === 'wpengine' ? [] : ['-m', '700'];
    await this.run(remoteCommand(['mkdir', '-p', ...mode, dir]), ctx);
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
   * rsync dry run. Pulls onto a case/normalization-insensitive local disk also list unchanged entries
   * (`-ii`) and get T62's name rules (foldPullChanges): SYNC_NAME_COLLISION before any write, case-only
   * pairs as updates in place with the local spelling.
   */
  async planFiles(spec: FileTransferSpec, ctx: JobContext): Promise<FileChangeSet> {
    await this.connect(ctx);
    const rsync = await this.rsync();
    const { source, dest } = this.transferEnds(spec);
    const fold = spec.direction === 'pull' ? nameFold(this.opts.localNameRules ?? (await localNameRules(spec.localRoot))) : undefined;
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
      itemizeUnchanged: fold !== undefined,
    });
    try {
      await this.rsyncExec(args, ctx, {
        capture: false,
        onLine: (line, stream) => {
          if (stream !== 'stdout') return;
          const { change, entry } = parseItemizeLine(line);
          if (change) changes.push(change);
          if (fold && entry) entries.push(entry);
        },
      });
    } catch (err) {
      throw this.rsyncError(err, 'File comparison (dry run) failed');
    }
    if (spec.direction === 'pull') this.pullSpelling = undefined;
    if (!fold) return summarizeChanges(changes);
    const folded = await foldPullChanges(changes, entries, fold, localSpelling(spec.localRoot, fold), this.label);
    this.pullSpelling = { localRoot: spec.localRoot, sourceOf: folded.sourceOf };
    return summarizeChanges(folded.changes);
  }

  /**
   * With `opts.allowed` (the previewed plan, as the sync engine always passes it): exactly those changes,
   * re-checked first (transferPlanned). Without it: rsync compares and applies on its own (`--delete` when
   * `spec.delete`).
   */
  async transferFiles(spec: FileTransferSpec, ctx: JobContext, opts: FileTransferOptions = {}): Promise<FileTransferResult> {
    await this.connect(ctx);
    if (opts.allowed) return this.transferPlanned(spec, ctx, opts.allowed, opts.totalBytes);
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
      filters: spec.filters,
      delete: spec.delete,
      progress: true,
      ...(this.opts.extraRsyncArgs ? { extra: this.opts.extraRsyncArgs } : {}),
    });
    const warnings: string[] = [];
    ctx.progress(0, opts.totalBytes, { unit: 'bytes' });
    let res: ExecResult;
    try {
      res = await this.rsyncExec(args, ctx, {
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
   * Apply exactly the planned changes (`allowed`: FileChange paths, destination spelling):
   * 1. every planned path is checked again on both sides (local lstat, the remote helper in batches); a
   *    change that no longer applies is skipped and reported (planned.ts decideDeletes / decideWrites);
   * 2. the planned deletions that still apply, from the explicit list, deepest first, a folder only when
   *    empty: fs calls for a pull, the remote helper for a push. Never `rsync --delete`;
   * 3. adds with `--ignore-existing` (an entry that appeared since step 1 is never replaced), then updates,
   *    each through `rsync --files-from` with exactly those paths (no `-r`: rsync discovers nothing else).
   */
  private async transferPlanned(
    spec: FileTransferSpec,
    ctx: JobContext,
    allowed: PlannedFileChanges,
    totalBytes: number | undefined,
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
    const remoteStates = await this.remoteStates(pull ? [...new Set([...writes.map(src), ...allowed.delete])] : all, ctx);
    const localStates = await localStatesOf(local, all, ctx.signal);
    const states: PlannedStates = pull
      ? { source: (p) => remoteStates.get(src(p)) ?? 'none', dest: (p) => localStates.get(p) ?? 'none' }
      : { source: (p) => localStates.get(p) ?? 'none', dest: (p) => remoteStates.get(p) ?? 'none' };

    const skipped: SkippedFileChange[] = [];
    const warnings: string[] = [];
    const counts = emptyCounts();
    let bytes = 0;
    let logged = 0;
    const note = (c: FileChange): void => {
      countChange(counts, c);
      bytes += c.bytes;
      if (logged++ < LOG_LIMIT) ctx.info(`${c.action === 'delete' ? 'deleted' : c.action === 'add' ? 'added' : 'updated'} ${c.path}`);
    };

    // 2. Planned deletions, from the explicit list.
    const del = decideDeletes(allowed, states);
    skipped.push(...del.skipped);
    let deleted: string[] = [];
    if (del.deletes.length > 0) {
      const outcomes = pull ? await local.delete(del.deletes, ctx.signal) : await this.remoteDelete(del.deletes, ctx);
      const r = deleteOutcomesSkipped(del.deletes, outcomes);
      deleted = r.deleted;
      skipped.push(...r.skipped);
      warnings.push(...r.errors);
      for (const p of deleted) note({ path: p, action: 'delete', kind: p.endsWith('/') ? 'dir' : 'file', bytes: 0 });
    }

    // 3. Planned adds (never over an existing entry), then updates: exactly those paths.
    const w = decideWrites(allowed, states, new Set(deleted));
    skipped.push(...w.skipped);
    const progress = new TransferProgress();
    ctx.progress(0, totalBytes, { unit: 'bytes' });
    const destOf = new Map([...w.adds, ...w.updates].map((p) => [stripSlash(src(p)), stripSlash(p)]));
    const onChange = (c: FileChange): void => {
      const d = destOf.get(stripSlash(c.path));
      note(d === undefined ? c : { ...c, path: c.path.endsWith('/') ? `${d}/` : d });
    };
    if (w.adds.length > 0) {
      const r = await this.runFilesFrom(spec, w.adds.map(src), ctx, { ignoreExisting: true, progress, totalBytes, onChange });
      if (r.exitCode === 24) warnings.push('Some source files vanished during the transfer (rsync exit 24)');
      // --ignore-existing left it alone: the destination got an entry there after the check.
      else for (const p of w.adds) if (!p.endsWith('/') && !r.itemized.has(stripSlash(src(p)))) skipped.push({ path: p, action: 'add', kind: 'file', reason: 'exists' });
    }
    if (w.updates.length > 0) {
      const r = await this.runFilesFrom(spec, w.updates.map(src), ctx, { ignoreExisting: false, progress, totalBytes, onChange });
      if (r.exitCode === 24) warnings.push('Some source files vanished during the transfer (rsync exit 24)');
    }
    if (logged > LOG_LIMIT) ctx.info(`... and ${logged - LOG_LIMIT} more file change(s)`);
    ctx.progress(totalBytes ?? progress.bytes, totalBytes, { unit: 'bytes' });
    for (const m of warnings) ctx.warn(m);
    return { counts, bytes, warnings: [...new Set(warnings)], skipped };
  }

  /** One `rsync --files-from` run over `paths` (source spelling); returns the exit code and the itemized paths. */
  private async runFilesFrom(
    spec: FileTransferSpec,
    paths: readonly string[],
    ctx: JobContext,
    o: { ignoreExisting: boolean; progress: TransferProgress; totalBytes: number | undefined; onChange: (c: FileChange) => void },
  ): Promise<{ exitCode: number | null; itemized: Set<string> }> {
    const rsync = await this.rsync();
    const { source, dest } = this.transferEnds(spec);
    const list = path.join(await this.scratchDir(), `files-from-${randomBytes(4).toString('hex')}`);
    await writeFile(list, filesFromList(paths), { mode: 0o600 });
    const itemized = new Set<string>();
    let lastEmit = 0;
    const args = buildFilesFromArgs({
      rsync,
      remoteShell: this.remoteShell(),
      source,
      dest,
      listFile: list,
      ignoreExisting: o.ignoreExisting,
      progress: true,
      ...(this.opts.extraRsyncArgs ? { extra: this.opts.extraRsyncArgs } : {}),
    });
    try {
      const res = await this.rsyncExec(args, ctx, {
        capture: false,
        onLine: (line, stream) => {
          if (stream !== 'stdout') return;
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
          if (entry) itemized.add(stripSlash(entry.path));
          if (change) o.onChange(change);
        },
      });
      return { exitCode: res.exitCode, itemized };
    } catch (err) {
      throw this.rsyncError(err, 'File transfer failed');
    } finally {
      await rm(list, { force: true });
    }
  }

  /** PathState of each remote path (REMOTE_PATHS_PHP `stat`, in batches), by path. */
  private async remoteStates(paths: readonly string[], ctx: JobContext): Promise<Map<string, PathState>> {
    const out = new Map<string, PathState>();
    for (let i = 0; i < paths.length; i += REMOTE_PATHS_BATCH) {
      const chunk = paths.slice(i, i + REMOTE_PATHS_BATCH);
      const answers = parseRemotePathsOutput(await this.remotePaths('stat', chunk, ctx), 'stat', chunk.length);
      chunk.forEach((p, j) => out.set(p, answers[j]!));
    }
    return out;
  }

  /** Delete exactly these remote paths (deepest first; REMOTE_PATHS_PHP `delete`, in batches). */
  private async remoteDelete(paths: readonly string[], ctx: JobContext): Promise<DeleteOutcome[]> {
    const out: DeleteOutcome[] = [];
    for (let i = 0; i < paths.length; i += REMOTE_PATHS_BATCH) {
      const chunk = paths.slice(i, i + REMOTE_PATHS_BATCH);
      out.push(...parseRemotePathsOutput(await this.remotePaths('delete', chunk, ctx), 'delete', chunk.length));
    }
    return out;
  }

  /** Run REMOTE_PATHS_PHP in the remote root (`wp eval-file - --skip-wordpress`, paths on stdin); its stdout. */
  private async remotePaths(op: 'stat' | 'delete', paths: readonly string[], ctx: JobContext): Promise<string> {
    try {
      const res = await this.wp(['eval-file', '-', '--skip-wordpress'], ctx, {
        input: remotePathsPhp(op, paths),
        logCommand: false,
        stdoutLevel: 'debug',
        timeoutMs: 600_000,
      });
      return res.stdout;
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      throw new NavetteError('REMOTE_HELPER_FAILED', `Could not ${op === 'stat' ? 'check' : 'delete'} files on ${this.label}: ${firstLine(err)}`, {
        cause: err,
      });
    }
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
      const states = await this.remoteStates(left, ctx);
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

  private async downloadList(files: readonly string[], destDir: string, ctx: JobContext): Promise<void> {
    const list = path.join(await this.scratchDir(), `files-from-${randomBytes(4).toString('hex')}`);
    await writeFile(list, filesFromList(files), { mode: 0o600 });
    try {
      await this.rsyncExec(
        ['-lptz', '--from0', `--files-from=${list}`, '-e', this.remoteShell(), this.remoteSpec(this.endpoint.root + '/'), destDir.replace(/\/+$/, '') + '/'],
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
    const res = await this.wp(['db', 'size', '--tables', '--all-tables', '--size_format=b', '--format=json'], ctx, {
      stdoutLevel: 'debug',
      logCommand: false,
    });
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
        if (ctx.signal.aborted || strategy === 'stream') throw err;
        ctx.warn(`Streaming export failed (${err instanceof Error ? err.message.split('\n')[0] : String(err)}); retrying through a temporary file`);
      }
    }
    await this.fileExport(destFile, ctx, opts);
  }

  private async streamExport(command: string, destFile: string, ctx: JobContext): Promise<void> {
    await mkdir(path.dirname(destFile), { recursive: true, mode: 0o700 });
    const sink = createDumpSink(destFile, { inputGzip: true, outputGzip: true });
    try {
      await Promise.all([
        this.run(command, ctx, { stdoutTo: sink.input, timeoutMs: 6 * 3600_000 }),
        sink.done,
      ]);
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
      await this.ensureRemoteDir(dir, ctx);
      // --replace (mysqldump): REPLACE INTO instead of INSERT, like the push export. While a pull's dump is
      // imported, the live local WordPress can re-create rows (transients) between CREATE TABLE and the data;
      // a plain INSERT would then abort the import with a duplicate key.
      await this.wp(['db', 'export', remoteFile, '--replace', ...exportTableArgs(opts)], ctx, { timeoutMs: 6 * 3600_000 });
      await this.rsyncExec(['-tz', '-e', this.remoteShell(), this.remoteSpec(remoteFile), localPlain], ctx, {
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

  async dbImport(srcFile: string, ctx: JobContext): Promise<void> {
    await this.connect(ctx);
    const dir = await this.privateDir(ctx);
    const remoteFile = `${dir}/navette-${timestamp()}-${randomBytes(3).toString('hex')}.sql`;
    try {
      await this.ensureRemoteDir(dir, ctx);
      ctx.info(`Uploading database to ${remoteFile}`);
      await this.rsyncExec(['-tz', '--progress', '-e', this.remoteShell(), srcFile, this.remoteSpec(remoteFile)], ctx, {
        okExitCodes: [0],
        capture: false,
      });
      ctx.throwIfCancelled();
      // Point of no return: an interrupted import would leave the remote DB half-written, so the import
      // itself is not cancellable (cancel takes effect once it finishes).
      ctx.info('Importing database on the remote (cannot be cancelled once started)');
      await this.wp(['db', 'import', remoteFile], ctx, { cancellable: false, timeoutMs: 6 * 3600_000 });
    } finally {
      await this.removeRemote(remoteFile, ctx);
    }
  }

  async flushCaches(ctx: JobContext): Promise<string[]> {
    const warnings: string[] = [];
    try {
      await this.wp(['cache', 'flush'], ctx, { cancellable: false });
    } catch (err) {
      warnings.push(`Object cache flush failed: ${firstLine(err)}`);
    }
    if (this.endpoint.hostType === 'wpengine') {
      try {
        await this.wp(['page-cache', 'flush'], ctx, { cancellable: false });
      } catch (err) {
        warnings.push(`WP Engine page cache flush unavailable (wp page-cache flush): ${firstLine(err)}`);
      }
    }
    for (const w of warnings) ctx.warn(w);
    return warnings;
  }

  /** Remove a remote temp file; never throws, ignores cancellation. */
  async removeRemote(remoteFile: string, ctx: JobContext | undefined): Promise<void> {
    if (this.closed) return;
    try {
      await this.run(remoteCommand(['rm', '-f', remoteFile]), ctx, { cancellable: false, timeoutMs: CLEANUP_TIMEOUT_MS });
    } catch (err) {
      ctx?.warn(`Could not remove remote temp file ${remoteFile}: ${firstLine(err)}`);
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
    await exec(this.sshPath(), [...this.sshArgs(), '-O', 'exit', sshDestination(this.endpoint)], {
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
