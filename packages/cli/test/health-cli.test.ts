import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DdevRuntime } from '@navette/core';
import type { ExecFn, RuntimeHealth } from '@navette/core';
import { runtimeCliDeps } from '../src/commands/runtime.js';
import { runCli } from '../src/program.js';
import type { CliIO } from '../src/io.js';

let base: string;
let dataDir: string;

function memoryIO(): CliIO & { stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return { out: (t) => out.push(t), err: (t) => err.push(t), env: { NAVETTE_DATA_DIR: dataDir }, stdout: () => out.join('\n'), stderr: () => err.join('\n') };
}

/** DDEV and mkcert unresolvable, docker binary present but its daemon down: deterministic problems, no real Docker/DDEV involved. */
function fakeExec(dockerBin: string): ExecFn {
  return (cmd) => (cmd === dockerBin ? Promise.reject(new Error('docker daemon not running')) : Promise.reject(new Error(`not found: ${cmd}`)));
}

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'navette-cli-health-'));
  dataDir = path.join(base, 'data');
  const home = path.join(base, 'home');
  await mkdir(home, { recursive: true });
  const dockerBin = path.join(base, 'bin', 'docker');
  await mkdir(path.dirname(dockerBin), { recursive: true });
  await writeFile(dockerBin, '#!/bin/sh\n');
  runtimeCliDeps.runtime = () =>
    new DdevRuntime({
      binaries: { ddev: '/no/such/ddev', mkcert: '/no/such/mkcert', docker: dockerBin },
      exec: fakeExec(dockerBin),
      home,
    });
});
afterEach(async () => {
  delete runtimeCliDeps.runtime;
  await rm(base, { recursive: true, force: true });
});

describe('health --json', () => {
  it('includes a code for each problem, and leaves text unchanged', async () => {
    const io = memoryIO();
    expect(await runCli(['health', '--json'], io)).toBe(1); // unhealthy: throws after printing
    const h = JSON.parse(io.stdout()) as RuntimeHealth;
    expect(h.ok).toBe(false);
    const byCode = Object.fromEntries(h.problems.map((p) => [p.code, p]));
    expect(byCode.DDEV_NOT_INSTALLED).toMatchObject({ message: 'DDEV is not installed', fix: 'brew install ddev/ddev/ddev' });
    expect(byCode.DOCKER_NOT_RUNNING).toMatchObject({
      message: 'Docker is not running',
      fix: 'open -a Docker  (then wait for Docker Desktop to be ready)',
    });
    expect(byCode.MKCERT_NOT_INSTALLED).toMatchObject({
      message: 'mkcert is not installed (needed for trusted local HTTPS)',
      fix: 'brew install mkcert',
    });
    expect(byCode.DOCKER_NOT_INSTALLED).toBeUndefined();
    for (const p of h.problems) expect(typeof p.code).toBe('string');
  });

  it('text output (no --json) is unchanged by the new code field', async () => {
    const io = memoryIO();
    expect(await runCli(['health'], io)).toBe(1);
    const text = io.stdout();
    expect(text).toContain('DDEV:    NOT INSTALLED');
    expect(text).toContain('Docker:  NOT RUNNING');
    expect(text).toContain('! DDEV is not installed');
    expect(text).toContain('! Docker is not running');
    expect(text).toContain('! mkcert is not installed (needed for trusted local HTTPS)');
    expect(text).not.toContain('code');
  });
});
