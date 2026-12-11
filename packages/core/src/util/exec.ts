import { spawn } from 'node:child_process';
import type { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { NavetteError } from '../errors.js';
import type { LogSink } from '../jobs/job.js';
import type { LogLevel } from '../jobs/events.js';
import { LineSplitter } from './lines.js';
import { createRedactor } from './redact.js';

export interface ExecOptions {
  cwd?: string;
  /** Extra environment variables (merged over process.env unless `inheritEnv` is false). */
  env?: Record<string, string | undefined>;
  inheritEnv?: boolean;
  /** Kill the process (SIGTERM, then SIGKILL after `killGraceMs`) after this many ms. */
  timeoutMs?: number;
  signal?: AbortSignal;
  killGraceMs?: number;
  /** Where stdout/stderr lines and the command line are logged (e.g. a JobContext). */
  log?: LogSink;
  /** Secrets replaced by `***` in logged lines, the logged command and error messages. */
  redact?: ReadonlyArray<string | undefined | null>;
  /** Log the (redacted) command line before running. Default true. */
  logCommand?: boolean;
  stdoutLevel?: LogLevel;
  stderrLevel?: LogLevel;
  /** Data written to stdin, which is then closed. */
  input?: string | Uint8Array;
  /**
   * Pipe raw stdout to this stream instead of logging/capturing it (DB dumps, archives).
   * The stream is ended by exec(), which resolves only once it has finished flushing.
   */
  stdoutTo?: Writable;
  /** Keep stdout/stderr in the result (default true), capped at `maxCaptureBytes` each. */
  capture?: boolean;
  maxCaptureBytes?: number;
  /** Exit codes considered successful. Default [0]. */
  okExitCodes?: readonly number[];
  /** Called for each (unredacted) output line. */
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
  /**
   * Called for each chunk of output, `stdoutTo` included (progress signal: bytes arrive before a line is
   * complete, and a piped stdout gives no lines).
   */
  onData?: (bytes: number, stream: 'stdout' | 'stderr') => void;
  /**
   * Spawn the child in its own process group (`detached`) and signal the whole group on
   * timeout/abort, so grandchildren die too (rsync spawns ssh). Default false.
   */
  killProcessGroup?: boolean;
  /**
   * Settle this many ms after the process exits, with the output read so far, instead of waiting for its
   * stdout/stderr to close (they are then destroyed): a process it left behind outside its group (ssh's
   * ControlPersist master, forked under `-v`) may hold them open for minutes. Not with `stdoutTo`. Default:
   * wait for the pipes to close.
   */
  settleOnExitMs?: number;
}

export interface ExecResult {
  /** Redacted, shell-quoted display form of the command. */
  command: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** Captured output (NOT redacted: callers own this data; never log it unredacted). */
  stdout: string;
  stderr: string;
  durationMs: number;
}

export type ExecErrorCode = 'EXEC_NONZERO' | 'EXEC_TIMEOUT' | 'EXEC_ABORTED' | 'EXEC_SPAWN_FAILED';

export class ExecError extends NavetteError {
  readonly result: ExecResult | undefined;

  constructor(code: ExecErrorCode, message: string, result?: ExecResult, cause?: unknown) {
    super(code, message, cause !== undefined ? { cause } : undefined);
    this.name = code === 'EXEC_ABORTED' ? 'AbortError' : 'ExecError';
    this.result = result;
  }
}

/** Shell-quote one argument for display (never used to run anything). */
export function quoteArg(arg: string): string {
  if (arg === '') return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function formatCommand(cmd: string, args: readonly string[]): string {
  return [cmd, ...args].map(quoteArg).join(' ');
}

/**
 * Run a command without a shell (`spawn(cmd, args)`), streaming output lines to `log`.
 * Rejects with ExecError on non-zero exit, timeout, abort or spawn failure.
 */
export function exec(cmd: string, args: readonly string[] = [], opts: ExecOptions = {}): Promise<ExecResult> {
  const redact = createRedactor(opts.redact ?? []);
  const command = redact(formatCommand(cmd, args));
  const capture = opts.capture ?? true;
  const maxCapture = opts.maxCaptureBytes ?? 16 * 1024 * 1024;
  const okCodes = opts.okExitCodes ?? [0];
  const started = Date.now();

  // debug, not info: raw plumbing for --verbose, not narration a user needs by default (see job-runner.ts).
  if (opts.logCommand ?? true) opts.log?.log('debug', `$ ${command}`, { stream: 'system' });

  return new Promise<ExecResult>((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new ExecError('EXEC_ABORTED', `Aborted before start: ${command}`));
      return;
    }

    const env = opts.inheritEnv === false ? { ...opts.env } : { ...process.env, ...opts.env };
    for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, [...args], {
        cwd: opts.cwd,
        env,
        shell: false,
        stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        detached: opts.killProcessGroup === true,
      });
    } catch (err) {
      reject(new ExecError('EXEC_SPAWN_FAILED', `Failed to start: ${command}: ${String(err)}`, undefined, err));
      return;
    }

    const out = { stdout: '', stderr: '' };
    const sizes = { stdout: 0, stderr: 0 };
    const append = (stream: 'stdout' | 'stderr', line: string): void => {
      if (!capture || sizes[stream] >= maxCapture) return;
      const piece = line + '\n';
      sizes[stream] += Buffer.byteLength(piece);
      out[stream] += piece;
    };
    const makeSplitter = (stream: 'stdout' | 'stderr', level: LogLevel): LineSplitter =>
      new LineSplitter((line) => {
        opts.onLine?.(line, stream);
        append(stream, line);
        opts.log?.log(level, redact(line), { stream });
      });

    const stdoutSplitter = makeSplitter('stdout', opts.stdoutLevel ?? 'info');
    const stderrSplitter = makeSplitter('stderr', opts.stderrLevel ?? 'info');

    let stdoutDone: Promise<void> = Promise.resolve();
    const onData = opts.onData;
    if (onData) {
      // An extra 'data' listener next to pipe() sees every chunk too (and does not change the flow).
      child.stdout!.on('data', (c: Buffer) => onData(c.length, 'stdout'));
      child.stderr!.on('data', (c: Buffer) => onData(c.length, 'stderr'));
    }
    if (opts.stdoutTo) {
      stdoutDone = finished(child.stdout!.pipe(opts.stdoutTo));
      // Awaited on 'close'; it may fail before that (a killed child cuts a gzip stream short): not unhandled.
      stdoutDone.catch(() => undefined);
    } else child.stdout!.on('data', (c: Buffer) => stdoutSplitter.push(c));
    child.stderr!.on('data', (c: Buffer) => stderrSplitter.push(c));

    if (opts.input !== undefined && child.stdin) {
      child.stdin.on('error', () => undefined); // EPIPE if the process exits early
      child.stdin.end(opts.input);
    }

    let reason: 'timeout' | 'abort' | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let exited = false;
    const signalChild = (sig: NodeJS.Signals): void => {
      if (opts.killProcessGroup && child.pid !== undefined) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // group already gone (ESRCH): fall back to the direct child
        }
      }
      if (!exited) child.kill(sig);
    };
    const kill = (why: 'timeout' | 'abort'): void => {
      if (reason) return;
      reason = why;
      signalChild('SIGTERM');
      killTimer = setTimeout(() => signalChild('SIGKILL'), opts.killGraceMs ?? 3000);
      killTimer.unref();
    };
    let drainTimer: NodeJS.Timeout | undefined;
    const timeoutTimer = opts.timeoutMs !== undefined ? setTimeout(() => kill('timeout'), opts.timeoutMs) : undefined;
    const onAbort = (): void => kill('abort');
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = (): void => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (drainTimer) clearTimeout(drainTimer);
      opts.signal?.removeEventListener('abort', onAbort);
    };

    let ended = false;
    /** Once: on 'close' (the pipes closed), or settleOnExitMs after 'exit'. */
    const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (ended) return;
      ended = true;
      cleanup();
      // Grandchildren still in the group (e.g. ssh after rsync died) must not outlive an abort.
      if (reason && opts.killProcessGroup && child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // nothing left
        }
      }
      stdoutSplitter.end();
      stderrSplitter.end();
      void stdoutDone.then(
        () => settle(exitCode, signal),
        (err: unknown) => {
          reject(new ExecError('EXEC_NONZERO', `Failed writing stdout of: ${command}: ${String(err)}`, undefined, err));
        },
      );
    };

    child.once('exit', (exitCode, signal) => {
      exited = true;
      if (opts.settleOnExitMs !== undefined && !opts.stdoutTo) {
        drainTimer = setTimeout(() => {
          // Whatever still holds the pipes is not this process: stop reading, settle with what came.
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(exitCode, signal);
        }, opts.settleOnExitMs);
      }
    });

    child.once('error', (err) => {
      cleanup();
      reject(new ExecError('EXEC_SPAWN_FAILED', `Failed to start: ${command}: ${redact(err.message)}`, undefined, err));
    });

    child.once('close', (exitCode, signal) => finish(exitCode, signal));

    const settle = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      const result: ExecResult = {
        command,
        exitCode,
        signal,
        stdout: out.stdout,
        stderr: out.stderr,
        durationMs: Date.now() - started,
      };
      if (reason === 'abort') {
        reject(new ExecError('EXEC_ABORTED', `Aborted: ${command}`, result));
      } else if (reason === 'timeout') {
        reject(new ExecError('EXEC_TIMEOUT', `Timed out after ${opts.timeoutMs} ms: ${command}`, result));
      } else if (exitCode === null || !okCodes.includes(exitCode)) {
        const tail = redact(out.stderr.trim().split('\n').slice(-5).join('\n'));
        const how = exitCode === null ? `signal ${signal}` : `exit code ${exitCode}`;
        reject(new ExecError('EXEC_NONZERO', `Command failed (${how}): ${command}${tail ? `\n${tail}` : ''}`, result));
      } else {
        resolve(result);
      }
    };
  });
}
