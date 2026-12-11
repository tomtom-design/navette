import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkHealth, HEALTH_PROBLEM_CODES } from '../src/index.js';
import type { BinaryPaths, ExecFn, ExecOptions, ExecResult, HealthProblemCode } from '../src/index.js';

let base: string;
beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'navette-health-'));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const BINS: BinaryPaths = { ddev: 'ddev', mkcert: 'mkcert', docker: 'docker' };

/** Fake runner: `handler` returns stdout per (cmd, args), or throws to fail that call. */
function fakeExec(handler: (cmd: string, args: readonly string[]) => string) {
  const fn: ExecFn = (cmd, args = [], _opts: ExecOptions = {}) => {
    const stdout = handler(cmd, args);
    const res: ExecResult = { command: cmd, exitCode: 0, signal: null, stdout, stderr: '', durationMs: 1 };
    return Promise.resolve(res);
  };
  return fn;
}

/** Everything succeeds: DDEV, Docker (running) and mkcert (CA trusted) all healthy. */
async function healthyExec(caroot: string): Promise<ExecFn> {
  await mkdir(caroot, { recursive: true });
  await writeFile(path.join(caroot, 'rootCA.pem'), 'cert');
  await writeFile(path.join(caroot, 'rootCA-key.pem'), 'key');
  return fakeExec((cmd, args) => {
    if (cmd === 'ddev') return 'ddev version v1.25.6';
    if (cmd === 'docker' && args[0] === 'info') return '28.0.0';
    if (cmd === 'docker' && args[0] === '--version') return 'Docker version 28.0.0';
    if (cmd === 'mkcert') return `${caroot}\n`;
    throw new Error(`unexpected command: ${cmd} ${args.join(' ')}`);
  });
}

function codesOf(problems: { code?: HealthProblemCode }[]): (HealthProblemCode | undefined)[] {
  return problems.map((p) => p.code);
}

describe('checkHealth problem codes', () => {
  it('a fully healthy system reports ok with no problems', async () => {
    const caroot = path.join(base, 'caroot');
    const run = await healthyExec(caroot);
    const h = await checkHealth(BINS, base, run);
    expect(h.ok).toBe(true);
    expect(h.problems).toHaveLength(0);
  });

  it('DDEV_NOT_INSTALLED when `ddev --version` fails, message unchanged', async () => {
    const caroot = path.join(base, 'caroot');
    const okRun = await healthyExec(caroot);
    const run: ExecFn = async (cmd, args = [], opts) => {
      if (cmd === 'ddev') throw new Error('not found');
      return okRun(cmd, args, opts);
    };
    const h = await checkHealth(BINS, base, run);
    expect(h.providerInstalled).toBe(false);
    const problem = h.problems.find((p) => p.code === 'DDEV_NOT_INSTALLED');
    expect(problem).toBeDefined();
    expect(problem?.message).toBe('DDEV is not installed');
    expect(problem?.fix).toBe('brew install ddev/ddev/ddev');
  });

  it('DOCKER_NOT_INSTALLED when docker is not resolvable and Docker.app is absent', async () => {
    const caroot = path.join(base, 'caroot');
    const okRun = await healthyExec(caroot);
    const run: ExecFn = async (cmd, args = [], opts) => {
      if (cmd === 'docker') throw new Error('command not found');
      return okRun(cmd, args, opts);
    };
    const missingAppPath = path.join(base, 'no-such-app', 'Docker.app');
    const h = await checkHealth(BINS, base, run, { dockerAppPath: missingAppPath });
    expect(h.dockerRunning).toBe(false);
    const problem = h.problems.find((p) => p.code === 'DOCKER_NOT_INSTALLED');
    expect(problem).toBeDefined();
    expect(problem?.message).toBe('Docker is not installed');
    expect(problem?.fix).toBe('Install Docker Desktop: brew install --cask docker  (then open it once)');
    expect(h.problems.some((p) => p.code === 'DOCKER_NOT_RUNNING')).toBe(false);
  });

  it('DOCKER_NOT_RUNNING (not DOCKER_NOT_INSTALLED) when docker resolves via PATH but the daemon is down', async () => {
    const caroot = path.join(base, 'caroot');
    const okRun = await healthyExec(caroot);
    const run: ExecFn = async (cmd, args = [], opts) => {
      if (cmd === 'docker' && args[0] === 'info') throw new Error('daemon down');
      if (cmd === 'docker' && args[0] === '--version') return { command: cmd, exitCode: 0, signal: null, stdout: 'Docker version 28.0.0', stderr: '', durationMs: 1 };
      return okRun(cmd, args, opts);
    };
    const missingAppPath = path.join(base, 'no-such-app', 'Docker.app');
    const h = await checkHealth(BINS, base, run, { dockerAppPath: missingAppPath });
    expect(h.dockerRunning).toBe(false);
    const problem = h.problems.find((p) => p.code === 'DOCKER_NOT_RUNNING');
    expect(problem).toBeDefined();
    expect(problem?.message).toBe('Docker is not running');
    expect(problem?.fix).toBe('open -a Docker  (then wait for Docker Desktop to be ready)');
    expect(h.problems.some((p) => p.code === 'DOCKER_NOT_INSTALLED')).toBe(false);
  });

  it('DOCKER_NOT_RUNNING when the daemon is down but Docker.app exists (docker binary unresolvable)', async () => {
    const caroot = path.join(base, 'caroot');
    const okRun = await healthyExec(caroot);
    const run: ExecFn = async (cmd, args = [], opts) => {
      if (cmd === 'docker') throw new Error('daemon down / not found');
      return okRun(cmd, args, opts);
    };
    const appPath = path.join(base, 'Applications', 'Docker.app');
    await mkdir(appPath, { recursive: true });
    const h = await checkHealth(BINS, base, run, { dockerAppPath: appPath });
    expect(h.dockerRunning).toBe(false);
    expect(codesOf(h.problems)).toContain('DOCKER_NOT_RUNNING');
    expect(codesOf(h.problems)).not.toContain('DOCKER_NOT_INSTALLED');
  });

  it('DOCKER_NOT_RUNNING when bins.docker is an absolute path that exists (already-verified binary), daemon down', async () => {
    const caroot = path.join(base, 'caroot');
    const okRun = await healthyExec(caroot);
    const dockerBin = path.join(base, 'bin', 'docker');
    await mkdir(path.dirname(dockerBin), { recursive: true });
    await writeFile(dockerBin, '#!/bin/sh\n');
    const bins: BinaryPaths = { ...BINS, docker: dockerBin };
    const run: ExecFn = async (cmd, args = [], opts) => {
      if (cmd === dockerBin) throw new Error('daemon down');
      return okRun(cmd, args, opts);
    };
    const missingAppPath = path.join(base, 'no-such-app', 'Docker.app');
    const h = await checkHealth(bins, base, run, { dockerAppPath: missingAppPath });
    expect(h.dockerRunning).toBe(false);
    expect(codesOf(h.problems)).toContain('DOCKER_NOT_RUNNING');
    expect(codesOf(h.problems)).not.toContain('DOCKER_NOT_INSTALLED');
  });

  it('MKCERT_NOT_INSTALLED when `mkcert -CAROOT` fails, message unchanged', async () => {
    const caroot = path.join(base, 'caroot');
    const okRun = await healthyExec(caroot);
    const run: ExecFn = async (cmd, args = [], opts) => {
      if (cmd === 'mkcert') throw new Error('not found');
      return okRun(cmd, args, opts);
    };
    const h = await checkHealth(BINS, base, run);
    const problem = h.problems.find((p) => p.code === 'MKCERT_NOT_INSTALLED');
    expect(problem).toBeDefined();
    expect(problem?.message).toBe('mkcert is not installed (needed for trusted local HTTPS)');
    expect(problem?.fix).toBe('brew install mkcert');
  });

  it('MKCERT_CA_NOT_TRUSTED when the CA root exists but the cert files are missing, message unchanged', async () => {
    const caroot = path.join(base, 'empty-caroot');
    await mkdir(caroot, { recursive: true });
    const run = fakeExec((cmd, args) => {
      if (cmd === 'ddev') return 'ddev version v1.25.6';
      if (cmd === 'docker' && args[0] === 'info') return '28.0.0';
      if (cmd === 'mkcert') return `${caroot}\n`;
      throw new Error(`unexpected command: ${cmd} ${args.join(' ')}`);
    });
    const h = await checkHealth(BINS, base, run);
    const problem = h.problems.find((p) => p.code === 'MKCERT_CA_NOT_TRUSTED');
    expect(problem).toBeDefined();
    expect(problem?.message).toBe('The mkcert local CA is not installed/trusted: browsers will warn on https://*.ddev.site');
    expect(problem?.fix).toBe(`${BINS.mkcert} -install  (asks for your password once)`);
  });

  it('HEALTH_PROBLEM_CODES lists exactly the 5 contract codes', () => {
    expect(HEALTH_PROBLEM_CODES).toEqual([
      'DDEV_NOT_INSTALLED',
      'DOCKER_NOT_INSTALLED',
      'DOCKER_NOT_RUNNING',
      'MKCERT_NOT_INSTALLED',
      'MKCERT_CA_NOT_TRUSTED',
    ]);
  });
});
