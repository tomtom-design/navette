/*
 * Adopt API (contract: .teams/shared/CONTRACTS.md#adopt v2): siteSetupState, planAdoptLocalSite,
 * the copy of Local's app/ into the sites root, step titles/progress, reimport guard, adoptedAt
 * marker, registry update, rollback. Everything runs in temp dirs with a mocked DDEV exec (the copy
 * itself is real: /bin/cp -c on APFS). No real DDEV, Docker or Local is touched.
 */
import { execFileSync } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ADOPT_STEPS,
  adoptLocalSite,
  copyAppTree,
  copyMethodFor,
  ddevSiteUrl,
  DdevRuntime,
  executeSync,
  Job,
  localSiteFolder,
  markProjectAdopted,
  parseProjectTld,
  planAdoptLocalSite,
  probeLocalDbSources,
  resolveLocalDbMethod,
  scanAppTree,
  SiteRegistry,
  SiteSchema,
  siteSetupState,
  writeProjectFiles,
} from '../src/index.js';
import type { AdoptOptions, AdoptResult, ExecFn, ExecOptions, ExecResult, JobEvent, Site } from '../src/index.js';
import { testCtx } from './helpers/ctx.js';
import { reachedAt } from './helpers/ddev-docker.js';
import { gated, holdLockElsewhere, lockHolder, plannedPull } from './helpers/site-lock.js';

const CLONE = process.platform === 'darwin' ? 'clone' : 'copy';

let base: string;
beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'navette-adopt-unit-'));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const LOCAL_WP_CONFIG = `<?php
define( 'DB_NAME', 'local' );
define( 'DB_USER', 'root' );
define( 'DB_PASSWORD', 'root' );
define( 'DB_HOST', 'localhost' );
$table_prefix = 'wp_';
`;

/** A Local-style site folder: app/public (+ a theme with .git, .teams config and run state, a symlink), conf/, logs/. */
async function makeSite(opts: { local?: boolean; slug?: string } = {}): Promise<Site> {
  const slug = opts.slug ?? 'acme';
  const root = path.join(base, 'LocalSites', slug);
  const docroot = path.join(root, 'app', 'public');
  const theme = path.join(docroot, 'wp-content', 'themes', 'acme-theme');
  await mkdir(path.join(theme, '.git'), { recursive: true });
  await mkdir(path.join(theme, '.teams', '.state'), { recursive: true });
  await writeFile(path.join(docroot, 'wp-config.php'), LOCAL_WP_CONFIG);
  await writeFile(path.join(theme, 'style.css'), '/* Theme Name: Acme */\n');
  await writeFile(path.join(theme, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(path.join(theme, '.teams', 'config.yaml'), 'team: x\n');
  await writeFile(path.join(theme, '.teams', '.state', 'tmux'), 'session acme\n');
  await writeFile(path.join(theme, 'build.sh'), '#!/bin/sh\n');
  await chmod(path.join(theme, 'build.sh'), 0o750);
  await utimes(path.join(theme, 'build.sh'), new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
  await symlink('../../../wp-config.php', path.join(theme, 'config-link'));
  await mkdir(path.join(root, 'conf', 'nginx'), { recursive: true });
  await writeFile(path.join(root, 'conf', 'nginx', 'site.conf'), 'server {}\n');
  await mkdir(path.join(root, 'logs'), { recursive: true });
  await writeFile(path.join(root, 'logs', 'php.log'), 'log\n');
  return SiteSchema.parse({
    id: `id-${slug}`,
    slug,
    name: slug,
    root,
    docroot,
    localUrl: `https://${slug}.ddev.site`,
    runtime: { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [],
    ...(opts.local === false ? {} : { importedFrom: { tool: 'local', localSiteId: 'LOCALID', localDomain: `${slug}.local` } }),
  });
}

/** Fake Local data dir: bundled mysql binaries (both arches), optionally a socket and a data dir. */
async function makeLocal(opts: { socket?: boolean; datadir?: boolean } = {}): Promise<string> {
  const localDir = path.join(base, 'Local');
  for (const arch of ['darwin-arm64', 'darwin-x64']) {
    const bin = path.join(localDir, 'lightning-services', 'mysql-8.0.35+4', 'bin', arch, 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(bin, 'mysqld'), '');
  }
  const run = path.join(localDir, 'run', 'LOCALID', 'mysql');
  await mkdir(run, { recursive: true });
  if (opts.socket) await writeFile(path.join(run, 'mysqld.sock'), '');
  if (opts.datadir) await mkdir(path.join(run, 'data', 'local'), { recursive: true });
  return localDir;
}

async function writeLocalDump(root: string, ageDays = 0): Promise<string> {
  const file = path.join(root, 'app', 'sql', 'local.sql');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, '-- dump\nCREATE TABLE wp_options (id int);\n');
  const t = new Date(Date.now() - ageDays * 86_400_000);
  await utimes(file, t, t);
  return file;
}

/** Fake runner recording every call; `handler` may return stdout or throw. */
function fakeExec(handler?: (cmd: string, args: readonly string[], opts: ExecOptions) => string | undefined) {
  const calls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
  const fn: ExecFn = (cmd, args = [], opts = {}) => {
    calls.push({ cmd, args: [...args], ...(opts.cwd ? { cwd: opts.cwd } : {}) });
    let stdout: string;
    try {
      stdout = handler?.(cmd, args, opts) ?? '';
    } catch (err) {
      opts.stdoutTo?.end();
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    opts.stdoutTo?.end('');
    const res: ExecResult = { command: cmd, exitCode: 0, signal: null, stdout, stderr: '', durationMs: 1 };
    return Promise.resolve(res);
  };
  return { calls, fn };
}

async function ddevHome(httpsPort = 8443): Promise<string> {
  const home = path.join(base, 'home');
  await mkdir(path.join(home, '.ddev'), { recursive: true });
  await writeFile(
    path.join(home, '.ddev', 'global_config.yaml'),
    `project_tld: ddev.site\nrouter_http_port: "8080"\nrouter_https_port: "${httpsPort}"\n# router_https_port: "443"\n`,
  );
  return home;
}

const runtimeWith = (fn: ExecFn, home?: string) =>
  new DdevRuntime({ binaries: { ddev: '/bin/ddev', mkcert: '/bin/mkcert', docker: '/bin/docker' }, exec: fn, ...(home ? { home } : {}) });

/** Recursive listing (path, type/size, mode, mtime) to prove a folder was not written. */
async function tree(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    const p = path.join(e.parentPath, e.name);
    const s = await lstat(p);
    out.push(`${path.relative(dir, p)} ${e.isDirectory() ? 'd' : s.size} ${(s.mode & 0o777).toString(8)} ${s.mtimeMs}`);
  }
  return out.sort();
}

/** Relative file list (no metadata). */
async function files(dir: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true })).map(String).sort();
}

const envelope = (raw: unknown): string => JSON.stringify({ level: 'info', msg: '', raw });

describe('siteSetupState', () => {
  it('not-set-up, foreign-ddev, and set-up only once a Local site carries adoptedAt', async () => {
    const site = await makeSite();
    expect(await siteSetupState(site)).toBe('not-set-up');

    await mkdir(path.join(site.root, '.ddev'), { recursive: true });
    await writeFile(path.join(site.root, '.ddev', 'config.yaml'), 'name: hand-made\n');
    expect(await siteSetupState(site)).toBe('foreign-ddev');

    // navette.json written by ensureProject, but the adopt never finished
    await writeProjectFiles(site);
    expect(await siteSetupState(site)).toBe('not-set-up');

    await markProjectAdopted(site.root, new Date('2026-12-07T10:00:00Z'));
    expect(await siteSetupState(site)).toBe('set-up');

    // an invalid adoptedAt does not count
    const metaPath = path.join(site.root, '.ddev', 'navette.json');
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>;
    await writeFile(metaPath, JSON.stringify({ ...meta, adoptedAt: 'nope' }));
    expect(await siteSetupState(site)).toBe('not-set-up');
  });

  it('a site not imported from Local is set up as soon as navette.json exists', async () => {
    const site = await makeSite({ local: false });
    expect(await siteSetupState(site)).toBe('not-set-up');
    await writeProjectFiles(site);
    expect(await siteSetupState(site)).toBe('set-up');
  });
});

describe('navette.json adoptedAt preservation', () => {
  it('writeProjectFiles and ensureProject keep adoptedAt (and the stable generatedAt)', async () => {
    const site = await makeSite();
    await writeProjectFiles(site, new Date('2026-01-01T00:00:00Z'));
    await markProjectAdopted(site.root, new Date('2026-02-02T00:00:00Z'));
    const metaPath = path.join(site.root, '.ddev', 'navette.json');
    const read = async () => JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>;

    const again = await writeProjectFiles(site, new Date('2027-01-01T00:00:00Z'));
    expect(again.written).toEqual([]);
    expect(await read()).toMatchObject({ generatedAt: '2026-01-01T00:00:00.000Z', adoptedAt: '2026-02-02T00:00:00.000Z' });

    const { fn } = fakeExec((_c, a) => (a[0] === 'list' ? envelope([]) : ''));
    await runtimeWith(fn).ensureProject(site, testCtx());
    expect((await read()).adoptedAt).toBe('2026-02-02T00:00:00.000Z');

    // a real change regenerates navette.json, adoptedAt survives
    await writeFile(path.join(site.docroot, 'wp-config.php'), LOCAL_WP_CONFIG.replace("'local'", "'other'"));
    const changed = await writeProjectFiles(site, new Date('2028-01-01T00:00:00Z'));
    expect(changed.written.map((f) => path.basename(f))).toContain('navette.json');
    expect(await read()).toMatchObject({ dbName: 'other', generatedAt: '2028-01-01T00:00:00.000Z', adoptedAt: '2026-02-02T00:00:00.000Z' });
    expect(await siteSetupState(site)).toBe('set-up');
  });
});

describe('expected DDEV URL', () => {
  it('derives https://<slug>.<tld>[:port] from the global config, read-only', async () => {
    expect(ddevSiteUrl('acme', 443)).toBe('https://acme.ddev.site');
    expect(ddevSiteUrl('acme', 8443)).toBe('https://acme.ddev.site:8443');
    expect(parseProjectTld('project_tld: example.test\n')).toBe('example.test');
    expect(parseProjectTld('# project_tld: ""\n')).toBe('ddev.site');
    const site = await makeSite();
    const { fn, calls } = fakeExec();
    expect(await runtimeWith(fn, await ddevHome(8443)).expectedUrl(site)).toBe('https://acme.ddev.site:8443');
    expect(await runtimeWith(fn, path.join(base, 'nohome')).expectedUrl(site)).toBe('https://acme.ddev.site');
    expect(calls).toEqual([]);
  });
});

describe('probeLocalDbSources (read-only)', () => {
  it('resolves auto in extractLocalDb order and never starts a mysqld', async () => {
    const site = await makeSite();
    const localDir = await makeLocal({ socket: true, datadir: true });
    await writeLocalDump(site.root, 10);

    const up = fakeExec();
    const r = await probeLocalDbSources(site, { localDir, exec: up.fn });
    expect(r.method).toBe('socket');
    expect(r.dbName).toBe('local');
    expect(r.sources.map((s) => [s.method, s.available])).toEqual([['socket', true], ['datadir', true], ['dump', true]]);
    expect(r.sources[1]!.warning).toMatch(/live data dir/);
    expect(r.sources[2]!.warning).toMatch(/10 day\(s\) old/);
    expect(up.calls).toHaveLength(1);
    expect(path.basename(up.calls[0]!.cmd)).toBe('mysqladmin');
    expect(up.calls[0]!.args).toContain('ping');

    const down = fakeExec(() => {
      throw new Error('no answer');
    });
    expect((await probeLocalDbSources(site, { localDir, exec: down.fn })).method).toBe('datadir');
    expect((await probeLocalDbSources(site, { localDir, exec: down.fn, method: 'socket' })).method).toBeNull();
    expect((await probeLocalDbSources(site, { localDir, exec: down.fn, method: 'dump' })).method).toBe('dump');
    expect(down.calls.every((c) => path.basename(c.cmd) === 'mysqladmin')).toBe(true);
  });

  it("datadir needs Local's bundled mysqld; nothing usable resolves to null", async () => {
    const site = await makeSite();
    const localDir = path.join(base, 'EmptyLocal');
    await mkdir(path.join(localDir, 'run', 'LOCALID', 'mysql', 'data'), { recursive: true });
    const { fn, calls } = fakeExec();
    const r = await probeLocalDbSources(site, { localDir, exec: fn });
    expect(r.sources.map((s) => s.available)).toEqual([false, false, false]);
    expect(r.sources[1]!.detail).toMatch(/Local services dir not found/);
    expect(r.method).toBeNull();
    expect(calls).toEqual([]);
    expect(resolveLocalDbMethod('auto', [{ method: 'dump', available: true, detail: '' }])).toBe('dump');
  });

  it("reads Local's original folder (importedFrom.localRoot), never the copy", async () => {
    const site = await makeSite();
    await writeLocalDump(site.root);
    const copyRoot = path.join(base, 'sites', 'acme');
    await mkdir(path.join(copyRoot, 'app', 'public'), { recursive: true });
    const adopted = SiteSchema.parse({
      ...site,
      root: copyRoot,
      docroot: path.join(copyRoot, 'app', 'public'),
      importedFrom: { ...site.importedFrom, localRoot: site.root },
    });
    expect(localSiteFolder(adopted)).toEqual({ root: site.root, docroot: site.docroot });
    expect(localSiteFolder(site)).toEqual({ root: site.root, docroot: site.docroot });
    const r = await probeLocalDbSources(adopted, { localDir: await makeLocal(), exec: fakeExec().fn, method: 'dump' });
    expect(r.method).toBe('dump');
    expect(r.dbName).toBe('local'); // the copy has no wp-config.php: it came from Local's folder
    expect(r.sources[2]!.detail).toContain(path.join(site.root, 'app', 'sql', 'local.sql'));
  });
});

describe('copy of app/ into the sites root', () => {
  it('scans read-only: sizes, .teams/.state excluded, git/.teams found, FIFOs skipped', async () => {
    const site = await makeSite();
    execFileSync('/usr/bin/mkfifo', [path.join(site.docroot, 'pipe')]);
    const before = await tree(site.root);
    const scan = await scanAppTree(path.join(site.root, 'app'));
    expect(await tree(site.root)).toEqual(before);
    const theme = path.join(site.docroot, 'wp-content', 'themes', 'acme-theme');
    expect(scan.excluded).toEqual([path.join(theme, '.teams', '.state')]);
    expect(scan.gitRepos).toEqual([theme]);
    expect(scan.teamsConfigs).toEqual([theme]);
    expect(scan.specials).toEqual([path.join(site.docroot, 'pipe')]);
    // wp-config, style.css, HEAD, config.yaml, build.sh, config-link
    expect(scan.files).toBe(6);
    expect(scan.bytes).toBeGreaterThan(LOCAL_WP_CONFIG.length);
  });

  for (const method of ['clone', 'copy'] as const) {
    it(`${method}: keeps symlinks verbatim, modes and mtimes; leaves out run state and FIFOs; reports file progress`, async () => {
      if (method === 'clone' && process.platform !== 'darwin') return;
      const site = await makeSite();
      execFileSync('/usr/bin/mkfifo', [path.join(site.docroot, 'pipe')]);
      const scan = await scanAppTree(path.join(site.root, 'app'));
      const before = await tree(site.root);
      const dest = path.join(base, 'sites', 'acme');
      await mkdir(dest, { recursive: true });
      const progress: Array<[number, number]> = [];
      await copyAppTree(scan, path.join(dest, 'app'), { method, onProgress: (d, n) => progress.push([d, n]) });

      expect(await tree(site.root)).toEqual(before);
      const theme = path.join(dest, 'app', 'public', 'wp-content', 'themes', 'acme-theme');
      expect(await files(path.join(dest, 'app'))).toEqual(
        (await files(path.join(site.root, 'app'))).filter((f) => !f.includes('.teams/.state') && !f.endsWith('pipe')),
      );
      expect(await readlink(path.join(theme, 'config-link'))).toBe('../../../wp-config.php');
      const sh = await stat(path.join(theme, 'build.sh'));
      expect((sh.mode & 0o777).toString(8)).toBe('750');
      expect(sh.mtime.toISOString()).toBe('2020-01-01T00:00:00.000Z');
      expect(await readFile(path.join(theme, '.git', 'HEAD'), 'utf8')).toContain('main');
      expect(await readFile(path.join(theme, '.teams', 'config.yaml'), 'utf8')).toContain('team');
      expect(progress[0]).toEqual([0, scan.files]);
      expect(progress.at(-1)).toEqual([scan.files, scan.files]);
    });
  }

  it('clone without anything to skip is a single cp -c; the method is clone on the same APFS volume', async () => {
    const src = path.join(base, 'src', 'app');
    await mkdir(path.join(src, 'public'), { recursive: true });
    await writeFile(path.join(src, 'public', 'index.php'), '<?php\n');
    const scan = await scanAppTree(src);
    expect((await copyMethodFor(src, path.join(base, 'sites', 'x'))).method).toBe(CLONE);
    if (process.platform !== 'darwin') return;
    const cps = fakeExec();
    await copyAppTree(scan, path.join(base, 'dest', 'app'), { method: 'clone', exec: cps.fn });
    expect(cps.calls).toEqual([{ cmd: '/bin/cp', args: ['-c', '-R', '-P', '-p', src, path.join(base, 'dest', 'app')] }]);
  });
});

describe('planAdoptLocalSite', () => {
  async function fixture(opts: { dumpAge?: number; datadir?: boolean } = {}) {
    const site = await makeSite();
    const localDir = await makeLocal({ datadir: opts.datadir ?? false });
    await writeLocalDump(site.root, opts.dumpAge ?? 0);
    const sitesRoot = path.join(base, 'sites');
    const { fn, calls } = fakeExec();
    const runtime = runtimeWith(fn, await ddevHome(8443));
    return { site, localDir, sitesRoot, runtime, calls };
  }

  it('plans the copy into the sites root and the DDEV setup on it, writing nothing', async () => {
    const { site, localDir, sitesRoot, runtime, calls } = await fixture({ datadir: true, dumpAge: 3 });
    const before = await tree(base);

    const plan = await planAdoptLocalSite(site, { runtime, localDir, sitesRoot });

    expect(await tree(base)).toEqual(before);
    expect(calls).toEqual([]); // no socket: no ping; never ddev/docker
    const dest = path.join(sitesRoot, 'acme');
    expect(plan).toMatchObject({
      siteId: site.id,
      slug: 'acme',
      setup: 'not-set-up',
      approot: dest,
      docroot: path.join(dest, 'app', 'public'),
      localUntouched: true,
      localDomain: 'acme.local',
      targetUrl: 'https://acme.ddev.site:8443',
      dbSource: 'auto',
      dbMethod: 'datadir',
      blockers: [],
    });
    expect(plan.copy).toMatchObject({
      source: path.join(site.root, 'app'),
      destination: dest,
      destinationExists: false,
      files: 7, // + app/sql/local.sql
      method: CLONE,
      enoughSpace: true,
      excluded: ['app/public/wp-content/themes/acme-theme/.teams/.state/'],
    });
    expect(plan.copy!.bytes).toBeGreaterThan(0);
    expect(plan.copy!.freeBytes).toBeGreaterThan(0);
    expect(plan.copy!.suggestedFolderName).toBeUndefined();
    const notes = plan.copy!.notes.join('\n');
    expect(notes).toMatch(/conf\/ and logs\//);
    expect(notes).toMatch(/git repositories are duplicated.*app\/public\/wp-content\/themes\/acme-theme/);
    expect(notes).toMatch(/\.teams configs are duplicated/);
    expect(plan.writes.map((w) => path.relative(dest, w))).toEqual([
      '.ddev/config.yaml',
      '.ddev/php/navette.ini',
      '.ddev/navette-prepend.php',
      '.ddev/navette.json',
    ]);
    expect(plan.dbSources.map((s) => s.method)).toEqual(['socket', 'datadir', 'dump']);
    expect(plan.replacements[0]).toEqual(expect.objectContaining({ from: 'https://acme.local', to: 'https://acme.ddev.site:8443' }));
    expect(plan.steps).toEqual(Object.entries(ADOPT_STEPS).map(([id, title]) => ({ id, title })));
    expect(plan.warnings.join('\n')).not.toMatch(/day\(s\) old/); // datadir chosen: the dump's age is not a warning
    expect(JSON.parse(JSON.stringify(plan))).toEqual(plan);
  });

  it('a taken destination is a blocker with a suggested folder name; --folder picks another one', async () => {
    const { site, localDir, sitesRoot, runtime } = await fixture();
    await mkdir(path.join(sitesRoot, 'acme'), { recursive: true });
    await mkdir(path.join(sitesRoot, 'acme-2'), { recursive: true });
    const taken = await planAdoptLocalSite(site, { runtime, localDir, sitesRoot });
    expect(taken.copy).toMatchObject({ destinationExists: true, suggestedFolderName: 'acme-3' });
    expect(taken.blockers.join('\n')).toMatch(/already exists.*acme-3/);

    const other = await planAdoptLocalSite(site, { runtime, localDir, sitesRoot, folderName: 'acme-3' });
    expect(other.copy!.destination).toBe(path.join(sitesRoot, 'acme-3'));
    expect(other.blockers).toEqual([]);

    await expect(planAdoptLocalSite(site, { runtime, localDir, sitesRoot, folderName: '../escape' })).rejects.toMatchObject({
      code: 'ADOPT_BAD_FOLDER_NAME',
    });
    await expect(planAdoptLocalSite(site, { runtime, localDir, sitesRoot, folderName: 'Acme' })).rejects.toMatchObject({
      code: 'ADOPT_BAD_FOLDER_NAME',
    });
  });

  it("blocks a destination inside Local's folder and a missing database source", async () => {
    const { site, localDir, runtime } = await fixture();
    await rm(path.join(site.root, 'app', 'sql'), { recursive: true });
    const plan = await planAdoptLocalSite(site, { runtime, localDir, sitesRoot: path.join(site.root, 'copies') });
    expect(plan.dbMethod).toBeNull();
    expect(plan.blockers.join('\n')).toMatch(/overlaps Local's site folder/);
    expect(plan.blockers.join('\n')).toMatch(/no usable database source/);
    const sock = await planAdoptLocalSite(site, { runtime, localDir, sitesRoot: path.join(base, 'sites'), dbSource: 'socket' });
    expect(sock.blockers).toEqual([expect.stringMatching(/"socket" is not usable/)]);
  });

  it('an adopted site plans a reimport: no copy, the dump age warning, reimport warning', async () => {
    const { site, localDir, sitesRoot, runtime } = await fixture({ dumpAge: 5 });
    const copyRoot = path.join(sitesRoot, 'acme');
    await mkdir(path.join(copyRoot, 'app', 'public'), { recursive: true });
    await writeFile(path.join(copyRoot, 'app', 'public', 'wp-config.php'), LOCAL_WP_CONFIG);
    const adopted = SiteSchema.parse({
      ...site,
      root: copyRoot,
      docroot: path.join(copyRoot, 'app', 'public'),
      importedFrom: { ...site.importedFrom, localRoot: site.root },
    });
    await writeProjectFiles(adopted);
    await markProjectAdopted(copyRoot);
    const plan = await planAdoptLocalSite(adopted, { runtime, localDir, sitesRoot });
    expect(plan.setup).toBe('set-up');
    expect(plan.copy).toBeNull();
    expect(plan.approot).toBe(copyRoot);
    expect(plan.steps.map((s) => s.id)).toEqual(['extract', 'configure', 'start', 'import', 'rewrite', 'verify']);
    expect(plan.dbMethod).toBe('dump');
    // T180: what `ddev import-db --no-drop` does: the dump's tables replace the same tables, the others stay
    expect(plan.warnings).toContain(
      "already set up: adopting again (reimport) replaces the tables that are in Local's database; tables that are only in the DDEV database stay",
    );
    expect(plan.warnings.join('\n')).not.toMatch(/replaces the DDEV database/);
    expect(plan.warnings.join('\n')).toMatch(/5 day\(s\) old/);
  });

  it('refuses a site without a Local domain (ADOPT_NO_LOCAL_DOMAIN)', async () => {
    const site = await makeSite({ local: false });
    await expect(planAdoptLocalSite(site, { runtime: runtimeWith(fakeExec().fn) })).rejects.toMatchObject({ code: 'ADOPT_NO_LOCAL_DOMAIN' });
  });
});

describe('adoptLocalSite (mocked DDEV, real copy)', () => {
  let currentJob: Job<AdoptResult> | undefined;

  /** DDEV mock: empty `ddev list`, Docker up, describe running at `url`; `fail` makes one subcommand throw; `cancelOn` cancels the job. */
  function ddevMock(opts: { url?: string; fail?: string; state?: string; cancelOn?: string } = {}) {
    return fakeExec((_cmd, args) => {
      if (opts.cancelOn && args.includes(opts.cancelOn)) currentJob?.cancel();
      if (opts.fail && args.includes(opts.fail)) throw new Error(`${opts.fail} failed`);
      if (args[0] === 'list') return envelope([]);
      if (args[0] === 'describe') return envelope({ name: 'acme', status: opts.state ?? 'running', httpsurl: opts.url ?? 'https://acme.ddev.site:8443' });
      // `ddev start` decides: exit 0 = running, URL from the line it prints last
      if (args[0] === 'start') return reachedAt(opts.url ?? 'https://acme.ddev.site:8443');
      if (args.includes('search-replace')) return '3\n';
      return '';
    });
  }

  interface Fx {
    site: Site;
    registry: SiteRegistry;
    sitesRoot: string;
    localDir: string;
    dest: string;
  }

  async function fixture(): Promise<Fx> {
    const registry = new SiteRegistry({ dataDir: path.join(base, 'data') });
    const raw = await makeSite();
    const { id: _id, environments: _e, createdAt: _c, updatedAt: _u, ...input } = raw;
    const site = await registry.addSite({ ...input, localUrl: 'https://acme.ddev.site:9999' });
    await writeLocalDump(site.root);
    const localDir = await makeLocal();
    const sitesRoot = path.join(base, 'sites');
    return { site, registry, sitesRoot, localDir, dest: path.join(sitesRoot, 'acme') };
  }

  async function runAdopt(fx: Fx, site: Site, fn: ExecFn, extra: Partial<AdoptOptions> = {}) {
    const job = new Job<AdoptResult>({ kind: 'site.adopt' });
    currentJob = job;
    const events: JobEvent[] = [];
    job.subscribe((e) => events.push(e));
    const snap = await job.run((ctx) =>
      adoptLocalSite(site, ctx, {
        runtime: runtimeWith(fn),
        registry: fx.registry,
        dbSource: 'dump',
        localDir: fx.localDir,
        sitesRoot: fx.sitesRoot,
        scratchRoot: base,
        skipVerify: true,
        ...extra,
      }),
    );
    const starts = events.flatMap((e) => (e.type === 'step-start' ? [e] : []));
    const titles = starts.map((e) => e.title);
    const stepProgress = events.flatMap((e) => (e.type === 'progress' && e.unit === 'step' ? [[e.current, e.total, e.message]] : []));
    const fileProgress = events.flatMap((e) => (e.type === 'progress' && e.unit === 'file' ? [e] : []));
    const failed = events.find((e) => e.type === 'step-end' && e.status !== 'succeeded');
    const failedTitle = failed?.type === 'step-end' ? starts.find((s) => s.stepId === failed.stepId)?.title : undefined;
    return { snap, job, titles, starts, stepProgress, fileProgress, failedTitle };
  }

  it('copies app/ into the sites root, sets DDEV up on the copy, updates the registry; Local is untouched', async () => {
    const fx = await fixture();
    const localBefore = await tree(fx.site.root);
    const mock = ddevMock();

    const r = await runAdopt(fx, fx.site, mock.fn);

    expect(r.snap.error?.message).toBeUndefined();
    expect(r.snap.status).toBe('succeeded');
    const order = ['extract', 'copy', 'configure', 'start', 'import', 'rewrite'] as const;
    expect(r.titles).toEqual(order.map((id) => ADOPT_STEPS[id]));
    expect(r.stepProgress).toEqual(order.map((id, i) => [i, 6, ADOPT_STEPS[id]]));
    const copyStep = r.starts.find((s) => s.title === ADOPT_STEPS.copy)!;
    expect(r.fileProgress.length).toBeGreaterThan(0);
    expect(r.fileProgress.every((e) => e.type === 'progress' && e.stepId === copyStep.stepId)).toBe(true);
    expect(r.fileProgress.at(-1)).toMatchObject({ current: 7, total: 7 });

    // Local's folder: not a single byte, mode or mtime changed, no .ddev
    expect(await tree(fx.site.root)).toEqual(localBefore);
    // the copy: app/ only, without the run state
    expect(await readdir(fx.dest)).toEqual(expect.arrayContaining(['app', '.ddev']));
    expect(await readdir(fx.dest)).not.toContain('conf');
    expect(await readdir(fx.dest)).not.toContain('logs');
    expect((await files(path.join(fx.dest, 'app'))).some((f) => f.includes('.teams/.state'))).toBe(false);
    // DDEV ran in the copy
    for (const c of mock.calls.filter((c) => c.cmd === '/bin/ddev' && c.args[0] !== 'list')) expect(c.cwd).toBe(fx.dest);

    const result = r.job.result!;
    expect(result).toMatchObject({ url: 'https://acme.ddev.site:8443', root: fx.dest, extraction: { method: 'dump' } });
    expect(result.extraction.detail).toContain(path.join(fx.site.root, 'app', 'sql', 'local.sql'));
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    const meta = JSON.parse(await readFile(path.join(fx.dest, '.ddev', 'navette.json'), 'utf8')) as { adoptedAt: string };
    const now = await fx.registry.requireSite(fx.site.id);
    expect(now).toMatchObject({
      root: fx.dest,
      docroot: path.join(fx.dest, 'app', 'public'),
      localUrl: 'https://acme.ddev.site:8443',
      importedFrom: { tool: 'local', localSiteId: 'LOCALID', localDomain: 'acme.local', localRoot: fx.site.root, adoptedAt: meta.adoptedAt },
    });
    expect(await siteSetupState(now)).toBe('set-up');
    expect(await siteSetupState(fx.site)).toBe('not-set-up'); // Local's folder never becomes a DDEV project
    expect(mock.calls.filter((c) => c.args.includes('search-replace')).map((c) => c.args.join(' ')).join('\n')).toContain('acme');
    expect(result.replacements[0]).toEqual(expect.objectContaining({ from: 'https://acme.local', to: 'https://acme.ddev.site:8443' }));
  });

  it('ADOPT_ALREADY_SET_UP without reimport; a reimport skips the copy and re-reads Local', async () => {
    const fx = await fixture();
    expect((await runAdopt(fx, fx.site, ddevMock().fn)).snap.status).toBe('succeeded');
    const adopted = await fx.registry.requireSite(fx.site.id);
    const first = adopted.importedFrom!.adoptedAt!;

    const blocked = ddevMock();
    const r = await runAdopt(fx, adopted, blocked.fn);
    expect(r.snap.error?.code).toBe('ADOPT_ALREADY_SET_UP');
    expect(r.snap.error?.message).toBe(
      `${adopted.slug} is already set up in DDEV: adopting again replaces the tables Local has in its DDEV database, other tables stay (pass reimport to confirm)`,
    );
    expect(blocked.calls).toEqual([]);
    expect(r.titles).toEqual([]);

    await new Promise((res) => setTimeout(res, 5));
    const re = await runAdopt(fx, adopted, ddevMock().fn, { reimport: true });
    expect(re.snap.status).toBe('succeeded');
    expect(re.titles).not.toContain(ADOPT_STEPS.copy);
    expect(re.stepProgress.map((p) => p.slice(0, 2))).toEqual([0, 1, 2, 3, 4].map((i) => [i, 5]));
    expect(re.job.result!.extraction.detail).toContain(path.join(fx.site.root, 'app', 'sql'));
    const after = await fx.registry.requireSite(fx.site.id);
    expect(after.root).toBe(fx.dest);
    expect(after.importedFrom!.localRoot).toBe(fx.site.root);
    expect(Date.parse(after.importedFrom!.adoptedAt!)).toBeGreaterThan(Date.parse(first));

    // a reimport failing before its import leaves the state as it was; once the import started it is not set up
    const early = await runAdopt(fx, after, ddevMock({ fail: 'start' }).fn, { reimport: true });
    expect(early.failedTitle).toBe(ADOPT_STEPS.start);
    expect(await siteSetupState(after)).toBe('set-up');
    const late = await runAdopt(fx, after, ddevMock({ fail: 'import-db' }).fn, { reimport: true });
    expect(late.failedTitle).toBe(ADOPT_STEPS.import);
    expect(await siteSetupState(after)).toBe('not-set-up');
    // the copy is not ours to roll back on a reimport
    expect(await readdir(fx.dest)).toContain('app');
    expect((await runAdopt(fx, after, ddevMock().fn)).snap.status).toBe('succeeded');
    expect(await siteSetupState(after)).toBe('set-up');
  });

  it('a failed import rolls back: DDEV project and copy removed, registry untouched; a retry works', async () => {
    const fx = await fixture();
    const localBefore = await tree(fx.site.root);
    const mock = ddevMock({ fail: 'import-db' });
    const r = await runAdopt(fx, fx.site, mock.fn);
    expect(r.snap.status).toBe('failed');
    expect(r.failedTitle).toBe(ADOPT_STEPS.import);
    expect(mock.calls.some((c) => c.args.join(' ') === 'delete --omit-snapshot --yes' && c.cwd === fx.dest)).toBe(true);
    await expect(stat(fx.dest)).rejects.toThrow();
    expect(await readdir(fx.sitesRoot)).toEqual([]);
    expect(await fx.registry.requireSite(fx.site.id)).toMatchObject({ root: fx.site.root, localUrl: 'https://acme.ddev.site:9999' });
    expect((await fx.registry.requireSite(fx.site.id)).importedFrom?.localRoot).toBeUndefined();
    expect(await tree(fx.site.root)).toEqual(localBefore);
    expect(await siteSetupState(fx.site)).toBe('not-set-up');

    expect((await runAdopt(fx, fx.site, ddevMock().fn)).snap.status).toBe('succeeded');
  });

  it('a cancel mid-way rolls back too (the cleanup still runs on a cancelled job)', async () => {
    const fx = await fixture();
    const mock = ddevMock({ cancelOn: 'start' });
    const r = await runAdopt(fx, fx.site, mock.fn);
    expect(r.snap.status).toBe('cancelled');
    expect(mock.calls.some((c) => c.args[0] === 'delete')).toBe(true);
    await expect(stat(fx.dest)).rejects.toThrow();
    expect((await fx.registry.requireSite(fx.site.id)).root).toBe(fx.site.root);
  });

  it('a failed `ddev start` fails the start step and rolls back', async () => {
    const fx = await fixture();
    const r = await runAdopt(fx, fx.site, ddevMock({ fail: 'start' }).fn);
    expect(r.snap.error?.message).toContain('start failed');
    expect(r.failedTitle).toBe(ADOPT_STEPS.start);
    await expect(stat(fx.dest)).rejects.toThrow();
  });

  it('refuses an existing destination (ADOPT_DEST_EXISTS) and a bad folder name before doing anything', async () => {
    const fx = await fixture();
    await mkdir(path.join(fx.dest, 'mine'), { recursive: true });
    const mock = ddevMock();
    const r = await runAdopt(fx, fx.site, mock.fn);
    expect(r.snap.error?.code).toBe('ADOPT_DEST_EXISTS');
    expect(r.snap.error?.details).toMatchObject({ suggestedFolderName: 'acme-2' });
    expect(r.titles).toEqual([]);
    expect(mock.calls).toEqual([]);
    expect(await readdir(fx.dest)).toEqual(['mine']); // never touched, never rolled back

    const bad = await runAdopt(fx, fx.site, mock.fn, { folderName: 'no/slash' });
    expect(bad.snap.error?.code).toBe('ADOPT_BAD_FOLDER_NAME');
    const ok = await runAdopt(fx, fx.site, ddevMock().fn, { folderName: 'acme-2' });
    expect(ok.job.result!.root).toBe(path.join(fx.sitesRoot, 'acme-2'));
  });

  it('a verify failure after the rewrite keeps the copy and counts as set up (7 steps with verify)', async () => {
    const fx = await fixture();
    // port 1 on 127.0.0.1: curl is refused at once, verifyTimeoutMs 0 gives up after one try
    const r = await runAdopt(fx, fx.site, ddevMock({ url: 'https://acme.ddev.site:1' }).fn, { skipVerify: false, verifyTimeoutMs: 0 });
    expect(r.snap.error?.code).toBe('ADOPT_VERIFY_FAILED');
    expect(r.failedTitle).toBe(ADOPT_STEPS.verify);
    expect(r.titles).toEqual(Object.values(ADOPT_STEPS));
    expect(r.stepProgress.map((p) => p.slice(0, 2))).toEqual([0, 1, 2, 3, 4, 5, 6].map((i) => [i, 7]));
    const now = await fx.registry.requireSite(fx.site.id);
    expect(now.root).toBe(fx.dest);
    expect(await siteSetupState(now)).toBe('set-up');
  });

  it('refuses a site without a Local domain before doing anything (ADOPT_NO_LOCAL_DOMAIN)', async () => {
    const fx = await fixture();
    const { importedFrom: _i, ...noLocal } = fx.site;
    const mock = ddevMock();
    const r = await runAdopt(fx, noLocal, mock.fn);
    expect(r.snap.error?.code).toBe('ADOPT_NO_LOCAL_DOMAIN');
    expect(mock.calls).toEqual([]);
  });

  describe('per-site lock', () => {
    it('holds the lock (op adopt, in the registry data dir) for the whole job: a sync on the site meanwhile is refused, naming it', async () => {
      const fx = await fixture();
      const data = fx.registry.dataDir;
      const g = gated(ddevMock().fn, (_cmd, args) => args[0] === 'start');
      const running = runAdopt(fx, fx.site, g.fn);
      const job = currentJob!;
      await g.reached;
      expect(await lockHolder(data, fx.site.id)).toMatchObject({ op: 'adopt', pid: process.pid, jobId: job.id });

      const { plan, deps } = await plannedPull(fx.site, data);
      await expect(executeSync(plan, testCtx(), deps)).rejects.toMatchObject({
        code: 'SYNC_SITE_BUSY',
        message: expect.stringMatching(/^Another operation \(adopt, this process, since [^)]+\) is already running on this site$/),
      });
      g.open();
      expect((await running).snap.status).toBe('succeeded');
      expect(await lockHolder(data, fx.site.id)).toBeUndefined();
      // and the sync goes through once adopt is done
      expect((await executeSync(plan, testCtx(), deps)).verification.ok).toBe(true);
    });

    it('a sync holding the lock in another process: adopt refused before doing anything, naming it; its lock is left alone', async () => {
      const fx = await fixture();
      const pid = await holdLockElsewhere(fx.registry.dataDir, fx.site.id, 'sync');
      const mock = ddevMock();
      const r = await runAdopt(fx, fx.site, mock.fn);
      expect(r.snap.error).toMatchObject({
        code: 'SYNC_SITE_BUSY',
        message: `Another operation (sync, pid ${pid}, since 2026-12-07T10:00:00.000Z) is running on this site`,
        details: { holder: { pid, op: 'sync' } },
      });
      expect(r.titles).toEqual([]);
      expect(mock.calls).toEqual([]);
      await expect(stat(fx.dest)).rejects.toThrow();
      expect(await lockHolder(fx.registry.dataDir, fx.site.id)).toMatchObject({ pid, op: 'sync' });
    });

    it('released after a failure (once the rollback ran) and after a cancel; an explicit dataDir wins over the registry', async () => {
      const fx = await fixture();
      const data = fx.registry.dataDir;
      const failing = ddevMock({ fail: 'import-db' });
      let duringRollback: Record<string, unknown> | undefined;
      const fn: ExecFn = async (cmd, args = [], opts = {}) => {
        if (args[0] === 'delete') duringRollback = await lockHolder(data, fx.site.id);
        return failing.fn(cmd, args, opts);
      };
      const failed = await runAdopt(fx, fx.site, fn);
      expect(failed.snap.status).toBe('failed');
      expect(duringRollback).toMatchObject({ op: 'adopt' });
      expect(await lockHolder(data, fx.site.id)).toBeUndefined();

      const cancelled = await runAdopt(fx, fx.site, ddevMock({ cancelOn: 'start' }).fn);
      expect(cancelled.snap.status).toBe('cancelled');
      expect(await lockHolder(data, fx.site.id)).toBeUndefined();

      const other = path.join(base, 'other-data');
      await holdLockElsewhere(other, fx.site.id, 'runtime');
      const busy = await runAdopt(fx, fx.site, ddevMock().fn, { dataDir: other });
      expect(busy.snap.error).toMatchObject({ code: 'SYNC_SITE_BUSY', message: expect.stringContaining('(runtime, pid ') });
      expect((await runAdopt(fx, fx.site, ddevMock().fn)).snap.status).toBe('succeeded');
    });
  });
});
