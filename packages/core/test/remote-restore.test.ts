/*
 * Remote restore (T136, contract backups-remote-restore): a push's pre-push backups (SQL dump, files folder)
 * put back on the environment they came from, with the files the push added removed. Runs a real push (the
 * sync engine) against an in-memory remote, then plans and executes the restore. Scratch folders only.
 */
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acquireSiteLock,
  BACKUP_REMOTE_RESTORE_JOB_KIND,
  backupsDir,
  environmentEndpoint,
  enqueueRemoteRestore,
  executeRemoteRestore,
  executeSync,
  historyFile,
  JobManager,
  listSiteBackups,
  NavetteError,
  planBackupRestore,
  planRemoteRestore,
  planSync,
  readAddedList,
  readDumpSite,
  readSyncHistory,
  RemoteRestorePlanSchema,
  RemoteRestoreResultSchema,
  siteJobKey,
  SiteSchema,
  SyncHistoryEntrySchema,
} from '../src/index.js';
import type { Environment, RemoteRestoreDeps, RemoteRestorePlan, Site, SyncDeps, SyncHistoryEntry } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { FakeLocal } from './helpers/fake-sync.js';
import { FakeWpeApi } from './helpers/fake-wpe.js';
import { MemRemote, memDump } from './helpers/mem-remote.js';

let dir: string;
let dataDir: string;
let docroot: string;
let site: Site;
let mem: MemRemote;
let local: PushLocal;
let prePush: ReturnType<MemRemote['state']>;

const T0 = Date.parse('2026-01-01T00:00:00Z');
const THEME = 'wp-content/themes/acme';
const STG: Environment = { id: 'env-stg', name: 'staging', host: { type: 'wpengine', install: 'acmestg' } };
const PROD: Environment = { id: 'env-prod', name: 'production', host: { type: 'wpengine', install: 'acmeprod' } };

/** The local site: its export is a dump of three tables (one the remote lacks), searched-and-replaced to the remote home. */
class PushLocal extends FakeLocal {
  override async exportWithReplacements(pairs: { from: string; to: string }[], destFile: string): Promise<void> {
    this.calls.push(`exportWithReplacements:${pairs.length}`);
    await writeFile(destFile, memDump('https://acme.com', ['wp_options', 'wp_posts', 'wp_newplugin'], 'Local title'));
  }
}

const ctx = createTestContext;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-remote-restore-'));
  dataDir = path.join(dir, 'data');
  docroot = path.join(dir, 'public');
  await mkdir(path.join(docroot, THEME, 'lib'), { recursive: true });
  await writeFile(path.join(docroot, THEME, 'style.css'), 'local style, longer');
  await writeFile(path.join(docroot, THEME, 'new.php'), 'local new');
  await writeFile(path.join(docroot, THEME, 'lib', 'helper.php'), 'local helper');
  await writeFile(path.join(docroot, THEME, 'keep.php'), 'same keep');
  await utimes(path.join(docroot, THEME, 'keep.php'), T0 / 1000, T0 / 1000);
  site = SiteSchema.parse({
    id: 'site-acme',
    slug: 'acme',
    name: 'Acme',
    root: dir,
    docroot,
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [PROD, STG],
  });
  local = new PushLocal(site, docroot);
  mem = new MemRemote();
  mem.put(`${THEME}/style.css`, 'remote style');
  mem.put(`${THEME}/old.php`, 'remote old');
  mem.put(`${THEME}/keep.php`, 'same keep');
  prePush = mem.state();
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function syncDeps(env: Environment = STG, extra: Partial<SyncDeps> = {}): SyncDeps {
  return { site, env, local, dataDir, transport: mem, httpStatus: () => Promise.resolve(200), ...extra };
}

function deps(extra: Partial<RemoteRestoreDeps> = {}): RemoteRestoreDeps {
  return { dataDir, site, transport: mem, ...extra };
}

/** A real push of the theme (delete on) and the database: style.css updated, old.php deleted, new.php and lib/helper.php added. */
async function push(env: Environment = STG, extra: Partial<SyncDeps> = {}): Promise<SyncHistoryEntry> {
  const plan = await planSync(
    { siteId: site.id, envId: env.id, direction: 'push', files: { paths: [THEME], delete: true }, db: { mode: 'full' } },
    syncDeps(env, extra),
    ctx(),
  );
  const confirmation = plan.requiresConfirmation ? { confirmation: plan.confirmationPhrase! } : {};
  await executeSync(plan, ctx(), { ...syncDeps(env, extra), ...confirmation });
  const [entry] = await readSyncHistory(dataDir, site.id);
  return entry!;
}

/** Rewrites every history line of the site through `edit`. */
async function editHistory(edit: (e: SyncHistoryEntry) => SyncHistoryEntry): Promise<void> {
  const file = historyFile(dataDir, site.id);
  const lines = (await readFile(file, 'utf8')).split('\n').filter(Boolean);
  await writeFile(file, lines.map((l) => JSON.stringify(edit(SyncHistoryEntrySchema.parse(JSON.parse(l))))).join('\n') + '\n');
}

async function failure(p: Promise<unknown>): Promise<NavetteError> {
  try {
    await p;
  } catch (err) {
    return err as NavetteError;
  }
  throw new Error('expected a failure');
}

const backupFiles = async (): Promise<string[]> => (await readdir(backupsDir(dataDir, site.slug)).catch(() => [])).sort();

describe('push: what a remote restore needs is recorded', () => {
  it('records the endpoint it pushed to and the files it added (sidecar <ts>-<env>-pre-push-added.json.gz)', async () => {
    const entry = await push();
    expect(entry.endpoint).toEqual({ type: 'wpengine', host: 'acmestg.ssh.wpengine.net', user: 'acmestg', root: '/sites/acmestg' });
    expect(entry.files?.addedList).toMatch(/^.+\/\d{8}T\d{6}Z-staging-pre-push-added\.json\.gz$/);
    const added = (await readAddedList(entry.files!.addedList!)).map((a) => a.path).sort();
    expect(added).toEqual([`${THEME}/lib/`, `${THEME}/lib/helper.php`, `${THEME}/new.php`]);
    expect(entry.backups.map((b) => b.kind)).toEqual(['remote-db', 'remote-files']);
  });

  it('environmentEndpoint: type, host, port, user and root of each host type', () => {
    expect(environmentEndpoint(STG)).toEqual({ type: 'wpengine', host: 'acmestg.ssh.wpengine.net', user: 'acmestg', root: '/sites/acmestg' });
    expect(
      environmentEndpoint({ ...STG, host: { type: 'wpengine', install: 'acmestg', gateway: { host: '127.0.0.1', port: 2222, user: 'testsite' } } }),
    ).toEqual({ type: 'wpengine', host: '127.0.0.1', port: 2222, user: 'testsite', root: '/sites/acmestg' });
    expect(environmentEndpoint({ ...STG, host: { type: 'ssh', host: 'Example.COM', user: 'deploy', root: '/srv/www/' } })).toEqual({
      type: 'ssh',
      host: 'example.com',
      user: 'deploy',
      root: '/srv/www',
    });
    expect(
      environmentEndpoint({ ...STG, host: { type: 'sftp', host: 'h', port: 2223, user: 'u', root: '/public_html', secretRef: 'keychain:x', publicUrl: 'https://acme.com' } }),
    ).toEqual({ type: 'sftp', host: 'h', port: 2223, user: 'u', root: '/public_html' });
    expect(environmentEndpoint({ ...STG, host: { type: 'wpengine' } })).toBeUndefined();
  });

  it('an interrupted push import names the backup and the remote restore command (details.remoteRestore)', async () => {
    mem.failImport = new NavetteError('DB_IMPORT_FAILED', 'The import stopped midway', { details: { importStarted: true } });
    const plan = await planSync({ siteId: site.id, envId: STG.id, direction: 'push', db: { mode: 'full' } }, syncDeps(), ctx());
    const err = await failure(executeSync(plan, ctx(), syncDeps()));
    const [entry] = await readSyncHistory(dataDir, site.id);
    const backup = entry!.backups.find((b) => b.kind === 'remote-db')!.path!;
    expect(err).toMatchObject({ code: 'DB_IMPORT_FAILED', details: { importStarted: true, backup, remoteRestore: { historyEntryId: entry!.id } } });
    expect(err.message).toBe(
      `The import stopped midway. Its database from before the push is backed up in ${backup}. To put it back: navette backups restore acme ${entry!.id} --remote`,
    );
  });
});

describe('readDumpSite', () => {
  it('reads the home URL, site URL and tables of a mysqldump dump (plain or gzip) without the whole file in one string', async () => {
    const sql = [
      '-- MySQL dump 10.13',
      'DROP TABLE IF EXISTS `wp_options`;',
      'CREATE TABLE `wp_options` (`option_id` bigint);',
      "INSERT INTO `wp_options` VALUES (1,'siteurl','https://acme.com/wp','yes'),(2,'home','https://acme.com/','yes'),(3,'blogname','It\\'s (2,\\'home\\',\\'x\\')','yes');",
      'CREATE TABLE `wp_posts` (`ID` bigint);',
      "INSERT INTO `wp_posts` VALUES (1,'home','not an option');",
      'CREATE TABLE `other_options` (`option_id` bigint);',
      "INSERT INTO `other_options` VALUES (2,'home','https://other.example','yes');",
      '-- Dump completed on 2026-12-07',
      '',
    ].join('\n');
    const plain = path.join(dir, 'a.sql');
    const gz = path.join(dir, 'a.sql.gz');
    await writeFile(plain, sql);
    await writeFile(gz, gzipSync(sql));
    for (const f of [plain, gz]) {
      expect(await readDumpSite(f, { prefix: 'wp_' })).toEqual({
        home: 'https://acme.com/',
        siteUrl: 'https://acme.com/wp',
        tables: ['other_options', 'wp_options', 'wp_posts'],
        complete: true,
      });
    }
    expect((await readDumpSite(plain, { prefix: 'other_' })).home).toBe('https://other.example');
  });

  it('reads the bridge format, a column list, escapes, and says when there is no home', async () => {
    const bridge = path.join(dir, 'b.sql');
    await writeFile(
      bridge,
      "-- Navette bridge dump (protocol 3)\nDROP TABLE IF EXISTS `wp_options`;\nCREATE TABLE `wp_options` (x int);\nINSERT INTO `wp_options` VALUES (2,'home','http://localhost:8082','on');\n-- Dump completed on 2026-12-07 10:00:00\n",
    );
    expect(await readDumpSite(bridge)).toMatchObject({ home: 'http://localhost:8082', complete: true });
    const cols = path.join(dir, 'c.sql');
    await writeFile(
      cols,
      "CREATE TABLE `wp_options` (x int);\nINSERT INTO `wp_options` (`option_id`, `option_name`, `option_value`, `autoload`) VALUES (7,'home','http://a\\\\b.test','yes');\n",
    );
    expect(await readDumpSite(cols)).toEqual({ home: 'http://a\\b.test', tables: ['wp_options'], complete: false });
    const none = path.join(dir, 'd.sql');
    await writeFile(none, 'CREATE TABLE `wp_posts` (x int);\n-- Dump completed\n');
    expect(await readDumpSite(none)).toEqual({ tables: ['wp_posts'], complete: true });
  });

  it('reads REPLACE INTO and INSERT IGNORE rows (the SSH export runs wp db export --replace)', async () => {
    const replace = path.join(dir, 'r.sql');
    await writeFile(
      replace,
      "CREATE TABLE `wp_options` (x int);\nREPLACE INTO `wp_options` VALUES (1,'siteurl','http://localhost:8081','yes'),(2,'home','http://localhost:8081','yes');\nINSERT IGNORE INTO `wp_options` VALUES (3,'x','y','yes');\n-- Dump completed on 2026-12-07 10:00:00\n",
    );
    expect(await readDumpSite(replace, { prefix: 'wp_' })).toEqual({ home: 'http://localhost:8081', siteUrl: 'http://localhost:8081', tables: ['wp_options'], complete: true });
    const ignore = path.join(dir, 'i.sql');
    await writeFile(ignore, "CREATE TABLE `wp_options` (x int);\nINSERT IGNORE INTO `wp_options` VALUES (2,'home','http://i.test','yes');\n");
    expect((await readDumpSite(ignore)).home).toBe('http://i.test');
  });

  it("reads mariadb-dump's layout: one row per line after the INSERT / REPLACE line, rows of other tables never read", async () => {
    const maria = path.join(dir, 'm.sql.gz');
    const sql = [
      'CREATE TABLE `wp_options` (',
      '  `option_id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,',
      ') ENGINE=InnoDB;',
      'REPLACE INTO `wp_options` VALUES',
      "(1,'cron','a:1:{s:4:\\\"home\\\";i:1;}','on'),",
      "(2,'siteurl','http://localhost:8081','on'),",
      "(3,'home','http://localhost:8081','on');",
      'CREATE TABLE `wp_postmeta` (x int);',
      'INSERT INTO `wp_postmeta` VALUES',
      "(1,2,'home','http://not.this');",
      '/*M!100616 SET NOTE_VERBOSITY=@OLD_NOTE_VERBOSITY */;',
      '',
      '-- Dump completed on 2026-12-11 20:50:41',
      '',
    ].join('\n');
    await writeFile(maria, gzipSync(sql));
    expect(await readDumpSite(maria, { prefix: 'wp_' })).toEqual({
      home: 'http://localhost:8081',
      siteUrl: 'http://localhost:8081',
      tables: ['wp_options', 'wp_postmeta'],
      complete: true,
    });
    // a statement that ends before any home row: later rows of another table are not options rows
    const ended = path.join(dir, 'e.sql');
    await writeFile(ended, "CREATE TABLE `wp_options` (x int);\nINSERT INTO `wp_options` VALUES\n(1,'blogname','x','on');\nINSERT INTO `wp_posts` VALUES\n(2,'home','http://not.this','on');\n");
    expect((await readDumpSite(ended)).home).toBeUndefined();
  });
});

describe('planRemoteRestore', () => {
  it("previews the push's backups put back: the DB replaced (tables the push created dropped), files uploaded, the push's added files removed; writes nothing", async () => {
    const entry = await push();
    const postPush = mem.state();
    const before = await backupFiles();
    mem.calls.length = 0;
    const plan = await planRemoteRestore(deps(), { siteId: site.id, historyEntryId: entry.id }, ctx());
    expect(RemoteRestorePlanSchema.parse(plan)).toEqual(plan);
    expect(JSON.parse(JSON.stringify(plan))).toEqual(plan);
    const dump = entry.backups.find((b) => b.kind === 'remote-db')!.path!;
    const folder = entry.backups.find((b) => b.kind === 'remote-files')!.path!;
    expect(plan).toMatchObject({
      request: { siteId: site.id, historyEntryId: entry.id },
      siteId: site.id,
      envId: STG.id,
      envName: 'staging',
      protected: false,
      requiresConfirmation: false,
      wpeBackupPoint: false,
      problems: [],
      db: { file: dump, home: 'https://acme.com', dropTables: ['wp_newplugin'] },
      files: {
        dir: folder,
        upload: [`${THEME}/old.php`, `${THEME}/style.css`],
        remove: [`${THEME}/lib/helper.php`, `${THEME}/new.php`],
        count: { upload: 2, remove: 2 },
      },
    });
    expect(plan.confirmationPhrase).toBeUndefined();
    expect(plan.db?.sizeBytes).toBe((await lstat(dump)).size);
    expect(plan.db?.modifiedAt).toBe((await lstat(dump)).mtime.toISOString());
    expect(plan.files?.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(plan.warnings.join('\n')).toMatch(/staging database is REPLACED/);
    expect(plan.warnings.join('\n')).toMatch(/1 table\(s\) .*DROPPED.*wp_newplugin/);
    expect(plan.warnings.join('\n')).toMatch(/2 file\(s\) on staging are OVERWRITTEN/);
    expect(plan.warnings.join('\n')).toMatch(/2 file\(s\) the push added are REMOVED/);
    expect(plan.preBackup).toMatch(/staging database and the 3 file\(s\)/);
    // read-only: the remote, the history and the backups folder are as they were; no scratch left
    expect(mem.state()).toEqual(postPush);
    expect(mem.calls.filter((c) => /^(transferFiles|dbImport|dbExport|downloadFiles|flushCaches)/.test(c))).toEqual([]);
    expect(await readSyncHistory(dataDir, site.id)).toHaveLength(1);
    expect(await backupFiles()).toEqual(before);
    expect(await readdir(path.join(dataDir, 'tmp')).catch(() => [])).toEqual([]);
    // the files comparison: a push from a staging copy of the backup folder, only the backup's paths selected, deletions on
    const spec = mem.planSpecs.at(-1)!;
    expect(spec).toMatchObject({ direction: 'push', delete: true });
    expect(spec.filters.at(-1)).toEqual({ type: 'exclude', pattern: '*', source: '--files' });
    expect(spec.filters).toContainEqual({ type: 'exclude', pattern: '/wp-config.php', source: 'default' });
  });

  it('a protected environment needs the typed confirmation (its install name)', async () => {
    const entry = await push(PROD);
    const plan = await planRemoteRestore(deps(), { siteId: site.id, historyEntryId: entry.id }, ctx());
    expect(plan).toMatchObject({ envName: 'production', protected: true, requiresConfirmation: true, confirmationPhrase: 'acmeprod', problems: [] });
  });

  it('WP Engine API credentials with backup points: the plan says a backup point is created', async () => {
    const entry = await push();
    const plan = await planRemoteRestore(deps({ wpeApi: new FakeWpeApi() }), { siteId: site.id, historyEntryId: entry.id }, ctx());
    expect(plan.wpeBackupPoint).toBe(true);
  });

  it('refuses (problem) when the environment is gone or its saved host is not the one the push used; nothing is contacted', async () => {
    const entry = await push();
    mem.calls.length = 0;
    const gone = await planRemoteRestore(deps({ site: { ...site, environments: [PROD] } }), { siteId: site.id, historyEntryId: entry.id }, ctx());
    expect(gone.problems.join('\n')).toMatch(/environment staging .*no longer exists/);
    const moved: Environment = { ...STG, host: { type: 'wpengine', install: 'acmestg', gateway: { host: 'gw.example.com' } } };
    const other = await planRemoteRestore(deps({ site: { ...site, environments: [PROD, moved] } }), { siteId: site.id, historyEntryId: entry.id }, ctx());
    expect(other.problems.join('\n')).toMatch(/host of staging changed since the push .*acmestg@acmestg\.ssh\.wpengine\.net:\/sites\/acmestg.*acmestg@gw\.example\.com:\/sites\/acmestg/);
    expect(mem.calls.filter((c) => c.startsWith('probe'))).toEqual([]);
  });

  it("refuses (problem) when the dump's home URL is not the remote's current home", async () => {
    const entry = await push();
    mem.homeUrl = 'https://other.example';
    const plan = await planRemoteRestore(deps(), { siteId: site.id, historyEntryId: entry.id }, ctx());
    expect(plan.problems.join('\n')).toMatch(/home URL https:\/\/acme\.com .* staging .*https:\/\/other\.example/);
  });

  it('a push recorded before T136 (no endpoint, no added list): the dump home is the check; files alone need allowUnverified; added files stay', async () => {
    const entry = await push();
    await editHistory((e) => {
      const { endpoint: _e, ...rest } = e;
      return { ...rest, files: { paths: rest.files!.paths, delete: true, counts: rest.files!.counts! } };
    });
    const both = await planRemoteRestore(deps(), { siteId: site.id, historyEntryId: entry.id }, ctx());
    expect(both.problems).toEqual([]);
    expect(both.files?.remove).toEqual([]);
    expect(both.warnings.join('\n')).toMatch(/recorded before Navette listed the files it adds: the files it added stay on staging/);

    const filesId = path.relative(backupsDir(dataDir, site.slug), entry.backups.find((b) => b.kind === 'remote-files')!.path!);
    const filesOnly = await planRemoteRestore(deps(), { siteId: site.id, historyEntryId: entry.id, items: [filesId] }, ctx());
    expect(filesOnly.problems.join('\n')).toMatch(/recorded before Navette saved the host it went to.*allowUnverified|--unverified/);
    const allowed = await planRemoteRestore(deps(), { siteId: site.id, historyEntryId: entry.id, items: [filesId], allowUnverified: true }, ctx());
    expect(allowed.problems).toEqual([]);
    expect(allowed.db).toBeUndefined();
    expect(allowed.warnings.join('\n')).toMatch(/not checked/);
  });

  it('only the database chosen: no files part, and a warning that the files the push added stay', async () => {
    const entry = await push();
    const dbId = path.relative(backupsDir(dataDir, site.slug), entry.backups.find((b) => b.kind === 'remote-db')!.path!);
    const plan = await planRemoteRestore(deps(), { siteId: site.id, historyEntryId: entry.id, items: [dbId] }, ctx());
    expect(plan.db).toBeDefined();
    expect(plan.files).toBeUndefined();
    expect(plan.warnings.join('\n')).toMatch(/Only the database is restored: the files the push added stay on staging/);
  });

  it('refuses an unknown entry (BACKUP_MISSING), a pull (SYNC_BAD_REQUEST), a gone backup (BACKUP_MISSING), another entry’s item', async () => {
    const entry = await push();
    expect(await failure(planRemoteRestore(deps(), { siteId: site.id, historyEntryId: 'sync_nope' }, ctx()))).toMatchObject({ code: 'BACKUP_MISSING' });
    await editHistory((e) => ({ ...e, direction: 'pull' }));
    expect(await failure(planRemoteRestore(deps(), { siteId: site.id, historyEntryId: entry.id }, ctx()))).toMatchObject({ code: 'SYNC_BAD_REQUEST' });
    await editHistory((e) => ({ ...e, direction: 'push' }));
    expect(await failure(planRemoteRestore(deps(), { siteId: site.id, historyEntryId: entry.id, items: ['20260101T000000Z-staging-pre-push.sql.gz'] }, ctx()))).toMatchObject({
      code: 'SYNC_BAD_REQUEST',
    });
    await rm(entry.backups.find((b) => b.kind === 'remote-db')!.path!);
    expect(await failure(planRemoteRestore(deps(), { siteId: site.id, historyEntryId: entry.id }, ctx()))).toMatchObject({ code: 'BACKUP_MISSING' });
    expect(await failure(planRemoteRestore(deps(), { siteId: 'other', historyEntryId: entry.id }, ctx()))).toMatchObject({ code: 'SYNC_BAD_REQUEST' });
  });
});

describe('executeRemoteRestore', () => {
  async function planned(env: Environment = STG, extra: Partial<RemoteRestoreDeps> = {}): Promise<{ entry: SyncHistoryEntry; plan: RemoteRestorePlan }> {
    const entry = await push(env);
    const plan = await planRemoteRestore(deps(extra), { siteId: site.id, historyEntryId: entry.id }, ctx());
    mem.calls.length = 0;
    return { entry, plan };
  }

  it('puts the remote back as it was before the push: DB, files (added ones removed); backs up first; own history entry', async () => {
    const { entry, plan } = await planned();
    const postPush = mem.state();
    const result = await executeRemoteRestore(plan, deps(), {}, ctx());
    expect(RemoteRestoreResultSchema.parse(result)).toEqual(result);
    expect(mem.state()).toEqual(prePush);
    expect(result.restored).toEqual({ db: true, filesUploaded: 2, filesRemoved: 2 });
    expect(mem.imported).toMatch(/-- Navette: tables the backup does not have\n.*DROP TABLE IF EXISTS `wp_newplugin`;/s);

    // the order: back up (DB, then the files overwritten or removed), import, files, caches
    const ops = mem.calls.map((c) => c.split(':')[0]);
    expect(ops.indexOf('dbExport')).toBeLessThan(ops.indexOf('dbImport'));
    expect(ops.indexOf('downloadFiles')).toBeLessThan(ops.indexOf('dbImport'));
    expect(ops.indexOf('dbImport')).toBeLessThan(ops.indexOf('transferFiles'));
    expect(ops.indexOf('transferFiles')).toBeLessThan(ops.indexOf('flushCaches'));
    expect(mem.calls).toContain(`downloadFiles:${THEME}/lib/helper.php,${THEME}/new.php,${THEME}/style.css:${path.basename(result.backups[1]!.path!)}`);
    expect(mem.closed).toBe(0); // an injected transport stays the caller's

    // the pre-restore backups hold the remote as the push left it
    expect(result.backups.map((b) => [b.kind, path.basename(b.path!)])).toEqual([
      ['remote-db', expect.stringMatching(/^\d{8}T\d{6}Z-staging-pre-restore\.sql\.gz$/)],
      ['remote-files', expect.stringMatching(/^\d{8}T\d{6}Z-staging-pre-restore-files$/)],
    ]);
    const saved = result.backups[1]!.path!;
    expect(await readFile(path.join(saved, THEME, 'style.css'), 'utf8')).toBe('local style, longer');
    expect(await readFile(path.join(saved, THEME, 'new.php'), 'utf8')).toBe('local new');
    expect(postPush.tables).toContain('wp_newplugin');

    // its own history entry, with its backups; the inventory lists them (verified)
    const [h] = await readSyncHistory(dataDir, site.id);
    expect(h).toMatchObject({
      id: result.historyId,
      kind: 'restore',
      direction: 'push',
      envId: STG.id,
      envName: 'staging',
      status: 'succeeded',
      backups: result.backups,
      endpoint: entry.endpoint,
      db: { mode: 'full', tables: 2 },
      files: { paths: [], delete: true, counts: { add: 1, update: 1, delete: 2, dirsAdded: 0, dirsDeleted: 1 } },
    });
    expect((await readAddedList(h!.files!.addedList!)).map((a) => a.path)).toEqual([`${THEME}/old.php`]);
    const inv = await listSiteBackups(dataDir, site);
    expect(inv.warnings ?? []).not.toContainEqual(expect.stringMatching(/not a regular backup/));
    expect(inv.items.filter((i) => i.historyEntryId === result.historyId).map((i) => [i.kind, i.verified]).sort()).toEqual([
      ['remote-db', true],
      ['remote-files', true],
    ]);
    expect(await readdir(path.join(dataDir, 'tmp')).catch(() => [])).toEqual([]);
  });

  it('its own history entry undoes it (remote restore of the restore), and a local restore refuses it', async () => {
    const { plan } = await planned();
    const postPush = mem.state();
    const result = await executeRemoteRestore(plan, deps(), {}, ctx());
    expect(await failure(planBackupRestore({ siteId: site.id, items: [], historyEntryId: result.historyId }, { dataDir, site, runtime: { localTarget: () => local, status: () => Promise.resolve({ state: 'running' }) } }, ctx()))).toMatchObject({
      code: 'SYNC_BAD_REQUEST',
    });
    const back = await planRemoteRestore(deps(), { siteId: site.id, historyEntryId: result.historyId }, ctx());
    expect(back).toMatchObject({ problems: [], files: { remove: [`${THEME}/old.php`] } });
    await executeRemoteRestore(back, deps(), {}, ctx());
    expect(mem.state()).toEqual(postPush);
  });

  it('a protected environment: no or a wrong confirmation is refused before anything is written', async () => {
    const { plan } = await planned(PROD);
    const state = mem.state();
    expect(await failure(executeRemoteRestore(plan, deps(), {}, ctx()))).toMatchObject({ code: 'SYNC_CONFIRMATION_REQUIRED' });
    expect(await failure(executeRemoteRestore(plan, deps(), { confirmation: 'acmestg' }, ctx()))).toMatchObject({ code: 'SYNC_CONFIRMATION_MISMATCH' });
    expect(mem.state()).toEqual(state);
    expect(mem.calls.filter((c) => /^(dbExport|downloadFiles|dbImport|transferFiles)/.test(c))).toEqual([]);
    expect(await readSyncHistory(dataDir, site.id)).toHaveLength(1);
    await executeRemoteRestore(plan, deps(), { confirmation: 'acmeprod' }, ctx());
    expect(mem.state()).toEqual(prePush);
  });

  it('SYNC_PLAN_STALE when the remote changed since the preview (a file the push added is gone); nothing written', async () => {
    const { plan } = await planned();
    mem.files.delete(`${THEME}/new.php`);
    const state = mem.state();
    expect(await failure(executeRemoteRestore(plan, deps(), {}, ctx()))).toMatchObject({ code: 'SYNC_PLAN_STALE' });
    expect(mem.state()).toEqual(state);
    expect(await readSyncHistory(dataDir, site.id)).toHaveLength(1);
  });

  it('SYNC_BLOCKED for a plan with problems', async () => {
    const { plan } = await planned();
    expect(await failure(executeRemoteRestore({ ...plan, problems: ['nope'] }, deps(), {}, ctx()))).toMatchObject({ code: 'SYNC_BLOCKED' });
  });

  it('an import that fails once started: BACKUP_RESTORE_FAILED, PARTLY applied, naming the pre-restore backups; files untouched', async () => {
    const { plan } = await planned();
    mem.failImport = new NavetteError('DB_IMPORT_FAILED', 'link dropped', { details: { importStarted: true } });
    const err = await failure(executeRemoteRestore(plan, deps(), {}, ctx()));
    const [h] = await readSyncHistory(dataDir, site.id);
    expect(err).toMatchObject({ code: 'BACKUP_RESTORE_FAILED', details: { historyId: h!.id, interrupted: 'db', causeCode: 'DB_IMPORT_FAILED' } });
    expect(err.message).toMatch(/PARTLY applied/);
    expect(err.message).toContain(h!.backups[0]!.path!);
    expect((err.details?.backups as unknown[]).length).toBe(2);
    expect(mem.calls.some((c) => c.startsWith('transferFiles'))).toBe(false);
    expect(h).toMatchObject({ kind: 'restore', direction: 'push', status: 'failed', error: { code: 'BACKUP_RESTORE_FAILED' } });
    expect(h!.backups.map((b) => b.kind)).toEqual(['remote-db', 'remote-files']);
  });

  it('WP Engine backup point: after the pre-restore backups, before any write; a failure stops it with nothing written', async () => {
    const wpe = new FakeWpeApi(mem.calls);
    const { plan } = await planned(STG, { wpeApi: wpe });
    expect(plan.wpeBackupPoint).toBe(true);
    wpe.failBackup = new Error('API down');
    const state = mem.state();
    const err = await failure(executeRemoteRestore(plan, deps({ wpeApi: wpe }), {}, ctx()));
    expect(err).toMatchObject({ code: 'BACKUP_RESTORE_FAILED', details: { causeCode: 'SYNC_BACKUP_FAILED' } });
    expect(err.message).not.toMatch(/PARTLY/);
    expect(err.message).toMatch(/Nothing was changed on staging/);
    expect(mem.state()).toEqual(state);
    wpe.failBackup = undefined;
    mem.calls.length = 0;
    const plan2 = await planRemoteRestore(deps({ wpeApi: wpe }), plan.request, ctx());
    const result = await executeRemoteRestore(plan2, deps({ wpeApi: wpe }), {}, ctx());
    const ops = mem.calls.map((c) => c.split(':').slice(0, 2).join(':'));
    expect(ops.indexOf('downloadFiles')).toBeLessThan(ops.indexOf('wpe:createBackup'));
    expect(ops.indexOf('wpe:createBackup')).toBeLessThan(ops.indexOf('dbImport'));
    expect(result.backups.map((b) => b.kind)).toEqual(['remote-db', 'remote-files', 'wpe-backup-point']);
    expect(mem.calls.find((c) => c.startsWith('wpe:createBackup'))).toMatch(/before a restore/);
  });

  it('takes the site lock (SYNC_SITE_BUSY while another operation holds it)', async () => {
    const { plan } = await planned();
    const lock = await acquireSiteLock(dataDir, site.id, { op: 'sync' });
    try {
      expect(await failure(executeRemoteRestore(plan, deps(), {}, ctx()))).toMatchObject({ code: 'SYNC_SITE_BUSY' });
    } finally {
      await lock.release();
    }
  });

  it('enqueueRemoteRestore: job kind backup.remote-restore under the site job key', async () => {
    const { plan } = await planned();
    const jobs = new JobManager();
    let releaseSync!: () => void;
    const order: string[] = [];
    const blocking = jobs.enqueue(
      'sync',
      async () => {
        order.push('sync start');
        await new Promise<void>((r) => (releaseSync = r));
        order.push('sync end');
      },
      { exclusiveKey: siteJobKey(site.id) },
    );
    const job = enqueueRemoteRestore(jobs, plan, deps());
    expect(job.kind).toBe(BACKUP_REMOTE_RESTORE_JOB_KIND);
    expect(BACKUP_REMOTE_RESTORE_JOB_KIND).toBe('backup.remote-restore');
    expect(job.title).toBe('Restore database + files on staging');
    job.subscribe((e) => {
      if (e.type === 'status' && e.status === 'running') order.push('restore start');
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(order).toEqual(['sync start']);
    releaseSync();
    await blocking.done;
    expect((await job.done).status).toBe('succeeded');
    expect(order).toEqual(['sync start', 'sync end', 'restore start']);
    expect(mem.state()).toEqual(prePush);
  });
});
