/*
 * Sync e2e through the REAL local runtime: a throwaway Local-layout site (<root>/app/public, <root>/app/sql)
 * run by DDEV and driven through `new DdevRuntime().localTarget(site)` (what the CLI and the desktop use),
 * against test/remotes `ssh-wp` as a WP Engine environment (gateway override, test key).
 *
 * Gated by NAVETTE_E2E=1. Needs Docker Desktop, DDEV and test/remotes up (it does NOT reset them: other
 * suites may be using them). The site lives in a scratch dir (NAVETTE_E2E_DIR, default the OS temp dir),
 * its DDEV project has a random name and is deleted in afterAll whatever happened. The remote is put back
 * by restoring the pre-push backup (which is how the test proves that backup restorable).
 *
 *   NAVETTE_E2E=1 pnpm --filter @navette/core exec vitest run test/e2e/ddev-sync.e2e.test.ts
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGunzip } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DdevRuntime, executeSync, inspectDumpFile, parseList, planSync, readSyncHistory, SiteSchema, SshTransport } from '../../src/index.js';
import type { DdevLocalTarget, Environment, Site, SyncDeps, SyncRequest } from '../../src/index.js';
import { composeFile } from '../helpers/docker-local-target.js';
import { testCtx } from '../helpers/ctx.js';

const run = promisify(execFile);
const E2E = process.env.NAVETTE_E2E === '1';
const MIN = 60_000;
const REMOTES = path.dirname(composeFile);
const REMOTE_ROOT = '/sites/testsite';
const REMOTE_URL = 'http://localhost:8081';
const LOCAL_ABSPATH = '/var/www/html/app/public';
const ctx = testCtx({ echo: process.env.NAVETTE_E2E_VERBOSE === '1' });

interface Conn {
  sshWp: { host: string; port: number; user: string; keyPath: string; root: string; url: string };
}

/** Shell command in ssh-wp as the site user (independent of the code under test). */
async function remote(cmd: string): Promise<string> {
  const { stdout } = await run('docker', ['compose', '-f', composeFile, 'exec', '-T', '-u', 'testsite', 'ssh-wp', 'bash', '-c', cmd], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

/** WP-CLI in ssh-wp, argv passed as is (no shell). */
async function remoteWp(args: string[]): Promise<string> {
  const { stdout } = await run(
    'docker',
    ['compose', '-f', composeFile, 'exec', '-T', '-u', 'testsite', '-w', REMOTE_ROOT, 'ssh-wp', 'wp', ...args],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  return stdout;
}

const OPT_MARK = 'NAVETTE_OPT:';

/** PHP printing an option's raw DB value and the result of unserialize() on it (false = broken lengths). */
function optionPhp(name: string): string {
  return (
    'global $wpdb; $v = $wpdb->get_var($wpdb->prepare("SELECT option_value FROM {$wpdb->options} WHERE option_name = %s", ' +
    `'${name}')); echo "\\n${OPT_MARK}" . json_encode(array("raw" => $v, "data" => is_string($v) ? @unserialize($v) : null)) . "\\n";`
  );
}

interface StoredOption {
  raw: string | null;
  data: unknown;
}

function parseOption(stdout: string): StoredOption {
  const line = stdout.split('\n').find((l) => l.startsWith(OPT_MARK));
  if (!line) throw new Error(`no ${OPT_MARK} line in: ${stdout}`);
  return JSON.parse(line.slice(OPT_MARK.length)) as StoredOption;
}

/** Every `s:<n>:"…"` in a PHP-serialized string has the right byte length (unserialize() agrees too). */
function expectValidSerialized(opt: StoredOption, urls: string[]): void {
  expect(opt.raw).toMatch(/^a:\d+:\{/);
  expect(opt.data).not.toBe(false);
  for (const u of urls) expect(opt.raw).toContain(`s:${Buffer.byteLength(u)}:"${u}"`);
}

const localMarkers = "SELECT COUNT(*) FROM wp_options WHERE LOCATE('__NAVETTE_SR_', option_value) > 0";

/** Best-effort teardown that must never throw: remove the DDEV project even if a test failed midway. */
async function teardown(runtime: DdevRuntime | undefined, site: Site | undefined): Promise<void> {
  if (!runtime || !site) return;
  await runtime.remove(site, testCtx(), { keepDatabase: false }).catch(() => undefined);
  await runtime.cli.ddev(['delete', '-O', '-y'], { cwd: site.root, timeoutMs: 5 * MIN }).catch(() => undefined);
}

async function ddevProjectNames(runtime: DdevRuntime): Promise<string[]> {
  const r = await runtime.cli.ddev(['list', '-j'], { cwd: tmpdir(), timeoutMs: MIN, logCommand: false });
  return parseList(r.stdout).map((p) => p.name);
}

describe.skipIf(!E2E)('sync e2e through DdevLocalTarget (Local-layout DDEV site <-> ssh-wp as WP Engine)', () => {
  let scratch: string;
  let site: Site;
  let runtime: DdevRuntime;
  let local: DdevLocalTarget;
  let env: Environment;
  let localUrl: string;
  let dataDir: string;
  let controlDir: string;
  let remoteLookalike: { real: string; json: string; alike: string[] };
  const timings: Record<string, number> = {};

  const deps = (): SyncDeps => ({
    site,
    env,
    local,
    dataDir,
    transportOptions: { ssh: { controlDir, tmpDir: path.join(dataDir, 'scratch') } },
  });
  const request = (direction: 'pull' | 'push', r: Partial<SyncRequest>): SyncRequest => ({ siteId: site.id, envId: env.id, direction, ...r });
  const timed = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const t = Date.now();
    try {
      return await fn();
    } finally {
      timings[name] = Math.round((Date.now() - t) / 100) / 10;
    }
  };
  const localWp = async (args: string[]): Promise<string> => (await local.wp(args, ctx)).stdout;
  const localOption = async (name: string): Promise<StoredOption> => parseOption(await localWp(['eval', optionPhp(name)]));
  const remoteOption = async (name: string): Promise<StoredOption> => parseOption(await remoteWp(['eval', optionPhp(name)]));
  const curl = async (url: string): Promise<string> => (await run('curl', ['-sk', '--max-time', '60', `${url}/`], { maxBuffer: 16 * 1024 * 1024 })).stdout;

  beforeAll(async () => {
    const conn = JSON.parse(await readFile(path.join(REMOTES, 'connection.json'), 'utf8')) as Conn;
    env = {
      id: 'env-wpe',
      name: 'staging',
      url: REMOTE_URL,
      host: {
        type: 'wpengine',
        install: 'testsite',
        gateway: { host: conn.sshWp.host, port: conn.sshWp.port, user: conn.sshWp.user },
        ssh: { identityFile: conn.sshWp.keyPath, options: { IdentityAgent: 'none', StrictHostKeyChecking: 'no', UserKnownHostsFile: '/dev/null' } },
      },
    };

    const dir = process.env.NAVETTE_E2E_DIR ?? (await realpath(tmpdir()));
    scratch = path.join(dir, `navette-ddev-sync-${randomBytes(3).toString('hex')}`);
    const slug = `e2e-sync-${randomBytes(3).toString('hex')}`;
    // Local's default sites folder has a space ("~/Local Sites/<site>"), like Navette's data dir
    // ("~/Library/Application Support/Navette"): both paths reach ddev, rsync and wp-cli here.
    const root = path.join(scratch, 'Local Sites', slug);
    const docroot = path.join(root, 'app', 'public');
    await mkdir(docroot, { recursive: true });
    await mkdir(path.join(root, 'app', 'sql'), { recursive: true });
    await writeFile(path.join(root, 'app', 'sql', 'local.sql'), '-- Local keeps its database dumps here\n');
    // WordPress core from the remote image (the remote's own core comes from there too): only content differs.
    await timed('copy core', () => run('docker', ['compose', '-f', composeFile, 'cp', 'ssh-wp:/usr/src/wordpress/.', docroot]));
    // Local-style wp-config: DB_HOST=localhost, root/root, db "local" (Navette's DDEV prepend maps it to the db container).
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
define( 'WP_ENVIRONMENT_TYPE', 'local' );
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
      localUrl: `https://${slug}.ddev.site`,
      runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
      environments: [env],
    });
    runtime = new DdevRuntime({ listSites: () => Promise.resolve([site]) });
    site = { ...site, localUrl: await runtime.expectedUrl(site) };

    await runtime.ensureProject(site, ctx);
    const st = await timed('ddev start', () => runtime.start(site, ctx));
    expect(st.state).toBe('running');
    localUrl = st.url!;
    expect(localUrl).toBe(site.localUrl);
    local = runtime.localTarget(site);
    await local.wp(['db', 'create'], ctx);
    await local.wp(
      ['core', 'install', `--url=${localUrl}`, '--title=DDEV Local', '--admin_user=admin', '--admin_password=admin-pw-e2e', '--admin_email=a@example.com', '--skip-email'],
      ctx,
      { timeoutMs: 5 * MIN },
    );
    await local.wp(['post', 'create', '--post_status=publish', '--post_title=DDEV Local Only Post'], ctx);

    // Look-alike hosts next to the real one, in a serialized option on the remote (host-boundary pairs, T2).
    remoteLookalike = {
      real: `${REMOTE_URL}/x`,
      json: 'http:\\/\\/localhost:8081\\/j',
      alike: ['http://localhost:80812/x', '//localhost:8081.nip.io/y', 'http://localhost:8081-old/z'],
    };
    await remoteWp(['option', 'update', 'navette_lookalike', JSON.stringify(remoteLookalike), '--format=json']);
    await remoteWp(['option', 'delete', 'navette_lookalike_local']).catch(() => undefined);
    dataDir = await mkdtemp(path.join(tmpdir(), 'navette ddev-sync data-'));
    controlDir = await mkdtemp(path.join(tmpdir(), 'nvcm-'));
  }, 25 * MIN);

  afterAll(async () => {
    console.log('ddev sync e2e timings (s):', JSON.stringify(timings));
    await teardown(runtime, site);
    await remote(`rm -f ${REMOTE_ROOT}/wp-content/themes/navette-test/ddev-pushed.txt`).catch(() => undefined);
    await remoteWp(['option', 'delete', 'navette_lookalike', 'navette_lookalike_local']).catch(() => undefined);
    for (const d of [scratch, dataDir, controlDir]) if (d) await rm(d, { recursive: true, force: true }).catch(() => undefined);
  }, 10 * MIN);

  it('pulls files + DB from the wpengine environment into the DDEV site', { timeout: 20 * MIN }, async () => {
    // A full pull drops local tables with the site prefix that the remote lacks, keeps other prefixes.
    await localWp(['db', 'query', 'CREATE TABLE wp_navette_stale (id int); CREATE TABLE legacy_navette_keep (id int);']);
    const plan = await timed('plan pull', () => planSync(request('pull', { files: { paths: [] }, db: { mode: 'full' } }), deps(), ctx));
    expect(plan.blockers).toEqual([]);
    expect(plan.db).toMatchObject({ dropLocalTables: ['wp_navette_stale'], keptLocalTables: ['legacy_navette_keep'] });
    expect(plan.env.hostType).toBe('wpengine');
    expect(plan.remote).toMatchObject({ root: REMOTE_ROOT, url: REMOTE_URL, absPath: REMOTE_ROOT });
    expect(plan.local).toMatchObject({ url: localUrl, absPath: LOCAL_ABSPATH, docroot: site.docroot, tablePrefix: 'wp_' });
    expect(plan.files!.entries.some((e) => e.path === 'wp-content/themes/navette-test/style.css' && e.action === 'add')).toBe(true);
    expect(plan.files!.entries.some((e) => e.path === 'wp-config.php')).toBe(false);
    expect(plan.files!.counts.delete).toBe(0);
    const host = new URL(localUrl).host;
    expect(plan.db!.searchReplace).toContainEqual({ from: REMOTE_URL, to: localUrl, boundary: 'host' });
    expect(plan.db!.searchReplace).toContainEqual({ from: '//localhost:8081', to: `//${host}`, boundary: 'host' });
    expect(plan.db!.searchReplace).toContainEqual({ from: REMOTE_ROOT, to: LOCAL_ABSPATH });
    expect(plan.requiresConfirmation).toBe(false);

    const wpConfigBefore = await readFile(path.join(site.docroot, 'wp-config.php'), 'utf8');
    const result = await timed('execute pull (files+db)', () => executeSync(plan, ctx, deps()));
    expect(result.verification.ok).toBe(true);
    const snap = result.backups.find((b) => b.kind === 'local-db-snapshot');
    expect(snap?.name).toMatch(/^navette-.*-pre-pull$/);
    expect((await readdir(path.join(site.root, '.ddev', 'db_snapshots'))).some((f) => f.startsWith(snap!.name!))).toBe(true);
    expect(result.files!.counts.add).toBe(plan.files!.counts.add);
    expect(result.db!.droppedTables).toEqual(['wp_navette_stale']);
    const tables = (await localWp(['db', 'tables', '--all-tables'])).trim().split('\n');
    expect(tables).not.toContain('wp_navette_stale');
    expect(tables).toContain('legacy_navette_keep');
    expect(tables.filter((t) => t.startsWith('wp_')).sort()).toEqual((await remoteWp(['db', 'tables', '--all-tables-with-prefix'])).trim().split('\n').sort());

    // URLs and paths are the local ones; the remote content is there; the local-only post is gone (full DB).
    expect((await localWp(['option', 'get', 'home'])).trim()).toBe(localUrl);
    expect((await localWp(['option', 'get', 'siteurl'])).trim()).toBe(localUrl);
    const titles = await localWp(['post', 'list', '--post_type=post', '--field=post_title']);
    expect(titles).toContain('SSH Remote Alpha Post');
    expect(titles).not.toContain('DDEV Local Only Post');
    expect(await curl(localUrl)).toContain('SSH Remote Alpha Post');

    const ser = await localOption('navette_serialized');
    expectValidSerialized(ser, [localUrl]);
    expect(ser.raw).not.toContain('localhost:8081');
    expect(ser.data).toEqual({ url: localUrl, nested: { a: localUrl, b: [1, 2, localUrl] } });
    const alike = await localOption('navette_lookalike');
    expectValidSerialized(alike, [`${localUrl}/x`, ...remoteLookalike.alike]);
    expect(alike.data).toEqual({ real: `${localUrl}/x`, json: `https:\\/\\/${host}\\/j`, alike: remoteLookalike.alike });
    expect((await localWp(['db', 'query', localMarkers, '--skip-column-names'])).trim()).toBe('0');

    // Files: theme + uploads arrived, wp-config.php untouched, Local's app/sql untouched.
    expect(await readFile(path.join(site.docroot, 'wp-content/themes/navette-test/style.css'), 'utf8')).toContain('Theme Name: Navette Test');
    expect(await readFile(path.join(site.docroot, 'wp-config.php'), 'utf8')).toBe(wpConfigBefore);
    expect(await readdir(path.join(site.root, 'app', 'sql'))).toEqual(['local.sql']);

    const history = await readSyncHistory(dataDir, site.id);
    expect(history[0]).toMatchObject({ status: 'succeeded', direction: 'pull', envName: 'staging' });
    expect(await readdir(controlDir)).toEqual([]);
  });

  it('pushes a local change (files + DB) back; the pre-push backup is a valid, restorable REPLACE INTO dump', { timeout: 20 * MIN }, async () => {
    const host = new URL(localUrl).host;
    await localWp(['post', 'create', '--post_status=publish', '--post_title=Pushed From DDEV Post', `--post_content=See ${localUrl}/about/`]);
    const localAlike = {
      real: `${localUrl}/x`,
      json: `https:\\/\\/${host}\\/j`,
      alike: [`https://${host}0/x`, `//${host}.nip.io/y`, `https://${host}-old/z`],
    };
    await localWp(['option', 'update', 'navette_lookalike_local', JSON.stringify(localAlike), '--format=json']);
    const theme = path.join(site.docroot, 'wp-content/themes/navette-test');
    await writeFile(path.join(theme, 'ddev-pushed.txt'), 'pushed from the DDEV site\n');
    const localBefore = await localOption('navette_serialized');

    const plan = await timed('plan push', () =>
      planSync(request('push', { files: { paths: ['wp-content/themes/navette-test'] }, db: { mode: 'full' } }), deps(), ctx),
    );
    expect(plan.blockers).toEqual([]);
    expect(plan.requiresConfirmation).toBe(false);
    expect(plan.db!.searchReplace).toContainEqual({ from: localUrl, to: REMOTE_URL, boundary: 'host' });
    expect(plan.db!.searchReplace).toContainEqual({ from: `//${host}`, to: '//localhost:8081', boundary: 'host' });
    expect(plan.db!.searchReplace).toContainEqual({ from: LOCAL_ABSPATH, to: REMOTE_ROOT });
    expect(plan.files!.entries).toContainEqual(expect.objectContaining({ path: 'wp-content/themes/navette-test/ddev-pushed.txt', action: 'add' }));
    expect(plan.files!.counts.delete).toBe(0);

    const result = await timed('execute push (theme+db)', () => executeSync(plan, ctx, deps()));
    expect(result.verification.ok).toBe(true);

    // Remote: change arrived with remote URLs; serialized data valid; look-alike hosts untouched.
    expect((await remoteWp(['option', 'get', 'home'])).trim()).toBe(REMOTE_URL);
    expect((await remoteWp(['option', 'get', 'siteurl'])).trim()).toBe(REMOTE_URL);
    expect(await remoteWp(['post', 'list', '--title=Pushed From DDEV Post', '--field=post_content'])).toContain(`${REMOTE_URL}/about/`);
    expect(await (await fetch(`${REMOTE_URL}/`)).text()).toContain('Pushed From DDEV Post');
    const ser = await remoteOption('navette_serialized');
    expectValidSerialized(ser, [REMOTE_URL]);
    expect(ser.raw).not.toContain(host);
    expect(ser.data).toEqual({ url: REMOTE_URL, nested: { a: REMOTE_URL, b: [1, 2, REMOTE_URL] } });
    const pushedAlike = await remoteOption('navette_lookalike_local');
    expectValidSerialized(pushedAlike, [`${REMOTE_URL}/x`, ...localAlike.alike]);
    expect(pushedAlike.data).toEqual({ real: `${REMOTE_URL}/x`, json: 'http:\\/\\/localhost:8081\\/j', alike: localAlike.alike });
    expect((await remoteOption('navette_lookalike')).data).toEqual(remoteLookalike); // round trip
    expect((await remoteWp(['db', 'query', localMarkers, '--skip-column-names'])).trim()).toBe('0');
    expect(await remote(`cat ${REMOTE_ROOT}/wp-content/themes/navette-test/ddev-pushed.txt`)).toBe('pushed from the DDEV site\n');
    expect((await remote(`ls -A ${REMOTE_ROOT}/_wpeprivate 2>/dev/null || true`)).trim()).toBe('');

    // Local: the live DB was not rewritten (replacements ran on a scratch copy, which is gone).
    expect(await localOption('navette_serialized')).toEqual(localBefore);
    expect((await localWp(['option', 'get', 'home'])).trim()).toBe(localUrl);
    const dbs = await runtime.cli.ddev(['exec', '-s', 'db', '--raw', '--', 'env', 'MYSQL_PWD=root', 'mysql', '-uroot', '-N', '-e', 'SHOW DATABASES'], {
      cwd: site.root,
    });
    expect(dbs.stdout).not.toContain('navette_scratch_');

    // Pre-push backup: complete, REPLACE INTO, holds the remote as it was before the push.
    const backup = result.backups.find((b) => b.kind === 'remote-db');
    expect(backup?.path).toMatch(/-staging-pre-push\.sql\.gz$/);
    expect(await inspectDumpFile(backup!.path!)).toMatchObject({ complete: true, hasCreateTable: true });
    const plain = path.join(dataDir, 'restore.sql');
    await pipeline(createReadStream(backup!.path!), createGunzip(), createWriteStream(plain));
    const sql = await readFile(plain, 'utf8');
    expect(sql).toMatch(/^REPLACE INTO `wp_options`/m);
    expect(sql).not.toMatch(/^INSERT INTO/m);
    expect(sql).not.toContain('Pushed From DDEV Post');

    // ...and restorable: import it back through the transport; the remote is as before the push.
    const restore = new SshTransport(env, { controlDir, tmpDir: path.join(dataDir, 'scratch') });
    try {
      await timed('restore pre-push backup', () => restore.dbImport(plain, ctx));
    } finally {
      await restore.close();
    }
    expect(await remoteWp(['post', 'list', '--post_type=post', '--field=post_title'])).not.toContain('Pushed From DDEV Post');
    expect((await remoteWp(['option', 'get', 'home'])).trim()).toBe(REMOTE_URL);
    expect((await remoteOption('navette_lookalike')).data).toEqual(remoteLookalike);
    expect((await remoteOption('navette_lookalike_local')).raw).toBeNull();
    expect(await (await fetch(`${REMOTE_URL}/`)).text()).toContain('SSH Remote Alpha Post');
    expect(await readdir(controlDir)).toEqual([]);
  });

  it('removes the DDEV project: ddev list no longer shows it', { timeout: 10 * MIN }, async () => {
    await timed('ddev remove', () => runtime.remove(site, ctx, { keepDatabase: false }));
    expect(await ddevProjectNames(runtime)).not.toContain(site.slug);
  });
});
