/*
 * Running git and gh for git deploys: spawn through util/exec (never a shell), no interactive prompts,
 * C locale so error messages can be recognized.
 */
import type { LogSink } from '../jobs/job.js';
import type { LogLevel } from '../jobs/events.js';
import { findExecutable } from '../secrets/process.js';
import { exec } from '../util/exec.js';
import type { ExecResult } from '../util/exec.js';

/** Where Homebrew installs gh: apps started from Finder get a PATH without these. */
export const GH_DEFAULT_DIRS: readonly string[] = ['/opt/homebrew/bin', '/usr/local/bin'];

export interface DeployToolOptions {
  /** Environment of git/gh (merged over process.env) and the PATH searched for gh. */
  processEnv?: NodeJS.ProcessEnv;
  /** git binary (default `git`). */
  git?: string;
  /** gh binary (default: `gh` looked up on PATH, then GH_DEFAULT_DIRS). */
  gh?: string;
  /** Directories searched for gh after PATH (default GH_DEFAULT_DIRS; tests pass []). */
  fallbackDirs?: readonly string[];
}

/** Only the tool options of a larger options object (never spreads unrelated fields into child processes). */
export function deployTools(opts: DeployToolOptions): DeployToolOptions {
  const t: DeployToolOptions = {};
  if (opts.processEnv) t.processEnv = opts.processEnv;
  if (opts.git) t.git = opts.git;
  if (opts.gh) t.gh = opts.gh;
  if (opts.fallbackDirs) t.fallbackDirs = opts.fallbackDirs;
  return t;
}

export interface RunOptions {
  log?: LogSink;
  signal?: AbortSignal;
  timeoutMs?: number;
  logCommand?: boolean;
  stdoutLevel?: LogLevel;
  stderrLevel?: LogLevel;
  /** Signal the whole process group on abort/timeout (git push spawns ssh). */
  killProcessGroup?: boolean;
}

/** `git -C <dir> <args...>` (no terminal prompts, C locale). */
export function runGit(dir: string, args: readonly string[], tools: DeployToolOptions, opts: RunOptions = {}): Promise<ExecResult> {
  return exec(tools.git ?? 'git', ['-C', dir, ...args], {
    env: { ...tools.processEnv, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    ...(opts.log ? { log: opts.log } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    logCommand: opts.log !== undefined && (opts.logCommand ?? true),
    stdoutLevel: opts.stdoutLevel ?? 'debug',
    stderrLevel: opts.stderrLevel ?? 'debug',
    timeoutMs: opts.timeoutMs ?? 120_000,
    ...(opts.killProcessGroup ? { killProcessGroup: true } : {}),
  });
}

/** Absolute path of gh, or undefined when it is not installed. */
export async function findGh(tools: DeployToolOptions): Promise<string | undefined> {
  if (tools.gh) return tools.gh;
  return findExecutable('gh', {
    ...(tools.processEnv ? { env: tools.processEnv } : {}),
    ...(tools.fallbackDirs ? { fallbackDirs: tools.fallbackDirs } : {}),
    defaultFallbackDirs: GH_DEFAULT_DIRS,
  });
}

/** Run gh (no prompts, no update notifier, no colors). */
export function runGh(bin: string, args: readonly string[], tools: DeployToolOptions, opts: RunOptions = {}): Promise<ExecResult> {
  return exec(bin, args, {
    env: { ...tools.processEnv, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1', CLICOLOR: '0' },
    ...(opts.log ? { log: opts.log } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    logCommand: opts.log !== undefined && (opts.logCommand ?? true),
    stdoutLevel: opts.stdoutLevel ?? 'debug',
    stderrLevel: opts.stderrLevel ?? 'debug',
    timeoutMs: opts.timeoutMs ?? 60_000,
  });
}

/** Messages of the gh problems (plan blockers start with this). */
export const GH_PROBLEM_PREFIX = 'The GitHub CLI (gh)';

/**
 * gh binary when it is installed and logged in to github.com, else why it cannot be used.
 * `gh auth status` output is never logged (it describes the token).
 */
export async function checkGh(tools: DeployToolOptions, signal?: AbortSignal): Promise<{ bin: string; problem?: undefined } | { bin?: undefined; problem: string }> {
  const notInstalled = `${GH_PROBLEM_PREFIX} is not installed: install it (brew install gh), then run gh auth login`;
  const bin = await findGh(tools);
  if (!bin) return { problem: notInstalled };
  try {
    await runGh(bin, ['auth', 'status', '--active', '--hostname', 'github.com'], tools, { ...(signal ? { signal } : {}), timeoutMs: 30_000 });
    return { bin };
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === 'EXEC_ABORTED') throw err;
    if (code === 'EXEC_SPAWN_FAILED') return { problem: notInstalled };
    return { problem: `${GH_PROBLEM_PREFIX} is not logged in to github.com: run gh auth login` };
  }
}
