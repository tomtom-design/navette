import { execFile } from 'node:child_process';
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/program.js';
import type { CliIO } from '../src/io.js';
import { createLocalFixture } from '../../core/test/fixtures/local-fixture.js';
import type { LocalFixture } from '../../core/test/fixtures/local-fixture.js';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'bin.js');

let fx: LocalFixture;
let dataDir: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  fx = await createLocalFixture();
  dataDir = path.join(fx.base, 'navette-data');
  env = { NAVETTE_DATA_DIR: dataDir, NAVETTE_LOCAL_DIR: fx.localDir, NAVETTE_LOCAL_LOGS_DIR: fx.logsDir };
});
afterEach(async () => {
  await rm(fx.base, { recursive: true, force: true });
});

function memoryIO(): CliIO & { stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return { out: (t) => out.push(t), err: (t) => err.push(t), env, stdout: () => out.join('\n'), stderr: () => err.join('\n') };
}

describe('navette CLI (in-process)', () => {
  it('lists no sites on an empty registry without creating files', async () => {
    const io = memoryIO();
    expect(await runCli(['sites', 'list'], io)).toBe(0);
    expect(io.stdout()).toContain('No sites');
    await expect(readdir(dataDir)).rejects.toThrow();
  });

  it('import local --dry-run prints the plan and writes nothing', async () => {
    const io = memoryIO();
    expect(await runCli(['import', 'local', '--dry-run'], io)).toBe(0);
    const out = io.stdout();
    expect(out).toMatch(/acme-corp\s+Acme Corp\s+8\.3\s+mysql 8\.0\s+nginx\s+production=acmeprod, staging=acmestg\s+create/);
    expect(out).toMatch(/gamma .*development=\?/);
    expect(out).toContain('dry run: nothing written');
    expect(out).toContain('4 site(s): 4 to create');
    await expect(readdir(dataDir)).rejects.toThrow();
  });

  it('import local --dry-run --json emits the plan as JSON', async () => {
    const io = memoryIO();
    expect(await runCli(['import', 'local', '--dry-run', '--json', '--no-logs'], io)).toBe(0);
    const plan = JSON.parse(io.stdout()) as { items: unknown[]; summary: { needsInstall: number }; source: { logFiles: number } };
    expect(plan.items).toHaveLength(4);
    expect(plan.source.logFiles).toBe(0);
    expect(plan.summary.needsInstall).toBe(3);
  });

  it('import local writes the registry; a second import skips; --data-dir overrides the env', async () => {
    const io = memoryIO();
    expect(await runCli(['import', 'local'], io)).toBe(0);
    expect(io.stdout()).toContain('Imported 4 site(s)');

    const list = memoryIO();
    expect(await runCli(['sites', 'list', '--json'], list)).toBe(0);
    const sites = JSON.parse(list.stdout()) as Array<{ slug: string }>;
    expect(sites.map((s) => s.slug).sort()).toEqual(['acme-corp', 'beta-site', 'delta-missing', 'gamma']);

    const again = memoryIO();
    expect(await runCli(['import', 'local', '--json'], again)).toBe(0);
    const res = JSON.parse(again.stdout()) as { created: unknown[]; skipped: unknown[] };
    expect(res.created).toHaveLength(0);
    expect(res.skipped).toHaveLength(4);

    const other = path.join(fx.base, 'other-data');
    const io2 = memoryIO();
    expect(await runCli(['--data-dir', other, 'sites', 'list'], io2)).toBe(0);
    expect(io2.stdout()).toContain(path.join(other, 'sites.json'));
  });

  it('returns a non-zero exit code on errors', async () => {
    const io = memoryIO();
    expect(await runCli(['import', 'local', '--dry-run', '--local-dir', path.join(fx.base, 'nope')], io)).toBe(1);
    expect(io.stderr()).toMatch(/sites\.json not found/);
    expect(await runCli(['bogus'], memoryIO())).not.toBe(0);
  });

  it('--verbose is a global flag: listed in --help, and read by commands through the global option (not shadowed by a same-named local one)', async () => {
    const help = memoryIO();
    expect(await runCli(['--help'], help)).toBe(0);
    expect(help.stdout()).toContain('--verbose');

    const plain = memoryIO();
    expect(await runCli(['import', 'local', '--dry-run'], plain)).toBe(0);
    expect(plain.stdout()).not.toContain('install acmeprod');

    const verbose = memoryIO();
    expect(await runCli(['import', 'local', '--dry-run', '--verbose'], verbose)).toBe(0);
    expect(verbose.stdout()).toContain('install acmeprod');
  });
});

describe('navette CLI (built bin)', () => {
  it('runs end to end via node dist/bin.js', async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [BIN, 'import', 'local', '--dry-run'], {
      env: { ...process.env, ...env },
    });
    expect(stdout).toContain('acme-corp');
    expect(stdout).toContain('production=acmeprod');
  });
});
