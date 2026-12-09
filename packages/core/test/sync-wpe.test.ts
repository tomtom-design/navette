/* Sync engine + WP Engine API (deps.wpeApi): plan.wpeApi, backup point before writing, cache purge after. */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeSync, Job, planSync, readSyncHistory, SiteSchema, WpeApiError, wpePurgesFile } from '../src/index.js';
import type { JobEvent, Site, SyncDeps, SyncRequest } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { FakeLocal, FakeTransport } from './helpers/fake-sync.js';
import { FakeWpeApi } from './helpers/fake-wpe.js';

let dir: string;
let site: Site;
let transport: FakeTransport;
let local: FakeLocal;
let wpe: FakeWpeApi;

function deps(envId: string, extra: Partial<SyncDeps> = {}): SyncDeps {
  const env = site.environments.find((e) => e.id === envId)!;
  return { site, env, local, dataDir: path.join(dir, 'data'), transport, httpStatus: () => Promise.resolve(200), ...extra };
}

const push = (envId: string, extra: Partial<SyncRequest> = {}): SyncRequest => ({
  siteId: site.id,
  envId,
  direction: 'push',
  files: { paths: [], delete: true },
  db: { mode: 'full' },
  ...extra,
});

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-sync-wpe-'));
  const docroot = path.join(dir, 'public');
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
    environments: [
      { id: 'env-stg', name: 'staging', host: { type: 'wpengine', install: 'acmestg' } },
      { id: 'env-dev', name: 'dev', host: { type: 'ssh', host: 'h', user: 'u', root: '/srv/acme' } },
    ],
  });
  transport = new FakeTransport();
  local = new FakeLocal(site, docroot);
  wpe = new FakeWpeApi(transport.calls);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('plan.wpeApi', () => {
  it('says why the API steps are skipped without credentials, and is absent when irrelevant', async () => {
    const noCreds = await planSync(push('env-stg'), deps('env-stg'), createTestContext());
    expect(noCreds.wpeApi).toEqual({ backupPoint: false, purgeCache: false, reason: 'no API credentials' });

    const withApi = await planSync(push('env-stg'), deps('env-stg', { wpeApi: wpe }), createTestContext());
    expect(withApi.wpeApi).toEqual({ backupPoint: true, purgeCache: true });

    wpe.notificationEmail = undefined;
    const noEmail = await planSync(push('env-stg'), deps('env-stg', { wpeApi: wpe }), createTestContext());
    expect(noEmail.wpeApi).toMatchObject({ backupPoint: false, purgeCache: true, reason: expect.stringMatching(/notification email/) as unknown });

    const pull = await planSync({ ...push('env-stg'), direction: 'pull' }, deps('env-stg', { wpeApi: wpe }), createTestContext());
    expect(pull.wpeApi).toBeUndefined();
    const ssh = await planSync(push('env-dev'), deps('env-dev', { wpeApi: wpe }), createTestContext());
    expect(ssh.wpeApi).toBeUndefined();
    expect(wpe.calls.filter((c) => c.startsWith('wpe:'))).toEqual([]); // planning never calls the API
  });
});

describe('push with the WP Engine API', () => {
  it('creates a backup point after Navette backups and before writing, purges object+page caches after', async () => {
    const d = deps('env-stg', { wpeApi: wpe });
    const plan = await planSync(push('env-stg'), d, createTestContext());
    transport.calls.length = 0;
    const job = new Job({ kind: 'sync' });
    const events: JobEvent[] = [];
    job.subscribe((e) => events.push(e));
    const snap = await job.run((ctx) => executeSync(plan, ctx, d));
    expect(snap.status).toBe('succeeded');
    const result = job.result as Awaited<ReturnType<typeof executeSync>>;

    expect(transport.calls.map((c) => c.split(':').slice(0, c.startsWith('wpe:') ? 2 : 1).join(':'))).toEqual([
      'probe',
      'planFiles',
      'dbExport',
      'downloadFiles',
      'wpe:createBackup',
      'wpe:waitForBackup',
      'transferFiles',
      'dbImport',
      'flushCaches',
      'wpe:purgeCache',
      'wpe:purgeCache',
      'probe',
    ]);
    expect(transport.calls).toContain('wpe:createBackup:acmestg:Navette: before a push of files + database from acme');
    expect(transport.calls).toContain('wpe:waitForBackup:acmestg:bk-1:1800000');
    expect(transport.calls.filter((c) => c.startsWith('wpe:purgeCache'))).toEqual(['wpe:purgeCache:acmestg:object', 'wpe:purgeCache:acmestg:page']);
    expect(result.backups.map((b) => b.kind)).toEqual(['remote-db', 'remote-files', 'wpe-backup-point']);
    expect(result.backups[2]).toMatchObject({ name: 'bk-1' });
    const steps = events.flatMap((e) => (e.type === 'step-start' ? [e.title] : []));
    expect(steps.indexOf('WP Engine backup point')).toBe(steps.indexOf('Back up destination') + 1);
    expect(steps.indexOf('Purge WP Engine cache')).toBe(steps.indexOf('Flush caches') + 1);
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry?.backups.map((b) => b.kind)).toContain('wpe-backup-point');
  });

  it('a backup point failure aborts the push before anything is written', async () => {
    const d = deps('env-stg', { wpeApi: wpe });
    const plan = await planSync(push('env-stg'), d, createTestContext());
    transport.calls.length = 0;
    wpe.failBackup = new WpeApiError('WPE_API_AUTH', 'The WP Engine API rejected the credentials (HTTP 401)', { status: 401 });
    const err = await executeSync(plan, createTestContext(), d).then(
      () => undefined,
      (e: unknown) => e as Error & { code?: string; details?: Record<string, unknown> },
    );
    expect(err).toMatchObject({ code: 'SYNC_BACKUP_FAILED', details: { code: 'WPE_API_AUTH' } });
    expect(err?.message).toMatch(/WP Engine backup point failed: .*rejected the credentials.*push aborted: nothing was written/);
    const ops = transport.calls.map((c) => c.split(':')[0]);
    expect(ops).not.toContain('transferFiles');
    expect(ops).not.toContain('dbImport');
    expect(transport.calls.some((c) => c.startsWith('wpe:purgeCache'))).toBe(false);
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry).toMatchObject({ status: 'failed', error: { code: 'SYNC_BACKUP_FAILED' } });
  });

  it('a cache purge failure (not a 429) is only a warning', async () => {
    const d = deps('env-stg', { wpeApi: wpe });
    const plan = await planSync(push('env-stg', { db: undefined }), d, createTestContext());
    wpe.failPurge.object = new WpeApiError('WPE_API_HTTP', 'WP Engine API error HTTP 500', { status: 500 });
    const ctx = createTestContext();
    const result = await executeSync(plan, ctx, d);
    expect(result.warnings).toContain('WP Engine object cache purge failed: WP Engine API error HTTP 500');
    expect(transport.calls).toContain('wpe:purgeCache:acmestg:page');
    expect(ctx.lines.some((l) => l.startsWith('[warn] WP Engine object cache purge failed'))).toBe(true);
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry?.status).toBe('succeeded');
  });

  it('without a notification email: no backup point, caches still purged', async () => {
    wpe.notificationEmail = undefined;
    const d = deps('env-stg', { wpeApi: wpe });
    const plan = await planSync(push('env-stg'), d, createTestContext());
    const result = await executeSync(plan, createTestContext(), d);
    expect(transport.calls.some((c) => c.startsWith('wpe:createBackup'))).toBe(false);
    expect(transport.calls.filter((c) => c.startsWith('wpe:purgeCache'))).toHaveLength(2);
    expect(result.backups.map((b) => b.kind)).not.toContain('wpe-backup-point');
  });

  it('pulls and pushes without the API never call it', async () => {
    const pullPlan = await planSync({ ...push('env-stg'), direction: 'pull' }, deps('env-stg', { wpeApi: wpe }), createTestContext());
    await executeSync(pullPlan, createTestContext(), deps('env-stg', { wpeApi: wpe }));
    const plain = await planSync(push('env-stg'), deps('env-stg'), createTestContext());
    await executeSync(plain, createTestContext(), deps('env-stg'));
    expect(transport.calls.filter((c) => c.startsWith('wpe:'))).toEqual([]);
  });

  it('refuses a plan that promised a backup point when the API client is gone', async () => {
    const plan = await planSync(push('env-stg'), deps('env-stg', { wpeApi: wpe }), createTestContext());
    transport.calls.length = 0;
    await expect(executeSync(plan, createTestContext(), deps('env-stg'))).rejects.toMatchObject({ code: 'SYNC_PLAN_STALE' });
    expect(transport.calls).toEqual([]);
  });
});

describe('planEmpty / SYNC_NOTHING_TO_DO', () => {
  it('a plan with changes is not empty', async () => {
    const d = deps('env-stg', { wpeApi: wpe });
    const plan = await planSync(push('env-stg'), d, createTestContext());
    expect(plan.planEmpty).toBe(false);
    expect(plan.warnings.some((w) => w.startsWith('Nothing to'))).toBe(false);
  });

  it('a plan with no file changes and no database step is empty, and execute refuses before anything happens', async () => {
    transport.changes = [];
    const d = deps('env-stg', { wpeApi: wpe });
    const plan = await planSync(push('env-stg', { db: undefined }), d, createTestContext());
    expect(plan.files!.counts).toEqual({ add: 0, update: 0, delete: 0, dirsAdded: 0, dirsDeleted: 0 });
    expect(plan.db).toBeUndefined();
    expect(plan.planEmpty).toBe(true);
    expect(plan.warnings).toContain('Nothing to push: staging already matches');

    transport.calls.length = 0;
    const err = await executeSync(plan, createTestContext(), d).then(
      () => undefined,
      (e: unknown) => e as Error & { code?: string },
    );
    expect(err).toMatchObject({ code: 'SYNC_NOTHING_TO_DO' });
    expect(err?.message).toBe('Nothing to push: the destination already matches');
    // No probe, no backup, no WP Engine backup point / cache purge, no file/db transfer.
    expect(transport.calls).toEqual([]);
    expect(wpe.calls).toEqual([]);
    const history = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(history).toEqual([]);
  });

  it('is empty for a pull too (direction-specific wording)', async () => {
    transport.changes = [];
    const d = deps('env-stg');
    const plan = await planSync({ ...push('env-stg', { db: undefined }), direction: 'pull' }, d, createTestContext());
    expect(plan.planEmpty).toBe(true);
    expect(plan.warnings).toContain('Nothing to pull: staging already matches');
    await expect(executeSync(plan, createTestContext(), d)).rejects.toMatchObject({
      code: 'SYNC_NOTHING_TO_DO',
      message: 'Nothing to pull: the destination already matches',
    });
  });

  it('a plan with only directory changes (no file or database changes) is NOT empty', async () => {
    transport.changes = [{ path: 'wp-content/uploads/2026/12', action: 'add', kind: 'dir', bytes: 0 }];
    const d = deps('env-stg', { wpeApi: wpe });
    const plan = await planSync(push('env-stg', { db: undefined }), d, createTestContext());
    expect(plan.files!.counts).toEqual({ add: 0, update: 0, delete: 0, dirsAdded: 1, dirsDeleted: 0 });
    expect(plan.db).toBeUndefined();
    expect(plan.planEmpty).toBe(false);
    expect(plan.warnings.some((w) => w.startsWith('Nothing to'))).toBe(false);

    // execute does not refuse it.
    transport.calls.length = 0;
    await executeSync(plan, createTestContext(), d);
    expect(transport.calls).toContain('transferFiles:push');
  });

  it('a plan with only a directory deletion is also not empty', async () => {
    transport.changes = [{ path: 'wp-content/uploads/old-empty-dir', action: 'delete', kind: 'dir', bytes: 0 }];
    const d = deps('env-stg', { wpeApi: wpe });
    const plan = await planSync(push('env-stg', { db: undefined }), d, createTestContext());
    expect(plan.files!.counts).toEqual({ add: 0, update: 0, delete: 0, dirsAdded: 0, dirsDeleted: 1 });
    expect(plan.planEmpty).toBe(false);
  });
});

describe('WP Engine page-cache purge throttle', () => {
  it('skips the page purge within 300 s of the last one: info line, AND a SyncResult + history warning that the page cache may be stale', async () => {
    const d = deps('env-stg', { wpeApi: wpe });
    await mkdir(path.join(dir, 'data'), { recursive: true });
    const lastPurge = Date.UTC(2026, 0, 1, 12, 0, 0);
    await writeFile(wpePurgesFile(path.join(dir, 'data')), JSON.stringify({ acmestg: { page: lastPurge } }));

    const plan = await planSync(push('env-stg', { db: undefined }), d, createTestContext());
    const ctx = createTestContext();
    const result = await executeSync(plan, ctx, { ...d, now: () => new Date(lastPurge + 60_000) });

    expect(transport.calls.filter((c) => c.startsWith('wpe:purgeCache'))).toEqual(['wpe:purgeCache:acmestg:object']);
    expect(ctx.lines.some((l) => l === '[info] page cache purged 60 s ago; WP Engine allows one purge every 5 minutes (acmestg)')).toBe(true);
    expect(result.warnings).toContain('WP Engine page cache not purged (rate limit): page cache may be stale for up to 240 s');
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry?.warnings).toEqual(result.warnings);
  });

  it('purges the page cache again once 300 s have passed', async () => {
    const d = deps('env-stg', { wpeApi: wpe });
    await mkdir(path.join(dir, 'data'), { recursive: true });
    const lastPurge = Date.UTC(2026, 0, 1, 12, 0, 0);
    await writeFile(wpePurgesFile(path.join(dir, 'data')), JSON.stringify({ acmestg: { page: lastPurge } }));

    const plan = await planSync(push('env-stg', { db: undefined }), d, createTestContext());
    await executeSync(plan, createTestContext(), { ...d, now: () => new Date(lastPurge + 300_000) });

    expect(transport.calls.filter((c) => c.startsWith('wpe:purgeCache'))).toEqual(['wpe:purgeCache:acmestg:object', 'wpe:purgeCache:acmestg:page']);
  });

  it('a 429 on the page purge is logged as info, is a SyncResult + history warning (not a job [warn] line), and is recorded as a purge', async () => {
    const d = deps('env-stg', { wpeApi: wpe });
    wpe.failPurge.page = new WpeApiError('WPE_API_RATE_LIMITED', 'WP Engine API rate limit reached', { status: 429 });
    const plan = await planSync(push('env-stg', { db: undefined }), d, createTestContext());
    const ctx = createTestContext();
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    const result = await executeSync(plan, ctx, { ...d, now: () => new Date(now) });

    expect(result.warnings).toContain('WP Engine page cache not purged (rate limit): page cache may be stale for up to 300 s');
    expect(ctx.lines.some((l) => l.startsWith('[info]') && l.includes('page') && l.includes('429'))).toBe(true);
    expect(ctx.lines.some((l) => l.startsWith('[warn]') && l.includes('page'))).toBe(false);
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry?.warnings).toEqual(result.warnings);

    // Recorded: a second push right away skips the page purge (the attempt counted as a purge) and warns again.
    transport.calls.length = 0;
    wpe.failPurge.page = undefined;
    const plan2 = await planSync(push('env-stg', { db: undefined }), d, createTestContext());
    const ctx2 = createTestContext();
    const result2 = await executeSync(plan2, ctx2, { ...d, now: () => new Date(now + 1000) });
    expect(transport.calls.filter((c) => c.startsWith('wpe:purgeCache'))).toEqual(['wpe:purgeCache:acmestg:object']);
    expect(ctx2.lines.some((l) => l.includes('page cache purged 1 s ago'))).toBe(true);
    expect(result2.warnings).toContain('WP Engine page cache not purged (rate limit): page cache may be stale for up to 299 s');
  });

  it('a corrupt purges file is ignored: the page purge runs as if nothing was recorded', async () => {
    const d = deps('env-stg', { wpeApi: wpe });
    await mkdir(path.join(dir, 'data'), { recursive: true });
    await writeFile(wpePurgesFile(path.join(dir, 'data')), '{ not valid json');

    const plan = await planSync(push('env-stg', { db: undefined }), d, createTestContext());
    const result = await executeSync(plan, createTestContext(), d);

    expect(transport.calls.filter((c) => c.startsWith('wpe:purgeCache'))).toEqual(['wpe:purgeCache:acmestg:object', 'wpe:purgeCache:acmestg:page']);
    expect(result.warnings.some((w) => w.includes('purge'))).toBe(false);
  });
});
