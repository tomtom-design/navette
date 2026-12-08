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
 */
import { randomBytes } from 'node:crypto';
import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { NavetteError } from '../../errors.js';
import type { JobContext, LogSink } from '../../jobs/index.js';
import type { Environment, SshIdentityMode } from '../../types/index.js';
import { exec, ExecError } from '../../util/exec.js';
import type { ExecOptions, ExecResult } from '../../util/exec.js';
import { isPathInside, tildify } from '../../util/paths.js';
import { createDumpSink, sanitizeDumpFile } from '../../util/sql-dump.js';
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
  buildRsyncArgs,
  countChange,
  describeRsyncExit,
  detectRsync,
  emptyCounts,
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
}

const MARK_JSON = 'NAVETTE_JSON:';
const MARK_HOME = 'NAVETTE_HOME:';
const CLEANUP_TIMEOUT_MS = 60_000;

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

  async planFiles(spec: FileTransferSpec, ctx: JobContext): Promise<FileChangeSet> {
    await this.connect(ctx);
    const rsync = await this.rsync();
    const { source, dest } = this.transferEnds(spec);
    const changes: FileChange[] = [];
    const args = buildRsyncArgs({
      rsync,
      remoteShell: this.remoteShell(),
      source,
      dest,
      filters: spec.filters,
      delete: spec.delete,
      dryRun: true,
    });
    try {
      await this.rsyncExec(args, ctx, {
        capture: false,
        onLine: (line, stream) => {
          if (stream !== 'stdout') return;
          const { change } = parseItemizeLine(line);
          if (change) changes.push(change);
        },
      });
    } catch (err) {
      throw this.rsyncError(err, 'File comparison (dry run) failed');
    }
    return summarizeChanges(changes);
  }

  async transferFiles(spec: FileTransferSpec, ctx: JobContext, opts: { totalBytes?: number } = {}): Promise<FileTransferResult> {
    await this.connect(ctx);
    const rsync = await this.rsync();
    const { source, dest } = this.transferEnds(spec);
    const counts = emptyCounts();
    const progress = new TransferProgress();
    let bytes = 0;
    let logged = 0;
    let lastEmit = 0;
    const LOG_LIMIT = 200;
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

  async downloadFiles(paths: string[], destDir: string, ctx: JobContext): Promise<{ warnings: string[] }> {
    const files = paths.filter((p) => p && !p.endsWith('/'));
    if (files.length === 0) return { warnings: [] };
    await this.connect(ctx);
    await mkdir(destDir, { recursive: true, mode: 0o700 });
    const scratch = await this.scratchDir();
    const list = path.join(scratch, `files-from-${randomBytes(4).toString('hex')}`);
    await writeFile(list, files.join('\0') + '\0', { mode: 0o600 });
    try {
      const res = await this.rsyncExec(
        [
          '-lptz',
          '--from0',
          `--files-from=${list}`,
          '-e',
          this.remoteShell(),
          this.remoteSpec(this.endpoint.root + '/'),
          destDir.replace(/\/+$/, '') + '/',
        ],
        ctx,
        { okExitCodes: [0, 23, 24] },
      );
      return {
        warnings: res.exitCode === 0 ? [] : [`Some remote files could not be backed up (${describeRsyncExit(res.exitCode)})`],
      };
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
