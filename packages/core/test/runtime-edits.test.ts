import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  adminHostsArgv,
  applyPairs,
  applyRuntimeChange,
  checkLocalHostname,
  compareVersions,
  DdevRuntime,
  elevateHostsEntry,
  enqueueRuntimeChange,
  exec,
  ExecError,
  executeSync,
  generateConfigYaml,
  hostsHelperPath,
  Job,
  JobManager,
  localHostnameConfig,
  OSASCRIPT,
  planRuntimeChange,
  revertRuntimeChange,
  revertSteps,
  RUNTIME_JOB_KIND,
  RUNTIME_REVERT_STEPS,
  RUNTIME_STEPS,
  runtimeChoicesFor,
  servedLocalUrl,
  SiteRegistry,
  toSiteStatus,
  writeProjectFiles,
} from '../src/index.js';
import type {
  ExecFn,
  ExecOptions,
  ExecResult,
  JobEvent,
  JobSnapshot,
  RuntimeChange,
  RuntimeChangePlan,
  RuntimeChangeResult,
  Site,
} from '../src/index.js';
import { testCtx } from './helpers/ctx.js';
import { dockerPs, reachedAt } from './helpers/ddev-docker.js';
import { gated, holdLockElsewhere, lockHolder, plannedPull } from './helpers/site-lock.js';

let base: string;
let home: string;
let registry: SiteRegistry;
beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'navette-rt-edits-'));
  home = path.join(base, 'home');
  await mkdir(path.join(home, '.ddev'), { recursive: true });
  await writeFile(path.join(home, '.ddev', 'global_config.yaml'), 'router_http_port: "8080"\nrouter_https_port: "8443"\n');
  registry = new SiteRegistry({ dataDir: path.join(base, 'data') });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const wpConfig = (dbName: string): string => `<?php
define( 'DB_NAME', '${dbName}' );
define( 'DB_USER', 'root' );
define( 'DB_PASSWORD', 'root' );
define( 'DB_HOST', 'localhost' );
$table_prefix = 'wp_';
`;

/** A set-up site (Navette's .ddev files written) in the registry. */
async function makeSite(opts: { slug?: string; dbName?: string; setUp?: boolean; localUrl?: string } = {}): Promise<Site> {
  const slug = opts.slug ?? 'acme';
  const root = path.join(base, 'sites', slug);
  const docroot = path.join(root, 'app', 'public');
  await mkdir(docroot, { recursive: true });
  await writeFile(path.join(docroot, 'wp-config.php'), wpConfig(opts.dbName ?? 'local'));
  const site = await registry.addSite({
    slug,
    name: slug,
    root,
    docroot,
    localUrl: opts.localUrl ?? `https://${slug}.ddev.site:8443`,
    runtime: { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
  });
  if (opts.setUp !== false) await writeProjectFiles(site);
  return site;
}

interface World {
  calls: Array<{ cmd: string; args: string[] }>;
  state: 'running' | 'stopped';
  /** WordPress `home` option in the fake database. */
  dbHome: string;
  hosts: Set<string>;
  osascript: 'ok' | 'cancel' | 'fail';
  projects: Array<{ name: string; approot: string }>;
  /** `ddev utility migrate-database` rewrites config.yaml (like DDEV does). */
  migrateRewritesConfig: boolean;
  /** What mysqldump writes. */
  dump: string;
  /** Contents of the files `ddev import-db` was given (gunzipped), in order. */
  imported: string[];
  failOn?: (cmd: string, args: readonly string[]) => boolean;
}

const envelope = (raw: unknown): string => JSON.stringify({ level: 'info', msg: '', raw, time: 't' });

function describeFromConfig(root: string, state: string): Record<string, unknown> {
  const yaml = readFileSync(path.join(root, '.ddev', 'config.yaml'), 'utf8');
  const get = (re: RegExp): string | undefined => re.exec(yaml)?.[1];
  const name = get(/^name:\s*(\S+)/m) ?? 'x';
  const list = (key: string): string[] => {
    const m = new RegExp(`^${key}:\\s*\\[(.*)\\]`, 'm').exec(yaml);
    return m ? (JSON.parse(`[${m[1]}]`) as string[]) : [];
  };
  return {
    name,
    status: state,
    approot: root,
    httpsurl: `https://${name}.ddev.site:8443`,
    httpurl: `http://${name}.ddev.site:8080`,
    router_https_port: '8443',
    hostnames: [`${name}.ddev.site`, ...list('additional_hostnames').map((h) => `${h}.ddev.site`), ...list('additional_fqdns')],
    php_version: get(/^php_version:\s*"([^"]+)"/m),
    webserver_type: get(/^webserver_type:\s*(\S+)/m),
    database_type: get(/^ {2}type:\s*(\S+)/m),
    database_version: get(/^ {2}version:\s*"([^"]+)"/m),
  };
}

/** Apply one `wp search-replace` invocation (literal or --regex) to a string, like WP-CLI does. */
function wpReplace(text: string, args: readonly string[]): string {
  const i = args.indexOf('search-replace');
  const search = args[i + 1]!;
  const replace = args[i + 2]!;
  if (args.includes('--regex')) return text.replace(new RegExp(search, 'g'), replace.split('${0}').join('$&'));
  return text.split(search).join(replace);
}

function fakeWorld(site: Site, init: Partial<World> = {}): { world: World; run: ExecFn } {
  const world: World = {
    calls: [],
    state: 'running',
    dbHome: site.localUrl,
    hosts: new Set(),
    osascript: 'ok',
    projects: [],
    migrateRewritesConfig: true,
    dump: '-- dump\n',
    imported: [],
    ...init,
  };
  const ok = (stdout = '', exitCode = 0): Promise<ExecResult> =>
    Promise.resolve({ command: 'x', exitCode, signal: null, stdout, stderr: '', durationMs: 1 });
  const run: ExecFn = (cmd, args = [], opts: ExecOptions = {}) => {
    world.calls.push({ cmd, args: [...args] });
    if (world.failOn?.(cmd, args)) {
      opts.stdoutTo?.end();
      return Promise.reject(new Error(`boom: ${cmd} ${args.join(' ')}`));
    }
    if (cmd === OSASCRIPT) {
      if (world.osascript === 'cancel' || world.osascript === 'fail') {
        const stderr = world.osascript === 'cancel' ? '0:183: execution error: User canceled. (-128)' : 'execution error: something else (1)';
        const result: ExecResult = { command: cmd, exitCode: 1, signal: null, stdout: '', stderr, durationMs: 1 };
        return Promise.reject(new ExecError('EXEC_NONZERO', `osascript exited with code 1: ${stderr}`, result));
      }
      const host = /ddev-hostname ([a-z0-9.-]+) 127\.0\.0\.1/.exec(args[1] ?? '')?.[1];
      if (host) world.hosts.add(host);
      return ok();
    }
    if (cmd.endsWith('/ddev-hostname')) return ok('', world.hosts.has(args[1]!) ? 0 : 1);
    if (cmd === 'curl') return ok('200');
    // `docker ps`: the project's containers while it runs (`ddev stop` removes them); `docker exec`
    // (read-only WP-CLI) answers like `ddev exec` below; else `docker info`.
    const dockerExec = cmd === '/bin/docker' && args[0] === 'exec';
    if (dockerExec && args.includes('set -eu && ( echo $PATH )')) return ok('/usr/local/bin:/usr/bin:/bin');
    if (cmd === '/bin/docker' && !dockerExec) return ok(args[0] === 'ps' ? dockerPs(args, site.slug, site.root, world.state) : '27.0.0');
    if (cmd !== '/bin/ddev' && !dockerExec) return Promise.reject(new Error(`unexpected command ${cmd}`));
    const a = args.join(' ');
    if (a === '--version') return ok('ddev version v1.25.6');
    if (a === 'list -j') return ok(envelope(world.projects));
    if (a === 'describe -j') return ok(envelope(describeFromConfig(site.root, world.state)));
    if (a === 'start -y' || a === 'restart') {
      world.state = 'running';
      return ok(reachedAt(`https://${site.slug}.ddev.site:8443`));
    }
    if (a.startsWith('stop')) {
      world.state = 'stopped';
      return ok();
    }
    if (args[0] === 'utility' && args[1] === 'migrate-database') {
      if (world.migrateRewritesConfig) {
        const [type, version] = args[2]!.split(':');
        const cfg = path.join(site.root, '.ddev', 'config.yaml');
        const yaml = readFileSync(cfg, 'utf8')
          .split('\n')
          .filter((l) => !l.startsWith('#'))
          .join('\n')
          .replace(/^ {2}type: .*$/m, `  type: ${type}`)
          .replace(/^ {2}version: .*$/m, `  version: "${version}"`);
        return writeFile(cfg, `name: x-rewritten-by-ddev\n${yaml}`).then(() => ok());
      }
      return ok();
    }
    if (args.includes('mysqldump')) {
      opts.stdoutTo?.end(world.dump);
      return ok();
    }
    if (args[0] === 'import-db') {
      const file = args[args.indexOf('--file') + 1]!;
      const raw = readFileSync(file);
      world.imported.push((file.endsWith('.gz') ? gunzipSync(raw) : raw).toString('utf8'));
      return ok();
    }
    if (args.includes('wp') && args.includes('option') && args.includes('get') && args.includes('home')) return ok(world.dbHome);
    if (args.includes('search-replace')) {
      world.dbHome = wpReplace(world.dbHome, args);
      return ok('1');
    }
    return ok();
  };
  return { world, run };
}

const runtimeWith = (run: ExecFn): DdevRuntime =>
  new DdevRuntime({ binaries: { ddev: '/bin/ddev', mkcert: '/bin/mkcert', docker: '/bin/docker' }, exec: run, home });

/** Run a task as a real Job; returns the snapshot and the step-start titles. */
async function runAsJob<R>(
  task: Parameters<Job<R>['run']>[0],
): Promise<{ snap: JobSnapshot; steps: string[]; result: R | undefined; logs: string[] }> {
  const job = new Job<R>({ kind: RUNTIME_JOB_KIND });
  const steps: string[] = [];
  const logs: string[] = [];
  job.subscribe((e: JobEvent) => {
    if (e.type === 'step-start') steps.push(e.title);
    if (e.type === 'log') logs.push(`${e.level}: ${e.message}`);
  });
  const snap = await job.run(task);
  return { snap, steps, result: job.result, logs };
}

const ddevArgs = (w: World): string[] => w.calls.filter((c) => c.cmd === '/bin/ddev').map((c) => c.args.join(' '));
const configOf = (site: Site): Promise<string> => readFile(path.join(site.root, '.ddev', 'config.yaml'), 'utf8');

// ---------------------------------------------------------------------------

describe('local hostname validation', () => {
  it('accepts lowercase FQDNs (input is trimmed and lowercased)', () => {
    for (const h of ['acme.test', 'acme.ddev.site', 'sub.acme.ddev.site', 'my-site.example.org', 'a1.b2.localhost']) {
      expect(checkLocalHostname(h)).toEqual({ ok: true, hostname: h });
    }
    expect(checkLocalHostname('  Acme.Test ')).toEqual({ ok: true, hostname: 'acme.test' });
  });

  it('refuses .local, single labels, IPs, URLs, odd characters and anything shell-like', () => {
    const bad = [
      '', 'acme', 'acme.local', 'x.acme.local', 'local', '127.0.0.1', '1.2.3.4', 'https://acme.test', 'acme.test/x', 'acme.test.',
      '.acme.test', 'acme..test', '-acme.test', 'acme-.test', 'ac_me.test', 'acme.t', 'acme.test:8443', '*.acme.test', 'ddev.site',
      'acme.test"; rm -rf /', '$(id).test', 'acme.test 127.0.0.1', "acme'.test", 'acme\n.test', 'acme.test\nother.test', `${'a'.repeat(64)}.test`,
      `${'a.'.repeat(130)}test`, 'acme.tést',
    ];
    for (const h of bad) expect(checkLocalHostname(h).ok, h).toBe(false);
    expect(checkLocalHostname('acme.local')).toMatchObject({ reason: expect.stringMatching(/mDNS/) });
  });

  it('maps site.localUrl to DDEV hostname settings', () => {
    const s = (localUrl: string) => localHostnameConfig({ slug: 'acme', localUrl });
    expect(s('https://acme.ddev.site:8443')).toEqual({ additionalHostnames: [], additionalFqdns: [] });
    expect(s('https://acme-dev.ddev.site:8443')).toEqual({ additionalHostnames: ['acme-dev'], additionalFqdns: [] });
    expect(s('https://www.acme.ddev.site')).toEqual({ additionalHostnames: ['www.acme'], additionalFqdns: [] });
    expect(s('https://acme.test:8443')).toEqual({ additionalHostnames: [], additionalFqdns: ['acme.test'] });
    // never written for hostnames Navette would refuse
    expect(s('https://acme.local')).toEqual({ additionalHostnames: [], additionalFqdns: [] });
  });

  it('generateConfigYaml adds additional_hostnames / additional_fqdns, never changes the project name', async () => {
    const site = await makeSite();
    expect(generateConfigYaml(site)).not.toMatch(/additional_/);
    const alt = generateConfigYaml({ ...site, localUrl: 'https://acme-alt.ddev.site:8443' });
    expect(alt).toContain('name: acme\n');
    expect(alt).toContain('additional_hostnames: ["acme-alt"]');
    expect(alt).not.toContain('additional_fqdns');
    const fqdn = generateConfigYaml({ ...site, localUrl: 'https://acme.test:8443' });
    expect(fqdn).toContain('name: acme\n');
    expect(fqdn).toContain('additional_fqdns: ["acme.test"]');
    expect(fqdn).not.toContain('additional_hostnames');
  });
});

describe('status URL', () => {
  const info = {
    name: 'acme',
    approot: '/x',
    status: 'running',
    httpsurl: 'https://acme.ddev.site:8443',
    httpurl: 'http://acme.ddev.site:8080',
    router_https_port: '8443',
    hostnames: ['acme.ddev.site', 'acme.test'],
  };

  it('returns site.localUrl when DDEV serves its hostname on the router https port', () => {
    expect(servedLocalUrl(info, 'https://acme.test:8443')).toBe('https://acme.test:8443');
    expect(servedLocalUrl(info, 'https://acme.test:8443/')).toBe('https://acme.test:8443');
    expect(servedLocalUrl(info, 'https://other.test:8443')).toBeUndefined();
    expect(servedLocalUrl(info, 'https://acme.test')).toBeUndefined(); // wrong port
    expect(servedLocalUrl(info, 'http://acme.test:8443')).toBeUndefined();
    expect(toSiteStatus(info, undefined, 'https://acme.test:8443')).toMatchObject({
      url: 'https://acme.test:8443',
      urls: ['https://acme.test:8443', 'https://acme.ddev.site:8443', 'http://acme.ddev.site:8080'],
    });
    expect(toSiteStatus(info, undefined, 'https://gone.test:8443').url).toBe('https://acme.ddev.site:8443');
    expect(toSiteStatus(info).url).toBe('https://acme.ddev.site:8443');
  });

  it('DdevRuntime.status() reports the canonical URL once DDEV serves it', async () => {
    const site = await makeSite();
    const custom = { ...site, localUrl: 'https://acme.test:8443' };
    const { run } = fakeWorld(site);
    expect((await runtimeWith(run).status(custom)).url).toBe('https://acme.ddev.site:8443'); // config has no fqdn yet
    await writeProjectFiles(custom);
    expect(await configOf(site)).toContain('additional_fqdns: ["acme.test"]');
    expect((await runtimeWith(run).status(custom)).url).toBe('https://acme.test:8443');
    expect((await runtimeWith(run).status(site)).url).toBe('https://acme.ddev.site:8443');
  });
});

describe('runtime choices', () => {
  it('lists what DDEV 1.25 supports, per architecture', () => {
    const arm = runtimeChoicesFor('v1.25.6', 'arm64');
    expect(arm.php).toEqual(['5.6', '7.0', '7.1', '7.2', '7.3', '7.4', '8.0', '8.1', '8.2', '8.3', '8.4', '8.5', '8.6']);
    expect(arm.webservers).toEqual(['nginx-fpm', 'apache-fpm']);
    expect(arm.databases).toEqual([
      { type: 'mysql', versions: ['5.7', '8.0', '8.4', '9.7'] },
      { type: 'mariadb', versions: ['10.1', '10.2', '10.3', '10.4', '10.5', '10.6', '10.7', '10.8', '10.11', '11.4', '11.8', '12.3'] },
    ]);
    const x64 = runtimeChoicesFor('v1.25.6', 'x64');
    expect(x64.databases[0]!.versions).toContain('5.6');
    expect(x64.databases[1]!.versions[0]).toBe('5.5');
    // unknown / missing DDEV version: newest known table
    expect(runtimeChoicesFor('v1.99.0', 'arm64')).toEqual(arm);
    expect(runtimeChoicesFor(undefined, 'arm64')).toEqual(arm);
  });

  it('compares major.minor numerically', () => {
    expect(compareVersions('10.11', '10.6')).toBe(1);
    expect(compareVersions('8.0', '8.4')).toBe(-1);
    expect(compareVersions('8.4', '8.4')).toBe(0);
  });
});

describe('planRuntimeChange', () => {
  const plan = async (site: Site, change: RuntimeChange, init: Partial<World> = {}) => {
    const { world, run } = fakeWorld(site, init);
    return { plan: await planRuntimeChange(site, change, { runtime: runtimeWith(run) }), world };
  };

  it('PHP: from/to, stable step titles, no admin, no writes', async () => {
    const site = await makeSite();
    const before = await configOf(site);
    const { plan: p, world } = await plan(site, { kind: 'php', php: '8.3' });
    expect(p).toMatchObject({
      siteId: site.id,
      change: { kind: 'php', php: '8.3' },
      from: { php: '8.2', webserver: 'nginx-fpm', database: { type: 'mysql', version: '8.0' }, localUrl: 'https://acme.ddev.site:8443' },
      to: { php: '8.3', webserver: 'nginx-fpm', database: { type: 'mysql', version: '8.0' }, localUrl: 'https://acme.ddev.site:8443' },
      requiresAdmin: false,
      blockers: [],
    });
    expect(p.method).toBeUndefined();
    expect(p.searchReplace).toBeUndefined();
    expect(p.steps).toEqual([
      { id: 'snapshot', title: 'Snapshot the database' },
      { id: 'configure', title: 'Write the DDEV configuration' },
      { id: 'restart', title: 'Restart the site' },
      { id: 'verify', title: 'Verify the site' },
    ]);
    expect(await configOf(site)).toBe(before);
    expect(ddevArgs(world)).toEqual(['--version']); // read-only
  });

  it('PHP: blockers for unsupported version, no-op and not set up; warnings for webserver and non-preinstalled PHP', async () => {
    const site = await makeSite();
    expect((await plan(site, { kind: 'php', php: '9.9' })).plan.blockers.join()).toMatch(/PHP 9\.9 is not available in DDEV v1\.25\.6/);
    expect((await plan(site, { kind: 'php', php: '8.2' })).plan.blockers.join()).toMatch(/already runs PHP 8\.2.*nothing to change/);
    const ws = (await plan(site, { kind: 'php', php: '8.2', webserver: 'apache-fpm' })).plan;
    expect(ws.blockers).toEqual([]);
    expect(ws.to.webserver).toBe('apache-fpm');
    expect(ws.warnings.join()).toMatch(/nginx-fpm to apache-fpm/);
    expect((await plan(site, { kind: 'php', php: '7.4' })).plan.warnings.join()).toMatch(/not preinstalled/);
    const fresh = await makeSite({ slug: 'fresh', setUp: false });
    expect((await plan(fresh, { kind: 'php', php: '8.3' })).plan.blockers.join()).toMatch(/not set up/);
    await expect(plan(site, { kind: 'php', php: '8' })).rejects.toMatchObject({ code: 'RUNTIME_CHANGE_BLOCKED' });
  });

  it('database: export-import for a WordPress database not named "db", migrate-database for "db"', async () => {
    const site = await makeSite({ dbName: 'local' });
    const { plan: p } = await plan(site, { kind: 'database', type: 'mysql', version: '8.4' });
    expect(p).toMatchObject({ method: 'export-import', blockers: [], to: { database: { type: 'mysql', version: '8.4' } } });
    expect(p.steps.map((s) => s.title)).toEqual([
      'Snapshot the database',
      'Export the database',
      'Remove the old database volume',
      'Write the DDEV configuration',
      'Start the site',
      'Import the database',
      'Verify the site',
    ]);
    const dbSite = await makeSite({ slug: 'plain', dbName: 'db' });
    const m = (await plan(dbSite, { kind: 'database', type: 'mysql', version: '8.4' })).plan;
    expect(m.method).toBe('migrate-database');
    expect(m.steps.map((s) => s.id)).toEqual(['snapshot', 'migrate', 'configure', 'verify']);
    expect(m.steps[1]!.title).toBe('Migrate the database (ddev utility migrate-database)');
    // MySQL <-> MariaDB: Navette's own import (collation translation), even for "db".
    const cross = (await plan(dbSite, { kind: 'database', type: 'mariadb', version: '10.11' })).plan;
    expect(cross.method).toBe('export-import');
    expect(cross.steps.map((s) => s.id)).toEqual(['snapshot', 'export', 'remove-volume', 'configure', 'start', 'import', 'verify']);
    expect(cross.warnings).toContain(
      'the "db" database is exported in full, its volume removed and recreated for MariaDB 10.11, then imported (Navette imports it itself to translate collations between MySQL and MariaDB)',
    );
  });

  it('database: blockers for downgrade, unsupported version and no-op; warning across types', async () => {
    const site = await makeSite();
    const s84 = { ...site, runtime: { ...site.runtime, database: { type: 'mysql' as const, version: '8.4' } } };
    expect((await plan(s84, { kind: 'database', type: 'mysql', version: '8.0' })).plan.blockers.join()).toMatch(/downgrading MySQL 8\.4 to 8\.0 is refused/);
    expect((await plan(site, { kind: 'database', type: 'mysql', version: '9.9' })).plan.blockers.join()).toMatch(/MySQL 9\.9 is not available/);
    expect((await plan(site, { kind: 'database', type: 'mariadb', version: '1.0' })).plan.blockers.join()).toMatch(/MariaDB 1\.0 is not available/);
    expect((await plan(site, { kind: 'database', type: 'mysql', version: '8.0' })).plan.blockers.join()).toMatch(/already uses MySQL 8\.0/);
    const cross = (await plan(site, { kind: 'database', type: 'mariadb', version: '11.4' })).plan;
    expect(cross.blockers).toEqual([]);
    expect(cross.warnings).toContain('switching from MySQL to MariaDB (the snapshot keeps the current data)'); // 11.4 knows utf8mb4_0900_*
    const old = (await plan(site, { kind: 'database', type: 'mariadb', version: '10.11' })).plan;
    expect(old.warnings).toContain(
      'switching from MySQL to MariaDB: MySQL 8 collations that MariaDB 10.11 does not know are translated during the import (utf8mb4_0900_bin → utf8mb4_bin, utf8mb4_0900_* → utf8mb4_unicode_520_ci) (the snapshot keeps the current data)',
    );
    expect(old.warnings.join()).not.toMatch(/may not import/);
  });

  it('local URL under ddev.site: no admin, router port kept, host-boundary search-replace pairs', async () => {
    const site = await makeSite();
    const { plan: p, world } = await plan(site, { kind: 'localUrl', hostname: 'acme-alt.ddev.site' });
    expect(p.blockers).toEqual([]);
    expect(p.requiresAdmin).toBe(false);
    expect(p.to.localUrl).toBe('https://acme-alt.ddev.site:8443');
    expect(p.steps.map((s) => s.id)).toEqual(['snapshot', 'configure', 'restart', 'rewrite', 'verify']);
    expect(p.steps[3]!.title).toBe('Rewrite the local URL in the database');
    expect(p.searchReplace).toContainEqual({ from: '//acme.ddev.site:8443', to: '//acme-alt.ddev.site:8443', boundary: 'host' });
    expect(p.searchReplace).toContainEqual({ from: 'http://acme.ddev.site:8443', to: 'https://acme-alt.ddev.site:8443', boundary: 'host' });
    expect(p.searchReplace).toContainEqual({ from: '\\/\\/acme.ddev.site:8443', to: '\\/\\/acme-alt.ddev.site:8443', boundary: 'host' });
    expect(p.searchReplace!.every((r) => r.boundary === 'host')).toBe(true);
    // look-alike hosts and other ports are never touched
    const text = 'https://acme.ddev.site:8443/x https://acme.ddev.site:84430/y https://acme.ddev.site:8443.evil/z http:\\/\\/acme.ddev.site:8443\\/j';
    expect(applyPairs(text, p.searchReplace!)).toBe(
      'https://acme-alt.ddev.site:8443/x https://acme.ddev.site:84430/y https://acme.ddev.site:8443.evil/z https:\\/\\/acme-alt.ddev.site:8443\\/j',
    );
    expect(world.calls.some((c) => c.cmd.endsWith('ddev-hostname'))).toBe(false);
  });

  it('local URL outside ddev.site: admin prompt (hosts step) unless /etc/hosts already has it', async () => {
    const site = await makeSite();
    const { plan: p, world } = await plan(site, { kind: 'localUrl', hostname: 'Acme.Test' });
    expect(p).toMatchObject({ requiresAdmin: true, blockers: [], to: { localUrl: 'https://acme.test:8443' } });
    expect(p.steps.map((s) => s.title)).toEqual([
      'Snapshot the database',
      'Add the hostname to /etc/hosts (administrator password)',
      'Write the DDEV configuration',
      'Restart the site',
      'Rewrite the local URL in the database',
      'Verify the site',
    ]);
    expect(p.warnings.join()).toMatch(/administrator password/);
    expect(world.calls.find((c) => c.cmd.endsWith('ddev-hostname'))).toEqual({ cmd: '/bin/ddev-hostname', args: ['--check', 'acme.test', '127.0.0.1'] });
    expect(world.calls.some((c) => c.cmd === OSASCRIPT)).toBe(false);
    const present = (await plan(site, { kind: 'localUrl', hostname: 'acme.test' }, { hosts: new Set(['acme.test']) })).plan;
    expect(present.requiresAdmin).toBe(false);
    expect(present.steps.map((s) => s.id)).not.toContain('hosts');
  });

  it('local URL: blockers for .local, invalid names, another project and no-op', async () => {
    const site = await makeSite();
    const blockersFor = async (hostname: string, init: Partial<World> = {}) => (await plan(site, { kind: 'localUrl', hostname }, init)).plan;
    expect((await blockersFor('acme.local')).blockers.join()).toMatch(/mDNS/);
    const bad = await blockersFor('acme.test; rm -rf ~');
    expect(bad.blockers.join()).toMatch(/not a valid hostname/);
    expect(bad.requiresAdmin).toBe(false);
    expect(bad.to).toEqual(bad.from);
    expect((await blockersFor('acme.ddev.site')).blockers.join()).toMatch(/already uses https:\/\/acme\.ddev\.site:8443/);
    const other = await blockersFor('other.ddev.site', { projects: [{ name: 'other', approot: '/somewhere/else' }] });
    expect(other.blockers.join()).toMatch(/DDEV project "other"/);
  });
});

describe('admin elevation for /etc/hosts', () => {
  it('builds the exact osascript argv for a validated hostname', () => {
    expect(hostsHelperPath('/opt/homebrew/bin/ddev')).toBe('/opt/homebrew/bin/ddev-hostname');
    expect(adminHostsArgv('/opt/homebrew/bin/ddev-hostname', 'acme.test')).toEqual([
      '-e',
      'do shell script "DDEV_NONINTERACTIVE=false /opt/homebrew/bin/ddev-hostname acme.test 127.0.0.1" with prompt "Navette needs an administrator password to add acme.test to /etc/hosts." with administrator privileges',
    ]);
  });

  it('refuses anything but a strictly valid lowercase hostname and a plain helper path', () => {
    for (const h of ['Acme.test', 'acme.test" with administrator privileges', 'acme.local', 'a b.test', 'acme.test\\"']) {
      expect(() => adminHostsArgv('/opt/homebrew/bin/ddev-hostname', h)).toThrow();
    }
    expect(() => adminHostsArgv('/Applications/My Apps/ddev-hostname', 'acme.test')).toThrow(/refusing/);
    expect(() => adminHostsArgv('/x/ddev-hostname"; id; "', 'acme.test')).toThrow(/refusing/);
    expect(() => hostsHelperPath('ddev')).toThrow(/usable path/);
  });

  it('can never open the real dialog from a test run', async () => {
    // `exec` is the real process runner: the guard refuses before anything is spawned.
    await expect(elevateHostsEntry(exec, '/opt/homebrew/bin/ddev-hostname', 'acme.test', testCtx())).rejects.toMatchObject({
      code: 'RUNTIME_ADMIN_IN_TEST',
    });
  });

  it('maps a dismissed dialog (-128) to RUNTIME_ADMIN_CANCELLED', async () => {
    const site = await makeSite();
    const { run } = fakeWorld(site, { osascript: 'cancel' });
    await expect(elevateHostsEntry(run, '/bin/ddev-hostname', 'acme.test', testCtx())).rejects.toMatchObject({ code: 'RUNTIME_ADMIN_CANCELLED' });
    const { run: failing } = fakeWorld(site, { osascript: 'fail' });
    await expect(elevateHostsEntry(failing, '/bin/ddev-hostname', 'acme.test', testCtx())).rejects.toMatchObject({ code: 'EXEC_NONZERO' });
  });
});

describe('applyRuntimeChange', () => {
  const setup = async (change: RuntimeChange, siteOpts: Parameters<typeof makeSite>[0] = {}, init: Partial<World> = {}) => {
    const site = await makeSite(siteOpts);
    const { world, run } = fakeWorld(site, init);
    const runtime = runtimeWith(run);
    const plan = await planRuntimeChange(site, change, { runtime });
    world.calls.length = 0;
    const apply = () =>
      runAsJob<RuntimeChangeResult>((ctx) => applyRuntimeChange(plan, ctx, { runtime, registry, verifyTimeoutMs: 0 }));
    return { site, world, runtime, plan, apply };
  };

  it('PHP: snapshot first, config, restart, verify; registry updated; job steps = plan titles', async () => {
    const { site, world, plan, apply } = await setup({ kind: 'php', php: '8.3' });
    const { snap, steps, result } = await apply();
    expect(snap.status).toBe('succeeded');
    expect(steps).toEqual(plan.steps.map((s) => s.title));
    expect(result!.snapshot).toMatch(/^navette-php-\d{14}-[0-9a-f]{4}$/);
    expect(result!.url).toBe('https://acme.ddev.site:8443');
    expect(result!.site.runtime.php).toBe('8.3');
    expect((await registry.requireSite(site.id)).runtime).toEqual({ ...site.runtime, php: '8.3' });
    expect(await configOf(site)).toContain('php_version: "8.3"');
    const args = ddevArgs(world);
    const iSnap = args.indexOf(`snapshot --name ${result!.snapshot}`);
    expect(iSnap).toBeGreaterThan(-1);
    expect(iSnap).toBeLessThan(args.indexOf('restart'));
    expect(world.calls.some((c) => c.cmd === 'curl')).toBe(true);
  });

  it('PHP: a stopped site is started for the snapshot', async () => {
    const { world, apply } = await setup({ kind: 'php', php: '8.3' }, {}, { state: 'stopped' });
    expect((await apply()).snap.status).toBe('succeeded');
    const args = ddevArgs(world);
    expect(args.indexOf('start -y')).toBeLessThan(args.findIndex((a) => a.startsWith('snapshot --name')));
  });

  it('database (export-import): full dump, volume removed, new config, start, import; dump cleaned up', async () => {
    const { site, world, plan, apply } = await setup({ kind: 'database', type: 'mysql', version: '8.4' });
    const { snap, steps, result } = await apply();
    expect(snap.status).toBe('succeeded');
    expect(steps).toEqual(plan.steps.map((s) => s.title));
    const args = ddevArgs(world);
    const dumpCall = args.find((a) => a.includes('mysqldump'))!;
    expect(dumpCall).toMatch(/--routines --triggers .* local$/); // the whole "local" database, no table list
    const order = [
      `snapshot --name ${result!.snapshot}`,
      dumpCall,
      'stop --remove-data --omit-snapshot',
      'start -y',
      args.find((a) => a.startsWith('import-db'))!,
    ].map((a) => args.indexOf(a));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const dumpFile = path.join(site.root, '.ddev', 'navette-tmp', `${result!.snapshot}.sql.gz`);
    expect(args.find((a) => a.startsWith('import-db'))).toBe(`import-db --database local --file ${dumpFile} --no-drop --no-progress`);
    await expect(stat(dumpFile)).rejects.toThrow(); // removed after success
    expect(await configOf(site)).toMatch(/database:\n {2}type: mysql\n {2}version: "8.4"/);
    expect((await registry.requireSite(site.id)).runtime.database).toEqual({ type: 'mysql', version: '8.4' });
    expect(args).not.toContainEqual(expect.stringMatching(/migrate-database/));
  });

  it('database (migrate-database): DDEV migrates "db"; its config.yaml rewrite is replaced by Navette\'s, not backed up', async () => {
    const { site, world, apply } = await setup({ kind: 'database', type: 'mysql', version: '8.4' }, { dbName: 'db' });
    const { snap } = await apply();
    expect(snap.status).toBe('succeeded');
    const args = ddevArgs(world);
    expect(args).toContain('utility migrate-database mysql:8.4');
    expect(args).not.toContain('stop --remove-data --omit-snapshot');
    const cfg = await configOf(site);
    expect(cfg).toContain('Generated by Navette');
    expect(cfg).toContain('name: acme\n');
    expect(cfg).toMatch(/type: mysql\n {2}version: "8.4"/);
    expect(await readdir(path.join(site.root, '.ddev'))).not.toContain('config.yaml.navette-bak');
    expect((await registry.requireSite(site.id)).runtime.database).toEqual({ type: 'mysql', version: '8.4' });
  });

  it('database MySQL 8.0 → MariaDB 10.11: the import gets a copy with the utf8mb4_0900_* collations translated', async () => {
    const table = 'CREATE TABLE `wp_nv` (\n  `a` varchar(9) COLLATE utf8mb4_0900_bin\n) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;\n';
    const rows = "INSERT INTO `wp_nv` VALUES ('COLLATE=utf8mb4_0900_ai_ci');\n";
    for (const dbName of ['local', 'db']) {
      const { site, world, plan, apply } = await setup(
        { kind: 'database', type: 'mariadb', version: '10.11' },
        { slug: `acme-${dbName}`, dbName },
        { dump: `${table}${rows}` },
      );
      expect(plan.method).toBe('export-import');
      const { snap, logs } = await apply();
      expect(snap.status).toBe('succeeded');
      const translated = table.replace('utf8mb4_0900_bin', 'utf8mb4_bin').replace('COLLATE=utf8mb4_0900_ai_ci', 'COLLATE=utf8mb4_unicode_520_ci');
      expect(world.imported).toEqual([`${translated}${rows}`]);
      const importArgs = ddevArgs(world).find((a) => a.startsWith('import-db'))!;
      expect(importArgs).toMatch(new RegExp(`^import-db --database ${dbName} --file .*/\\.ddev/navette-tmp/navette-database-[0-9a-f-]+\\.collations-[0-9a-f]{8}\\.sql --no-drop --no-progress$`));
      expect(logs.filter((l) => l.includes('Translated'))).toEqual([
        'info: Translated 2 MySQL 8 collations for MariaDB 10.11 (utf8mb4_0900_bin → utf8mb4_bin ×1, utf8mb4_0900_ai_ci → utf8mb4_unicode_520_ci ×1)',
      ]);
      expect(ddevArgs(world)).not.toContainEqual(expect.stringMatching(/migrate-database/));
      expect(await readdir(path.join(site.root, '.ddev', 'navette-tmp'))).toEqual([]); // dump and copy removed
      expect((await registry.requireSite(site.id)).runtime.database).toEqual({ type: 'mariadb', version: '10.11' });
    }
  });

  it('local URL under ddev.site: config, restart, live search-replace, registry localUrl, status URL', async () => {
    const { site, world, plan, apply } = await setup({ kind: 'localUrl', hostname: 'acme-alt.ddev.site' });
    const { snap, steps, result } = await apply();
    expect(snap.status).toBe('succeeded');
    expect(steps).toEqual(plan.steps.map((s) => s.title));
    expect(result).toMatchObject({ url: 'https://acme-alt.ddev.site:8443', site: { localUrl: 'https://acme-alt.ddev.site:8443' } });
    expect(result!.snapshot).toMatch(/^navette-url-/);
    expect(world.dbHome).toBe('https://acme-alt.ddev.site:8443');
    expect(await configOf(site)).toContain('additional_hostnames: ["acme-alt"]');
    expect((await registry.requireSite(site.id)).localUrl).toBe('https://acme-alt.ddev.site:8443');
    expect(world.calls.some((c) => c.cmd === OSASCRIPT || c.cmd.endsWith('ddev-hostname'))).toBe(false);
    const args = ddevArgs(world);
    expect(args.findIndex((a) => a.includes('search-replace'))).toBeGreaterThan(args.indexOf('restart'));
  });

  it('local URL outside ddev.site: hosts entry through the admin dialog BEFORE the restart', async () => {
    const { site, world, plan, apply } = await setup({ kind: 'localUrl', hostname: 'acme.test' });
    expect(plan.requiresAdmin).toBe(true);
    const { snap, steps, result } = await apply();
    expect(snap.status).toBe('succeeded');
    expect(steps).toContain('Add the hostname to /etc/hosts (administrator password)');
    const osa = world.calls.filter((c) => c.cmd === OSASCRIPT);
    expect(osa).toEqual([{ cmd: '/usr/bin/osascript', args: adminHostsArgv('/bin/ddev-hostname', 'acme.test') }]);
    const iOsa = world.calls.findIndex((c) => c.cmd === OSASCRIPT);
    const iRestart = world.calls.findIndex((c) => c.cmd === '/bin/ddev' && c.args[0] === 'restart');
    expect(iOsa).toBeLessThan(iRestart);
    expect(world.calls[iOsa + 1]).toEqual({ cmd: '/bin/ddev-hostname', args: ['--check', 'acme.test', '127.0.0.1'] }); // re-checked
    expect(await configOf(site)).toContain('additional_fqdns: ["acme.test"]');
    expect(result!.url).toBe('https://acme.test:8443');
    expect(world.dbHome).toBe('https://acme.test:8443');
  });

  it('dismissed admin dialog: RUNTIME_ADMIN_CANCELLED, config and registry untouched, no restart', async () => {
    const { site, world, apply } = await setup({ kind: 'localUrl', hostname: 'acme.test' }, {}, { osascript: 'cancel' });
    const before = await configOf(site);
    const { snap } = await apply();
    expect(snap.status).toBe('failed');
    expect(snap.error).toMatchObject({ code: 'RUNTIME_ADMIN_CANCELLED', details: { snapshot: expect.stringMatching(/^navette-url-/) } });
    expect(await configOf(site)).toBe(before);
    expect(ddevArgs(world)).not.toContain('restart');
    expect((await registry.requireSite(site.id)).localUrl).toBe(site.localUrl);
  });

  it('a failure after the snapshot: RUNTIME_CHANGE_FAILED with details.snapshot (and the kept dump); registry untouched', async () => {
    const { site, apply } = await setup({ kind: 'database', type: 'mysql', version: '8.4' }, {}, { failOn: (_c, a) => a[0] === 'import-db' });
    const { snap } = await apply();
    expect(snap.status).toBe('failed');
    expect(snap.error?.code).toBe('RUNTIME_CHANGE_FAILED');
    const details = snap.error!.details as { snapshot: string; dump: string };
    expect(details.snapshot).toMatch(/^navette-database-/);
    expect(snap.error!.message).toContain(`"${details.snapshot}"`);
    expect((await stat(details.dump)).isFile()).toBe(true); // kept: the data is in it
    expect((await registry.requireSite(site.id)).runtime.database).toEqual({ type: 'mysql', version: '8.0' });
  });

  it('a failed snapshot changes nothing', async () => {
    const { site, world, apply } = await setup({ kind: 'php', php: '8.3' }, {}, { failOn: (_c, a) => a[0] === 'snapshot' });
    const before = await configOf(site);
    const { snap } = await apply();
    expect(snap.error).toMatchObject({ code: 'RUNTIME_CHANGE_FAILED', message: expect.stringMatching(/nothing was changed/) });
    expect(snap.error!.details).toBeUndefined();
    expect(await configOf(site)).toBe(before);
    expect(ddevArgs(world)).not.toContain('restart');
  });

  it('re-plans before applying: blocked or tampered plans are refused before any snapshot', async () => {
    const { site, world, runtime, plan } = await setup({ kind: 'php', php: '8.2' });
    expect(plan.blockers).not.toEqual([]);
    const blocked = await runAsJob((ctx) => applyRuntimeChange(plan, ctx, { runtime, registry }));
    expect(blocked.snap.error?.code).toBe('RUNTIME_CHANGE_BLOCKED');
    const tampered: RuntimeChangePlan = { ...plan, change: { kind: 'localUrl', hostname: 'x.test"; id; "' }, blockers: [] };
    const bad = await runAsJob((ctx) => applyRuntimeChange(tampered, ctx, { runtime, registry }));
    expect(bad.snap.error?.code).toBe('RUNTIME_HOSTNAME_INVALID');
    expect(ddevArgs(world).some((a) => a.startsWith('snapshot'))).toBe(false);
    expect((await registry.requireSite(site.id)).runtime.php).toBe('8.2');
  });

  it('enqueueRuntimeChange queues a site.runtime job under the per-site key', async () => {
    const { site, runtime, plan } = await setup({ kind: 'php', php: '8.3' });
    const jobs = new JobManager();
    const job = enqueueRuntimeChange(jobs, plan, { runtime, registry, verifyTimeoutMs: 0 });
    expect(job.kind).toBe('site.runtime');
    expect(job.meta).toMatchObject({ siteId: site.id, change: { kind: 'php', php: '8.3' } });
    expect((await job.done).status).toBe('succeeded');
  });
});

describe('revertRuntimeChange', () => {
  it('database: removes the new volume, config back to plan.from, starts, restores the snapshot, registry back', async () => {
    const site = await makeSite();
    const { world, run } = fakeWorld(site);
    const runtime = runtimeWith(run);
    const plan = await planRuntimeChange(site, { kind: 'database', type: 'mysql', version: '8.4' }, { runtime });
    const applied = await runAsJob<RuntimeChangeResult>((ctx) => applyRuntimeChange(plan, ctx, { runtime, registry, verifyTimeoutMs: 0 }));
    const snapshot = applied.result!.snapshot;
    world.calls.length = 0;
    const { snap, steps, result } = await runAsJob<{ site: Site }>((ctx) => revertRuntimeChange(plan, snapshot, ctx, { runtime, registry }));
    expect(snap.status).toBe('succeeded');
    expect(steps).toEqual(revertSteps(plan).map((s) => s.title));
    expect(steps).toEqual([
      RUNTIME_REVERT_STEPS['remove-volume'],
      RUNTIME_REVERT_STEPS.configure,
      RUNTIME_REVERT_STEPS.start,
      RUNTIME_REVERT_STEPS.restore,
    ]);
    expect(ddevArgs(world).filter((a) => /^(stop|start|restart|snapshot)/.test(a))).toEqual([
      'stop --remove-data --omit-snapshot',
      'start -y',
      `snapshot restore ${snapshot}`,
    ]);
    expect(await configOf(site)).toMatch(/version: "8.0"/);
    expect(result!.site.runtime.database).toEqual({ type: 'mysql', version: '8.0' });
    expect((await registry.requireSite(site.id)).runtime.database).toEqual({ type: 'mysql', version: '8.0' });
  });

  it('local URL: config without the alias, restart, snapshot restored, registry localUrl back', async () => {
    const site = await makeSite();
    const { world, run } = fakeWorld(site);
    const runtime = runtimeWith(run);
    const plan = await planRuntimeChange(site, { kind: 'localUrl', hostname: 'acme-alt.ddev.site' }, { runtime });
    const applied = await runAsJob<RuntimeChangeResult>((ctx) => applyRuntimeChange(plan, ctx, { runtime, registry, verifyTimeoutMs: 0 }));
    expect((await registry.requireSite(site.id)).localUrl).toBe('https://acme-alt.ddev.site:8443');
    world.calls.length = 0;
    const { snap, steps } = await runAsJob((ctx) => revertRuntimeChange(plan, applied.result!.snapshot, ctx, { runtime, registry }));
    expect(snap.status).toBe('succeeded');
    expect(steps).toEqual(['Write the previous DDEV configuration', 'Restart the site', 'Restore the snapshot']);
    expect(await configOf(site)).not.toContain('additional_hostnames');
    expect((await registry.requireSite(site.id)).localUrl).toBe('https://acme.ddev.site:8443');
    expect(ddevArgs(world)).toContain(`snapshot restore ${applied.result!.snapshot}`);
  });

  it('refuses bad snapshot names and plans that change nothing', async () => {
    const site = await makeSite();
    const { run } = fakeWorld(site);
    const runtime = runtimeWith(run);
    const plan = await planRuntimeChange(site, { kind: 'php', php: '8.3' }, { runtime });
    const ctx = testCtx();
    await expect(revertRuntimeChange(plan, 'x; rm -rf /', ctx, { runtime, registry })).rejects.toMatchObject({ code: 'RUNTIME_CHANGE_BLOCKED' });
    await expect(revertRuntimeChange({ ...plan, to: plan.from }, 'navette-php-1', ctx, { runtime, registry })).rejects.toThrow(/nothing to revert/);
  });

  it('every step title is stable and distinct', () => {
    expect(new Set(Object.values(RUNTIME_STEPS)).size).toBe(Object.keys(RUNTIME_STEPS).length);
  });
});

describe('runtime edits and the per-site lock', () => {
  const ddevCall = (sub: string, sub2?: string) => (cmd: string, args: readonly string[]) =>
    cmd === '/bin/ddev' && args[0] === sub && (sub2 === undefined || args[1] === sub2);

  it('apply holds the lock (op runtime, in the registry data dir) while it runs: a sync meanwhile is refused, naming it', async () => {
    const site = await makeSite();
    const { run } = fakeWorld(site);
    const g = gated(run, ddevCall('restart'));
    const runtime = runtimeWith(g.fn);
    const plan = await planRuntimeChange(site, { kind: 'php', php: '8.3' }, { runtime });
    const running = runAsJob<RuntimeChangeResult>((ctx) => applyRuntimeChange(plan, ctx, { runtime, registry, verifyTimeoutMs: 0 }));
    await g.reached;
    expect(await lockHolder(registry.dataDir, site.id)).toMatchObject({ op: 'runtime', change: 'php', pid: process.pid });

    const { plan: pull, deps } = await plannedPull(site, registry.dataDir);
    await expect(executeSync(pull, testCtx(), deps)).rejects.toMatchObject({
      code: 'SYNC_SITE_BUSY',
      message: expect.stringMatching(/^Another operation \(runtime, this process, since [^)]+\) is already running on this site$/),
    });
    g.open();
    expect((await running).snap.status).toBe('succeeded');
    expect(await lockHolder(registry.dataDir, site.id)).toBeUndefined();
  });

  it('a sync holding the lock in another process: apply and revert are refused before any snapshot or change, naming it', async () => {
    const site = await makeSite();
    const { world, run } = fakeWorld(site);
    const runtime = runtimeWith(run);
    const plan = await planRuntimeChange(site, { kind: 'php', php: '8.3' }, { runtime });
    world.calls.length = 0;
    const before = await configOf(site);
    const pid = await holdLockElsewhere(registry.dataDir, site.id, 'sync');
    const message = `Another operation (sync, pid ${pid}, since 2026-12-07T10:00:00.000Z) is running on this site`;

    const applied = await runAsJob((ctx) => applyRuntimeChange(plan, ctx, { runtime, registry }));
    expect(applied.snap.error).toMatchObject({ code: 'SYNC_SITE_BUSY', message, details: { holder: { pid, op: 'sync' } } });
    expect(applied.steps).toEqual([]);
    const reverted = await runAsJob((ctx) => revertRuntimeChange(plan, 'navette-php-1', ctx, { runtime, registry }));
    expect(reverted.snap.error).toMatchObject({ code: 'SYNC_SITE_BUSY', message });
    expect(world.calls).toEqual([]);
    expect(await configOf(site)).toBe(before);
    expect((await registry.requireSite(site.id)).runtime.php).toBe('8.2');
    expect(await lockHolder(registry.dataDir, site.id)).toMatchObject({ pid, op: 'sync' }); // not ours to remove
  });

  it('released after a failure and a cancel; revert holds it too; an explicit dataDir wins over the registry', async () => {
    const site = await makeSite();
    const { world, run } = fakeWorld(site, { failOn: (_c, a) => a[0] === 'import-db' });
    const g = gated(run, ddevCall('snapshot', 'restore'));
    const runtime = runtimeWith(g.fn);
    const plan = await planRuntimeChange(site, { kind: 'database', type: 'mysql', version: '8.4' }, { runtime });

    const failed = await runAsJob<RuntimeChangeResult>((ctx) => applyRuntimeChange(plan, ctx, { runtime, registry, verifyTimeoutMs: 0 }));
    expect(failed.snap.error?.code).toBe('RUNTIME_CHANGE_FAILED');
    expect(await lockHolder(registry.dataDir, site.id)).toBeUndefined();

    // revert (snapshot restore paused): held as op runtime + revert, released after
    delete world.failOn;
    const snapshot = (failed.snap.error!.details as { snapshot: string }).snapshot;
    const reverting = runAsJob((ctx) => revertRuntimeChange(plan, snapshot, ctx, { runtime, registry }));
    await g.reached;
    expect(await lockHolder(registry.dataDir, site.id)).toMatchObject({ op: 'runtime', change: 'database', revert: true });
    g.open();
    expect((await reverting).snap.status).toBe('succeeded');
    expect(await lockHolder(registry.dataDir, site.id)).toBeUndefined();

    // cancelled while the restart runs
    const php = await planRuntimeChange(site, { kind: 'php', php: '8.3' }, { runtime });
    const pause = gated(run, ddevCall('restart'));
    const paused = runtimeWith(pause.fn);
    const job = new Job<RuntimeChangeResult>({ kind: RUNTIME_JOB_KIND });
    const done = job.run((ctx) => applyRuntimeChange(php, ctx, { runtime: paused, registry, verifyTimeoutMs: 0 }));
    await pause.reached;
    job.cancel();
    pause.open();
    expect((await done).status).toBe('cancelled');
    expect(await lockHolder(registry.dataDir, site.id)).toBeUndefined();

    const other = path.join(base, 'other-data');
    await holdLockElsewhere(other, site.id, 'adopt');
    await expect(applyRuntimeChange(php, testCtx(), { runtime, registry, dataDir: other })).rejects.toMatchObject({
      code: 'SYNC_SITE_BUSY',
      message: expect.stringContaining('(adopt, pid '),
    });
  });
});
