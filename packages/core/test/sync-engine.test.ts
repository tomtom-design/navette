import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireSiteLock,
  applyPairs,
  assertConfirmed,
  confirmationPhrase,
  DdevRuntime,
  executeSync,
  Job,
  JobManager,
  planSync,
  readSyncHistory,
  requiresConfirmation,
  siteJobKey,
  SiteRegistry,
  SiteSchema,
  SyncSession,
  syncStepTimeoutError,
  toDbPlan,
  enqueueSync,
} from '../src/index.js';
import type { JobContext, RemoteSiteInfo, Site, SyncDeps, SyncPlan } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { FakeLocal, FakeTransport } from './helpers/fake-sync.js';
import { holdLockElsewhere, lockHolder } from './helpers/site-lock.js';

let dir: string;
let docroot: string;
let site: Site;
let transport: FakeTransport;
let local: FakeLocal;

const PROD = { id: 'env-prod', name: 'production', host: { type: 'wpengine' as const, install: 'acmeprod' } };
const STG = { id: 'env-stg', name: 'staging', host: { type: 'wpengine' as const, install: 'acmestg' } };
const DEV = { id: 'env-dev', name: 'dev', host: { type: 'ssh' as const, host: 'h', user: 'u', root: '/srv/acme' } };

function deps(envId: string, extra: Partial<SyncDeps> = {}): SyncDeps {
  const env = site.environments.find((e) => e.id === envId)!;
  return { site, env, local, dataDir: path.join(dir, 'data'), transport, httpStatus: () => Promise.resolve(200), ...extra };
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-engine-'));
  docroot = path.join(dir, 'public');
  await mkdir(path.join(docroot, 'wp-content/themes/acme'), { recursive: true });
  await writeFile(path.join(docroot, 'wp-content/themes/acme/style.css'), 'old');
  await writeFile(path.join(docroot, 'wp-content/themes/acme/old.php'), 'old');
  site = SiteSchema.parse({
    id: 'site-acme',
    slug: 'acme',
    name: 'Acme',
    root: dir,
    docroot,
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [PROD, STG, DEV],
  });
  transport = new FakeTransport();
  local = new FakeLocal(site, docroot);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('confirmation logic', () => {
  it('protects production pushes by default, with the install name (WPE) or site slug as phrase', () => {
    const [prod, stg, dev] = site.environments;
    expect(requiresConfirmation('push', prod!)).toBe(true);
    expect(requiresConfirmation('pull', prod!)).toBe(false);
    expect(requiresConfirmation('push', stg!)).toBe(false);
    expect(requiresConfirmation('push', { ...stg!, protected: true })).toBe(true);
    expect(requiresConfirmation('push', { ...prod!, protected: false })).toBe(false);
    expect(confirmationPhrase(site, prod!)).toBe('acmeprod');
    expect(confirmationPhrase(site, dev!)).toBe('acme');
  });

  it('assertConfirmed requires the exact phrase', () => {
    const plan = { requiresConfirmation: true, confirmationPhrase: 'acmeprod', env: { name: 'production' } } as SyncPlan;
    expect(() => assertConfirmed(plan, undefined)).toThrow(expect.objectContaining({ code: 'SYNC_CONFIRMATION_REQUIRED' }));
    expect(() => assertConfirmed(plan, '')).toThrow(expect.objectContaining({ code: 'SYNC_CONFIRMATION_REQUIRED' }));
    expect(() => assertConfirmed(plan, 'ACMEPROD')).toThrow(expect.objectContaining({ code: 'SYNC_CONFIRMATION_MISMATCH' }));
    expect(() => assertConfirmed(plan, ' acmeprod ')).not.toThrow();
    expect(() => assertConfirmed({ ...plan, requiresConfirmation: false }, undefined)).not.toThrow();
  });
});

describe('planSync', () => {
  it('builds a serializable pull plan with files, DB tables and search-replace pairs', async () => {
    await writeFile(path.join(docroot, '.wpe-pull-ignore'), '*.log\n');
    const ctx = createTestContext();
    const plan = await planSync(
      { siteId: site.id, envId: 'env-stg', direction: 'pull', files: { paths: ['wp-content/themes/acme'], delete: true }, db: { mode: 'full' } },
      deps('env-stg'),
      ctx,
    );
    expect(JSON.parse(JSON.stringify(plan))).toEqual(plan);
    expect(plan).toMatchObject({
      direction: 'pull',
      source: { side: 'remote', url: 'https://acme.com' },
      destination: { side: 'local', url: 'https://acme.ddev.site:8443' },
      requiresConfirmation: false,
      blockers: [],
      env: { name: 'staging', hostType: 'wpengine', protected: false },
    });
    expect(plan.files!.ignoreFiles).toEqual(['.wpe-pull-ignore']);
    expect(plan.files!.filters).toContainEqual({ type: 'exclude', pattern: '*.log', source: '.wpe-pull-ignore' });
    expect(plan.files!.counts).toEqual({ add: 1, update: 1, delete: 1, dirsAdded: 0, dirsDeleted: 0 });
    expect(plan.files!.bytesByAction).toEqual({ add: 20, update: 10 });
    expect(plan.files!.entries[0]!.action).toBe('delete');
    expect(plan.warnings.some((w) => /1 file\(s\) will be DELETED on the local site/.test(w))).toBe(true);
    expect(plan.db!.tables).toEqual([
      { name: 'wp_options', bytes: 100, included: true },
      { name: 'wp_posts', bytes: 200, included: true },
    ]);
    expect(plan.db!.searchReplace).toContainEqual({ from: '//acme.com', to: '//acme.ddev.site:8443', boundary: 'host' });
    expect(plan.db!.searchReplace).toContainEqual({ from: '/nas/content/live/acme', to: '/var/www/html' });
    expect(transport.calls).toEqual(['probe', 'planFiles:pull:true', 'dbTables']);
  });

  it('push to production requires confirmation and warns about the DB replacement', async () => {
    const plan = await planSync({ siteId: site.id, envId: 'env-prod', direction: 'push', db: { mode: 'full' } }, deps('env-prod'), createTestContext());
    expect(plan.requiresConfirmation).toBe(true);
    expect(plan.confirmationPhrase).toBe('acmeprod');
    expect(plan.warnings.join('\n')).toMatch(/production database will be REPLACED/);
    expect(plan.db!.searchReplace).toContainEqual({ from: '//acme.ddev.site:8443', to: '//acme.com', boundary: 'host' });
    expect(plan.db!.tables).toEqual([{ name: 'wp_options', bytes: 50, included: true }]); // local tables
  });

  it('blocks DB syncs on table prefix mismatch or multisite', async () => {
    local.prefix = 'abc_';
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'pull', db: { mode: 'full' } }, deps('env-stg'), createTestContext());
    expect(plan.blockers.join()).toMatch(/prefix mismatch/);
    await expect(executeSync(plan, createTestContext(), deps('env-stg'))).rejects.toMatchObject({ code: 'SYNC_BLOCKED' });
    transport.info.multisite = true;
    local.prefix = 'wp_';
    const plan2 = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'pull', db: { mode: 'full' } }, deps('env-stg'), createTestContext());
    expect(plan2.blockers.join()).toMatch(/Multisite/);
  });

  it('blocks an SFTP plan when the WordPress the bridge found is not the site of the public URL', async () => {
    const sftpEnv = {
      id: 'env-sftp',
      name: 'sftp-staging',
      host: { type: 'sftp' as const, host: 'ftp.acme.com', user: 'u', root: '/public_html', secretRef: 'keychain:navette.sftp/u@ftp.acme.com:22', publicUrl: 'https://staging.acme.com' },
    };
    const s2 = SiteSchema.parse({ ...site, environments: [...site.environments, sftpEnv] });
    const env = s2.environments.find((e) => e.id === 'env-sftp')!;
    const plan = await planSync({ siteId: site.id, envId: 'env-sftp', direction: 'push', db: { mode: 'full' } }, deps('env-stg', { site: s2, env }), createTestContext());
    expect(plan.blockers.join('\n')).toMatch(/home URL on acme\.com, but this environment's public URL is on staging\.acme\.com/);
    await expect(executeSync(plan, createTestContext(), deps('env-stg', { site: s2, env }))).rejects.toMatchObject({ code: 'SYNC_BLOCKED' });

    const same = { ...env, host: { ...sftpEnv.host, publicUrl: 'https://ACME.com/' } };
    const ok = await planSync({ siteId: site.id, envId: 'env-sftp', direction: 'push', db: { mode: 'full' } }, deps('env-stg', { site: s2, env: same }), createTestContext());
    expect(ok.blockers).toEqual([]);
  });

  it('refuses requests for another site/env and environments without an install', async () => {
    await expect(planSync({ siteId: 'other', envId: 'env-stg', direction: 'pull', db: { mode: 'full' } }, deps('env-stg'), createTestContext())).rejects.toMatchObject({
      code: 'SYNC_BAD_REQUEST',
    });
    const s2 = SiteSchema.parse({ ...site, environments: [{ id: 'env-x', name: 'staging', host: { type: 'wpengine' } }] });
    await expect(
      planSync({ siteId: site.id, envId: 'env-x', direction: 'pull', db: { mode: 'full' } }, { ...deps('env-stg'), site: s2, env: s2.environments[0]! }, createTestContext()),
    ).rejects.toMatchObject({ code: 'SYNC_NEEDS_INSTALL' });
  });

  it('toDbPlan selects tables', () => {
    const tables = [
      { name: 'wp_options', bytes: 1 },
      { name: 'wp_posts', bytes: 2 },
      { name: 'wp_users', bytes: 4 },
    ];
    const warnings: string[] = [];
    const p = toDbPlan({ mode: 'tables', include: ['wp_posts', 'wp_users', 'wp_nope'], exclude: ['wp_users'] }, tables, [], warnings);
    expect(p.tables.filter((t) => t.included).map((t) => t.name)).toEqual(['wp_posts']);
    expect(p).toMatchObject({ exportTables: ['wp_posts', 'wp_users'], excludeTables: ['wp_users'], totalBytes: 7, includedBytes: 2 });
    expect(warnings).toEqual(['Table wp_nope does not exist on the source']);
    expect(() => toDbPlan({ mode: 'tables', include: ['nope'] }, tables, [], [])).toThrow(/None of the requested tables/);
  });
});

describe('executeSync', () => {
  it('refuses a protected push without the phrase before touching anything', async () => {
    const plan = await planSync({ siteId: site.id, envId: 'env-prod', direction: 'push', db: { mode: 'full' } }, deps('env-prod'), createTestContext());
    transport.calls = [];
    await expect(executeSync(plan, createTestContext(), deps('env-prod'))).rejects.toMatchObject({ code: 'SYNC_CONFIRMATION_REQUIRED' });
    await expect(executeSync({ ...plan, requiresConfirmation: false }, createTestContext(), deps('env-prod'))).rejects.toMatchObject({
      code: 'SYNC_CONFIRMATION_REQUIRED',
    });
    expect(transport.calls).toEqual([]);
    expect(await readSyncHistory(path.join(dir, 'data'), site.id)).toEqual([]);
  });

  it('push: backs up the remote DB and touched files BEFORE transferring, then imports and flushes caches', async () => {
    const plan = await planSync(
      { siteId: site.id, envId: 'env-prod', direction: 'push', files: { paths: [], delete: true }, db: { mode: 'full' } },
      deps('env-prod'),
      createTestContext(),
    );
    transport.calls = [];
    const result = await executeSync(plan, createTestContext(), { ...deps('env-prod'), confirmation: 'acmeprod' });
    const order = transport.calls.map((c) => c.split(':')[0]);
    expect(order).toEqual(['probe', 'planFiles', 'dbExport', 'downloadFiles', 'transferFiles', 'dbImport', 'flushCaches', 'probe', 'close'].filter((c) => c !== 'close'));
    expect(transport.calls.find((c) => c.startsWith('downloadFiles'))).toMatch(
      /^downloadFiles:wp-content\/themes\/acme\/style\.css,wp-content\/themes\/acme\/old\.php:\d{8}T\d{6}Z-production-pre-push-files$/,
    );
    expect(transport.imported.startsWith('/*M!999999')).toBe(false); // sandbox line stripped before upload
    expect(transport.imported).toContain('-- Dump completed');
    expect(local.calls).toContain(`exportWithReplacements:${plan.db!.searchReplace.length}`);
    const backup = result.backups.find((b) => b.kind === 'remote-db')!;
    expect(backup.path).toMatch(/backups\/acme\/\d{8}T\d{6}Z-production-pre-push\.sql\.gz$/);
    expect(result.verification.ok).toBe(true);
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry).toMatchObject({ status: 'succeeded', direction: 'push', envName: 'production', db: { mode: 'full', tables: 1 } });
  });

  it('pull: snapshots, tars touched local files, imports, search-replaces, verifies', async () => {
    const plan = await planSync(
      { siteId: site.id, envId: 'env-stg', direction: 'pull', files: { paths: [], delete: true }, db: { mode: 'full' } },
      deps('env-stg'),
      createTestContext(),
    );
    const result = await executeSync(plan, createTestContext(), deps('env-stg'));
    expect(local.calls.filter((c) => !c.startsWith('wp '))).toEqual([
      expect.stringMatching(/^snapshot:navette-\d{8}T\d{6}Z-pre-pull$/),
      'dbImport',
      `searchReplace:${plan.db!.searchReplace.length}`,
    ]);
    const tar = result.backups.find((b) => b.kind === 'local-files')!.path!;
    const { execFileSync } = await import('node:child_process');
    expect(execFileSync('tar', ['-tzf', tar], { encoding: 'utf8' }).split('\n').sort()).toEqual(
      ['', 'wp-content/themes/acme/old.php', 'wp-content/themes/acme/style.css'],
    );
    expect(result.files!.counts.delete).toBe(1);
  });

  it('T87-2 push: a rename whose add is skipped (its source vanished since the preview) withholds the plain delete too', async () => {
    transport.changes = [
      { path: 'wp-content/themes/acme/new.php', action: 'add', kind: 'file', bytes: 20 },
      { path: 'wp-content/themes/acme/old.php', action: 'delete', kind: 'file', bytes: 0 },
    ];
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'push', files: { paths: [], delete: true } }, deps('env-stg'), createTestContext());
    expect(plan.files!.entries.map((e) => `${e.action} ${e.path}`).sort()).toEqual(['add wp-content/themes/acme/new.php', 'delete wp-content/themes/acme/old.php']);
    // Between plan and execute: the add's source vanished (a half-finished rename); only the delete remains
    // in the refreshed list (comparePreview drops the add as 'changed').
    transport.changes = [{ path: 'wp-content/themes/acme/old.php', action: 'delete', kind: 'file', bytes: 0 }];
    const result = await executeSync(plan, createTestContext(), deps('env-stg'));
    // Withheld before it ever reaches the transport: the old file is not lost to a half-finished rename.
    expect([...(transport.transferOptions?.allowed?.delete ?? [])]).toEqual([]);
    expect(result.warnings.join('\n')).toMatch(/source changed during the sync: run it again/);
  });

  it('T87-2 pull: a rename whose add is skipped (its source vanished since the preview) withholds the plain delete too', async () => {
    transport.changes = [
      { path: 'wp-content/themes/acme/new.php', action: 'add', kind: 'file', bytes: 20 },
      { path: 'wp-content/themes/acme/old.php', action: 'delete', kind: 'file', bytes: 0 },
    ];
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'pull', files: { paths: [], delete: true } }, deps('env-stg'), createTestContext());
    expect(plan.files!.entries.map((e) => `${e.action} ${e.path}`).sort()).toEqual(['add wp-content/themes/acme/new.php', 'delete wp-content/themes/acme/old.php']);
    transport.changes = [{ path: 'wp-content/themes/acme/old.php', action: 'delete', kind: 'file', bytes: 0 }];
    const result = await executeSync(plan, createTestContext(), deps('env-stg'));
    expect([...(transport.transferOptions?.allowed?.delete ?? [])]).toEqual([]);
    expect(result.warnings.join('\n')).toMatch(/source changed during the sync: run it again/);
  });

  it('T110: merges the engine\'s own left-out changes with the transport\'s reported ones into result.skipped and the history entry, warnings unchanged', async () => {
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'push', files: { paths: [], delete: true } }, deps('env-stg'), createTestContext());
    // Between plan and execute, an extra remote change nobody previewed appears: an engine-side ('unplanned') left-out entry.
    transport.changes = [...transport.changes, { path: 'wp-content/themes/acme/extra.php', action: 'add', kind: 'file', bytes: 5 }];
    // The transport's own apply-time re-check reports a change it found but did not apply.
    transport.transferSkipped = [{ path: 'wp-content/uploads/missing.jpg', action: 'delete', kind: 'file', reason: 'gone' }];
    const result = await executeSync(plan, createTestContext(), deps('env-stg'));
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        { path: 'wp-content/themes/acme/extra.php', action: 'add', kind: 'file', reason: 'unplanned' },
        { path: 'wp-content/uploads/missing.jpg', action: 'delete', kind: 'file', reason: 'gone' },
      ]),
    );
    expect(result.skipped).toHaveLength(2);
    // The "Skipped ..." warning lines are unchanged: built from that same merged list.
    expect(result.warnings.join('\n')).toMatch(/Skipped 1 change\(s\) not in the preview .*adding wp-content\/themes\/acme\/extra\.php/);
    expect(result.warnings.join('\n')).toMatch(/Skipped 1 change\(s\) whose file is gone since the preview: deleting wp-content\/uploads\/missing\.jpg/);
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry!.skipped).toEqual(result.skipped);
  });

  it('T110 review: a sync that fails during the transfer keeps the engine\'s left-out changes in its history entry, next to its "Skipped deletion(s)" warning', async () => {
    transport.changes = [
      { path: 'wp-content/themes/acme/new.php', action: 'add', kind: 'file', bytes: 20 },
      { path: 'wp-content/themes/acme/old.php', action: 'delete', kind: 'file', bytes: 0 },
    ];
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'push', files: { paths: [], delete: true } }, deps('env-stg'), createTestContext());
    // Between plan and execute the add's source vanished: the add is left out as changed, the delete withheld.
    transport.changes = [{ path: 'wp-content/themes/acme/old.php', action: 'delete', kind: 'file', bytes: 0 }];
    const stalled = syncStepTimeoutError('transfer', 120_000, transport.label);
    vi.spyOn(transport, 'transferFiles').mockRejectedValueOnce(stalled);
    await expect(executeSync(plan, createTestContext(), deps('env-stg'))).rejects.toBe(stalled);
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry).toMatchObject({ status: 'failed', error: { code: 'SYNC_STEP_TIMEOUT' } });
    expect(entry!.warnings.join('\n')).toMatch(/Skipped deletion\(s\): source changed during the sync/);
    expect(entry!.skipped).toEqual([
      { path: 'wp-content/themes/acme/new.php', action: 'add', kind: 'file', reason: 'changed' },
      { path: 'wp-content/themes/acme/old.php', action: 'delete', kind: 'file', reason: 'blocked' },
    ]);
  });

  it('T116: a transfer that fails still gives every left-out change recorded in the history its warning and job-log line', async () => {
    transport.changes = [
      { path: 'wp-content/themes/acme/new.php', action: 'add', kind: 'file', bytes: 20 },
      { path: 'wp-content/themes/acme/style.css', action: 'update', kind: 'file', bytes: 10 },
    ];
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'push', files: { paths: [], delete: false } }, deps('env-stg'), createTestContext());
    // Between plan and execute: the previewed add's source vanished (left out as changed) and a file nobody
    // previewed appeared (left out as unplanned); then the transfer times out.
    transport.changes = [
      { path: 'wp-content/themes/acme/style.css', action: 'update', kind: 'file', bytes: 10 },
      { path: 'wp-content/themes/acme/extra.php', action: 'add', kind: 'file', bytes: 5 },
    ];
    const stalled = syncStepTimeoutError('transfer', 120_000, transport.label);
    vi.spyOn(transport, 'transferFiles').mockRejectedValueOnce(stalled);
    const ctx = createTestContext();
    await expect(executeSync(plan, ctx, deps('env-stg'))).rejects.toBe(stalled);
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry).toMatchObject({ status: 'failed', error: { code: 'SYNC_STEP_TIMEOUT' } });
    expect(entry!.skipped).toEqual([
      { path: 'wp-content/themes/acme/new.php', action: 'add', kind: 'file', reason: 'changed' },
      { path: 'wp-content/themes/acme/extra.php', action: 'add', kind: 'file', reason: 'unplanned' },
    ]);
    // The same wording as a sync that succeeds: one warning per reason, one job-log line per change.
    const warnings = entry!.warnings.join('\n');
    expect(warnings).toMatch(/Skipped 1 previewed change\(s\) that changed since the preview .*: adding wp-content\/themes\/acme\/new\.php/);
    expect(warnings).toMatch(/Skipped 1 change\(s\) not in the preview .*: adding wp-content\/themes\/acme\/extra\.php/);
    expect(ctx.lines).toContain('[warn] Skipped adding wp-content/themes/acme/new.php: it changed since the preview');
    expect(ctx.lines).toContain('[warn] Skipped adding wp-content/themes/acme/extra.php: not in the preview');
  });

  it('T110: omits skipped from the result and the history entry when nothing was left out', async () => {
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'push', files: { paths: [], delete: true } }, deps('env-stg'), createTestContext());
    const result = await executeSync(plan, createTestContext(), deps('env-stg'));
    expect(result.skipped).toBeUndefined();
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry!.skipped).toBeUndefined();
  });

  it('T110: an old history line written before `skipped` existed still parses', async () => {
    const dataDir = path.join(dir, 'data');
    const oldEntry = {
      id: 'sync-old',
      planId: 'plan-old',
      siteId: site.id,
      siteSlug: site.slug,
      envId: 'env-stg',
      envName: 'staging',
      direction: 'pull',
      status: 'succeeded',
      startedAt: '2026-01-01T00:00:00.000Z',
      endedAt: '2026-01-01T00:00:01.000Z',
      durationMs: 1000,
      backups: [],
      warnings: [],
    };
    await mkdir(path.join(dataDir, 'history'), { recursive: true });
    await writeFile(path.join(dataDir, 'history', `${site.id}.jsonl`), JSON.stringify(oldEntry) + '\n');
    const [entry] = await readSyncHistory(dataDir, site.id);
    expect(entry).toMatchObject({ id: 'sync-old', status: 'succeeded' });
    expect(entry!.skipped).toBeUndefined();
  });

  it('full pull: plans and drops local tables with the site prefix that the remote lacks, keeps other prefixes', async () => {
    local.tables = ['wp_options', 'wp_posts', 'wp_stale_plugin', 'legacy_posts'];
    transport.tables = [
      { name: 'wp_options', bytes: 1 },
      { name: 'wp_posts', bytes: 1 },
    ];
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'pull', db: { mode: 'full' } }, deps('env-stg'), createTestContext());
    expect(plan.db).toMatchObject({ dropLocalTables: ['wp_stale_plugin'], keptLocalTables: ['legacy_posts'] });
    expect(plan.warnings.join('\n')).toMatch(/1 local table\(s\) not on staging will be DROPPED \(snapshot kept\): wp_stale_plugin/);
    expect(plan.warnings.join('\n')).toMatch(/another prefix .* kept: legacy_posts/);
    const result = await executeSync(plan, createTestContext(), deps('env-stg'));
    expect(local.queries).toEqual(['DROP TABLE IF EXISTS `wp_stale_plugin`']);
    expect(result.db?.droppedTables).toEqual(['wp_stale_plugin']);
    // dropped after the snapshot and the import, before search-replace
    const order = local.calls.filter((c) => !c.startsWith('wp ') || c.startsWith('wp db DROP'));
    expect(order.map((c) => c.split(':')[0])).toEqual(['snapshot', 'dbImport', 'wp db DROP TABLE', 'searchReplace']);
  });

  it('tables-mode pull imports only and never drops local tables', async () => {
    local.tables = ['wp_options', 'wp_posts', 'wp_stale_plugin'];
    const plan = await planSync(
      { siteId: site.id, envId: 'env-stg', direction: 'pull', db: { mode: 'tables', include: ['wp_options'] } },
      deps('env-stg'),
      createTestContext(),
    );
    expect(plan.db!.dropLocalTables).toBeUndefined();
    await executeSync(plan, createTestContext(), deps('env-stg'));
    expect(local.queries).toEqual([]);
  });

  it('full pull: does not drop anything when the dump has no options table', async () => {
    local.tables = ['wp_options', 'wp_stale'];
    transport.dumpOverride = '-- dump\nCREATE TABLE `other_options` (id int);\n-- Dump completed on x\n';
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'pull', db: { mode: 'full' } }, deps('env-stg'), createTestContext());
    const result = await executeSync(plan, createTestContext(), deps('env-stg'));
    expect(local.queries).toEqual([]);
    expect(result.warnings.join()).toMatch(/no wp_options table: stale local tables were NOT dropped/);
  });

  it('pull: restores the snapshot when the local import fails and records the failure', async () => {
    local.failImport = true;
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'pull', db: { mode: 'full' } }, deps('env-stg'), createTestContext());
    await expect(executeSync(plan, createTestContext(), deps('env-stg'))).rejects.toThrow(/local import failed/);
    expect(local.calls.some((c) => c.startsWith('restore:navette-'))).toBe(true);
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry).toMatchObject({ status: 'failed', error: { message: 'local import failed' } });
  });

  it('pull: a cancel during the import still restores the snapshot (with a live signal)', async () => {
    const ctx = createTestContext();
    let restoreSignalAborted: boolean | undefined;
    local.dbImport = () => {
      ctx.abort();
      return Promise.reject(new Error('aborted'));
    };
    local.restoreSnapshot = (_name: string, c?: JobContext) => {
      restoreSignalAborted = c?.signal.aborted;
      return Promise.resolve();
    };
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'pull', db: { mode: 'full' } }, deps('env-stg'), createTestContext());
    await expect(executeSync(plan, ctx, deps('env-stg'))).rejects.toThrow('aborted');
    expect(restoreSignalAborted).toBe(false);
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry?.status).toBe('cancelled');
  });

  it('refuses dry-run plans and stale plans', async () => {
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'pull', db: { mode: 'full' }, dryRun: true }, deps('env-stg'), createTestContext());
    await expect(executeSync(plan, createTestContext(), deps('env-stg'))).rejects.toMatchObject({ code: 'SYNC_DRY_RUN' });
    const real = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'pull', db: { mode: 'full' } }, deps('env-stg'), createTestContext());
    transport.info.home = 'https://moved.acme.com';
    await expect(executeSync(real, createTestContext(), deps('env-stg'))).rejects.toMatchObject({ code: 'SYNC_PLAN_STALE' });
  });

  it('reports failed verification without failing the sync', async () => {
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'pull', files: { paths: [] } }, deps('env-stg'), createTestContext());
    const result = await executeSync(plan, createTestContext(), deps('env-stg', { httpStatus: () => Promise.resolve(500) }));
    expect(result.verification.ok).toBe(false);
    expect(result.warnings).toContain('Verification failed: check the site');
  });
});

describe('the DB bridge site check: www alias and mismatch (sync-public-url-alias)', () => {
  // The fake remote's home URL is https://acme.com.
  const sftpHost = (publicUrl: string) => ({
    type: 'sftp' as const,
    host: 'files.acme.com',
    user: 'u',
    root: '/public_html',
    secretRef: 'keychain:navette.sftp/u@files.acme.com:22',
    publicUrl,
  });
  const ftpHost = (publicUrl: string) => ({ ...sftpHost(publicUrl), type: 'ftp' as const });
  const bridged = (host: ReturnType<typeof sftpHost> | ReturnType<typeof ftpHost>, extra: { protected?: boolean } = {}): SyncDeps => {
    const env = { id: 'env-bridged', name: 'bridged', host, ...extra };
    const s2 = SiteSchema.parse({ ...site, environments: [...site.environments, env] });
    return deps('env-stg', { site: s2, env: s2.environments.find((e) => e.id === 'env-bridged')! });
  };
  const req = (direction: 'pull' | 'push', what: { files?: boolean; db?: boolean }) => ({
    siteId: site.id,
    envId: 'env-bridged',
    direction,
    ...(what.files ? { files: { paths: ['wp-content/themes/acme'] } } : {}),
    ...(what.db ? { db: { mode: 'full' as const } } : {}),
  });
  const ALIAS_INFO = /home URL on acme\.com and this environment's public URL is on www\.acme\.com: the same site .* through https:\/\/acme\.com/;
  const MISMATCH = /home URL on acme\.com, but this environment's public URL is on staging\.acme\.com/;

  for (const [kind, host] of [
    ['SFTP', sftpHost],
    ['FTP', ftpHost],
  ] as const) {
    it(`${kind}: www alias + DB step: no blocker, an INFO line, detectedPublicUrl, and the bridge goes through the home origin (plan and execute)`, async () => {
      const d = bridged(host('https://www.acme.com'));
      const ctx = createTestContext();
      const plan = await planSync(req('pull', { files: true, db: true }), d, ctx);
      expect(plan.blockers).toEqual([]);
      expect(plan.warnings.join('\n')).not.toMatch(/home URL on/);
      expect(plan.detectedPublicUrl).toEqual({ url: 'https://acme.com', relation: 'www-alias' });
      expect(ctx.lines.filter((l) => ALIAS_INFO.test(l)).map((l) => l.slice(0, 7))).toEqual(['[info] ']);
      // probe (which found the home URL) went through the public URL; the table list through the home origin
      expect(transport.bridgeCalls).toEqual([
        ['probe', undefined],
        ['dbTables', 'https://acme.com'],
      ]);
      expect(JSON.parse(JSON.stringify(plan))).toEqual(plan);

      // execute on a fresh transport (desktop: the pooled session may have been closed): the plan carries the origin
      transport.bridgeUrl = undefined;
      transport.bridgeCalls = [];
      const result = await executeSync(plan, createTestContext(), d);
      expect(result.verification.ok).toBe(true);
      expect(transport.bridgeCalls).toEqual([
        ['probe:refresh', 'https://acme.com'],
        ['dbExport', 'https://acme.com'],
      ]);
    });
  }

  it('www alias + pull: search-replace covers both the home host and the public URL alias, longer host first (T106 item 5)', async () => {
    // Home (as the bridge found it) is the bare host; the configured public URL is the www form.
    const d = bridged(sftpHost('https://www.acme.com'));
    const plan = await planSync(req('pull', { db: true }), d, createTestContext());
    const hostPairs = plan.db!.searchReplace.filter((p) => p.boundary === 'host');
    // the longer (www.) host's pairs run before the bare host's: see search-replace.ts's mapping sort
    expect(hostPairs[0]!.from).toContain('www.acme.com');
    expect(hostPairs.some((p) => p.from === '//www.acme.com')).toBe(true);
    expect(hostPairs.some((p) => p.from === '//acme.com')).toBe(true);
    const content = 'a https://www.acme.com/x b https://acme.com/y c //www.acme.com/z d //acme.com/w e';
    expect(applyPairs(content, plan.db!.searchReplace)).toBe(
      'a https://acme.ddev.site:8443/x b https://acme.ddev.site:8443/y c //acme.ddev.site:8443/z d //acme.ddev.site:8443/w e',
    );
    expect(applyPairs(content, plan.db!.searchReplace)).not.toMatch(/www\./);
  });

  it('mismatch + pull: no alias pair for the unrelated public URL, even with a DB step planned', async () => {
    const d = bridged(sftpHost('https://staging.acme.com'));
    const plan = await planSync(req('pull', { db: true }), d, createTestContext());
    expect(plan.detectedPublicUrl).toEqual({ url: 'https://acme.com', relation: 'mismatch' });
    expect(plan.db!.searchReplace.some((p) => p.from.includes('staging.acme.com') || p.to.includes('staging.acme.com'))).toBe(false);
  });

  it('www alias + push: the pre-push backup, the import, the cache flush and the verify probe go through the home origin', async () => {
    const d = bridged(sftpHost('https://www.acme.com'));
    const plan = await planSync(req('push', { db: true }), d, createTestContext());
    expect(plan.blockers).toEqual([]);
    // push targets the remote's canonical home (its siteurl/home), never the public URL's www-alias form
    expect(plan.db!.searchReplace.some((p) => p.to.includes('www.acme.com'))).toBe(false);
    expect(plan.db!.searchReplace).toContainEqual({ from: '//acme.ddev.site:8443', to: '//acme.com', boundary: 'host' });
    transport.bridgeUrl = undefined;
    transport.bridgeCalls = [];
    await executeSync(plan, createTestContext(), d);
    expect(transport.bridgeCalls.map(([op, url]) => `${op}@${url}`)).toEqual([
      'probe:refresh@https://acme.com',
      'dbExport@https://acme.com',
      'dbImport@https://acme.com',
      'flushCaches@https://acme.com',
      'probe:refresh@https://acme.com',
    ]);
  });

  it('execute re-checks the alias against the live environment: a public URL that no longer matches makes the plan stale', async () => {
    const plan = await planSync(req('pull', { db: true }), bridged(sftpHost('https://www.acme.com')), createTestContext());
    await expect(executeSync(plan, createTestContext(), bridged(sftpHost('https://staging.acme.com')))).rejects.toMatchObject({ code: 'SYNC_PLAN_STALE' });
    // public URL now the home's own host ("Use https://acme.com"): the plain public URL is the bridge URL
    transport.bridgeUrl = 'https://stale.example';
    transport.bridgeCalls = [];
    await executeSync(plan, createTestContext(), bridged(sftpHost('https://acme.com')));
    expect(transport.bridgeCalls[0]).toEqual(['probe:refresh', undefined]);
  });

  it('a plan with no alias resets the bridge URL to the public URL, and adds no alias search-replace pair', async () => {
    transport.bridgeUrl = 'https://stale.example';
    const plan = await planSync(req('pull', { db: true }), bridged(sftpHost('https://acme.com')), createTestContext());
    expect(plan.detectedPublicUrl).toBeUndefined();
    expect(transport.bridgeCalls.at(-1)).toEqual(['dbTables', undefined]);
    expect(plan.db!.searchReplace.filter((p) => p.boundary === 'host').some((p) => /www\./.test(p.from))).toBe(false); // no alias added
  });

  it('mismatch + DB step: the blocker as today, plus detectedPublicUrl with relation mismatch', async () => {
    const d = bridged(sftpHost('https://staging.acme.com'));
    for (const what of [{ db: true }, { files: true, db: true }]) {
      const plan = await planSync(req('push', what), d, createTestContext());
      expect(plan.blockers).toHaveLength(1);
      expect(plan.blockers[0]).toMatch(MISMATCH);
      expect(plan.warnings.join('\n')).not.toMatch(MISMATCH);
      expect(plan.detectedPublicUrl).toEqual({ url: 'https://acme.com', relation: 'mismatch' });
      await expect(executeSync(plan, createTestContext(), d)).rejects.toMatchObject({ code: 'SYNC_BLOCKED' });
    }
  });

  it('mismatch + files-only pull: a files-worded warning, not a blocker; the plan executes', async () => {
    const d = bridged(ftpHost('https://staging.acme.com'));
    const plan = await planSync(req('pull', { files: true }), d, createTestContext());
    expect(plan.blockers).toEqual([]);
    const lines = plan.warnings.filter((w) => MISMATCH.test(w));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/the files come from that WordPress root/);
    expect(lines[0]).not.toMatch(/DB bridge|database/);
    expect(plan.detectedPublicUrl).toEqual({ url: 'https://acme.com', relation: 'mismatch' });
    const result = await executeSync(plan, createTestContext(), d);
    expect(result.verification.ok).toBe(true);
    expect(transport.calls).toContain('transferFiles:pull');
  });

  it('mismatch + files-only push (not protected): its own files-worded warning, not the DB text; the plan executes', async () => {
    const d = bridged(sftpHost('https://staging.acme.com'));
    const plan = await planSync(req('push', { files: true }), d, createTestContext());
    expect(plan.blockers).toEqual([]);
    const lines = plan.warnings.filter((w) => MISMATCH.test(w));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/files will be written \(and deleted, if the plan deletes\) in that WordPress root/);
    expect(lines[0]).not.toMatch(/DB bridge|database/);
    expect(plan.detectedPublicUrl).toEqual({ url: 'https://acme.com', relation: 'mismatch' });
    await executeSync(plan, createTestContext(), d);
    expect(transport.calls).toContain('transferFiles:push');
  });

  it('mismatch + files-only push to a protected environment: blocked (files wording), execute refuses', async () => {
    for (const d of [bridged(sftpHost('https://staging.acme.com'), { protected: true }), bridged(ftpHost('https://staging.acme.com'), { protected: true })]) {
      const plan = await planSync(req('push', { files: true }), d, createTestContext());
      expect(plan.blockers).toHaveLength(1);
      expect(plan.blockers[0]).toMatch(MISMATCH);
      expect(plan.blockers[0]).toMatch(/files will be written/);
      expect(plan.warnings.join('\n')).not.toMatch(MISMATCH);
      await expect(executeSync(plan, createTestContext(), { ...d, confirmation: 'acme' })).rejects.toMatchObject({ code: 'SYNC_BLOCKED' });
    }
    expect(transport.calls).not.toContain('transferFiles:push');
    // a files-only pull from that protected environment writes only locally: a warning, as above
    const pull = await planSync(req('pull', { files: true }), bridged(sftpHost('https://staging.acme.com'), { protected: true }), createTestContext());
    expect(pull.blockers).toEqual([]);
  });

  it('T116: mismatch + files-only push WITH deletes: refused on any environment (files wording, the deletes named), execute refuses', async () => {
    const withDelete = { ...req('push', { files: true }), files: { paths: ['wp-content/themes/acme'], delete: true } };
    for (const d of [bridged(sftpHost('https://staging.acme.com')), bridged(ftpHost('https://staging.acme.com'))]) {
      const plan = await planSync(withDelete, d, createTestContext());
      expect(plan.blockers).toHaveLength(1);
      expect(plan.blockers[0]).toMatch(MISMATCH);
      expect(plan.blockers[0]).toMatch(/files will be written/);
      expect(plan.blockers[0]).toMatch(/A push that deletes files is refused there, on any environment: fix the environment settings, or push without deleting/);
      expect(plan.warnings.join('\n')).not.toMatch(MISMATCH);
      await expect(executeSync(plan, createTestContext(), d)).rejects.toMatchObject({ code: 'SYNC_BLOCKED', message: expect.stringMatching(/^Sync blocked: .*refused there/) });
    }
    expect(transport.calls).not.toContain('transferFiles:push');
    // without deletes, the same unprotected push still only warns (above); a pull with deletes writes only locally: a warning
    const pull = await planSync({ ...withDelete, direction: 'pull' as const }, bridged(sftpHost('https://staging.acme.com')), createTestContext());
    expect(pull.blockers).toEqual([]);
  });

  it('T116: execute re-checks a files-only push with deletes against the live environment: a mismatch since the plan is refused', async () => {
    const withDelete = { ...req('push', { files: true }), files: { paths: ['wp-content/themes/acme'], delete: true } };
    const plan = await planSync(withDelete, bridged(sftpHost('https://acme.com')), createTestContext());
    expect(plan.blockers).toEqual([]);
    await expect(executeSync(plan, createTestContext(), bridged(sftpHost('https://staging.acme.com')))).rejects.toMatchObject({
      code: 'SYNC_BLOCKED',
      message: expect.stringMatching(/refused there, on any environment/),
    });
    expect(transport.calls).not.toContain('transferFiles:push');
  });

  it('execute re-checks a files-only push against the live environment: protected since the plan + mismatch is blocked', async () => {
    const plan = await planSync(req('push', { files: true }), bridged(sftpHost('https://staging.acme.com')), createTestContext());
    expect(plan.blockers).toEqual([]);
    const live = bridged(sftpHost('https://staging.acme.com'), { protected: true });
    await expect(executeSync(plan, createTestContext(), { ...live, confirmation: 'acme' })).rejects.toMatchObject({ code: 'SYNC_BLOCKED' });
    expect(transport.calls).not.toContain('transferFiles:push');
  });

  it('mismatch: a sync never stores the mismatched home URL on an environment without a URL', async () => {
    const d = bridged(sftpHost('https://staging.acme.com'));
    const registry = new SiteRegistry({ dataDir: path.join(dir, 'data') });
    await registry.addSite(d.site);
    const withRegistry = { ...d, registry };
    const plan = await planSync(req('pull', { files: true }), withRegistry, createTestContext());
    const result = await executeSync(plan, createTestContext(), withRegistry);
    expect(result.storedEnvUrl).toBeUndefined();
    expect((await registry.requireSite(site.id)).environments.find((e) => e.id === 'env-bridged')!.url).toBeUndefined();
  });

  it('SSH / WP Engine environments: no site check, no detectedPublicUrl', async () => {
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'pull', db: { mode: 'full' } }, deps('env-stg'), createTestContext());
    expect(plan.detectedPublicUrl).toBeUndefined();
    expect(transport.bridgeCalls).toEqual([
      ['probe', undefined],
      ['dbTables', undefined],
    ]);
  });
});

describe('storing the remote home URL on the environment (env-url-store)', () => {
  const FILES_PULL = { siteId: 'site-acme', envId: 'env-stg', direction: 'pull' as const, files: { paths: [] } };

  /** A registry (in the sync data dir) holding `s`. */
  async function registryWith(s: Site = site): Promise<SiteRegistry> {
    const registry = new SiteRegistry({ dataDir: path.join(dir, 'data') });
    await registry.addSite(s);
    return registry;
  }
  const stgOf = async (registry: SiteRegistry) => (await registry.requireSite(site.id)).environments.find((e) => e.id === 'env-stg')!;
  const storeWarnings = (warnings: string[]) => warnings.filter((w) => w.startsWith('Could not store the remote home URL'));

  it('url unset + registry + ok sync: stores the normalised remote home with urlSource "sync" and reports storedEnvUrl', async () => {
    transport.info.home = 'https://acme.com/';
    const registry = await registryWith();
    const d = deps('env-stg', { registry });
    const plan = await planSync(FILES_PULL, d, createTestContext());
    const result = await executeSync(plan, createTestContext(), d);
    expect(result.storedEnvUrl).toBe('https://acme.com');
    expect(storeWarnings(result.warnings)).toEqual([]);
    const raw = JSON.parse(await readFile(registry.filePath, 'utf8')) as { sites: Array<{ environments: Array<Record<string, unknown>> }> };
    expect(raw.sites[0]!.environments.find((e) => e.id === 'env-stg')).toMatchObject({ url: 'https://acme.com', urlSource: 'sync' });
    // other environments untouched
    expect(raw.sites[0]!.environments.filter((e) => e.id !== 'env-stg').every((e) => e.url === undefined)).toBe(true);
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry).toMatchObject({ status: 'succeeded' });
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it('url already set (same as the home): untouched, nothing written, no storedEnvUrl', async () => {
    const s2 = SiteSchema.parse({ ...site, environments: [PROD, { ...STG, url: 'https://acme.com' }, DEV] });
    const registry = await registryWith(s2);
    const before = await readFile(registry.filePath, 'utf8');
    const d = deps('env-stg', { site: s2, env: s2.environments[1]!, registry });
    const result = await executeSync(await planSync(FILES_PULL, d, createTestContext()), createTestContext(), d);
    expect(result).not.toHaveProperty('storedEnvUrl');
    expect(storeWarnings(result.warnings)).toEqual([]);
    expect(await readFile(registry.filePath, 'utf8')).toBe(before);
  });

  it('url set and different from the home: the plan warning stays, the url is untouched', async () => {
    const s2 = SiteSchema.parse({ ...site, environments: [PROD, { ...STG, url: 'https://staging.acme.com/' }, DEV] });
    const registry = await registryWith(s2);
    const d = deps('env-stg', { site: s2, env: s2.environments[1]!, registry });
    const plan = await planSync(FILES_PULL, d, createTestContext());
    const warning = 'Configured URL https://staging.acme.com/ differs from the remote home URL https://acme.com; using https://acme.com';
    expect(plan.warnings).toContain(warning);
    const result = await executeSync(plan, createTestContext(), d);
    expect(result.warnings).toContain(warning);
    expect(result.storedEnvUrl).toBeUndefined();
    const stg = await stgOf(registry);
    expect(stg.url).toBe('https://staging.acme.com/');
    expect(stg.urlSource).toBeUndefined();
  });

  it('a registry write that throws: the sync is still ok, with one short warning and no storedEnvUrl', async () => {
    const registry = await registryWith();
    const err = new Error('disk full writing https://user:hunter2@acme.com/sites.json\n    at atomicWriteFile (fs.ts:1:1)');
    vi.spyOn(registry, 'setEnvironmentUrlIfUnset').mockRejectedValue(err);
    const d = deps('env-stg', { registry });
    const result = await executeSync(await planSync(FILES_PULL, d, createTestContext()), createTestContext(), d);
    expect(result.verification.ok).toBe(true);
    expect(result.storedEnvUrl).toBeUndefined();
    expect(storeWarnings(result.warnings)).toEqual(['Could not store the remote home URL on staging: disk full writing https://***@acme.com/sites.json']);
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry).toMatchObject({ status: 'succeeded' });
    expect(storeWarnings(entry!.warnings)).toHaveLength(1);
  });

  it('a corrupt registry, a missing environment or a non-http home: one warning each, the sync is still ok', async () => {
    const registry = await registryWith();
    const d = deps('env-stg', { registry });
    const plan = await planSync(FILES_PULL, d, createTestContext());

    await registry.removeEnvironment(site.id, 'env-stg');
    let result = await executeSync(plan, createTestContext(), d);
    expect(storeWarnings(result.warnings)).toEqual(['Could not store the remote home URL on staging: Site "acme" has no environment "env-stg"']);
    expect(result.storedEnvUrl).toBeUndefined();

    await writeFile(registry.filePath, '{oops');
    result = await executeSync(plan, createTestContext(), d);
    expect(storeWarnings(result.warnings)).toEqual([`Could not store the remote home URL on staging: Registry file is not valid JSON: ${registry.filePath}`]);

    const reg2 = new SiteRegistry({ dataDir: path.join(dir, 'data2') });
    await reg2.addSite(site);
    transport.info.home = 'ftp://acme.com';
    const d2 = deps('env-stg', { registry: reg2 });
    result = await executeSync(await planSync(FILES_PULL, d2, createTestContext()), createTestContext(), d2);
    expect(storeWarnings(result.warnings)).toEqual(['Could not store the remote home URL on staging: the remote home is not an http(s) URL']);
    expect((await stgOf(reg2)).url).toBeUndefined();
  });

  it('no registry in deps: nothing is stored', async () => {
    const registry = await registryWith();
    const d = deps('env-stg');
    const result = await executeSync(await planSync(FILES_PULL, d, createTestContext()), createTestContext(), d);
    expect(result.storedEnvUrl).toBeUndefined();
    expect((await stgOf(registry)).url).toBeUndefined();
  });

  it('a failed or cancelled sync stores nothing', async () => {
    const registry = await registryWith();
    const d = deps('env-stg', { registry });
    const dbPull = { ...FILES_PULL, files: undefined, db: { mode: 'full' as const } };

    local.failImport = true;
    await expect(executeSync(await planSync(dbPull, d, createTestContext()), createTestContext(), d)).rejects.toThrow(/local import failed/);
    expect((await stgOf(registry)).url).toBeUndefined();

    local.failImport = false;
    const ctx = createTestContext();
    local.dbImport = () => {
      ctx.abort();
      return Promise.reject(new Error('aborted'));
    };
    await expect(executeSync(await planSync(dbPull, d, createTestContext()), ctx, d)).rejects.toThrow('aborted');
    expect((await readSyncHistory(path.join(dir, 'data'), site.id))[0]?.status).toBe('cancelled');
    expect((await stgOf(registry)).url).toBeUndefined();
  });

  it('a url set between plan and execute (stale deps.env) is not overwritten', async () => {
    const registry = await registryWith();
    const session = new SyncSession(deps('env-stg', { registry }));
    const plan = await session.plan(FILES_PULL, createTestContext());
    await registry.updateEnvironment(site.id, 'env-stg', { url: 'https://www.acme.com' });
    expect(session.deps.env.url).toBeUndefined();
    const result = await session.execute(plan, createTestContext());
    expect(result.storedEnvUrl).toBeUndefined();
    expect(storeWarnings(result.warnings)).toEqual([]);
    const stg = await stgOf(registry);
    expect(stg.url).toBe('https://www.acme.com');
    expect(stg.urlSource).toBeUndefined();
  });

  it('pushes store it too', async () => {
    const registry = await registryWith();
    const d = deps('env-stg', { registry });
    const result = await executeSync(await planSync({ ...FILES_PULL, direction: 'push' }, d, createTestContext()), createTestContext(), d);
    expect(result.storedEnvUrl).toBe('https://acme.com');
    expect(await stgOf(registry)).toMatchObject({ url: 'https://acme.com', urlSource: 'sync' });
  });
});

describe('site lock and job key', () => {
  it('one operation per site across processes; stale locks are taken over', async () => {
    const data = path.join(dir, 'data');
    const lock = await acquireSiteLock(data, 'site-1');
    await expect(acquireSiteLock(data, 'site-1')).rejects.toMatchObject({ code: 'SYNC_SITE_BUSY' });
    await lock.release();
    const again = await acquireSiteLock(data, 'site-1');
    await again.release();
    await mkdir(path.join(data, 'locks'), { recursive: true });
    await writeFile(path.join(data, 'locks', 'site-1.lock'), JSON.stringify({ pid: 999_999_99 }));
    const taken = await acquireSiteLock(data, 'site-1');
    await taken.release();
  });

  it('SYNC_SITE_BUSY names the holder: operation, pid (or this process), since when; details.holder', async () => {
    const data = path.join(dir, 'data');
    const lock = await acquireSiteLock(data, 'site-1', { op: 'adopt', jobId: 'job_1' });
    expect(lock).toMatchObject({ siteId: 'site-1', file: path.join(data, 'locks', 'site-1.lock') });
    const err = await acquireSiteLock(data, 'site-1', { op: 'sync' }).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'SYNC_SITE_BUSY',
      message: expect.stringMatching(/^Another operation \(adopt, this process, since 20\d\d-[^)]+\) is already running on this site$/),
      details: { holder: { pid: process.pid, op: 'adopt', jobId: 'job_1' } },
    });
    await lock.release();

    const pid = await holdLockElsewhere(data, 'site-1', 'runtime');
    await expect(acquireSiteLock(data, 'site-1', { op: 'sync' })).rejects.toMatchObject({
      code: 'SYNC_SITE_BUSY',
      message: `Another operation (runtime, pid ${pid}, since 2026-12-07T10:00:00.000Z) is running on this site`,
      details: { holder: { pid, op: 'runtime', at: '2026-12-07T10:00:00.000Z', jobId: 'job_elsewhere' } },
    });
  });

  it('execute holds the lock as op "sync" while it runs, and releases it', async () => {
    const data = path.join(dir, 'data');
    let during: Record<string, unknown> | undefined;
    const d = deps('env-stg', { httpStatus: async () => ((during = await lockHolder(data, site.id)), 200) });
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'pull', files: { paths: [] } }, d, createTestContext());
    await executeSync(plan, createTestContext(), d);
    expect(during).toMatchObject({ pid: process.pid, op: 'sync', jobId: 'test-job', planId: plan.id, direction: 'pull' });
    expect(await lockHolder(data, site.id)).toBeUndefined();
  });

  it('execute runs under a lock its caller already holds (siteLock): neither takes nor releases it', async () => {
    const data = path.join(dir, 'data');
    let during: Record<string, unknown> | undefined;
    const session = new SyncSession(deps('env-stg', { httpStatus: async () => ((during = await lockHolder(data, site.id)), 200) }));
    const plan = await session.plan({ siteId: site.id, envId: 'env-stg', direction: 'pull', files: { paths: [] } }, createTestContext());

    const held = await acquireSiteLock(data, site.id, { op: 'create', jobId: 'job_create' });
    const result = await session.execute(plan, createTestContext(), { siteLock: held });
    expect(result.verification.ok).toBe(true);
    expect(during).toMatchObject({ op: 'create', jobId: 'job_create' });
    expect(await lockHolder(data, site.id)).toMatchObject({ op: 'create' }); // still the caller's
    // without it, the same process is refused
    await expect(session.execute(plan, createTestContext())).rejects.toMatchObject({ code: 'SYNC_SITE_BUSY', message: expect.stringContaining('(create, this process') });
    await held.release();

    // a lock of another site, or of this site in another data dir, is not accepted
    const other = await acquireSiteLock(data, 'site-other', { op: 'create' });
    await expect(session.execute(plan, createTestContext(), { siteLock: other })).rejects.toMatchObject({ code: 'SYNC_BAD_REQUEST' });
    await other.release();
    const elsewhere = await acquireSiteLock(path.join(dir, 'other-data'), site.id, { op: 'create' });
    await expect(session.execute(plan, createTestContext(), { siteLock: elsewhere })).rejects.toMatchObject({ code: 'SYNC_BAD_REQUEST' });
    await elsewhere.release();
    expect(transport.calls.filter((c) => c === 'transferFiles:pull')).toHaveLength(1); // only the run under the held lock
  });

  it('enqueueSync uses the per-site exclusive key', async () => {
    expect(siteJobKey('site-acme')).toBe('site:site-acme');
    const jobs = new JobManager();
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'pull', files: { paths: [] } }, deps('env-stg'), createTestContext());
    let releaseOther!: () => void;
    const other = jobs.enqueue('runtime', () => new Promise<void>((r) => (releaseOther = r)), { exclusiveKey: siteJobKey(site.id) });
    const job = enqueueSync(jobs, plan, deps('env-stg'));
    await new Promise((r) => setTimeout(r, 20));
    expect(job.status).toBe('queued');
    releaseOther();
    await other.done;
    const snap = await job.done;
    expect(snap.status).toBe('succeeded');
    expect(job.title).toBe('Pull files from staging');
    expect(job).toBeInstanceOf(Job);
  });
});

describe('push: collations the remote database server does not know (T89)', () => {
  /** What a local MariaDB 11.x writes: uca1400 and nopad names in DDL, one in row data. */
  const MARIADB_DUMP =
    '-- MariaDB dump 10.19-11.8.2-MariaDB, for debian-linux-gnu (aarch64)\n' +
    'CREATE TABLE `wp_options` (\n  `option_name` varchar(191) COLLATE utf8mb4_uca1400_ai_ci NOT NULL\n' +
    ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci;\n' +
    "INSERT INTO `wp_options` VALUES ('utf8mb4_uca1400_ai_ci');\n" +
    'CREATE TABLE `wp_posts` (id int) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_nopad_ci;\n' +
    '-- Dump completed on 2026-12-09 12:00:00\n';
  /** What a local MySQL 8 writes. */
  const MYSQL8_DUMP =
    '-- MySQL dump 10.13  Distrib 8.0.40, for Linux (aarch64)\n' +
    'CREATE TABLE `wp_options` (\n  `option_name` varchar(191) COLLATE utf8mb4_0900_ai_ci NOT NULL\n' +
    ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;\n' +
    "INSERT INTO `wp_options` VALUES ('utf8mb4_0900_ai_ci');\n" +
    'CREATE TABLE `wp_posts` (id int) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;\n' +
    '-- Dump completed on 2026-12-09 12:00:00\n';

  /** Push the DB with `dump` as the local scratch export to a remote reporting `db`. */
  async function pushDb(dump: string, db: RemoteSiteInfo['db']) {
    transport.info = { ...transport.info };
    if (db) transport.info.db = db;
    local.exportWithReplacements = async (_pairs, destFile) => {
      local.calls.push('exportWithReplacements');
      await writeFile(destFile, dump);
    };
    let scratch: string[] = [];
    const upload = transport.dbImport.bind(transport);
    transport.dbImport = async (src: string) => {
      scratch = (await readdir(path.dirname(src))).sort();
      expect(path.basename(src)).toBe(scratch.at(-1)); // what is uploaded is all that is left
      await upload(src);
    };
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'push', db: { mode: 'full' } }, deps('env-stg'), createTestContext());
    transport.calls = [];
    const ctx = createTestContext();
    const result = await executeSync(plan, ctx, deps('env-stg'));
    const translated = ctx.lines.filter((l) => l.includes('Translated'));
    return { ctx, result, scratch, translated };
  }

  it('MySQL 8 remote: MariaDB-only names are rewritten in the uploaded copy, after the backup; row data untouched', async () => {
    const { ctx, result, scratch, translated } = await pushDb(MARIADB_DUMP, { type: 'mysql', version: '8.0.36' });
    expect(transport.imported).toBe(
      MARIADB_DUMP.replace('COLLATE utf8mb4_uca1400_ai_ci NOT NULL', 'COLLATE utf8mb4_0900_ai_ci NOT NULL')
        .replace('COLLATE=utf8mb4_uca1400_ai_ci;', 'COLLATE=utf8mb4_0900_ai_ci;')
        .replace('COLLATE=utf8mb4_unicode_520_nopad_ci;', 'COLLATE=utf8mb4_unicode_520_ci;'),
    );
    expect(transport.imported).toContain("VALUES ('utf8mb4_uca1400_ai_ci')");
    expect(translated).toEqual([
      '[info] Translated 3 MariaDB collations for MySQL 8.0.36 (utf8mb4_uca1400_ai_ci → utf8mb4_0900_ai_ci ×2, utf8mb4_unicode_520_nopad_ci → utf8mb4_unicode_520_ci ×1)',
    ]);
    expect(scratch).toEqual([expect.stringMatching(/^push\.collations-[0-9a-f]{8}\.sql$/)]);
    // the remote backup comes first, then the translation, then the import
    const calls = transport.calls.map((c) => c.split(':')[0]);
    expect(calls.indexOf('dbExport')).toBeLessThan(calls.indexOf('dbImport'));
    const backupLine = ctx.lines.findIndex((l) => l.startsWith('[info] Backup: ') && l.includes('pre-push.sql.gz'));
    expect(backupLine).toBeGreaterThanOrEqual(0);
    expect(backupLine).toBeLessThan(ctx.lines.indexOf(translated[0]!));
    expect(result.backups.map((b) => b.kind)).toEqual(['remote-db']);
    expect(ctx.lines.some((l) => l.includes('did not report'))).toBe(false);
  });

  it('MariaDB 10.11 remote: MySQL 8 names are rewritten; a MariaDB 11.x dump is left alone (10.11 knows uca1400)', async () => {
    const mysql8 = await pushDb(MYSQL8_DUMP, { type: 'mariadb', version: '10.11.6' });
    expect(transport.imported).toBe(MYSQL8_DUMP.replace(/COLLATE([ =])utf8mb4_0900_ai_ci/g, 'COLLATE$1utf8mb4_unicode_520_ci'));
    expect(transport.imported).toContain("VALUES ('utf8mb4_0900_ai_ci')");
    expect(mysql8.translated).toEqual([
      '[info] Translated 3 MySQL 8 collations for MariaDB 10.11.6 (utf8mb4_0900_ai_ci → utf8mb4_unicode_520_ci ×3)',
    ]);

    const mariadb = await pushDb(MARIADB_DUMP, { type: 'mariadb', version: '10.11.6' });
    expect(transport.imported).toBe(MARIADB_DUMP);
    expect(mariadb.translated).toEqual([]);
    expect(mariadb.scratch).toEqual(['push.sql']);
  });

  it('a remote that knows every name (MariaDB 11.8, MySQL 8 for a MySQL 8 dump): the export goes up as is, no copy, nothing logged', async () => {
    for (const [dump, db] of [
      [MARIADB_DUMP, { type: 'mariadb', version: '11.8.2' }],
      [MYSQL8_DUMP, { type: 'mariadb', version: '11.8.2' }],
      [MYSQL8_DUMP, { type: 'mysql', version: '8.0.36' }],
    ] as const) {
      const { scratch, translated, ctx } = await pushDb(dump, db);
      expect(transport.imported).toBe(dump);
      expect(translated).toEqual([]);
      expect(scratch).toEqual(['push.sql']);
      expect(ctx.lines.some((l) => /collation/i.test(l))).toBe(false);
    }
  });

  it('a remote that does not report its server: MySQL 8 baseline, said in the log', async () => {
    const { translated, ctx } = await pushDb(MARIADB_DUMP, undefined);
    expect(ctx.lines).toContain('[info] staging did not report its database server: checking collations against MySQL 8.0');
    expect(translated).toEqual([expect.stringMatching(/^\[info\] Translated 3 MariaDB collations for MySQL 8\.0 \(/)]);
    expect(transport.imported).not.toContain('COLLATE utf8mb4_uca1400');

    const same = await pushDb(MYSQL8_DUMP, undefined);
    expect(transport.imported).toBe(MYSQL8_DUMP);
    expect(same.translated).toEqual([]);
  });
});

describe('a failed or cancelled backup step leaves nothing behind (T167)', () => {
  const backupDir = (): string => path.join(dir, 'data', 'backups', 'acme');
  /** What the backups folder holds (nothing when it was never created). */
  async function leftovers(): Promise<string[]> {
    try {
      return (await readdir(backupDir())).sort();
    } catch {
      return [];
    }
  }
  const FILES_PUSH = { siteId: 'site-acme', envId: 'env-stg', direction: 'push' as const, files: { paths: [], delete: true } };

  it('pull: tar fails on a file gone since the preview: the partial archive is removed, the error is the backup failure', async () => {
    const plan = await planSync(
      { siteId: site.id, envId: 'env-stg', direction: 'pull', files: { paths: [], delete: true } },
      deps('env-stg'),
      createTestContext(),
    );
    // bsdtar still writes the archive (with old.php) before it exits 1 on the missing file
    await rm(path.join(docroot, 'wp-content/themes/acme/style.css'));
    await expect(executeSync(plan, createTestContext(), deps('env-stg'))).rejects.toMatchObject({ code: 'SYNC_BACKUP_FAILED' });
    expect(await leftovers()).toEqual([]);
    expect(transport.calls.some((c) => c.startsWith('transferFiles'))).toBe(false);
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry).toMatchObject({ status: 'failed', backups: [] });
  });

  it('push: an incomplete remote dump is removed before SYNC_BACKUP_FAILED', async () => {
    transport.dumpOverride = '-- MariaDB dump\nCREATE TABLE `wp_options` (id int);\nINSERT INTO wp_op'; // cut short: no completion line
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'push', db: { mode: 'full' } }, deps('env-stg'), createTestContext());
    await expect(executeSync(plan, createTestContext(), deps('env-stg'))).rejects.toMatchObject({
      code: 'SYNC_BACKUP_FAILED',
      message: expect.stringMatching(/is incomplete: push aborted$/),
    });
    expect(await leftovers()).toEqual([]);
    expect(transport.calls).not.toContain('dbImport');
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry).toMatchObject({ status: 'failed', backups: [] });
  });

  it('push: a remote dump that fails half-way is removed, the original error kept', async () => {
    transport.dbExport = async (dest: string) => {
      await writeFile(dest, gzipSync('-- MariaDB dump\nCREATE TABLE `wp_options`'));
      throw new Error('bridge connection reset');
    };
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'push', db: { mode: 'full' } }, deps('env-stg'), createTestContext());
    await expect(executeSync(plan, createTestContext(), deps('env-stg'))).rejects.toThrow('bridge connection reset');
    expect(await leftovers()).toEqual([]);
  });

  it('push: a files backup download that fails removes the partial folder; the complete dump taken before stays, named in the entry', async () => {
    transport.downloadFiles = async (_paths: string[], destDir: string) => {
      await mkdir(path.join(destDir, 'wp-content/themes/acme'), { recursive: true });
      await writeFile(path.join(destDir, 'wp-content/themes/acme/style.css'), 'partial');
      throw new Error('connection reset');
    };
    const plan = await planSync({ ...FILES_PUSH, db: { mode: 'full' } }, deps('env-stg'), createTestContext());
    await expect(executeSync(plan, createTestContext(), deps('env-stg'))).rejects.toThrow('connection reset');
    const left = await leftovers();
    expect(left).toEqual([expect.stringMatching(/^\d{8}T\d{6}Z-staging-pre-push\.sql\.gz$/)]);
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry).toMatchObject({ status: 'failed', backups: [{ kind: 'remote-db', path: path.join(backupDir(), left[0]!) }] });
    expect(transport.calls.some((c) => c.startsWith('transferFiles'))).toBe(false);
  });

  it.each(['dbExport', 'downloadFiles'] as const)('push: a cancel during %s leaves no file or folder (status cancelled)', async (where) => {
    const ctx = createTestContext();
    if (where === 'dbExport') {
      transport.dbExport = async (dest: string) => {
        await writeFile(dest, gzipSync('-- MariaDB dump\nCREATE TABLE'));
        ctx.abort();
        throw new Error('aborted');
      };
    } else {
      transport.downloadFiles = async (_paths: string[], destDir: string) => {
        await mkdir(destDir, { recursive: true });
        await writeFile(path.join(destDir, 'half.txt'), 'partial');
        ctx.abort();
        throw new Error('aborted');
      };
    }
    const plan = await planSync(where === 'dbExport' ? { ...FILES_PUSH, db: { mode: 'full' } } : FILES_PUSH, deps('env-stg'), createTestContext());
    await expect(executeSync(plan, ctx, deps('env-stg'))).rejects.toThrow('aborted');
    expect(await leftovers()).toEqual([]);
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry).toMatchObject({ status: 'cancelled', backups: [] });
  });

  it.each(['fails', 'is cancelled'] as const)(
    'pull: a pre-pull DB snapshot that %s half-way is removed (T170), the original error kept, no snapshot in the entry',
    async (how) => {
      // The DDEV removal (host-side, runs nothing) behind the fake target: the partial file is really gone.
      const snapDir = path.join(site.root, '.ddev', 'db_snapshots');
      const ddev = new DdevRuntime({
        binaries: { ddev: '/nonexistent/ddev', docker: '/nonexistent/docker' },
        exec: () => Promise.reject(new Error('no process may run')),
      }).localTarget(site);
      const ctx = createTestContext();
      const taken: string[] = [];
      local.snapshot = async (name: string) => {
        taken.push(name);
        await mkdir(snapDir, { recursive: true });
        await writeFile(path.join(snapDir, `${name}-mariadb_10.11.zst`), 'partial');
        if (how === 'is cancelled') ctx.abort();
        throw new Error(how === 'fails' ? 'ddev snapshot failed: disk full' : 'aborted');
      };
      const removed: string[] = [];
      local.removeSnapshot = (name: string) => {
        removed.push(name);
        return ddev.removeSnapshot(name);
      };
      const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'pull', db: { mode: 'full' } }, deps('env-stg'), createTestContext());
      await expect(executeSync(plan, ctx, deps('env-stg'))).rejects.toThrow(how === 'fails' ? 'ddev snapshot failed: disk full' : 'aborted');
      expect(taken).toEqual([expect.stringMatching(/^navette-\d{8}T\d{6}Z-pre-pull$/)]);
      expect(removed).toEqual(taken);
      expect(await readdir(snapDir)).toEqual([]);
      expect(transport.calls.some((c) => c.startsWith('dbExport'))).toBe(false);
      const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
      expect(entry).toMatchObject({ status: how === 'fails' ? 'failed' : 'cancelled', backups: [] });
    },
  );

  it('pull: a failed pre-pull snapshot never removes an earlier snapshot of the same name (T172)', async () => {
    const at = new Date('2026-12-07T12:59:59.000Z');
    const name = 'navette-20261207T125959Z-pre-pull';
    local.snapshots = [{ name, at: '2026-12-07T12:59:59.000Z', sizeBytes: 10 }];
    local.snapshot = () => Promise.reject(new Error('a snapshot with that name exists'));
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'pull', db: { mode: 'full' } }, deps('env-stg', { now: () => at }), createTestContext());
    await expect(executeSync(plan, createTestContext(), deps('env-stg', { now: () => at }))).rejects.toThrow('a snapshot with that name exists');
    expect(local.calls).not.toContain(`removeSnapshot:${name}`);
    expect(local.snapshots.map((s) => s.name)).toEqual([name]);

    // the listing fails before the attempt: nothing is removed either (fail closed)
    local.listSnapshots = () => Promise.reject(new Error('cannot list'));
    await expect(executeSync(plan, createTestContext(), deps('env-stg', { now: () => at }))).rejects.toThrow('a snapshot with that name exists');
    expect(local.calls).not.toContain(`removeSnapshot:${name}`);
  });

  it('pull: a removal that fails after a failed snapshot does not hide the snapshot error', async () => {
    local.snapshot = () => Promise.reject(new Error('ddev snapshot failed: disk full'));
    local.removeSnapshot = () => Promise.reject(new Error('EACCES: permission denied'));
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'pull', db: { mode: 'full' } }, deps('env-stg'), createTestContext());
    await expect(executeSync(plan, createTestContext(), deps('env-stg'))).rejects.toThrow('ddev snapshot failed: disk full');
  });
});
