import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RUNTIME_STEPS, SiteRegistry } from '@navette/core';
import type { RuntimeChangePlan, Site } from '@navette/core';
import { formatRuntimePlan, runtimeChangeFromFlags } from '../src/commands/runtime.js';
import { runCli } from '../src/program.js';
import type { CliIO } from '../src/io.js';

let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'navette-cli-rtedit-'));
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

function memoryIO(): CliIO & { stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return { out: (t) => out.push(t), err: (t) => err.push(t), env: { NAVETTE_DATA_DIR: dataDir }, stdout: () => out.join('\n'), stderr: () => err.join('\n') };
}

async function addSite(): Promise<Site> {
  const root = path.join(dataDir, 'sites', 'acme');
  const docroot = path.join(root, 'app', 'public');
  await mkdir(docroot, { recursive: true });
  await writeFile(path.join(docroot, 'wp-config.php'), "<?php\ndefine( 'DB_NAME', 'local' );\n");
  return new SiteRegistry({ dataDir }).addSite({
    slug: 'acme',
    name: 'Acme',
    root,
    docroot,
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
  });
}

describe('navette runtime', () => {
  it('documents the change flags', async () => {
    const io = memoryIO();
    await runCli(['runtime', '--help'], io);
    for (const f of ['--php', '--webserver', '--db', '--hostname', '--dry-run', '--json', '--choices', '--revert']) expect(io.stdout()).toContain(f);
  });

  it('turns flags into exactly one change', async () => {
    const site = await addSite();
    expect(runtimeChangeFromFlags(site, { php: '8.3' })).toEqual({ kind: 'php', php: '8.3' });
    expect(runtimeChangeFromFlags(site, { webserver: 'apache-fpm' })).toEqual({ kind: 'php', php: '8.2', webserver: 'apache-fpm' });
    expect(runtimeChangeFromFlags(site, { php: '8.4', webserver: 'nginx-fpm' })).toEqual({ kind: 'php', php: '8.4', webserver: 'nginx-fpm' });
    expect(runtimeChangeFromFlags(site, { db: 'MySQL:8.4' })).toEqual({ kind: 'database', type: 'mysql', version: '8.4' });
    expect(runtimeChangeFromFlags(site, { db: 'mariadb:10.11' })).toEqual({ kind: 'database', type: 'mariadb', version: '10.11' });
    expect(runtimeChangeFromFlags(site, { hostname: 'acme.test' })).toEqual({ kind: 'localUrl', hostname: 'acme.test' });
    expect(() => runtimeChangeFromFlags(site, {})).toThrow(/give a change/);
    expect(() => runtimeChangeFromFlags(site, { php: '8.3', db: 'mysql:8.4' })).toThrow(/one change at a time/);
    expect(() => runtimeChangeFromFlags(site, { db: 'postgres:16' })).toThrow(/--db must be/);
    expect(() => runtimeChangeFromFlags(site, { webserver: 'caddy' })).toThrow(/--webserver must be/);
    expect(() => runtimeChangeFromFlags(site, { php: '8' })).toThrow(/--php must be major.minor/);
  });

  it('--dry-run prints the plan and its blockers; a blocked change is refused before any job', async () => {
    const site = await addSite();
    const io = memoryIO();
    expect(await runCli(['runtime', 'acme', '--php', '8.3', '--dry-run'], io)).toBe(0);
    expect(io.stdout()).toContain('acme: runtime change plan (dry run: nothing was changed)');
    expect(io.stdout()).toContain('Change:    PHP 8.2 (nginx-fpm) → PHP 8.3 (nginx-fpm)');
    expect(io.stdout()).toMatch(/Blocked:\n {2}x acme is not set up in DDEV yet/);
    const json = memoryIO();
    expect(await runCli(['runtime', 'acme', '--db', 'mysql:8.4', '--dry-run', '--json'], json)).toBe(0);
    expect(JSON.parse(json.stdout())).toMatchObject({ siteId: site.id, method: 'export-import', to: { database: { type: 'mysql', version: '8.4' } } });

    const apply = memoryIO();
    expect(await runCli(['runtime', 'acme', '--php', '8.3'], apply)).toBe(1);
    expect(apply.stderr()).toMatch(/refused:[\s\S]*not set up/);
    expect(apply.stderr()).not.toContain('==> ');
    await expect(stat(path.join(site.root, '.ddev'))).rejects.toThrow();
    expect(await runCli(['runtime', '--php', '8.3'], memoryIO())).toBe(1);
  });

  it('formats an admin hostname plan with its pairs, steps and revert steps', () => {
    const plan = {
      siteId: 'x',
      site: { slug: 'acme' },
      change: { kind: 'localUrl', hostname: 'acme.test' },
      from: { php: '8.2', webserver: 'nginx-fpm', database: { type: 'mysql', version: '8.0' }, localUrl: 'https://acme.ddev.site:8443' },
      to: { php: '8.2', webserver: 'nginx-fpm', database: { type: 'mysql', version: '8.0' }, localUrl: 'https://acme.test:8443' },
      requiresAdmin: true,
      searchReplace: [{ from: '//acme.ddev.site:8443', to: '//acme.test:8443', boundary: 'host' }],
      steps: (['snapshot', 'hosts', 'configure', 'restart', 'rewrite', 'verify'] as const).map((id) => ({ id, title: RUNTIME_STEPS[id] })),
      warnings: ['acme.test is not under ddev.site'],
      blockers: [],
    } as unknown as RuntimeChangePlan;
    const text = formatRuntimePlan(plan);
    expect(text).toContain('Change:    https://acme.ddev.site:8443 → https://acme.test:8443');
    expect(text).toContain('Admin:     yes');
    expect(text).toContain('//acme.ddev.site:8443 -> //acme.test:8443 (host boundary)');
    expect(text).toContain('2. Add the hostname to /etc/hosts (administrator password)');
    expect(text).toContain('(revert after a failure: write the previous ddev configuration, restart the site, restore the snapshot)');
    expect(text).toContain('Ready: nothing blocks this change.');
  });
});
