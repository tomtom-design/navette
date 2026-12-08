import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ADOPT_STEPS, SiteRegistry } from '@navette/core';
import type { AdoptPlan } from '@navette/core';
import { runCli } from '../src/program.js';
import type { CliIO } from '../src/io.js';

let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'navette-cli-rt-'));
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

function memoryIO(): CliIO & { stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return { out: (t) => out.push(t), err: (t) => err.push(t), env: { NAVETTE_DATA_DIR: dataDir }, stdout: () => out.join('\n'), stderr: () => err.join('\n') };
}

describe('runtime commands', () => {
  it('registers health, start, stop, restart, status, wp, db and adopt', async () => {
    const io = memoryIO();
    await runCli(['--help'], io);
    for (const c of ['health', 'start', 'stop', 'restart', 'status', 'wp', 'db', 'adopt']) expect(io.stdout()).toContain(c);
    const db = memoryIO();
    await runCli(['db', '--help'], db);
    for (const c of ['export', 'import', 'snapshot']) expect(db.stdout()).toContain(c);
  });

  it('fails with a clear error for an unknown site', async () => {
    for (const argv of [['start', 'nope'], ['wp', 'nope', '--', 'option', 'get', 'home'], ['db', 'snapshot', 'nope'], ['adopt', 'nope']]) {
      const io = memoryIO();
      expect(await runCli(argv, io)).toBe(1);
      expect(io.stderr()).toMatch(/nope/);
    }
  });

  it('status --all works with an empty registry', async () => {
    const io = memoryIO();
    // either "No sites." or a DDEV error when DDEV is unavailable; it must not crash the process
    const code = await runCli(['status', '--all'], io);
    if (code === 0) expect(io.stdout()).toContain('No sites');
  });

  it('adopt validates --db-source', async () => {
    const io = memoryIO();
    expect(await runCli(['adopt', 'x', '--db-source', 'bogus'], io)).toBe(1);
    expect(io.stderr()).toMatch(/db-source/);
  });

  it('adopt --dry-run prints the copy plan (text and --json) and writes nothing', async () => {
    const root = path.join(dataDir, 'LocalSites', 'acme');
    const sitesRoot = path.join(dataDir, 'sites');
    const docroot = path.join(root, 'app', 'public');
    await mkdir(docroot, { recursive: true });
    await writeFile(path.join(docroot, 'wp-config.php'), "<?php\ndefine( 'DB_NAME', 'local' );\n");
    await mkdir(path.join(root, 'app', 'sql'), { recursive: true });
    await writeFile(path.join(root, 'app', 'sql', 'local.sql'), '-- dump\n');
    await new SiteRegistry({ dataDir }).addSite({
      slug: 'acme',
      name: 'Acme',
      root,
      docroot,
      localUrl: 'https://acme.ddev.site:8443',
      runtime: { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
      importedFrom: { tool: 'local', localSiteId: 'LOCALID', localDomain: 'acme.local' },
    });
    // an empty fake Local dir: no socket, no data dir, so only the stop-time dump is usable
    const localDir = path.join(dataDir, 'Local');
    await mkdir(localDir, { recursive: true });

    // sites root from the environment (never the real default in tests)
    const io = memoryIO();
    io.env.NAVETTE_SITES_ROOT = sitesRoot;
    expect(await runCli(['adopt', 'acme', '--dry-run', '--local-dir', localDir], io)).toBe(0);
    const text = io.stdout();
    expect(text).toContain('Setup:     not-set-up');
    expect(text).toContain(`from:    ${path.join(root, 'app')}`);
    expect(text).toContain(`to:      ${path.join(sitesRoot, 'acme')}/app`);
    expect(text).toMatch(/method: {2}(APFS clone|full copy)/);
    expect(text).toContain('Database:  auto -> dump');
    expect(text).toContain(path.join(sitesRoot, 'acme', '.ddev', 'navette.json'));
    expect(text).toMatch(/acme\.local -> https:\/\/acme\.ddev\.site/);
    expect(text).toContain('Ready: nothing blocks this adopt.');
    for (const title of Object.values(ADOPT_STEPS)) expect(text).toContain(title);

    // --sites-root / --folder; a taken folder is reported with a suggestion
    await mkdir(path.join(dataDir, 'other', 'mine'), { recursive: true });
    const json = memoryIO();
    const argv = ['adopt', 'acme', '--dry-run', '--json', '--db-source', 'socket', '--local-dir', localDir];
    expect(await runCli([...argv, '--sites-root', path.join(dataDir, 'other'), '--folder', 'mine'], json)).toBe(0);
    const plan = JSON.parse(json.stdout()) as AdoptPlan;
    expect(plan).toMatchObject({ slug: 'acme', dbSource: 'socket', dbMethod: null, setup: 'not-set-up', localUntouched: true });
    expect(plan.copy).toMatchObject({ destination: path.join(dataDir, 'other', 'mine'), destinationExists: true, suggestedFolderName: 'mine-2' });
    expect(plan.blockers).toHaveLength(2);

    await expect(stat(path.join(root, '.ddev'))).rejects.toThrow();
    await expect(stat(sitesRoot)).rejects.toThrow();
  });
});
