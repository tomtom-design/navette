import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { NavetteError } from '../../errors.js';
import type { JobContext } from '../../jobs/index.js';
import { exec } from '../../util/exec.js';
import type { RuntimeHealth } from '../types.js';
import { augmentedPath } from './binaries.js';
import type { BinaryPaths } from './binaries.js';
import type { ExecFn } from './cli.js';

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

export async function isDockerRunning(bins: BinaryPaths, run: ExecFn = exec): Promise<boolean> {
  try {
    await run(bins.docker, ['info', '--format', '{{.ServerVersion}}'], {
      env: ddevEnv(),
      timeoutMs: 20_000,
      capture: false,
      logCommand: false,
    });
    return true;
  } catch {
    return false;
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

export async function checkHealth(bins: BinaryPaths, home: string = homedir(), run: ExecFn = exec): Promise<RuntimeHealth> {
  const problems: RuntimeHealth['problems'] = [];
  const health: RuntimeHealth = { ok: false, dockerRunning: false, providerInstalled: false, problems };

  try {
    const r = await run(bins.ddev, ['--version'], { env: ddevEnv(), timeoutMs: 20_000, logCommand: false });
    health.providerInstalled = true;
    const v = parseDdevVersion(r.stdout);
    if (v) health.providerVersion = v;
  } catch {
    problems.push({ message: 'DDEV is not installed', fix: 'brew install ddev/ddev/ddev' });
  }

  health.dockerRunning = await isDockerRunning(bins, run);
  if (!health.dockerRunning) {
    problems.push({ message: 'Docker is not running', fix: 'open -a Docker  (then wait for Docker Desktop to be ready)' });
  }

  const ports = await readRouterPorts(home);
  if (ports) health.routerPorts = ports;

  // The mkcert local CA must exist for browsers to trust https://*.ddev.site.
  let caroot: string | undefined;
  try {
    const r = await run(bins.mkcert, ['-CAROOT'], { env: ddevEnv(), timeoutMs: 15_000, logCommand: false });
    caroot = r.stdout.trim().split('\n')[0]?.trim();
  } catch {
    problems.push({ message: 'mkcert is not installed (needed for trusted local HTTPS)', fix: 'brew install mkcert' });
  }
  if (caroot) {
    const ok = (await exists(path.join(caroot, 'rootCA.pem'))) && (await exists(path.join(caroot, 'rootCA-key.pem')));
    if (!ok) {
      problems.push({
        message: 'The mkcert local CA is not installed/trusted: browsers will warn on https://*.ddev.site',
        fix: `${bins.mkcert} -install  (asks for your password once)`,
      });
    }
  }

  health.ok = health.providerInstalled && health.dockerRunning && problems.length === 0;
  return health;
}
