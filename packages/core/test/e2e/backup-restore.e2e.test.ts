/*
 * Backup restore e2e (T133) on a throwaway DDEV site: pull files + DB from test/remotes `ssh-wp` (as a WP
 * Engine environment, gateway override, test key), break the site, restore the pull's local backups
 * (pre-pull DB snapshot + pre-pull files archive, added files removed): the DB and the files match the
 * pre-pull state. The DDEV project is deleted at the end whatever happened.
 *
 * Gated by NAVETTE_E2E=1. Needs Docker Desktop, DDEV and test/remotes up (NAVETTE_REMOTES_DIR from a
 * worktree). The site lives in a scratch dir (NAVETTE_E2E_DIR, default the OS temp dir).
 *
 *   NAVETTE_E2E=1 NAVETTE_E2E_DIR=~/navette-e2e pnpm --filter @navette/core exec vitest run test/e2e/backup-restore.e2e.test.ts
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DdevRuntime,
  executeBackupRestore,
  executeSync,
  listSiteBackups,
  parseList,
  planBackupRestore,
  planSync,
  readSyncHistory,
  SiteSchema,
} from '../../src/index.js';
import type { DdevLocalTarget, Environment, RestoreDeps, Site, SyncDeps, SyncHistoryEntry } from '../../src/index.js';
import { composeFile } from '../helpers/docker-local-target.js';
import { testCtx } from '../helpers/ctx.js';

const run = promisify(execFile);
const E2E = process.env.NAVETTE_E2E === '1';
const MIN = 60_000;
const REMOTES = path.dirname(composeFile);
const REMOTE_ROOT = '/sites/testsite';
const REMOTE_URL = 'http://localhost:8081';
const THEME = 'wp-content/themes/navette-test';
const ctx = testCtx({ echo: process.env.NAVETTE_E2E_VERBOSE === '1' });

interface Conn {
  sshWp: { host: string; port: number; user: string; keyPath: string };
}

/** Shell command in ssh-wp as the site user (independent of the code under test). */
async function remote(cmd: string): Promise<string> {
  const { stdout } = await run('docker', ['compose', '-f', composeFile, 'exec', '-T', '-u', 'testsite', 'ssh-wp', 'bash', '-c', cmd], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

/** Every entry under `dir`, relative and sorted: folders end with /, files with their sha256, links with their target. */
async function treeFingerprint(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string, rel: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const full = path.join(d, e.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) out.push(`${r} -> ${await readlink(full)}`);
      else if (st.isDirectory()) {
        out.push(`${r}/`);
        await walk(full, r);
      } else out.push(`${r} ${createHash('sha256').update(await readFile(full)).digest('hex')}`);
    }
  };
  await walk(dir, '');
  return out.sort();
}

async function teardown(runtime: DdevRuntime | undefined, site: Site | undefined): Promise<void> {
  if (!runtime || !site) return;
  await runtime.remove(site, testCtx(), { keepDatabase: false }).catch(() => undefined);
  await runtime.cli.ddev(['delete', '-O', '-y'], { cwd: site.root, timeoutMs: 5 * MIN }).catch(() => undefined);
}

async function ddevProjectNames(runtime: DdevRuntime): Promise<string[]> {
  const r = await runtime.cli.ddev(['list', '-j'], { cwd: tmpdir(), timeoutMs: MIN, logCommand: false });
  return parseList(r.stdout).map((p) => p.name);
}

describe.skipIf(!E2E)('backup restore e2e: pull into a DDEV site, break it, restore the pull’s local backups', () => {
  let scratch: string;
  let site: Site;
  let runtime: DdevRuntime;
  let local: DdevLocalTarget;
  let env: Environment;
  let dataDir: string;
  let controlDir: string;
  let pulled: SyncHistoryEntry;
  let before: { db: Record<string, string>; files: string[] };

  const syncDeps = (): SyncDeps => ({ site, env, local, dataDir, transportOptions: { ssh: { controlDir, tmpDir: path.join(dataDir, 'scratch') } } });
  const restoreDeps = (): RestoreDeps => ({ dataDir, site, runtime });
  const localWp = async (args: string[]): Promise<string> => (await local.wp(args, ctx)).stdout.trim();
  /** What the restore must bring back: posts, the site title and URLs, the tables. */
  const dbFingerprint = async (): Promise<Record<string, string>> => ({
    posts: await localWp(['db', 'query', 'SELECT ID, post_type, post_status, post_title FROM wp_posts ORDER BY ID', '--skip-column-names']),
    blogname: await localWp(['option', 'get', 'blogname']),
    home: await localWp(['option', 'get', 'home']),
    siteurl: await localWp(['option', 'get', 'siteurl']),
    tables: await localWp(['db', 'tables', '--all-tables']),
  });
  const theme = (): string => path.join(site.docroot, THEME);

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
        // identityFile adds IdentitiesOnly=yes; the agent is never asked (test key only).
        ssh: { identityFile: conn.sshWp.keyPath, options: { IdentityAgent: 'none', StrictHostKeyChecking: 'no', UserKnownHostsFile: '/dev/null' } },
      },
    };
    // A folder only the remote theme has: the pull adds it (and the restore removes it again).
    await remote(`mkdir -p ${REMOTE_ROOT}/${THEME}/parts && printf '<!-- remote header -->\\n' > ${REMOTE_ROOT}/${THEME}/parts/header.html`);

    const dir = process.env.NAVETTE_E2E_DIR ?? (await realpath(tmpdir()));
    await mkdir(dir, { recursive: true });
    scratch = path.join(dir, `navette-restore-${randomBytes(3).toString('hex')}`);
    const slug = `e2e-restore-${randomBytes(3).toString('hex')}`;
    const root = path.join(scratch, 'Local Sites', slug);
    const docroot = path.join(root, 'app', 'public');
    await mkdir(docroot, { recursive: true });
    await run('docker', ['compose', '-f', composeFile, 'cp', 'ssh-wp:/usr/src/wordpress/.', docroot]);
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
    const st = await runtime.start(site, ctx);
    expect(st.state).toBe('running');
    local = runtime.localTarget(site);
    await local.wp(['db', 'create'], ctx);
    await local.wp(
      ['core', 'install', `--url=${site.localUrl}`, '--title=Pre-Pull Local', '--admin_user=admin', '--admin_password=admin-pw-e2e', '--admin_email=a@example.com', '--skip-email'],
      ctx,
      { timeoutMs: 5 * MIN },
    );
    await local.wp(['post', 'create', '--post_status=publish', '--post_title=Pre-Pull Local Post'], ctx);

    // The local theme before the pull: its own style.css, a file the remote lacks (deleted by the pull).
    await mkdir(path.join(docroot, THEME), { recursive: true });
    await writeFile(path.join(docroot, THEME, 'style.css'), '/*\nTheme Name: Navette Test (local copy)\n*/\n');
    await writeFile(path.join(docroot, THEME, 'local-only.txt'), 'only on this Mac\n');

    dataDir = await mkdtemp(path.join(tmpdir(), 'navette restore data-'));
    controlDir = await mkdtemp(path.join(tmpdir(), 'nvcm-'));
  }, 25 * MIN);

  afterAll(async () => {
    await teardown(runtime, site);
    await remote(`rm -rf ${REMOTE_ROOT}/${THEME}/parts`).catch(() => undefined);
    for (const d of [scratch, dataDir, controlDir]) if (d) await rm(d, { recursive: true, force: true }).catch(() => undefined);
  }, 10 * MIN);

  it('pulls the theme (with --delete) and the database: backups and the list of added files are recorded', { timeout: 20 * MIN }, async () => {
    before = { db: await dbFingerprint(), files: await treeFingerprint(theme()) };
    expect(before.files).toContain('local-only.txt ' + createHash('sha256').update('only on this Mac\n').digest('hex'));

    const plan = await planSync(
      { siteId: site.id, envId: env.id, direction: 'pull', files: { paths: [THEME], delete: true }, db: { mode: 'full' } },
      syncDeps(),
      ctx,
    );
    expect(plan.blockers).toEqual([]);
    const result = await executeSync(plan, ctx, syncDeps());
    expect(result.verification.ok).toBe(true);
    [pulled] = (await readSyncHistory(dataDir, site.id)) as [SyncHistoryEntry];
    expect(pulled).toMatchObject({ status: 'succeeded', direction: 'pull' });
    expect(pulled.backups.map((b) => b.kind).sort()).toEqual(['local-db-snapshot', 'local-files']);
    expect(pulled.files?.addedList).toMatch(/-staging-pre-pull-added\.json\.gz$/);

    // the pull landed: remote theme files, the local-only file deleted, remote content in the DB
    expect(await readFile(path.join(theme(), 'parts/header.html'), 'utf8')).toBe('<!-- remote header -->\n');
    expect(await readFile(path.join(theme(), 'style.css'), 'utf8')).toContain('Theme Name: Navette Test\n');
    await expect(lstat(path.join(theme(), 'local-only.txt'))).rejects.toThrow();
    expect(await localWp(['post', 'list', '--post_type=post', '--field=post_title'])).toContain('SSH Remote Alpha Post');
    expect(await dbFingerprint()).not.toEqual(before.db);
  });

  it('breaks the site, restores the pull’s local backups: the DB and the files match the pre-pull state', { timeout: 20 * MIN }, async () => {
    // break it: the title, a post, a file the archive holds, a file the pull added
    await localWp(['option', 'update', 'blogname', 'Broken']);
    const ids = (await localWp(['post', 'list', '--post_type=post', '--field=ID'])).split('\n').filter(Boolean);
    await localWp(['post', 'delete', ids[0]!, '--force']);
    await writeFile(path.join(theme(), 'style.css'), 'broken');
    await rm(path.join(theme(), 'index.php'));

    const inv = await listSiteBackups(dataDir, site, { runtime });
    const items = inv.items.filter((i) => i.historyEntryId === pulled.id && (i.kind === 'local-db-snapshot' || i.kind === 'local-files'));
    expect(items.map((i) => i.state)).toEqual(['present', 'present']);
    const plan = await planBackupRestore({ siteId: site.id, items: items.map((i) => i.id) }, restoreDeps(), ctx);
    expect(plan.blockers).toEqual([]);
    expect(plan.db?.snapshot).toMatch(/^navette-\d{8}T\d{6}Z-pre-pull$/);
    expect(plan.files?.overwrite).toEqual([`${THEME}/local-only.txt`, `${THEME}/style.css`]);
    // index.php is gone already: nothing to remove
    expect(plan.added).toMatchObject({ remove: [`${THEME}/functions.php`, `${THEME}/parts/header.html`], changed: [], count: 2, truncated: false });
    expect(plan.preRestore).toEqual({ db: true, files: true });

    const result = await executeBackupRestore(plan, restoreDeps(), ctx);
    expect(result.restored).toEqual({ db: plan.db!.snapshot, files: 2, removed: 2 });
    expect(result.preRestoreBackups.map((b) => b.kind)).toEqual(['local-db-snapshot', 'local-files']);
    expect((await readdir(path.join(site.root, '.ddev', 'db_snapshots'))).some((f) => f.startsWith(result.preRestoreBackups[0]!.name!))).toBe(true);

    expect(await dbFingerprint()).toEqual(before.db);
    expect(await treeFingerprint(theme())).toEqual(before.files);

    const [h] = await readSyncHistory(dataDir, site.id);
    expect(h).toMatchObject({ kind: 'restore', direction: 'pull', envName: 'staging', status: 'succeeded', backups: result.preRestoreBackups });
    const after = await listSiteBackups(dataDir, site, { runtime });
    expect(after.items.filter((i) => i.historyEntryId === result.historyId).map((i) => i.kind).sort()).toEqual(['local-db-snapshot', 'local-files']);
  });

  it('removes the DDEV project: ddev list no longer shows it', { timeout: 10 * MIN }, async () => {
    await runtime.remove(site, ctx, { keepDatabase: false });
    await runtime.cli.ddev(['delete', '-O', '-y'], { cwd: site.root, timeoutMs: 5 * MIN }).catch(() => undefined);
    expect(await ddevProjectNames(runtime)).not.toContain(site.slug);
  });
});
