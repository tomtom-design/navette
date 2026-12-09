/*
 * End-to-end tests against real DDEV + Docker. Gated by NAVETTE_E2E=1 (they pull images, start
 * containers and take minutes). Everything happens in a scratch dir (NAVETTE_E2E_DIR, default the
 * OS temp dir, which Docker Desktop shares) and every DDEV project created is deleted at the end.
 *
 *   NAVETTE_E2E=1 NAVETTE_E2E_DIR=/private/tmp/xyz pnpm --filter @navette/core test
 *
 * The adopt test copies ONE real Local site, named by NAVETTE_E2E_LOCAL_SITE (no default: those
 * tests are skipped when it is unset, so no real site name needs to live in this file). Its MySQL
 * data dir and docroot are copied (read-only) into the scratch dir; Local's own folders are never
 * written to, and nothing is ever started on the real site folder.
 *
 *   NAVETTE_E2E=1 NAVETTE_E2E_LOCAL_SITE=<folder-name-under-~/LocalSites> pnpm --filter @navette/core test
 */
import { createHash, randomBytes } from 'node:crypto';
import { cp, lstat, mkdir, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ADOPT_STEPS,
  adoptLocalSite,
  buildSearchReplacePairs,
  DdevRuntime,
  Job,
  planAdoptLocalSite,
  readLocalSites,
  SiteRegistry,
  SiteSchema,
  siteSetupState,
} from '../src/index.js';
import type { AdoptResult, JobEvent, RuntimeStatusEvent, Site } from '../src/index.js';
import { testCtx } from './helpers/ctx.js';

const E2E = process.env.NAVETTE_E2E === '1';
const LOCAL_SITE = process.env.NAVETTE_E2E_LOCAL_SITE;
const MIN = 60_000;
const ctx = testCtx({ echo: process.env.NAVETTE_E2E_VERBOSE === '1' });

/** Best-effort teardown that must never throw: remove the DDEV project even if a test failed midway. */
async function teardown(runtime: DdevRuntime | undefined, site: Site | undefined): Promise<void> {
  if (!runtime || !site) return;
  await runtime.remove(site, testCtx(), { keepDatabase: false }).catch(() => undefined);
  await runtime.cli.ddev(['delete', '-O', '-y'], { cwd: site.root, timeoutMs: 5 * MIN }).catch(() => undefined);
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

describe.skipIf(!E2E)('DdevRuntime e2e (throwaway WordPress site)', () => {
  let scratch: string;
  let site: Site;
  let runtime: DdevRuntime;
  let url: string;
  const timings: Record<string, number> = {};
  const timed = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const t = Date.now();
    try {
      return await fn();
    } finally {
      timings[name] = Math.round((Date.now() - t) / 100) / 10;
    }
  };

  beforeAll(async () => {
    const dir = process.env.NAVETTE_E2E_DIR ?? (await realpath(tmpdir()));
    scratch = path.join(dir, `navette-e2e-${randomBytes(3).toString('hex')}`);
    const slug = `e2e-${randomBytes(3).toString('hex')}`;
    const root = path.join(scratch, slug);
    const docroot = path.join(root, 'app', 'public');
    await mkdir(docroot, { recursive: true });
    // Local-style wp-config: DB_HOST=localhost, root/root, db "local".
    await writeFile(
      path.join(docroot, 'wp-config.php'),
      `<?php
define( 'DB_NAME', 'local' );
define( 'DB_USER', 'root' );
define( 'DB_PASSWORD', 'root' );
define( 'DB_HOST', 'localhost' );
define( 'DB_CHARSET', 'utf8' );
define( 'DB_COLLATE', '' );
$table_prefix = 'wp_';
define( 'WP_DEBUG', false );
if ( ! defined( 'ABSPATH' ) ) { define( 'ABSPATH', __DIR__ . '/' ); }
require_once ABSPATH . 'wp-settings.php';
`,
    );
    site = SiteSchema.parse({
      id: slug,
      slug,
      name: slug,
      root,
      docroot,
      localUrl: `https://${slug}.ddev.site:8443`,
      runtime: { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
      environments: [],
    });
    runtime = new DdevRuntime({ listSites: () => Promise.resolve([site]) });
  }, 5 * MIN);

  afterAll(async () => {
    console.log('e2e timings (s):', JSON.stringify(timings));
    await teardown(runtime, site);
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }, 10 * MIN);

  it('reports a healthy runtime', async () => {
    const h = await runtime.health();
    expect(h.providerInstalled).toBe(true);
    expect(h.dockerRunning).toBe(true);
    expect(h.routerPorts).toEqual({ http: 8080, https: 8443 });
    expect(h.providerVersion).toMatch(/^v\d+\./);
  });

  it('ensureProject writes only inside .ddev; status is stopped/missing before start', async () => {
    await runtime.ensureProject(site, ctx);
    expect(await readFile(path.join(site.root, '.ddev', 'navette.json'), 'utf8')).toContain('"dbName": "local"');
    expect((await runtime.status(site)).state).toMatch(/stopped|missing|unknown/);
  });

  it('starts, installs WordPress and reports status', { timeout: 20 * MIN }, async () => {
    const pushed: RuntimeStatusEvent[] = [];
    const off = runtime.onStatus((e) => pushed.push(e));
    const st = await timed('start', () => runtime.start(site, ctx));
    expect(st.state).toBe('running');
    expect(st.url).toMatch(/^https:\/\/e2e-[0-9a-f]+\.ddev\.site:8443$/);
    expect((st.raw as { performanceMode?: string }).performanceMode).toBe('none');
    // T79: the per-start details (db host port) follow from a background `ddev describe`
    for (let i = 0; i < 100 && !pushed.some((e) => e.status.dbHostPort); i++) await new Promise((r) => setTimeout(r, 100));
    off();
    const detailed = pushed.find((e) => e.status.dbHostPort)?.status;
    expect(detailed).toMatchObject({ state: 'running', url: st.url });
    expect(detailed?.dbHostPort).toBeGreaterThan(0);
    expect((await runtime.status(site)).dbHostPort).toBe(detailed?.dbHostPort);
    url = st.url!;
    const t = runtime.localTarget(site);
    await t.wp(['core', 'download'], ctx, { timeoutMs: 10 * MIN });
    await t.wp(['db', 'create'], ctx);
    await t.wp(
      ['core', 'install', `--url=${url}`, '--title=E2E', '--admin_user=admin', '--admin_password=admin-pw-e2e', '--admin_email=a@example.com', '--skip-email'],
      ctx,
      { timeoutMs: 5 * MIN },
    );
    expect(await t.homeUrl(ctx)).toBe(url);
    // no files written into the docroot by DDEV itself
    await expect(stat(path.join(site.docroot, 'wp-config-ddev.php'))).rejects.toThrow();
    const all = await runtime.statusAll();
    expect(all.get(site.id)?.state).toBe('running');
  });

  it('T79: start on a running site returns at once (no ddev start); read-only WP-CLI goes through docker exec like ddev exec', { timeout: 5 * MIN }, async () => {
    const c = testCtx();
    const again = await timed('start (already running)', () => runtime.start(site, c));
    expect(again).toMatchObject({ state: 'running', url });
    expect(c.lines.some((l) => l.includes('$ ') && l.includes(' start'))).toBe(false);
    expect(timings['start (already running)']).toBeLessThan(3);

    // same user, working dir and environment as `ddev exec --raw`
    const dir = '/var/www/html/app/public';
    const probe = ['sh', '-c', 'id; pwd; env | sort'];
    const viaDocker = await runtime.web.run(site, dir, probe);
    const viaDdev = await runtime.cli.ddev(['exec', '--raw', '-d', dir, '--', ...probe], { cwd: site.root });
    expect(viaDocker?.stdout).toBe(viaDdev.stdout);

    const t = runtime.localTarget(site);
    const spy = testCtx();
    expect(await timed('homeUrl (docker exec)', () => t.homeUrl(spy))).toBe(url);
    const commands = spy.lines.filter((l) => l.startsWith('debug: $ '));
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatch(/\/docker exec -w \/var\/www\/html\/app\/public /);
    // the same read through ddev exec (no opt-in) answers the same
    const viaDdevHome = await timed('option get home (ddev exec)', () => t.wp(['option', 'get', 'home', '--skip-plugins', '--skip-themes'], testCtx()));
    expect(viaDdevHome.stdout.trim()).toBe(url);
  });

  it('wp, export/import (plain, gz, tables), snapshot/restore', { timeout: 10 * MIN }, async () => {
    const t = runtime.localTarget(site);
    expect((await t.wp(['option', 'get', 'blogname'], ctx)).stdout.trim()).toBe('E2E');

    const f = path.join(scratch, 'x.sql');
    await timed('dbExport', () => t.dbExport(f, ctx));
    expect(await readFile(f, 'utf8')).toContain('CREATE TABLE `wp_options`');
    const gz = path.join(scratch, 'x.sql.gz');
    await t.dbExport(gz, ctx, { gzip: true, excludeTables: ['wp_comments', 'wp_commentmeta'] });
    expect((await readFile(gz)).subarray(0, 2).toString('hex')).toBe('1f8b');
    const only = path.join(scratch, 'only.sql');
    await t.dbExport(only, ctx, { tables: ['wp_options'] });
    const onlyText = await readFile(only, 'utf8');
    expect(onlyText).toContain('CREATE TABLE `wp_options`');
    expect(onlyText).not.toContain('CREATE TABLE `wp_posts`');

    await t.wp(['option', 'update', 'blogname', 'Changed'], ctx);
    await timed('dbImport', () => t.dbImport(gz, ctx));
    expect((await t.wp(['option', 'get', 'blogname'], ctx)).stdout.trim()).toBe('E2E');

    await timed('snapshot', () => t.snapshot('e2e-snap', ctx));
    await t.wp(['option', 'update', 'blogname', 'AfterSnapshot'], ctx);
    await timed('restoreSnapshot', () => t.restoreSnapshot('e2e-snap', ctx));
    expect((await t.wp(['option', 'get', 'blogname'], ctx)).stdout.trim()).toBe('E2E');
  });

  it('searchReplace on the live DB keeps serialized data valid', { timeout: 10 * MIN }, async () => {
    const t = runtime.localTarget(site);
    const data = { a: 'http://old.local/x', b: ['http://old.local/y', 'plain'] };
    await t.wp(['option', 'update', 'nv_ser', JSON.stringify(data), '--format=json'], ctx);
    const c = testCtx();
    await timed('searchReplace', () => t.searchReplace([{ from: 'http://old.local', to: 'https://new.example.org' }], c));
    expect(c.lines.join('\n')).toMatch(/search-replace "http:\/\/old\.local" -> "https:\/\/new\.example\.org": [1-9]\d* replacement/);
    const back = JSON.parse((await t.wp(['option', 'get', 'nv_ser', '--format=json'], ctx)).stdout.trim()) as typeof data;
    expect(back).toEqual({ a: 'https://new.example.org/x', b: ['https://new.example.org/y', 'plain'] });
  });

  it('host-boundary pairs (--regex marking pass) keep serialized data valid and skip look-alike hosts', { timeout: 10 * MIN }, async () => {
    const t = runtime.localTarget(site);
    const alike = ['http://old.locally.test/y', 'http://old.local.au/z', 'https://sub.old.local/w', '//old.local-2/v'];
    const data = { a: 'http://old.local/x', b: ['//old.local', 'http:\\/\\/old.local\\/j', ...alike] };
    await t.wp(['option', 'update', 'nv_ser3', JSON.stringify(data), '--format=json'], ctx);
    const c = testCtx();
    const pairs = buildSearchReplacePairs({ home: 'http://old.local' }, { home: 'https://new.example.org' });
    await timed('searchReplace (host boundary)', () => t.searchReplace(pairs, c));
    expect(c.lines.join('\n')).toMatch(/search-replace --regex .*: [1-9]\d* replacement/);
    const back = JSON.parse((await t.wp(['option', 'get', 'nv_ser3', '--format=json'], ctx)).stdout.trim()) as typeof data;
    expect(back).toEqual({ a: 'https://new.example.org/x', b: ['//new.example.org', 'https:\\/\\/new.example.org\\/j', ...alike] });
    const sql = "SELECT COUNT(*) FROM wp_options WHERE LOCATE('__NAVETTE_SR_', option_value) > 0";
    expect((await t.wp(['db', 'query', sql, '--skip-column-names'], ctx)).stdout.trim()).toBe('0');
  });

  it('exportWithReplacements leaves the live DB untouched and the dump valid', { timeout: 15 * MIN }, async () => {
    const t = runtime.localTarget(site);
    const data = { a: 'http://e2e-src.local/x', b: ['http://e2e-src.local/y'] };
    await t.wp(['option', 'update', 'nv_ser2', JSON.stringify(data), '--format=json'], ctx);
    const normalize = (s: string): string => sha(s.replace(/^-- Dump completed.*$/m, ''));
    const before = path.join(scratch, 'before.sql');
    const after = path.join(scratch, 'after.sql');
    await t.dbExport(before, ctx);

    const out = path.join(scratch, 'replaced.sql');
    await timed('exportWithReplacements', () =>
      t.exportWithReplacements(
        [
          { from: 'http://e2e-src.local', to: 'https://shortened.io' },
          { from: 'https://shortened.io', to: 'https://a-much-longer-target-host.example.org' },
        ],
        out,
        ctx,
      ),
    );

    // live DB unchanged
    await t.dbExport(after, ctx);
    expect(normalize(await readFile(after, 'utf8'))).toBe(normalize(await readFile(before, 'utf8')));
    expect((await t.wp(['option', 'get', 'nv_ser2', '--format=json'], ctx)).stdout).toContain('e2e-src.local');

    // the dump carries the chained replacements, with correct serialized lengths
    const sql = await readFile(out, 'utf8');
    expect(sql).not.toContain('e2e-src.local');
    expect(sql).toContain('https://a-much-longer-target-host.example.org/x');
    const s = 'https://a-much-longer-target-host.example.org/x';
    expect(sql).toContain(`s:${s.length}:\\"${s}\\"`);

    // scratch database is gone
    const dbs = await runtime.cli.ddev(
      ['exec', '-s', 'db', '--raw', '--', 'env', 'MYSQL_PWD=root', 'mysql', '-uroot', '-N', '-e', 'SHOW DATABASES'],
      { cwd: site.root },
    );
    expect(dbs.stdout).not.toContain('navette_scratch_');
    // and the .ddev temp dir is empty
    await expect(stat(path.join(site.root, '.ddev', 'navette-tmp', 'x'))).rejects.toThrow();
  });

  it('exportWithReplacements with host-boundary pairs: live DB untouched, REPLACE INTO dump, look-alikes kept', { timeout: 15 * MIN }, async () => {
    const t = runtime.localTarget(site);
    const data = { a: 'http://e2e-bnd.local/x', b: ['//e2e-bnd.local', 'http://e2e-bnd.local.au/y', 'http://e2e-bnd.localhost/z'] };
    await t.wp(['option', 'update', 'nv_ser4', JSON.stringify(data), '--format=json'], ctx);
    const normalize = (s: string): string => sha(s.replace(/^-- Dump completed.*$/m, ''));
    const before = path.join(scratch, 'before-bnd.sql');
    const after = path.join(scratch, 'after-bnd.sql');
    await t.dbExport(before, ctx);

    const out = path.join(scratch, 'replaced-bnd.sql');
    const pairs = buildSearchReplacePairs({ home: 'http://e2e-bnd.local' }, { home: 'https://a-longer-target.example.org' });
    await timed('exportWithReplacements (host boundary)', () => t.exportWithReplacements(pairs, out, ctx));

    await t.dbExport(after, ctx);
    expect(normalize(await readFile(after, 'utf8'))).toBe(normalize(await readFile(before, 'utf8')));

    const sql = await readFile(out, 'utf8');
    expect(sql).toMatch(/^REPLACE INTO `wp_options`/m);
    expect(sql).not.toMatch(/^INSERT INTO/m);
    expect(sql).not.toContain('__NAVETTE_SR_');
    const s = 'https://a-longer-target.example.org/x';
    expect(sql).toContain(`s:${s.length}:\\"${s}\\"`);
    for (const alike of ['http://e2e-bnd.local.au/y', 'http://e2e-bnd.localhost/z']) expect(sql).toContain(`s:${alike.length}:\\"${alike}\\"`);
    expect(sql).not.toContain('//e2e-bnd.local\\"');
  });

  it('restart, stop and remove', { timeout: 15 * MIN }, async () => {
    const r = await timed('restart', () => runtime.restart(site, ctx));
    expect(r.state).toBe('running');
    await timed('stop', () => runtime.stop(site, ctx));
    expect((await runtime.status(site)).state).toBe('stopped');
    await timed('remove', () => runtime.remove(site, ctx));
    expect((await runtime.statusAll()).has(site.id)).toBe(false);
    // site files are still there
    await stat(path.join(site.docroot, 'wp-config.php'));
  });
});

// Skipped unless NAVETTE_E2E_LOCAL_SITE names a real site folder under ~/LocalSites: no real site
// name is hard-coded here, so nothing to adopt without it.
describe.skipIf(!E2E || !LOCAL_SITE)('adoptLocalSite e2e (copy of a real Local site, datadir method)', () => {
  const localName = LOCAL_SITE!;
  const realLocalDir = path.join(homedir(), 'Library', 'Application Support', 'Local');
  let scratch: string;
  let site: Site | undefined;
  /** Where adopt puts the copy (known up front so teardown never misses its DDEV project). */
  let copySite: Site | undefined;
  let runtime: DdevRuntime;

  afterAll(async () => {
    // only the copy ever becomes a DDEV project
    await teardown(runtime, copySite);
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }, 10 * MIN);

  it('copies the site into a scratch sites root and runs it there: db via scratch mysqld, URLs rewritten, home page 200', { timeout: 30 * MIN }, async () => {
    const { sites } = await readLocalSites(realLocalDir);
    const rec = sites.find((s) => path.basename(s.path) === localName);
    if (!rec) throw new Error(`Local site folder "${localName}" not found in sites.json`);
    const realRoot = rec.path;
    const realData = path.join(realLocalDir, 'run', rec.id, 'mysql', 'data');
    const dataBefore = (await stat(realData)).mtimeMs;

    const dir = process.env.NAVETTE_E2E_DIR ?? (await realpath(tmpdir()));
    scratch = path.join(dir, `navette-adopt-${randomBytes(3).toString('hex')}`);
    const slug = `e2e-${localName}-${randomBytes(3).toString('hex')}`.slice(0, 40);
    // "Local's folder" is itself a scratch copy of the real site: the real one is only ever read.
    const localRoot = path.join(scratch, 'LocalSites', slug);
    const sitesRoot = path.join(scratch, 'sites');
    const fakeLocal = path.join(scratch, 'Local');
    await mkdir(path.join(localRoot, 'app'), { recursive: true });
    await mkdir(path.join(fakeLocal, 'run', rec.id, 'mysql'), { recursive: true });

    // copies only (read-only access to the real folders)
    await cp(path.join(realRoot, 'app', 'public'), path.join(localRoot, 'app', 'public'), {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}wp-content${path.sep}uploads`) && !src.endsWith(`${path.sep}.git`),
    });
    await cp(realData, path.join(fakeLocal, 'run', rec.id, 'mysql', 'data'), { recursive: true });
    await symlink(path.join(realLocalDir, 'lightning-services'), path.join(fakeLocal, 'lightning-services'));
    await writeFile(path.join(fakeLocal, 'sites.json'), JSON.stringify({ [rec.id]: { ...rec, path: localRoot } }));
    // a .teams config with run state: the config is copied, the run state is not
    await mkdir(path.join(localRoot, 'app', 'public', '.teams', '.state'), { recursive: true });
    await writeFile(path.join(localRoot, 'app', 'public', '.teams', 'config.yaml'), 'team: e2e\n');
    await writeFile(path.join(localRoot, 'app', 'public', '.teams', '.state', 'tmux'), 'session\n');

    const php = (rec.services?.php?.version ?? '8.2').split('.').slice(0, 2).join('.');
    const dbv = (rec.services?.mysql?.version ?? '8.0').split('.').slice(0, 2).join('.');
    site = SiteSchema.parse({
      id: slug,
      slug,
      name: rec.name,
      root: localRoot,
      docroot: path.join(localRoot, 'app', 'public'),
      localUrl: `https://${slug}.ddev.site:8443`,
      runtime: { provider: 'ddev', php, database: { type: 'mysql', version: dbv }, webserver: 'nginx-fpm' },
      environments: [],
      importedFrom: { tool: 'local', localSiteId: rec.id, localDomain: rec.domain },
    });
    const dest = path.join(sitesRoot, slug);
    copySite = { ...site, root: dest, docroot: path.join(dest, 'app', 'public') };
    runtime = new DdevRuntime({ listSites: () => Promise.resolve(copySite ? [copySite] : []) });
    const registry = new SiteRegistry({ dataDir: path.join(scratch, 'navette-data') });
    const { environments: _e, createdAt: _c, updatedAt: _u, ...input } = site;
    await registry.addSite({ ...input, localUrl: `https://${slug}.ddev.site:9999` });
    const localTree = async (): Promise<string[]> => {
      const out: string[] = [];
      for (const e of await readdir(localRoot, { withFileTypes: true, recursive: true })) {
        const p = path.join(e.parentPath, e.name);
        const s = await lstat(p);
        out.push(`${p} ${e.isDirectory() ? 'd' : s.size} ${s.mode} ${s.mtimeMs}`);
      }
      return out.sort();
    };
    const localBefore = await localTree();

    // dry run first: read-only, plans an APFS clone into the sites root and resolves the datadir source
    const plan = await planAdoptLocalSite(site, { runtime, dbSource: 'datadir', localDir: fakeLocal, sitesRoot });
    expect(plan).toMatchObject({
      siteId: site.id,
      setup: 'not-set-up',
      approot: dest,
      docroot: path.join(dest, 'app', 'public'),
      localUntouched: true,
      dbSource: 'datadir',
      dbMethod: 'datadir',
      blockers: [],
    });
    expect(plan.copy).toMatchObject({
      source: path.join(localRoot, 'app'),
      destination: dest,
      destinationExists: false,
      method: 'clone',
      enoughSpace: true,
      excluded: ['app/public/.teams/.state/'],
    });
    expect(plan.copy!.files).toBeGreaterThan(100);
    expect(plan.localDomain).toBe(rec.domain);
    expect(plan.dbSources.find((s) => s.method === 'datadir')?.available).toBe(true);
    expect(plan.dbSources.find((s) => s.method === 'socket')?.available).toBe(false);
    expect(plan.writes.every((w) => w.startsWith(path.join(dest, '.ddev') + path.sep))).toBe(true);
    expect(plan.steps.map((s) => s.title)).toEqual(Object.values(ADOPT_STEPS));
    await expect(stat(sitesRoot)).rejects.toThrow();
    expect(await siteSetupState(site)).toBe('not-set-up');

    const started = Date.now();
    const job = new Job<AdoptResult>({ kind: 'site.adopt', title: `adopt ${slug}` });
    const events: JobEvent[] = [];
    job.subscribe((e) => {
      events.push(e);
      if (process.env.NAVETTE_E2E_VERBOSE === '1' && e.type === 'log') console.log(`[${e.level}] ${e.message}`);
    });
    const snap = await job.run((jctx) =>
      adoptLocalSite(site!, jctx, { runtime, registry, dbSource: 'datadir', localDir: fakeLocal, sitesRoot }),
    );
    expect(snap.error?.message).toBeUndefined();
    expect(snap.status).toBe('succeeded');
    const res = job.result!;
    console.log(`adopt ${localName}: ${((Date.now() - started) / 1000).toFixed(1)} s, ${res.extraction.bytes} bytes dumped`);

    expect(events.flatMap((e) => (e.type === 'step-start' ? [e.title] : []))).toEqual(Object.values(ADOPT_STEPS));
    expect(events.flatMap((e) => (e.type === 'progress' && e.unit === 'step' ? [[e.current, e.total, e.message]] : []))).toEqual(
      Object.values(ADOPT_STEPS).map((title, i) => [i, 7, title]),
    );
    expect(events.filter((e) => e.type === 'progress' && e.unit === 'file').at(-1)).toMatchObject({ current: plan.copy!.files, total: plan.copy!.files });
    expect(res.extraction.method).toBe('datadir');
    expect(res.httpStatus).toBe(200);
    expect(res.url).toBe(plan.targetUrl);
    expect(res.root).toBe(dest);

    // the copy runs; Local's folder is byte-for-byte as before, without any .ddev
    expect(await localTree()).toEqual(localBefore);
    await expect(stat(path.join(localRoot, '.ddev'))).rejects.toThrow();
    await stat(path.join(dest, '.ddev', 'navette.json'));
    expect(await readFile(path.join(dest, 'app', 'public', '.teams', 'config.yaml'), 'utf8')).toContain('e2e');
    await expect(stat(path.join(dest, 'app', 'public', '.teams', '.state'))).rejects.toThrow();

    // the registry points at the copy
    const adopted = await registry.requireSite(site.id);
    const meta = JSON.parse(await readFile(path.join(dest, '.ddev', 'navette.json'), 'utf8')) as { adoptedAt: string };
    expect(adopted).toMatchObject({
      root: dest,
      docroot: path.join(dest, 'app', 'public'),
      localUrl: res.url,
      importedFrom: { localRoot, adoptedAt: meta.adoptedAt },
    });
    expect(await siteSetupState(adopted)).toBe('set-up');
    expect(await siteSetupState(site)).toBe('not-set-up');
    await expect(adoptLocalSite(adopted, ctx, { runtime, dbSource: 'datadir', localDir: fakeLocal, sitesRoot })).rejects.toMatchObject({
      code: 'ADOPT_ALREADY_SET_UP',
    });
    const home = await runtime.localTarget(adopted).homeUrl();
    expect(home).toBe(res.url);
    expect(home).not.toContain(rec.domain!);
    // the scratch mysqld copy is gone, nothing was written to the real Local folders
    expect((await stat(realData)).mtimeMs).toBe(dataBefore);
    await expect(stat(path.join(realRoot, '.ddev'))).rejects.toThrow();
  });
});
