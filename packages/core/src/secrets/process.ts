/*
 * Running secret tools (`op`, `security`): binary lookup and raw stdout capture.
 * Nothing here logs: callers never pass a LogSink, so neither the command output (the secret)
 * nor stdin (a password being saved) can reach a job log.
 */
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';
import { Writable } from 'node:stream';
import { exec } from '../util/exec.js';
import type { ExecResult } from '../util/exec.js';

export interface SecretToolOptions {
  /** Environment of the child and source of PATH for the lookup (default process.env). */
  env?: NodeJS.ProcessEnv;
  /**
   * Directories searched after PATH (apps started from Finder get a minimal PATH without Homebrew).
   * Tests pass [] so that only their fake binaries can be found.
   */
  fallbackDirs?: readonly string[];
}

/** Absolute path of an executable named `name` (PATH first, then `fallbackDirs`), or undefined. */
export async function findExecutable(name: string, opts: SecretToolOptions & { defaultFallbackDirs: readonly string[] }): Promise<string | undefined> {
  const env = opts.env ?? process.env;
  const dirs = [...(env.PATH ?? '').split(path.delimiter).filter((d) => d && path.isAbsolute(d)), ...(opts.fallbackDirs ?? opts.defaultFallbackDirs)];
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}

const MAX_SECRET_BYTES = 1024 * 1024;

/**
 * Run a tool without logging, returning its raw stdout (not line-normalized, unlike ExecResult.stdout).
 * Rejects with the ExecError of util/exec (stderr tail redacted with `redact`).
 */
export async function runSecretTool(
  bin: string,
  args: readonly string[],
  opts: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number; input?: string; redact?: readonly string[] },
): Promise<{ stdout: string; result: ExecResult }> {
  const chunks: Buffer[] = [];
  let size = 0;
  const sink = new Writable({
    write(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      if (size <= MAX_SECRET_BYTES) chunks.push(chunk);
      cb();
    },
  });
  const result = await exec(bin, args, {
    env: { ...(opts.env ?? process.env) },
    inheritEnv: false,
    logCommand: false,
    stdoutTo: sink,
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.input !== undefined ? { input: opts.input } : {}),
    ...(opts.redact ? { redact: opts.redact } : {}),
    killGraceMs: 1000,
  });
  return { stdout: Buffer.concat(chunks).toString('utf8'), result };
}

/** First meaningful stderr line, without op's `[ERROR] 2024/01/01 12:00:00` prefix. */
export function firstErrorLine(stderr: string): string {
  const line = stderr
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l !== '');
  return (line ?? '').replace(/^\[ERROR\]\s+\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}:\d{2}\s+/, '').slice(0, 300);
}
