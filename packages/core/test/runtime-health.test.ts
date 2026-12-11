import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkHealth, ExecError, HEALTH_PROBLEM_CODES } from '../src/index.js';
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

/** A Node-style spawn error (`ENOENT`), as opposed to an `ExecError`. */
function enoentError(message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = 'ENOENT';
  return err;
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

  it('HEALTH_PROBLEM_CODES lists exactly the 7 contract codes', () => {
    expect(HEALTH_PROBLEM_CODES).toEqual([
      'DDEV_NOT_INSTALLED',
      'DOCKER_NOT_INSTALLED',
      'DOCKER_NOT_RUNNING',
      'MKCERT_NOT_INSTALLED',
      'MKCERT_CA_NOT_TRUSTED',
      'CHECK_TIMED_OUT',
      'CHECK_FAILED',
    ]);
  });
});

describe('checkHealth: a check that times out never says "not installed" (T171)', () => {
  it('ddev CHECK_TIMED_OUT when `ddev --version` times out twice, no fix, run called twice', async () => {
    const caroot = path.join(base, 'caroot');
    const okRun = await healthyExec(caroot);
    let calls = 0;
    const run: ExecFn = async (cmd, args = [], opts) => {
      if (cmd === 'ddev') {
        calls++;
        throw new ExecError('EXEC_TIMEOUT', 'Timed out after 20000 ms: ddev --version');
      }
      return okRun(cmd, args, opts);
    };
    const h = await checkHealth(BINS, base, run);
    expect(calls).toBe(2);
    expect(h.providerInstalled).toBe(false);
    const problem = h.problems.find((p) => p.code === 'CHECK_TIMED_OUT' && p.tool === 'ddev');
    expect(problem).toBeDefined();
    expect(problem?.fix).toBeUndefined();
    expect(problem?.message).toBe('DDEV did not answer in time, so Navette could not check it. Try again in a moment.');
    expect(codesOf(h.problems)).not.toContain('DDEV_NOT_INSTALLED');
  });

  it('ddev: timeout then success on retry -> no problem, run called twice', async () => {
    const caroot = path.join(base, 'caroot');
    const okRun = await healthyExec(caroot);
    let calls = 0;
    const run: ExecFn = async (cmd, args = [], opts) => {
      if (cmd === 'ddev') {
        calls++;
        if (calls === 1) throw new ExecError('EXEC_TIMEOUT', 'Timed out after 20000 ms: ddev --version');
      }
      return okRun(cmd, args, opts);
    };
    const h = await checkHealth(BINS, base, run);
    expect(calls).toBe(2);
    expect(h.providerInstalled).toBe(true);
    expect(h.problems).toHaveLength(0);
  });

  it('docker CHECK_TIMED_OUT when `docker info` times out twice, no fix, dockerRunning stays false, run called twice', async () => {
    const caroot = path.join(base, 'caroot');
    const okRun = await healthyExec(caroot);
    let calls = 0;
    const run: ExecFn = async (cmd, args = [], opts) => {
      if (cmd === 'docker' && args[0] === 'info') {
        calls++;
        throw new ExecError('EXEC_TIMEOUT', 'Timed out after 20000 ms: docker info');
      }
      return okRun(cmd, args, opts);
    };
    const missingAppPath = path.join(base, 'no-such-app', 'Docker.app');
    const h = await checkHealth(BINS, base, run, { dockerAppPath: missingAppPath });
    expect(calls).toBe(2);
    expect(h.dockerRunning).toBe(false);
    const problem = h.problems.find((p) => p.code === 'CHECK_TIMED_OUT' && p.tool === 'docker');
    expect(problem).toBeDefined();
    expect(problem?.fix).toBeUndefined();
    expect(problem?.message).toBe('Docker did not answer in time, so Navette could not check it. Try again in a moment.');
    expect(codesOf(h.problems)).not.toContain('DOCKER_NOT_RUNNING');
    expect(codesOf(h.problems)).not.toContain('DOCKER_NOT_INSTALLED');
  });

  it('docker: timeout then success on retry -> no problem, run called twice', async () => {
    const caroot = path.join(base, 'caroot');
    const okRun = await healthyExec(caroot);
    let calls = 0;
    const run: ExecFn = async (cmd, args = [], opts) => {
      if (cmd === 'docker' && args[0] === 'info') {
        calls++;
        if (calls === 1) throw new ExecError('EXEC_TIMEOUT', 'Timed out after 20000 ms: docker info');
      }
      return okRun(cmd, args, opts);
    };
    const h = await checkHealth(BINS, base, run);
    expect(calls).toBe(2);
    expect(h.dockerRunning).toBe(true);
    expect(h.problems).toHaveLength(0);
  });

  it('mkcert CHECK_TIMED_OUT when `mkcert -CAROOT` times out twice, no fix, run called twice', async () => {
    const caroot = path.join(base, 'caroot');
    const okRun = await healthyExec(caroot);
    let calls = 0;
    const run: ExecFn = async (cmd, args = [], opts) => {
      if (cmd === 'mkcert') {
        calls++;
        throw new ExecError('EXEC_TIMEOUT', 'Timed out after 15000 ms: mkcert -CAROOT');
      }
      return okRun(cmd, args, opts);
    };
    const h = await checkHealth(BINS, base, run);
    expect(calls).toBe(2);
    const problem = h.problems.find((p) => p.code === 'CHECK_TIMED_OUT' && p.tool === 'mkcert');
    expect(problem).toBeDefined();
    expect(problem?.fix).toBeUndefined();
    expect(problem?.message).toBe('mkcert did not answer in time, so Navette could not check it. Try again in a moment.');
    expect(codesOf(h.problems)).not.toContain('MKCERT_NOT_INSTALLED');
    expect(codesOf(h.problems)).not.toContain('MKCERT_CA_NOT_TRUSTED');
  });

  it('mkcert: timeout then success on retry -> no problem, run called twice', async () => {
    const caroot = path.join(base, 'caroot');
    const okRun = await healthyExec(caroot);
    let calls = 0;
    const run: ExecFn = async (cmd, args = [], opts) => {
      if (cmd === 'mkcert') {
        calls++;
        if (calls === 1) throw new ExecError('EXEC_TIMEOUT', 'Timed out after 15000 ms: mkcert -CAROOT');
      }
      return okRun(cmd, args, opts);
    };
    const h = await checkHealth(BINS, base, run);
    expect(calls).toBe(2);
    expect(h.problems).toHaveLength(0);
  });

  it('ddev DDEV_NOT_INSTALLED when the spawn error has an ENOENT errno code (unchanged)', async () => {
    const caroot = path.join(base, 'caroot');
    const okRun = await healthyExec(caroot);
    const run: ExecFn = async (cmd, args = [], opts) => {
      if (cmd === 'ddev') throw enoentError('spawn ddev ENOENT');
      return okRun(cmd, args, opts);
    };
    const h = await checkHealth(BINS, base, run);
    expect(codesOf(h.problems)).toEqual(['DDEV_NOT_INSTALLED']);
  });

  it('mkcert MKCERT_NOT_INSTALLED when the spawn error has an ENOENT errno code (unchanged)', async () => {
    const caroot = path.join(base, 'caroot');
    const okRun = await healthyExec(caroot);
    const run: ExecFn = async (cmd, args = [], opts) => {
      if (cmd === 'mkcert') throw enoentError('spawn mkcert ENOENT');
      return okRun(cmd, args, opts);
    };
    const h = await checkHealth(BINS, base, run);
    expect(codesOf(h.problems)).toEqual(['MKCERT_NOT_INSTALLED']);
  });

  it('docker DOCKER_NOT_INSTALLED when the spawn error has an ENOENT errno code and Docker.app is absent (unchanged)', async () => {
    const caroot = path.join(base, 'caroot');
    const okRun = await healthyExec(caroot);
    const run: ExecFn = async (cmd, args = [], opts) => {
      if (cmd === 'docker') throw enoentError('spawn docker ENOENT');
      return okRun(cmd, args, opts);
    };
    const missingAppPath = path.join(base, 'no-such-app', 'Docker.app');
    const h = await checkHealth(BINS, base, run, { dockerAppPath: missingAppPath });
    expect(h.dockerRunning).toBe(false);
    expect(codesOf(h.problems)).toContain('DOCKER_NOT_INSTALLED');
    expect(codesOf(h.problems)).not.toContain('CHECK_FAILED');
  });

  it('ddev CHECK_FAILED when `ddev --version` fails with a non-zero exit, no fix', async () => {
    const caroot = path.join(base, 'caroot');
    const okRun = await healthyExec(caroot);
    const run: ExecFn = async (cmd, args = [], opts) => {
      if (cmd === 'ddev') {
        throw new ExecError('EXEC_NONZERO', 'Command failed (exit code 1): ddev --version\nddev: internal panic\nextra detail line');
      }
      return okRun(cmd, args, opts);
    };
    const h = await checkHealth(BINS, base, run);
    expect(h.providerInstalled).toBe(false);
    const problem = h.problems.find((p) => p.code === 'CHECK_FAILED' && p.tool === 'ddev');
    expect(problem).toBeDefined();
    expect(problem?.fix).toBeUndefined();
    expect(problem?.message).toBe('Navette could not check DDEV: Command failed (exit code 1): ddev --version');
    expect(codesOf(h.problems)).not.toContain('DDEV_NOT_INSTALLED');
  });

  it('mkcert CHECK_FAILED when `mkcert -CAROOT` fails with a non-zero exit, no fix', async () => {
    const caroot = path.join(base, 'caroot');
    const okRun = await healthyExec(caroot);
    const run: ExecFn = async (cmd, args = [], opts) => {
      if (cmd === 'mkcert') {
        throw new ExecError('EXEC_NONZERO', 'Command failed (exit code 1): mkcert -CAROOT\npermission denied');
      }
      return okRun(cmd, args, opts);
    };
    const h = await checkHealth(BINS, base, run);
    const problem = h.problems.find((p) => p.code === 'CHECK_FAILED' && p.tool === 'mkcert');
    expect(problem).toBeDefined();
    expect(problem?.fix).toBeUndefined();
    expect(problem?.message).toBe('Navette could not check mkcert: Command failed (exit code 1): mkcert -CAROOT');
    expect(codesOf(h.problems)).not.toContain('MKCERT_NOT_INSTALLED');
  });

  it('CHECK_FAILED message is trimmed to 200 chars of the first line', async () => {
    const caroot = path.join(base, 'caroot');
    const okRun = await healthyExec(caroot);
    const longLine = 'x'.repeat(250);
    const run: ExecFn = async (cmd, args = [], opts) => {
      if (cmd === 'ddev') throw new ExecError('EXEC_NONZERO', `${longLine}\nsecond line ignored`);
      return okRun(cmd, args, opts);
    };
    const h = await checkHealth(BINS, base, run);
    const problem = h.problems.find((p) => p.code === 'CHECK_FAILED' && p.tool === 'ddev');
    expect(problem?.message).toBe(`Navette could not check DDEV: ${'x'.repeat(200)}`);
  });

  it('docker DOCKER_NOT_RUNNING (not CHECK_FAILED) when `docker info` fails with a non-zero exit, docker resolves via --version', async () => {
    const caroot = path.join(base, 'caroot');
    const okRun = await healthyExec(caroot);
    const run: ExecFn = async (cmd, args = [], opts) => {
      if (cmd === 'docker' && args[0] === 'info') {
        throw new ExecError('EXEC_NONZERO', 'Command failed (exit code 1): docker info\nCannot connect to the Docker daemon');
      }
      return okRun(cmd, args, opts);
    };
    const missingAppPath = path.join(base, 'no-such-app', 'Docker.app');
    const h = await checkHealth(BINS, base, run, { dockerAppPath: missingAppPath });
    expect(h.dockerRunning).toBe(false);
    expect(codesOf(h.problems)).toContain('DOCKER_NOT_RUNNING');
    expect(codesOf(h.problems)).not.toContain('DOCKER_NOT_INSTALLED');
    expect(codesOf(h.problems)).not.toContain('CHECK_FAILED');
  });

  it('keeps problems in order ddev, docker, mkcert even when the checks settle in a different order', async () => {
    const fail = (ms: number, message: string): Promise<ExecResult> =>
      new Promise((_, reject) => setTimeout(() => reject(enoentError(message)), ms));
    // mkcert settles first, then docker, then ddev: the order of problems must not follow settlement order.
    const run: ExecFn = (cmd, args = []) => {
      if (cmd === 'ddev') return fail(30, 'spawn ddev ENOENT');
      if (cmd === 'docker') return fail(20, 'spawn docker ENOENT');
      if (cmd === 'mkcert') return fail(5, 'spawn mkcert ENOENT');
      return Promise.reject(new Error(`unexpected command: ${cmd} ${args.join(' ')}`));
    };
    const missingAppPath = path.join(base, 'no-such-app', 'Docker.app');
    const h = await checkHealth(BINS, base, run, { dockerAppPath: missingAppPath });
    expect(codesOf(h.problems)).toEqual(['DDEV_NOT_INSTALLED', 'DOCKER_NOT_INSTALLED', 'MKCERT_NOT_INSTALLED']);
  });
});
