import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { NavetteError } from '../../errors.js';
import type { JobContext } from '../../jobs/index.js';
import { ExecError, exec } from '../../util/exec.js';
import type { ExecResult } from '../../util/exec.js';
import type { HealthTool, RuntimeHealth } from '../types.js';
import { augmentedPath } from './binaries.js';
import type { BinaryPaths } from './binaries.js';
import type { ExecFn } from './cli.js';

type Problem = RuntimeHealth['problems'][number];

const TOOL_LABEL: Record<HealthTool, string> = { ddev: 'DDEV', docker: 'Docker', mkcert: 'mkcert' };

/** How a tool-check failure should be read: spawn-failed/ENOENT is "absent", everything else but a timeout is "failed". */
function classifyFailure(err: unknown): 'absent' | 'timeout' | 'failed' {
  if (err instanceof ExecError) {
    if (err.code === 'EXEC_TIMEOUT') return 'timeout';
    if (err.code === 'EXEC_SPAWN_FAILED') return 'absent';
    return 'failed'; // EXEC_NONZERO / EXEC_ABORTED
  }
  if (err && typeof err === 'object' && (err as { code?: unknown }).code === 'ENOENT') return 'absent';
  return 'absent'; // not an ExecError at all: treat like today's catch-all (e.g. a plain spawn error)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** First line of a message, trimmed to `maxLen` chars, for a short, safe-to-show problem. */
function firstLineTrimmed(message: string, maxLen = 200): string {
  const line = (message.split('\n')[0] ?? '').trim();
  return line.length > maxLen ? line.slice(0, maxLen) : line;
}

function timedOutProblem(tool: HealthTool): Problem {
  return {
    code: 'CHECK_TIMED_OUT',
    tool,
    message: `${TOOL_LABEL[tool]} did not answer in time, so Navette could not check it. Try again in a moment.`,
  };
}

function checkFailedProblem(tool: HealthTool, err: unknown): Problem {
  return {
    code: 'CHECK_FAILED',
    tool,
    message: `Navette could not check ${TOOL_LABEL[tool]}: ${firstLineTrimmed(errorMessage(err))}`,
  };
}

type Outcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'absent'; err: unknown }
  | { kind: 'timeout'; err: unknown }
  | { kind: 'failed'; err: unknown };

/** Run `attempt` once; on a timeout, run it a second time (same timeout) and return that result either way. */
async function withTimeoutRetry<T>(attempt: () => Promise<T>): Promise<Outcome<T>> {
  const once = async (): Promise<Outcome<T>> => {
    try {
      return { kind: 'ok', value: await attempt() };
    } catch (err) {
      const failure = classifyFailure(err);
      if (failure === 'timeout') return { kind: 'timeout', err };
      if (failure === 'absent') return { kind: 'absent', err };
      return { kind: 'failed', err };
    }
  };
  const first = await once();
  if (first.kind !== 'timeout') return first;
  return once();
}

export function ddevEnv(): Record<string, string | undefined> {
  return { PATH: augmentedPath(process.env.PATH), DDEV_NONINTERACTIVE: 'true', NO_COLOR: '1' };
}

/** `router_http_port` / `router_https_port` from `~/.ddev/global_config.yaml` (DDEV defaults: 80/443). */
export function parseRouterPorts(globalConfigYaml: string): { http: number; https: number } {
  const num = (key: string, dflt: number): number => {
    const m = new RegExp(`^${key}:\\s*["']?(\\d+)["']?`, 'm').exec(globalConfigYaml);
    return m ? Number(m[1]) : dflt;
  };
  return { http: num('router_http_port', 80), https: num('router_https_port', 443) };
}

export async function readRouterPorts(home: string = homedir()): Promise<{ http: number; https: number } | undefined> {
  try {
    return parseRouterPorts(await readFile(path.join(home, '.ddev', 'global_config.yaml'), 'utf8'));
  } catch {
    return undefined;
  }
}

/** Single attempt at `docker info`, told apart as running / down (any failure but a timeout) / timed out. */
async function probeDockerStatus(bins: BinaryPaths, run: ExecFn): Promise<'running' | 'down' | 'timeout'> {
  try {
    await run(bins.docker, ['info', '--format', '{{.ServerVersion}}'], {
      env: ddevEnv(),
      timeoutMs: 20_000,
      capture: false,
      logCommand: false,
    });
    return 'running';
  } catch (err) {
    return classifyFailure(err) === 'timeout' ? 'timeout' : 'down';
  }
}

export async function isDockerRunning(bins: BinaryPaths, run: ExecFn = exec): Promise<boolean> {
  return (await probeDockerStatus(bins, run)) === 'running';
}

/** Default install location for Docker Desktop on macOS. */
export const DEFAULT_DOCKER_APP_PATH = '/Applications/Docker.app';

/**
 * Whether the `docker` binary is actually installed, as distinct from merely not running:
 * `bins.docker` is an absolute path only when `findBinary` already found it executable at a
 * well-known location, so that alone counts as installed; otherwise fall back to `docker
 * --version` through the injected `run` (found via PATH) and finally to the Docker Desktop app
 * bundle existing (its path is an argument so tests don't depend on this Mac).
 */
export async function isDockerInstalled(
  bins: BinaryPaths,
  run: ExecFn = exec,
  appPath: string = DEFAULT_DOCKER_APP_PATH,
): Promise<boolean> {
  if (path.isAbsolute(bins.docker) && (await exists(bins.docker))) return true;
  try {
    await run(bins.docker, ['--version'], { env: ddevEnv(), timeoutMs: 15_000, capture: false, logCommand: false });
    return true;
  } catch {
    return exists(appPath);
  }
}

/** Start Docker Desktop (`open -a Docker`) if needed and wait until `docker info` answers. */
export async function ensureDocker(
  bins: BinaryPaths,
  ctx: JobContext,
  opts: { timeoutMs?: number; run?: ExecFn } = {},
): Promise<void> {
  const run = opts.run ?? exec;
  if (await isDockerRunning(bins, run)) return;
  ctx.info('Docker is not running: starting Docker Desktop');
  await run('open', ['-a', 'Docker'], { log: ctx, timeoutMs: 30_000 });
  const deadline = Date.now() + (opts.timeoutMs ?? 180_000);
  while (Date.now() < deadline) {
    ctx.throwIfCancelled();
    await new Promise((r) => setTimeout(r, 2000));
    if (await isDockerRunning(bins, run)) {
      ctx.info('Docker is up');
      return;
    }
  }
  throw new NavetteError('DOCKER_START_TIMEOUT', 'Docker Desktop did not become ready in time');
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

/** `ddev --version`: "ddev version v1.25.6" -> "v1.25.6". */
export function parseDdevVersion(out: string): string | undefined {
  return /\bv\d+\.\d+\.\d+[\w.-]*/.exec(out)?.[0] ?? /\b\d+\.\d+\.\d+[\w.-]*/.exec(out)?.[0];
}

async function checkDdevTool(bins: BinaryPaths, run: ExecFn): Promise<{ installed: boolean; version?: string; problem?: Problem }> {
  const outcome = await withTimeoutRetry<ExecResult>(() =>
    run(bins.ddev, ['--version'], { env: ddevEnv(), timeoutMs: 20_000, logCommand: false }),
  );
  if (outcome.kind === 'ok') return { installed: true, version: parseDdevVersion(outcome.value.stdout) };
  if (outcome.kind === 'timeout') return { installed: false, problem: timedOutProblem('ddev') };
  if (outcome.kind === 'absent') {
    return {
      installed: false,
      problem: { code: 'DDEV_NOT_INSTALLED', message: 'DDEV is not installed', fix: 'brew install ddev/ddev/ddev' },
    };
  }
  return { installed: false, problem: checkFailedProblem('ddev', outcome.err) };
}

async function checkDockerTool(
  bins: BinaryPaths,
  run: ExecFn,
  dockerAppPath: string | undefined,
): Promise<{ running: boolean; problem?: Problem }> {
  const first = await probeDockerStatus(bins, run);
  const status = first === 'timeout' ? await probeDockerStatus(bins, run) : first;
  if (status === 'running') return { running: true };
  if (status === 'timeout') return { running: false, problem: timedOutProblem('docker') };
  // 'down': docker info exiting non-zero (or the binary being unresolvable) is the normal "daemon down" signal.
  if (await isDockerInstalled(bins, run, dockerAppPath)) {
    return {
      running: false,
      problem: { code: 'DOCKER_NOT_RUNNING', message: 'Docker is not running', fix: 'open -a Docker  (then wait for Docker Desktop to be ready)' },
    };
  }
  return {
    running: false,
    problem: {
      code: 'DOCKER_NOT_INSTALLED',
      message: 'Docker is not installed',
      fix: 'Install Docker Desktop: brew install --cask docker  (then open it once)',
    },
  };
}

/** The mkcert local CA must exist for browsers to trust https://*.ddev.site. */
async function checkMkcertTool(bins: BinaryPaths, run: ExecFn): Promise<{ problem?: Problem }> {
  const outcome = await withTimeoutRetry<ExecResult>(() =>
    run(bins.mkcert, ['-CAROOT'], { env: ddevEnv(), timeoutMs: 15_000, logCommand: false }),
  );
  if (outcome.kind === 'timeout') return { problem: timedOutProblem('mkcert') };
  if (outcome.kind === 'absent') {
    return {
      problem: { code: 'MKCERT_NOT_INSTALLED', message: 'mkcert is not installed (needed for trusted local HTTPS)', fix: 'brew install mkcert' },
    };
  }
  if (outcome.kind === 'failed') return { problem: checkFailedProblem('mkcert', outcome.err) };

  const caroot = outcome.value.stdout.trim().split('\n')[0]?.trim();
  if (!caroot) return {};
  const ok = (await exists(path.join(caroot, 'rootCA.pem'))) && (await exists(path.join(caroot, 'rootCA-key.pem')));
  if (ok) return {};
  return {
    problem: {
      code: 'MKCERT_CA_NOT_TRUSTED',
      message: 'The mkcert local CA is not installed/trusted: browsers will warn on https://*.ddev.site',
      fix: `${bins.mkcert} -install  (asks for your password once)`,
    },
  };
}

export async function checkHealth(
  bins: BinaryPaths,
  home: string = homedir(),
  run: ExecFn = exec,
  opts: { dockerAppPath?: string } = {},
): Promise<RuntimeHealth> {
  const problems: RuntimeHealth['problems'] = [];
  const health: RuntimeHealth = { ok: false, dockerRunning: false, providerInstalled: false, problems };

  // Run the three tool checks in parallel (worst case ~2x the longest timeout, not summed).
  const [ddevResult, dockerResult, mkcertResult] = await Promise.all([
    checkDdevTool(bins, run),
    checkDockerTool(bins, run, opts.dockerAppPath),
    checkMkcertTool(bins, run),
  ]);

  health.providerInstalled = ddevResult.installed;
  if (ddevResult.version) health.providerVersion = ddevResult.version;
  health.dockerRunning = dockerResult.running;

  // Fixed order regardless of which settled first.
  if (ddevResult.problem) problems.push(ddevResult.problem);
  if (dockerResult.problem) problems.push(dockerResult.problem);
  if (mkcertResult.problem) problems.push(mkcertResult.problem);

  const ports = await readRouterPorts(home);
  if (ports) health.routerPorts = ports;

  health.ok = health.providerInstalled && health.dockerRunning && problems.length === 0;
  return health;
}
