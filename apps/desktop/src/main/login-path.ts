/*
 * The user's login-shell PATH (T94), for host commands that run the user's own tooling (a template's
 * `npm install` with an nvm-installed node, from T76). An app opened from Finder or at login gets launchd's
 * minimal PATH, so main asks the login shell once at startup: zsh or bash (the user's, else /bin/zsh)
 * runs `-ilc` with a fixed command that prints PATH between two markers; only that text is read (profiles
 * may print anything around it) and nothing else of the shell's environment is imported. Spawned without a
 * shell string from user data, stdin closed, a minimal environment, in its own session (no TTY), killed with
 * its process group after LOGIN_PATH_TIMEOUT_MS. Failure or timeout: the process PATH plus Homebrew's
 * folders, with the reason. A launch read that timed out (a busy Mac, a slow profile) is read once more, with
 * LOGIN_PATH_RETRY_TIMEOUT_MS, by the first consumer that needs it (LoginPathCache). process.env.PATH is never
 * changed here: ddev, docker, rsync, ssh and git keep their own resolution. Pure (no Electron import),
 * unit-tested in test/login-path.test.ts.
 */
import { spawn } from 'node:child_process';
import type { SpawnOptions } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import { TOOL_PATHS } from './env.js';
import type { LoginShellPlan } from './launch-mode.js';

/** The launch read's cap. */
export const LOGIN_PATH_TIMEOUT_MS = 3000;
/** The cap of a re-read: after a launch read that timed out (once, by its first consumer) and of Read Again. */
export const LOGIN_PATH_RETRY_TIMEOUT_MS = 15_000;
/** Only letters, digits and `_`: nothing the shell would expand inside double quotes. */
export const LOGIN_PATH_MARKER_START = '__NAVETTE_LOGIN_PATH_START_5c1e__';
export const LOGIN_PATH_MARKER_END = '__NAVETTE_LOGIN_PATH_END_5c1e__';
/** The fixed `-c` command: no user data in it. `${PATH}` braced: the end marker would otherwise extend the name. */
export const LOGIN_PATH_COMMAND = `printf "%s" "${LOGIN_PATH_MARKER_START}\${PATH}${LOGIN_PATH_MARKER_END}"`;
/** Folders kept (after filtering), entries looked at, longest entry, and stdout kept (its tail). */
export const LOGIN_PATH_MAX_DIRS = 64;
const MAX_ENTRIES = 256;
const MAX_DIR_LENGTH = 1024;
const MAX_STDOUT_CHARS = 64 * 1024;
/** After the markers arrived, the shell may finish its logout files for this long before its group is killed. */
const EXIT_GRACE_MS = 1000;
/** Used when the user's shell is neither zsh nor bash (fish, tcsh…) or unknown. */
export const DEFAULT_LOGIN_SHELL = '/bin/zsh';

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f]/;

export interface LoginPath {
  /** Absolute, existing folders, deduplicated, in PATH order (at most LOGIN_PATH_MAX_DIRS). */
  dirs: string[];
  /** `login-shell`: read from the shell; `fallback`: the process PATH plus Homebrew's folders. */
  source: 'login-shell' | 'fallback';
  /** Fallback only: why the shell was not read (display text, no path). */
  reason?: string;
  /** Fallback only: the shell did not answer in time (a longer re-read may succeed). */
  timedOut?: true;
  /** The shell that was asked (`zsh`, `bash`), when one was. */
  shell?: string;
  /** How long it took. */
  ms: number;
}

/** What the resolver needs from a child process (node's ChildProcess; a fake in tests). */
export interface ShellChild {
  readonly pid?: number | undefined;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: 'exit', listener: () => void): this;
  kill(signal?: NodeJS.Signals): boolean;
}

export type SpawnShell = (file: string, args: readonly string[], options: SpawnOptions) => ShellChild;

export interface LoginPathDeps {
  /** Default: node's spawn. */
  spawn?: SpawnShell;
  /** Signal a process group (default `process.kill(-pid, signal)`). */
  killGroup?: (pid: number, signal: NodeJS.Signals) => void;
  /** Default: fs.stat(p).isDirectory(). */
  isDir?: (p: string) => Promise<boolean>;
  /** The process environment: HOME, USER, LOGNAME, SHELL, LANG are read from it (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** The account's login shell, home and name (default os.userInfo()). */
  account?: () => { shell?: string | null; homedir?: string; username?: string };
  timeoutMs?: number;
  now?: () => number;
}

export async function nodeIsDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/** zsh or bash given as an absolute path (the account's shell first, then $SHELL), else /bin/zsh. */
export function loginShellFile(candidates: ReadonlyArray<string | null | undefined>): string {
  for (const c of candidates) {
    if (c && path.isAbsolute(c) && !CONTROL_RE.test(c) && /^(zsh|bash)$/.test(path.basename(c))) return c;
  }
  return DEFAULT_LOGIN_SHELL;
}

/** The PATH printed between the markers (the first end marker, the last start marker before it), or undefined. */
export function parseMarkedPath(stdout: string): string | undefined {
  const end = stdout.indexOf(LOGIN_PATH_MARKER_END);
  if (end < 0) return undefined;
  const start = stdout.lastIndexOf(LOGIN_PATH_MARKER_START, end);
  if (start < 0) return undefined;
  return stdout.slice(start + LOGIN_PATH_MARKER_START.length, end);
}

/** PATH entries kept: absolute, no control character, existing folders, normalized, deduplicated, capped. */
export async function cleanPathDirs(raw: string, isDir: (p: string) => Promise<boolean> = nodeIsDir): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw.split(path.delimiter).slice(0, MAX_ENTRIES)) {
    if (out.length >= LOGIN_PATH_MAX_DIRS) break;
    if (!entry || entry.length > MAX_DIR_LENGTH || CONTROL_RE.test(entry) || !path.isAbsolute(entry)) continue;
    const dir = path.normalize(entry).replace(/(.)\/+$/, '$1');
    if (seen.has(dir)) continue;
    seen.add(dir);
    if (await isDir(dir)) out.push(dir);
  }
  return out;
}

/** Without the login shell: the process PATH, then Homebrew's folders (env.ts), cleaned the same way. */
export async function fallbackLoginPath(
  processPath: string | undefined,
  reason: string,
  deps: Pick<LoginPathDeps, 'isDir' | 'now'> = {},
  ms?: number,
): Promise<LoginPath> {
  const now = deps.now ?? Date.now;
  const t0 = now();
  const dirs = await cleanPathDirs([processPath ?? '', ...TOOL_PATHS].join(path.delimiter), deps.isDir ?? nodeIsDir);
  return { dirs, source: 'fallback', reason, ms: ms ?? now() - t0 };
}

/** The shell's environment: who and where only, plus TERM=dumb (and no oh-my-zsh update check). */
function shellEnv(env: NodeJS.ProcessEnv, shell: string, home: string, user: string): NodeJS.ProcessEnv {
  return {
    HOME: home,
    USER: user,
    LOGNAME: user,
    SHELL: shell,
    TERM: 'dumb',
    ...(env.LANG ? { LANG: env.LANG } : {}),
    // oh-my-zsh would otherwise check for (or prompt about) its own updates at every interactive start.
    DISABLE_AUTO_UPDATE: 'true',
  };
}

type Outcome = { kind: 'path'; raw: string } | { kind: 'fail'; reason: string; timedOut?: true };

/**
 * Ask the login shell for its PATH (see the file comment). Never rejects: any failure gives the fallback
 * with its reason.
 */
export async function resolveLoginPath(deps: LoginPathDeps = {}): Promise<LoginPath> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const isDir = deps.isDir ?? nodeIsDir;
  const timeoutMs = deps.timeoutMs ?? LOGIN_PATH_TIMEOUT_MS;
  const t0 = now();
  let shellName: string | undefined;
  try {
    const account = (deps.account ?? defaultAccount)();
    const shell = loginShellFile([account.shell, env.SHELL]);
    shellName = path.basename(shell);
    const home = env.HOME || account.homedir || '/';
    const user = env.USER || env.LOGNAME || account.username || '';
    const outcome = await runShell(shell, shellEnv(env, shell, home, user), home, timeoutMs, deps);
    if (outcome.kind === 'path') {
      const dirs = await cleanPathDirs(outcome.raw, isDir);
      if (dirs.length) return { dirs, source: 'login-shell', shell: shellName, ms: now() - t0 };
      return fallbackLoginPath(env.PATH, `${shellName} printed no usable folder in PATH`, { isDir }, now() - t0);
    }
    const lp = await fallbackLoginPath(env.PATH, outcome.reason, { isDir }, now() - t0);
    return outcome.timedOut ? { ...lp, timedOut: true } : lp;
  } catch (err) {
    const what = err instanceof Error ? err.message : String(err);
    return fallbackLoginPath(env.PATH, `${shellName ?? 'the login shell'} could not be asked (${what.slice(0, 120)})`, { isDir }, now() - t0);
  }
}

function defaultAccount(): { shell?: string | null; homedir?: string; username?: string } {
  try {
    const u = userInfo();
    return { shell: u.shell, homedir: u.homedir, username: u.username };
  } catch {
    return {};
  }
}

function runShell(shell: string, env: NodeJS.ProcessEnv, cwd: string, timeoutMs: number, deps: LoginPathDeps): Promise<Outcome> {
  const name = path.basename(shell);
  const doSpawn: SpawnShell = deps.spawn ?? ((file, args, options) => spawn(file, [...args], options));
  const killGroup = deps.killGroup ?? ((pid: number, signal: NodeJS.Signals) => process.kill(-pid, signal));
  return new Promise<Outcome>((resolve) => {
    let child: ShellChild;
    try {
      child = doSpawn(shell, ['-ilc', LOGIN_PATH_COMMAND], {
        env,
        cwd,
        // stdin closed (/dev/null), own session and process group: no controlling TTY, killable as a group.
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
        shell: false,
        // No windowsHide: macOS-only (a no-op here), and with detached:true it matches the JADESNOW persistence shape
        // the malware scanner flags (IOC-SPAWN-DETACHED-TRIPLE).
      });
    } catch (err) {
      resolve({ kind: 'fail', reason: `${name} could not start (${errCode(err)})` });
      return;
    }
    let out = '';
    let done = false;
    const alive = () => child.exitCode === null && child.signalCode === null;
    const kill = () => {
      if (child.pid) {
        try {
          killGroup(child.pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    };
    const finish = (outcome: Outcome) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (alive()) {
        if (outcome.kind === 'path') {
          // Its logout files may still run: give them a moment, then end whatever is left of the group.
          const grace = setTimeout(kill, EXIT_GRACE_MS);
          grace.unref?.();
          child.once('exit', () => clearTimeout(grace));
        } else {
          kill();
        }
      }
      resolve(outcome);
    };
    const within = timeoutMs >= 1000 ? `${+(timeoutMs / 1000).toFixed(1)} s` : `${timeoutMs} ms`;
    const timer = setTimeout(() => finish({ kind: 'fail', reason: `${name} did not answer within ${within}`, timedOut: true }), timeoutMs);
    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk: string | Buffer) => {
      if (done) return;
      out += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (out.length > MAX_STDOUT_CHARS) out = out.slice(-MAX_STDOUT_CHARS);
      const raw = parseMarkedPath(out);
      if (raw !== undefined) finish({ kind: 'path', raw });
    });
    // Drained, never read: profiles' warnings are not ours to keep.
    child.stderr?.on('data', () => undefined);
    child.on('error', (err) => finish({ kind: 'fail', reason: `${name} could not start (${errCode(err)})` }));
    child.on('close', (code, signal) => {
      const raw = parseMarkedPath(out);
      if (raw !== undefined) finish({ kind: 'path', raw });
      else finish({ kind: 'fail', reason: `${name} exited without printing PATH (${signal ? `signal ${signal}` : `exit code ${code ?? '?'}`})` });
    });
  });
}

function errCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'error';
}

/** One read of the login PATH, capped at `timeoutMs`. */
export type LoginPathRead = (timeoutMs: number) => Promise<LoginPath>;

/**
 * What main reads for this launch (launch-mode.ts loginShellPlan): the login shell only for `shell`; screenshot mode
 * and background launches get the fallback and never spawn anything (whatever the cap).
 */
export function loginPathReader(plan: LoginShellPlan, deps: LoginPathDeps = {}): LoginPathRead {
  if (plan.kind === 'shell') return (timeoutMs) => resolveLoginPath({ ...deps, timeoutMs });
  const reason = plan.kind === 'fixture' ? 'not read in screenshot mode' : plan.reason;
  return () => fallbackLoginPath((deps.env ?? process.env).PATH, reason, deps);
}

/** Which read produced an answer (main logs each one). */
export type LoginPathReadKind = 'launch' | 're-read' | 'read-again';

export interface LoginPathCacheOptions {
  launchTimeoutMs?: number;
  retryTimeoutMs?: number;
  /** Each answer, as it arrives (main: one log line). */
  onRead?: (lp: LoginPath, kind: LoginPathReadKind) => void;
}

/**
 * The login PATH, read at launch (`start`, LOGIN_PATH_TIMEOUT_MS) and kept. When that read timed out, the first
 * consumer (`get`: Settings › Runtime, hostCommandPath() for a template run) triggers ONE re-read with
 * LOGIN_PATH_RETRY_TIMEOUT_MS, which every other consumer shares while in flight; its answer is kept, even a
 * fallback (no further re-read). `refresh` (Read Again) always reads with the longer cap, sharing one in flight.
 */
export class LoginPathCache {
  /** The answer consumers get: the latest read (launch, re-read or Read Again). */
  private latest: Promise<LoginPath> | undefined;
  /** A read with the longer cap, while in flight. */
  private long: Promise<LoginPath> | undefined;
  /** The one re-read after a timed-out launch read is spent (or made pointless by Read Again). */
  private retried = false;
  private readonly launchTimeoutMs: number;
  private readonly retryTimeoutMs: number;

  constructor(
    private readonly read: LoginPathRead,
    private readonly opts: LoginPathCacheOptions = {},
  ) {
    this.launchTimeoutMs = opts.launchTimeoutMs ?? LOGIN_PATH_TIMEOUT_MS;
    this.retryTimeoutMs = opts.retryTimeoutMs ?? LOGIN_PATH_RETRY_TIMEOUT_MS;
  }

  /** The launch read (main, at startup): started once, never re-read from here. */
  start(): Promise<LoginPath> {
    if (!this.latest) {
      this.latest = this.read(this.launchTimeoutMs);
      void this.latest.then((lp) => this.opts.onRead?.(lp, 'launch'), () => undefined);
    }
    return this.latest;
  }

  /** For a consumer: the kept answer, after the one re-read when the launch read timed out. */
  get(): Promise<LoginPath> {
    const current = this.start();
    if (this.retried) return current;
    return current.then((lp) => {
      // A newer read started while this one ran (the re-read another consumer triggered, Read Again): that one.
      if (this.latest !== current) return this.latest!;
      if (!lp.timedOut || this.retried) return lp;
      this.retried = true;
      return this.longRead('re-read');
    });
  }

  /** Read Again: with the longer cap, sharing a long read already in flight. */
  refresh(): Promise<LoginPath> {
    this.retried = true;
    return this.longRead('read-again');
  }

  private longRead(kind: LoginPathReadKind): Promise<LoginPath> {
    if (this.long) return this.long;
    const p = this.read(this.retryTimeoutMs).finally(() => {
      if (this.long === p) this.long = undefined;
    });
    void p.then((lp) => this.opts.onRead?.(lp, kind), () => undefined);
    this.long = p;
    this.latest = p;
    return p;
  }
}

/** One log line (no folder names): `host command PATH (launch) from the login shell (zsh): 12 folders in 140 ms`. */
export function describeLoginPath(lp: LoginPath, kind: LoginPathReadKind = 'launch'): string {
  const n = `${lp.dirs.length} folder${lp.dirs.length === 1 ? '' : 's'}`;
  return lp.source === 'login-shell'
    ? `host command PATH (${kind}) from the login shell (${lp.shell ?? '?'}): ${n} in ${lp.ms} ms`
    : `host command PATH (${kind}): fallback (${lp.reason ?? 'not read'}): ${n}`;
}
