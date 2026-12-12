import { execFile } from 'node:child_process';
import { appendFile, chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acquireSiteLock,
  appendSyncHistory,
  autoPruneRule,
  BACKUP_PRUNE_JOB_KIND,
  BackupRetentionSettingsSchema,
  backupsDir,
  backupsJobKey,
  DEFAULT_BACKUP_RETENTION,
  deleteBackup,
  enqueueBackupPrune,
  executeBackupPrune,
  fileTimestamp,
  JobManager,
  listBackupFolders,
  listSiteBackups,
  planBackupPrune,
  planBackupRestore,
  PrunePlanSchema,
  PruneResultSchema,
  readSyncHistory,
  REMOVED_LOG_NAME,
  removalDay,
  SiteRegistry,
  SiteSchema,
  writeAddedList,
} from '../src/index.js';
import type { JobContext, PruneDeps, RuntimeProvider, Site, SyncHistoryEntry } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { FakeLocal } from './helpers/fake-sync.js';
import { lockHolder } from './helpers/site-lock.js';

// Every test runs on a scratch data dir (mkdtemp) with a fake local target: nothing here reads the real
// Navette data folder, starts a site or runs DDEV.
let dir: string;
let dataDir: string;
let site: Site;
let bdir: string;
let local: FakeLocal;
let runtime: Pick<RuntimeProvider, 'localTarget'>;
let deps: PruneDeps;

const NOW = new Date('2026-12-11T12:00:00.000Z');
const DAY = 86_400_000;
const now = (): Date => NOW;
const ago = (days: number): Date => new Date(NOW.getTime() - days * DAY);

const STG = { id: 'env-stg', name: 'staging', host: { type: 'wpengine' as const, install: 'acmestg' } };
const PROD = { id: 'env-prod', name: 'production', host: { type: 'wpengine' as const, install: 'acmeprod' } };
type Env = typeof STG;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-prune-'));
  dataDir = path.join(dir, 'data');
  const docroot = path.join(dir, 'public');
  await mkdir(docroot, { recursive: true });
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
  bdir = backupsDir(dataDir, site.slug);
  local = new FakeLocal(site, docroot);
  // a snapshot the user made: never listed, never touched
  local.snapshots = [{ name: 'before-upgrade', at: ago(3).toISOString(), sizeBytes: 7 }];
  runtime = { localTarget: () => local };
  deps = { dataDir, site, runtime, now };
});

afterEach(async () => {
  // a test that made a folder read-only and failed midway must not leave the scratch dir behind
  await promisify(execFile)('chmod', ['-R', 'u+w', dir]).catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
});

function entry(over: Partial<SyncHistoryEntry> & Pick<SyncHistoryEntry, 'id' | 'startedAt' | 'backups'>): SyncHistoryEntry {
  return {
    planId: `plan-${over.id}`,
    siteId: site.id,
    siteSlug: site.slug,
    envId: STG.id,
    envName: STG.name,
    direction: 'pull',
    status: 'succeeded',
    endedAt: over.startedAt,
    durationMs: 1000,
    warnings: [],
    ...over,
  };
}

async function put(name: string, bytes: number, folder = bdir): Promise<string> {
  const p = path.join(folder, name);
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, Buffer.alloc(bytes, 1));
  return p;
}

const exists = (p: string): Promise<boolean> =>
  lstat(p).then(
    () => true,
    () => false,
  );

/** A pull from `env` `days` ago: its files archive (100 + days bytes) and DB snapshot (1000 + days), named by its history entry. */
async function pull(days: number, env: Env = STG): Promise<{ file: string; snap: string }> {
  const d = ago(days);
  const ts = fileTimestamp(d);
  const file = `${ts}-${env.name}-pre-pull-files.tar.gz`;
  const p = await put(file, 100 + days);
  const snap = `navette-${ts}-pre-pull`;
  local.snapshots.push({ name: snap, at: d.toISOString(), sizeBytes: 1000 + days });
  await appendSyncHistory(
    dataDir,
    entry({
      id: `pull-${env.name}-${days}`,
      startedAt: d.toISOString(),
      envId: env.id,
      envName: env.name,
      backups: [
        { kind: 'local-db-snapshot', name: snap, description: 'Local database before the pull' },
        { kind: 'local-files', path: p, description: 'Local files the pull overwrites' },
      ],
    }),
  );
  return { file, snap: `snapshot:${snap}` };
}

/** A push to `env` `days` ago: its remote DB dump (10 + days bytes). */
async function push(days: number, env: Env = PROD): Promise<string> {
  const d = ago(days);
  const file = `${fileTimestamp(d)}-${env.name}-pre-push.sql.gz`;
  const p = await put(file, 10 + days);
  await appendSyncHistory(
    dataDir,
    entry({
      id: `push-${env.name}-${days}`,
      direction: 'push',
      startedAt: d.toISOString(),
      envId: env.id,
      envName: env.name,
      backups: [{ kind: 'remote-db', path: p, description: 'Remote database before the push' }],
    }),
  );
  return file;
}

interface Fixture {
  p50: { file: string; snap: string };
  p40: { file: string; snap: string };
  p20: { file: string; snap: string };
  p10: { file: string; snap: string };
  p1: { file: string; snap: string };
  push45: string;
  push2: string;
  stray: string;
  strayStapshot: string;
  gone: string;
}

/**
 * Staging pulls 50, 40, 10 and 1 days ago, one production pull 20 days ago, production pushes 45 and 2
 * days ago (12 verified, present items); a leftover archive and a `navette db snapshot` snapshot no history
 * names (name-only); an archive the history names that is gone (missing); the user's own snapshot.
 */
async function standard(): Promise<Fixture> {
  const p50 = await pull(50);
  const push45 = await push(45);
  const p40 = await pull(40);
  const p20 = await pull(20, PROD);
  const p10 = await pull(10);
  const push2 = await push(2);
  const p1 = await pull(1);
  const stray = `${fileTimestamp(ago(60))}-staging-pre-pull-files.tar.gz`;
  await put(stray, 5);
  const snapName = dbSnapshotName(ago(30));
  local.snapshots.push({ name: snapName, at: ago(30).toISOString(), sizeBytes: 3 });
  const gone = `${fileTimestamp(ago(70))}-staging-pre-pull-files.tar.gz`;
  await appendSyncHistory(
    dataDir,
    entry({ id: 'pull-gone', startedAt: ago(70).toISOString(), backups: [{ kind: 'local-files', path: path.join(bdir, gone), description: 'Local files' }] }),
  );
  return { p50, p40, p20, p10, p1, push45, push2, stray, strayStapshot: `snapshot:${snapName}`, gone };
}

/** `navette db snapshot`'s default name (and the app's Take Snapshot): `navette-<UTC yyyymmddhhmmss>`. */
const dbSnapshotName = (d: Date): string => `navette-${d.toISOString().replace(/[-:T]/g, '').slice(0, 14)}`;

const ids = (items: readonly { id: string }[]): string[] => items.map((i) => i.id).sort();
const removeCalls = (): string[] => local.calls.filter((c) => c.startsWith('removeSnapshot:'));

async function removedLog(folder = bdir): Promise<Array<{ id: string; removedAt: string; bytes: number }>> {
  const text = await readFile(path.join(folder, REMOVED_LOG_NAME), 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as { id: string; removedAt: string; bytes: number });
}

describe('retention settings', () => {
  it('defaults to keep 5, older than 30 days, and automatic pruning off', () => {
    expect(DEFAULT_BACKUP_RETENTION).toEqual({ enabled: false, keep: 5, olderThanDays: 30 });
    expect(BackupRetentionSettingsSchema.parse(DEFAULT_BACKUP_RETENTION)).toEqual(DEFAULT_BACKUP_RETENTION);
    expect(Object.isFrozen(DEFAULT_BACKUP_RETENTION)).toBe(true);
    expect(autoPruneRule(DEFAULT_BACKUP_RETENTION)).toBeUndefined();
    expect(autoPruneRule()).toBeUndefined();
    expect(autoPruneRule({ enabled: true, keep: 3, olderThanDays: 14 })).toEqual({ keep: 3, olderThanDays: 14 });
  });

  it('rejects a keep below 1 and negative days', () => {
    expect(BackupRetentionSettingsSchema.safeParse({ enabled: true, keep: 0, olderThanDays: 30 }).success).toBe(false);
    expect(BackupRetentionSettingsSchema.safeParse({ enabled: true, keep: 2, olderThanDays: -1 }).success).toBe(false);
    expect(BackupRetentionSettingsSchema.safeParse({ keep: 2, olderThanDays: 3 }).success).toBe(false);
  });
});

describe('planBackupPrune', () => {
  it('keep N: the newest N per kind and environment stay; name-only, missing and user snapshots are never candidates; nothing is deleted', async () => {
    const f = await standard();
    const plan = await planBackupPrune(dataDir, site, { keep: 1 }, { runtime, now });
    expect(ids(plan.delete)).toEqual(ids([f.p10, f.p40, f.p50].flatMap((p) => [{ id: p.file }, { id: p.snap }]).concat([{ id: f.push45 }])));
    expect(plan.freedBytes).toBe(110 + 140 + 150 + 1010 + 1040 + 1050 + 55);
    expect(plan.keepCount).toBe(5);
    expect(plan.skipped).toEqual({ nameOnly: 2, missing: 1, unknown: 0 });
    expect(plan).toMatchObject({ slug: 'acme', siteId: site.id, rule: { keep: 1 } });
    expect(plan.id).toMatch(/^prune_/);
    expect(PrunePlanSchema.parse(JSON.parse(JSON.stringify(plan)))).toEqual(plan);
    // a plan only
    expect(await exists(path.join(bdir, f.p50.file))).toBe(true);
    expect(removeCalls()).toEqual([]);
  });

  it('older than D days; the newest of each kind per environment is kept even when older', async () => {
    const f = await standard();
    const plan = await planBackupPrune(dataDir, site, { olderThanDays: 15 }, { runtime, now });
    expect(ids(plan.delete)).toEqual([f.p40.file, f.p40.snap, f.p50.file, f.p50.snap, f.push45].sort());
    // production's only pull (20 days ago) is the newest of its kind there: kept
    expect(plan.delete.some((i) => i.id === f.p20.file || i.id === f.p20.snap)).toBe(false);
    expect(plan.freedBytes).toBe(140 + 150 + 1040 + 1050 + 55);
    expect(plan.keepCount).toBe(7);
  });

  it('both: an item is deleted only when both select it', async () => {
    const f = await standard();
    const plan = await planBackupPrune(dataDir, site, { keep: 3, olderThanDays: 5 }, { runtime, now });
    // keep 3 selects p50 only on staging; older than 5 days selects p10, p40, p50
    expect(ids(plan.delete)).toEqual([f.p50.file, f.p50.snap].sort());
  });

  it('nothing to delete: an empty plan', async () => {
    await standard();
    const plan = await planBackupPrune(dataDir, site, { keep: 10 }, { runtime, now });
    expect(plan.delete).toEqual([]);
    expect(plan.freedBytes).toBe(0);
    expect(plan.keepCount).toBe(12);
  });

  it('snapshots the runtime cannot list are unknown: skipped, never pruned', async () => {
    const f = await standard();
    const failing: Pick<RuntimeProvider, 'localTarget'> = {
      localTarget: () => ({ ...local, listSnapshots: () => Promise.reject(new Error('site folder gone')) }) as unknown as FakeLocal,
    };
    const plan = await planBackupPrune(dataDir, site, { keep: 1 }, { runtime: failing, now });
    expect(plan.skipped).toEqual({ nameOnly: 1, missing: 1, unknown: 5 });
    expect(ids(plan.delete)).toEqual([f.p10.file, f.p40.file, f.p50.file, f.push45].sort());
    expect(plan.warnings.join('\n')).toMatch(/could not be listed/);
  });

  it('refuses a rule with nothing to select, a keep below 1, negative days, and all with another field', async () => {
    await standard();
    for (const rule of [{}, { keep: 0 }, { olderThanDays: -1 }, { all: true as const, keep: 1 }]) {
      await expect(planBackupPrune(dataDir, site, rule, { runtime, now })).rejects.toMatchObject({ code: 'SYNC_BAD_REQUEST' });
    }
  });
});

describe('executeBackupPrune', () => {
  it('deletes the plan under the cross-process site lock, logs each removal, and the inventory reports them removed', async () => {
    const f = await standard();
    const historyBefore = await readSyncHistory(dataDir, site.id);
    const plan = await planBackupPrune(dataDir, site, { keep: 1 }, { runtime, now });
    let lockOp: unknown;
    const remove = local.removeSnapshot.bind(local);
    local.removeSnapshot = async (name: string, ctx?: JobContext) => {
      lockOp = (await lockHolder(dataDir, site.id))?.op;
      return remove(name, ctx);
    };
    const result = await executeBackupPrune(plan, deps, createTestContext());
    expect(PruneResultSchema.parse(JSON.parse(JSON.stringify(result)))).toEqual(result);
    expect(result.deleted.sort()).toEqual(ids(plan.delete));
    expect(result.freedBytes).toBe(plan.freedBytes);
    expect(result.failed).toEqual([]);
    expect(lockOp).toBe('prune');
    expect(await lockHolder(dataDir, site.id)).toBeUndefined();

    // files and Navette snapshots of the plan only
    for (const p of [f.p10, f.p40, f.p50]) expect(await exists(path.join(bdir, p.file))).toBe(false);
    expect(await exists(path.join(bdir, f.push45))).toBe(false);
    for (const keep of [f.p1.file, f.p20.file, f.push2, f.stray]) expect(await exists(path.join(bdir, keep))).toBe(true);
    expect(removeCalls().sort()).toEqual([f.p10.snap, f.p40.snap, f.p50.snap].map((s) => `removeSnapshot:${s.slice('snapshot:'.length)}`).sort());
    expect(local.snapshots.map((s) => s.name)).toContain('before-upgrade');
    expect(local.snapshots.map((s) => s.name)).toContain(f.strayStapshot.slice('snapshot:'.length));

    // the removal log: one line per deletion
    const log = await removedLog();
    expect(log.map((r) => r.id).sort()).toEqual(ids(plan.delete));
    expect(log.find((r) => r.id === f.p50.file)).toEqual({ id: f.p50.file, removedAt: NOW.toISOString(), bytes: 150 });

    // history keeps its record; the inventory reads those items as removed, not merely missing
    expect(await readSyncHistory(dataDir, site.id)).toEqual(historyBefore);
    const inv = await listSiteBackups(dataDir, site, { runtime });
    const byId = new Map(inv.items.map((i) => [i.id, i]));
    for (const id of ids(plan.delete)) {
      expect(byId.get(id)).toMatchObject({ state: 'missing', removedAt: NOW.toISOString(), verified: true });
      expect(byId.get(id)!.historyEntryId).toBeDefined();
    }
    expect(byId.get(f.gone)).toMatchObject({ state: 'missing' });
    expect(byId.get(f.gone)!.removedAt).toBeUndefined();
    expect(byId.get(f.p1.file)!.removedAt).toBeUndefined();
  });

  it('re-checks each item: a changed size or a file gone since the plan is skipped with a warning', async () => {
    const f = await standard();
    const plan = await planBackupPrune(dataDir, site, { keep: 1 }, { runtime, now });
    await appendFile(path.join(bdir, f.p40.file), 'more');
    await rm(path.join(bdir, f.p50.file));
    const ctx = createTestContext();
    const result = await executeBackupPrune(plan, deps, ctx);
    expect(result.deleted).not.toContain(f.p40.file);
    expect(result.deleted).not.toContain(f.p50.file);
    expect(result.deleted).toContain(f.p10.file);
    expect(await exists(path.join(bdir, f.p40.file))).toBe(true);
    expect(ctx.lines.filter((l) => l.startsWith('[warn]')).join('\n')).toContain(f.p40.file);
    expect(ctx.lines.filter((l) => l.startsWith('[warn]')).join('\n')).toContain(f.p50.file);
    // removed by hand, not by Navette: missing, not removed
    expect((await removedLog()).map((r) => r.id)).not.toContain(f.p50.file);
  });

  it('keeps an item that became the newest of its kind since the plan', async () => {
    const f = await standard();
    const plan = await planBackupPrune(dataDir, site, { keep: 1 }, { runtime, now });
    await rm(path.join(bdir, f.p1.file));
    const ctx = createTestContext();
    const result = await executeBackupPrune(plan, deps, ctx);
    expect(result.deleted).not.toContain(f.p10.file);
    expect(result.deleted).toEqual(expect.arrayContaining([f.p40.file, f.p50.file]));
    expect(await exists(path.join(bdir, f.p10.file))).toBe(true);
    expect(ctx.lines.join('\n')).toMatch(/newest/);
  });

  it('never deletes outside the backups folder, even from a tampered plan', async () => {
    const f = await standard();
    const outside = await put('20261101T000000Z-staging-pre-pull-files.tar.gz', 150, path.join(dir, 'elsewhere'));
    const plan = await planBackupPrune(dataDir, site, { keep: 1 }, { runtime, now });
    const tampered = {
      ...plan,
      delete: plan.delete.map((i) => (i.id === f.p50.file ? { ...i, path: outside } : i)).concat([{ ...plan.delete[0]!, id: '../elsewhere/x.tar.gz', path: outside }]),
    };
    const result = await executeBackupPrune(tampered, deps, createTestContext());
    expect(await exists(outside)).toBe(true);
    expect(result.deleted).not.toContain(f.p50.file);
    expect(result.deleted).not.toContain('../elsewhere/x.tar.gz');
    expect(await exists(path.join(bdir, f.p50.file))).toBe(true);
  });

  it('without a runtime, the snapshots of the plan fail (not deleted) and the files are deleted', async () => {
    const f = await standard();
    const plan = await planBackupPrune(dataDir, site, { keep: 1 }, { runtime, now });
    const result = await executeBackupPrune(plan, { dataDir, site, now }, createTestContext());
    expect(result.deleted.sort()).toEqual([f.p10.file, f.p40.file, f.p50.file, f.push45].sort());
    expect(result.failed.map((x) => x.id).sort()).toEqual([f.p10.snap, f.p40.snap, f.p50.snap].sort());
    expect(result.failed[0]!.message).toMatch(/snapshot/i);
    expect(removeCalls()).toEqual([]);
  });

  it('a snapshot still listed after its removal is reported failed', async () => {
    const f = await standard();
    const plan = await planBackupPrune(dataDir, site, { keep: 1 }, { runtime, now });
    local.removeSnapshot = () => Promise.resolve(); // removes nothing
    const result = await executeBackupPrune(plan, deps, createTestContext());
    expect(result.failed.map((x) => x.id).sort()).toEqual([f.p10.snap, f.p40.snap, f.p50.snap].sort());
    expect(result.deleted).toContain(f.p10.file);
    expect((await removedLog()).map((r) => r.id)).not.toContain(f.p10.snap);
  });

  it('refuses a plan for another site, and runs nothing while another operation holds the site', async () => {
    const f = await standard();
    const plan = await planBackupPrune(dataDir, site, { keep: 1 }, { runtime, now });
    await expect(executeBackupPrune({ ...plan, siteId: 'site-other' }, deps, createTestContext())).rejects.toMatchObject({ code: 'SYNC_BAD_REQUEST' });
    const held = await acquireSiteLock(dataDir, site.id, { op: 'sync' });
    await expect(executeBackupPrune(plan, deps, createTestContext())).rejects.toMatchObject({ code: 'SYNC_SITE_BUSY' });
    await held.release();
    expect(await exists(path.join(bdir, f.p50.file))).toBe(true);
  });

  it('runs as a backup.prune job under the site job key: never beside a sync', async () => {
    await standard();
    const plan = await planBackupPrune(dataDir, site, { keep: 1 }, { runtime, now });
    expect(BACKUP_PRUNE_JOB_KIND).toBe('backup.prune');
    expect(backupsJobKey(site)).toBe(`site:${site.id}`);
    expect(backupsJobKey({ slug: 'gone' })).toBe('backups:gone');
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
      { exclusiveKey: `site:${site.id}` },
    );
    const job = enqueueBackupPrune(jobs, plan, deps);
    expect(job.kind).toBe(BACKUP_PRUNE_JOB_KIND);
    job.subscribe((e) => {
      if (e.type === 'status' && e.status === 'running') order.push('prune start');
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(order).toEqual(['sync start']);
    releaseSync();
    await blocking.done;
    const snap = await job.done;
    expect(snap.status).toBe('succeeded');
    expect(order).toEqual(['sync start', 'sync end', 'prune start']);
  });
});

describe('deleteBackup', () => {
  it('deletes one backup on request, even the newest of its kind, and logs it', async () => {
    const f = await standard();
    const result = await deleteBackup(dataDir, site, f.p1.file, { runtime, now }, createTestContext());
    expect(result).toEqual({ deleted: [f.p1.file], freedBytes: 101, failed: [] });
    expect(await exists(path.join(bdir, f.p1.file))).toBe(false);
    expect(await removedLog()).toEqual([{ id: f.p1.file, removedAt: NOW.toISOString(), bytes: 101 }]);
    const snap = await deleteBackup(dataDir, site, f.p1.snap, { runtime, now }, createTestContext());
    expect(snap.deleted).toEqual([f.p1.snap]);
    expect(removeCalls()).toEqual([`removeSnapshot:${f.p1.snap.slice('snapshot:'.length)}`]);
  });

  it('a name-only backup needs allowUnverified (the restore wording)', async () => {
    const f = await standard();
    await expect(deleteBackup(dataDir, site, f.stray, { runtime, now }, createTestContext())).rejects.toMatchObject({
      code: 'BACKUP_UNVERIFIED',
      message: expect.stringContaining(
        `${f.stray} is not named in this site's sync history: it may belong to another site that used the same name, or be incomplete`,
      ) as unknown,
    });
    expect(await exists(path.join(bdir, f.stray))).toBe(true);
    const result = await deleteBackup(dataDir, site, f.stray, { runtime, now, allowUnverified: true }, createTestContext());
    expect(result.deleted).toEqual([f.stray]);
    expect(await exists(path.join(bdir, f.stray))).toBe(false);
  });

  it('refuses what is missing, unknown ids and snapshots the user made (never touched)', async () => {
    const f = await standard();
    for (const id of [f.gone, 'nope.tar.gz', 'snapshot:before-upgrade', '../data/registry.json']) {
      await expect(deleteBackup(dataDir, site, id, { runtime, now, allowUnverified: true }, createTestContext())).rejects.toMatchObject({
        code: 'BACKUP_MISSING',
      });
    }
    expect(removeCalls()).toEqual([]);
    expect(local.snapshots.map((s) => s.name)).toContain('before-upgrade');
  });

  it('takes the site lock (op prune)', async () => {
    const f = await standard();
    const held = await acquireSiteLock(dataDir, site.id, { op: 'restore' });
    await expect(deleteBackup(dataDir, site, f.p50.file, { runtime, now }, createTestContext())).rejects.toMatchObject({ code: 'SYNC_SITE_BUSY' });
    await held.release();
    expect(await exists(path.join(bdir, f.p50.file))).toBe(true);
  });
});

describe('PruneRule.all (a site being deleted)', () => {
  it('selects every present backup, verified and name-only, never the newest guard, never another site id’s files', async () => {
    const f = await standard();
    // a removed site that had the same slug: its file is in the same folder, named by its own history
    const foreign = `${fileTimestamp(ago(80))}-staging-pre-pull-files.tar.gz`;
    const foreignPath = await put(foreign, 9);
    await appendSyncHistory(
      dataDir,
      entry({ id: 'old-pull', siteId: 'site-old', startedAt: ago(80).toISOString(), backups: [{ kind: 'local-files', path: foreignPath, description: 'x' }] }),
    );
    const plan = await planBackupPrune(dataDir, site, { all: true }, { runtime, now });
    expect(plan.delete).toHaveLength(13);
    expect(ids(plan.delete)).toEqual(expect.arrayContaining([f.p1.file, f.p1.snap, f.push2, f.stray]));
    expect(ids(plan.delete)).not.toContain(foreign);
    // T175: the snapshot the user took with `navette db snapshot` is never swept (name-only, skipped)
    expect(ids(plan.delete)).not.toContain(f.strayStapshot);
    expect(plan.skipped).toEqual({ nameOnly: 1, missing: 1, unknown: 0 });
    expect(plan.keepCount).toBe(0);

    const result = await executeBackupPrune(plan, deps, createTestContext());
    expect(result.deleted).toHaveLength(13);
    expect(result.failed).toEqual([]);
    expect(await exists(foreignPath)).toBe(true);
    expect(local.snapshots.map((s) => s.name).sort()).toEqual(['before-upgrade', f.strayStapshot.slice('snapshot:'.length)].sort());
  });
});

describe('a removed site, by slug', () => {
  beforeEach(() => {
    // site-acme was removed from the registry: only its history file and backups folder remain
    site = { ...site, id: 'site-old' };
  });

  it('lists its backups, verified by the history entries that carry its slug; no snapshots', async () => {
    const f = await standard();
    // another site's history (another slug) changes nothing
    await appendSyncHistory(dataDir, { ...entry({ id: 'beta-pull', startedAt: ago(1).toISOString(), backups: [] }), siteId: 'site-beta', siteSlug: 'beta' });
    const inv = await listSiteBackups(dataDir, { slug: 'acme' });
    expect(inv.siteId).toBe('site-old');
    expect(inv.snapshots).toBe('not-listed');
    expect(inv.items.find((i) => i.id === f.p50.file)).toMatchObject({ verified: true, historyEntryId: 'pull-staging-50', envId: STG.id });
    expect(inv.items.find((i) => i.id === f.stray)).toMatchObject({ verified: false });
    expect(inv.items.find((i) => i.id === f.gone)).toMatchObject({ state: 'missing', verified: true });
    expect(inv.items.some((i) => i.kind === 'local-db-snapshot')).toBe(false);
  });

  it('prunes by slug under the backups:<slug> key, files only', async () => {
    const f = await standard();
    const plan = await planBackupPrune(dataDir, { slug: 'acme' }, { keep: 1 }, { now });
    expect(plan.siteId).toBeUndefined();
    expect(plan.slug).toBe('acme');
    expect(ids(plan.delete)).toEqual([f.p10.file, f.p40.file, f.p50.file, f.push45].sort());
    const jobs = new JobManager();
    const job = enqueueBackupPrune(jobs, plan, { dataDir, now });
    const snap = await job.done;
    expect(snap.status).toBe('succeeded');
    expect((job.result as { deleted: string[] }).deleted.sort()).toEqual(ids(plan.delete));
    expect(await exists(path.join(bdir, f.p50.file))).toBe(false);
    const inv = await listSiteBackups(dataDir, { slug: 'acme' });
    expect(inv.items.find((i) => i.id === f.p50.file)).toMatchObject({ state: 'missing', removedAt: NOW.toISOString() });
  });

  it('refuses to run a removed site’s plan with a registry site', async () => {
    await standard();
    const plan = await planBackupPrune(dataDir, { slug: 'acme' }, { keep: 1 }, { now });
    await expect(executeBackupPrune(plan, deps, createTestContext())).rejects.toMatchObject({ code: 'SYNC_BAD_REQUEST' });
  });
});

describe('listBackupFolders', () => {
  it('covers every folder under backups/, registry site or not, files only, classified as the inventory does', async () => {
    const registry = new SiteRegistry({ dataDir });
    const acme = await registry.addSite({
      slug: 'acme',
      name: 'Acme',
      root: dir,
      docroot: site.docroot,
      localUrl: 'https://acme.ddev.site:8443',
      runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
      environments: [],
    });
    await standard();
    const goneDir = backupsDir(dataDir, 'gone');
    await put('20261101T000000Z-staging-pre-push.sql.gz', 40, goneDir);
    await put('notes.txt', 1000, goneDir);
    await put(REMOVED_LOG_NAME, 1000, goneDir);
    await put('stray-at-root.txt', 1, path.join(dataDir, 'backups'));
    expect(await listBackupFolders(dataDir)).toEqual([
      { slug: 'acme', siteId: acme.id, count: 8, totalBytes: 150 + 140 + 120 + 110 + 101 + 55 + 12 + 5 },
      { slug: 'gone', count: 1, totalBytes: 40 },
    ]);
  });

  it('is empty without a backups folder', async () => {
    expect(await listBackupFolders(dataDir)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// T175: review of T134
// ---------------------------------------------------------------------------

const run = promisify(execFile);
const REMOVING = '.navette-removing-';
const leftovers = async (folder = bdir): Promise<string[]> => (await readdir(folder).catch(() => [] as string[])).filter((n) => n.startsWith(REMOVING));
const warnings = (ctx: { lines: string[] }): string => ctx.lines.filter((l) => l.startsWith('[warn]')).join('\n');

/** A push to `env` `days` ago that backed up the remote files: its `<ts>-<env>-pre-push-files/` folder (2 files of 20 bytes, one in a sub folder). */
async function pushFiles(days: number, env: Env = PROD): Promise<{ id: string; folder: string }> {
  const d = ago(days);
  const id = `${fileTimestamp(d)}-${env.name}-pre-push-files`;
  const folder = path.join(bdir, id);
  await put(path.join(id, 'wp-content', 'a.txt'), 20);
  await put(path.join(id, 'wp-content', 'sub', 'b.txt'), 20);
  await appendSyncHistory(
    dataDir,
    entry({
      id: `push-files-${env.name}-${days}`,
      direction: 'push',
      startedAt: d.toISOString(),
      envId: env.id,
      envName: env.name,
      backups: [{ kind: 'remote-files', path: folder, description: 'Remote files the push overwrites' }],
    }),
  );
  return { id, folder };
}

describe('T175: a pre-push files folder is removed atomically', () => {
  it('a read-only sub folder (permissions kept from the remote) is still removed: owner write is added, then retried', async () => {
    const old = await pushFiles(9);
    await pushFiles(3);
    await chmod(path.join(old.folder, 'wp-content', 'sub'), 0o555);
    const result = await deleteBackup(dataDir, site, old.id, { runtime, now }, createTestContext());
    expect(result).toEqual({ deleted: [old.id], freedBytes: 40, failed: [] });
    expect(await exists(old.folder)).toBe(false);
    expect(await leftovers()).toEqual([]);
    expect(await removedLog()).toEqual([{ id: old.id, removedAt: NOW.toISOString(), bytes: 40 }]);
  });

  it.runIf(process.platform === 'darwin')(
    'a deletion that fails midway leaves no present, verified backup: hidden, recorded removed, retried by the next prune',
    async () => {
      const old = await pushFiles(9);
      const newer = await pushFiles(3);
      await run('chflags', ['uchg', path.join(old.folder, 'wp-content', 'sub', 'b.txt')]); // rm fails on it, whatever the permissions
      try {
        const plan = await planBackupPrune(dataDir, site, { keep: 1 }, { runtime, now });
        expect(ids(plan.delete)).toEqual([old.id]);
        const ctx = createTestContext();
        const result = await executeBackupPrune(plan, deps, ctx);
        // gone as a backup once renamed: deleted, recorded; only the bytes really freed count
        expect(result.deleted).toEqual([old.id]);
        expect(result.failed).toEqual([]);
        expect(result.freedBytes).toBeLessThan(40);
        expect(await exists(old.folder)).toBe(false);
        const left = await leftovers();
        expect(left).toHaveLength(1);
        expect(warnings(ctx)).toContain(path.join(bdir, left[0]!));
        expect(await removedLog()).toEqual([{ id: old.id, removedAt: NOW.toISOString(), bytes: 40 }]);

        // the inventory: neither present nor verified as a backup; its history reads removed
        const inv = await listSiteBackups(dataDir, site, { runtime });
        expect(inv.items.find((i) => i.id === old.id)).toMatchObject({ state: 'missing', removedAt: NOW.toISOString() });
        expect(inv.items.filter((i) => i.state === 'present').map((i) => i.id)).toEqual([newer.id]);
        expect(inv.totalBytes).toBe(40);
        // its disk use stays visible
        expect(await listBackupFolders(dataDir)).toEqual([{ slug: 'acme', count: 1, totalBytes: 40 + (40 - result.freedBytes) }]);

        // the next prune retries it, under the lock
        await run('chflags', ['-R', 'nouchg', bdir]);
        await executeBackupPrune(await planBackupPrune(dataDir, site, { keep: 1 }, { runtime, now }), deps, createTestContext());
        expect(await leftovers()).toEqual([]);
      } finally {
        await run('chflags', ['-R', 'nouchg', bdir]).catch(() => undefined);
      }
    },
  );

  it('a folder left hidden by an earlier removal is counted by listBackupFolders, reported by the plan, and removed by the next delete', async () => {
    const f = await standard();
    await put(path.join(`${REMOVING}0a1b2c3d-20261101T000000Z-production-pre-push-files`, 'x', 'y.txt'), 33);
    expect((await listBackupFolders(dataDir))[0]).toMatchObject({ slug: 'acme', count: 8, totalBytes: 150 + 140 + 120 + 110 + 101 + 55 + 12 + 5 + 33 });
    const plan = await planBackupPrune(dataDir, site, { keep: 1 }, { runtime, now });
    expect(plan.warnings.join('\n')).toMatch(/earlier removal/);
    expect((await listSiteBackups(dataDir, site, { runtime })).items.some((i) => i.id.includes(REMOVING))).toBe(false);
    await deleteBackup(dataDir, site, f.p50.file, { runtime, now }, createTestContext());
    expect(await leftovers()).toEqual([]);
  });

  it('a folder that cannot be renamed is left intact and reported failed', async () => {
    const old = await pushFiles(9);
    await pushFiles(3);
    await chmod(bdir, 0o555); // no rename, no unlink in the backups folder
    try {
      const result = await deleteBackup(dataDir, site, old.id, { runtime, now }, createTestContext());
      expect(result.deleted).toEqual([]);
      expect(result.failed.map((x) => x.id)).toEqual([old.id]);
    } finally {
      await chmod(bdir, 0o755);
    }
    expect(await exists(path.join(old.folder, 'wp-content', 'sub', 'b.txt'))).toBe(true);
    expect((await listSiteBackups(dataDir, site, { runtime })).items.find((i) => i.id === old.id)).toMatchObject({ state: 'present', verified: true });
  });
});

describe('T175: execute re-applies the rule', () => {
  it('a stale plan never leaves fewer than keep N: the two newest removed since the plan, nothing more of that kind is deleted', async () => {
    const f = await standard();
    const plan = await planBackupPrune(dataDir, site, { keep: 2 }, { runtime, now });
    // staging: p1, p10 kept; p40, p50 deleted (files and snapshots alike)
    expect(ids(plan.delete)).toEqual([f.p40.file, f.p40.snap, f.p50.file, f.p50.snap].sort());
    await rm(path.join(bdir, f.p1.file));
    await rm(path.join(bdir, f.p10.file));
    const ctx = createTestContext();
    const result = await executeBackupPrune(plan, deps, ctx);
    expect(result.deleted.sort()).toEqual([f.p40.snap, f.p50.snap].sort());
    expect(await exists(path.join(bdir, f.p40.file))).toBe(true);
    expect(await exists(path.join(bdir, f.p50.file))).toBe(true);
    expect(warnings(ctx)).toContain(f.p40.file);
    expect(warnings(ctx)).toContain(f.p50.file);
  });
});

describe('T175: a removed-site target never names a registry site’s backups folder', () => {
  async function register(): Promise<Site> {
    return await new SiteRegistry({ dataDir }).addSite({
      slug: 'acme',
      name: 'Acme',
      root: dir,
      docroot: site.docroot,
      localUrl: 'https://acme.ddev.site:8443',
      runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
      environments: [],
    });
  }

  it('refused at plan, in any letter case and through a symbolic link', async () => {
    await standard();
    await register();
    await symlink(bdir, path.join(dataDir, 'backups', 'alias'));
    for (const slug of ['acme', 'Acme', 'ACME', 'alias']) {
      await expect(planBackupPrune(dataDir, { slug }, { keep: 1 }, { now })).rejects.toMatchObject({ code: 'SYNC_BAD_REQUEST' });
    }
  });

  it('refused at execute (a site created with that slug since the plan) and at delete: nothing removed', async () => {
    const f = await standard();
    const plan = await planBackupPrune(dataDir, { slug: 'acme' }, { keep: 1 }, { now });
    expect(plan.delete.length).toBeGreaterThan(0);
    await register();
    await expect(executeBackupPrune(plan, { dataDir, now }, createTestContext())).rejects.toMatchObject({ code: 'SYNC_BAD_REQUEST' });
    await expect(deleteBackup(dataDir, { slug: 'Acme' }, f.stray, { now, allowUnverified: true }, createTestContext())).rejects.toMatchObject({
      code: 'SYNC_BAD_REQUEST',
    });
    for (const i of plan.delete) expect(await exists(i.path!)).toBe(true);
    expect(await exists(path.join(bdir, f.stray))).toBe(true);
    expect(await removedLog()).toEqual([]);
  });
});

describe('T175: Navette’s snapshots by the names it writes, or by history', () => {
  const stamp = (d: Date): string => d.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const DDEV_DEFAULT = 'navette-demo_20261211120000';
  const USER = dbSnapshotName(ago(2));
  const PRE_IMPORT = `${dbSnapshotName(ago(3))}-pre-import`;
  const RUNTIME = `navette-php-${stamp(ago(4))}-a1b2`;
  const NOT_A_SHAPE = `navette-${fileTimestamp(ago(5))}`;
  const CUSTOM = 'navette-mine';

  beforeEach(async () => {
    // a site whose slug starts with navette-: DDEV names its own snapshots `<project>_<timestamp>`
    site = SiteSchema.parse({ ...site, id: 'site-demo', slug: 'navette-demo' });
    bdir = backupsDir(dataDir, site.slug);
    local = new FakeLocal(site, site.docroot);
    runtime = { localTarget: () => local };
    deps = { dataDir, site, runtime, now };
    local.snapshots = [DDEV_DEFAULT, USER, PRE_IMPORT, RUNTIME, NOT_A_SHAPE, CUSTOM, 'odd-name'].map((name, i) => ({
      name,
      at: ago(1 + i).toISOString(),
      sizeBytes: 10 + i,
    }));
    // a history entry names `odd-name`: Navette's, whatever its name
    await appendSyncHistory(dataDir, entry({ id: 'pull-odd', startedAt: ago(7).toISOString(), backups: [{ kind: 'local-db-snapshot', name: 'odd-name', description: 'x' }] }));
  });

  it('lists the shapes Navette writes, the user’s `navette db snapshot` as the user’s own, never DDEV’s nor another name', async () => {
    const inv = await listSiteBackups(dataDir, site, { runtime });
    const byName = new Map(inv.items.map((i) => [i.name, i]));
    expect([...byName.keys()].sort()).toEqual([USER, PRE_IMPORT, RUNTIME, 'odd-name'].sort());
    expect(byName.get(USER)).toMatchObject({ verified: false, userMade: true });
    for (const n of [PRE_IMPORT, RUNTIME]) {
      expect(byName.get(n)!.verified).toBe(false);
      expect(byName.get(n)!.userMade).toBeUndefined();
    }
    expect(byName.get('odd-name')).toMatchObject({ verified: true, historyEntryId: 'pull-odd' });
  });

  it('all sweeps none of the user’s snapshots, and delete refuses them even unverified', async () => {
    const plan = await planBackupPrune(dataDir, site, { all: true }, { runtime, now });
    expect(plan.delete.map((i) => i.name).sort()).toEqual([PRE_IMPORT, RUNTIME, 'odd-name'].sort());
    expect(plan.skipped.nameOnly).toBe(1);
    // a tampered plan that names the user's snapshot: still not deleted
    const user = (await listSiteBackups(dataDir, site, { runtime })).items.find((i) => i.name === USER)!;
    const result = await executeBackupPrune({ ...plan, delete: [...plan.delete, user] }, deps, createTestContext());
    expect(result.deleted.sort()).toEqual([PRE_IMPORT, RUNTIME, 'odd-name'].map((n) => `snapshot:${n}`).sort());
    for (const id of [DDEV_DEFAULT, USER, NOT_A_SHAPE, CUSTOM].map((n) => `snapshot:${n}`)) {
      await expect(deleteBackup(dataDir, site, id, { runtime, now, allowUnverified: true }, createTestContext())).rejects.toMatchObject({
        code: 'BACKUP_MISSING',
      });
    }
    expect(local.snapshots.map((s) => s.name).sort()).toEqual([DDEV_DEFAULT, USER, NOT_A_SHAPE, CUSTOM].sort());
  });
});

describe('T175: removal records', () => {
  it('a snapshot removed is recorded even when the listing afterwards throws (a warning)', async () => {
    const f = await standard();
    const plan = await planBackupPrune(dataDir, site, { keep: 1 }, { runtime, now });
    const remove = local.removeSnapshot.bind(local);
    local.removeSnapshot = async (name: string, ctx?: JobContext) => {
      await remove(name, ctx);
      local.listSnapshots = () => Promise.reject(new Error('EIO: the volume went away'));
    };
    const ctx = createTestContext();
    const result = await executeBackupPrune(plan, deps, ctx);
    const snaps = [f.p10.snap, f.p40.snap, f.p50.snap];
    expect(result.failed).toEqual([]);
    expect(result.deleted).toEqual(expect.arrayContaining(snaps));
    expect((await removedLog()).map((r) => r.id)).toEqual(expect.arrayContaining(snaps));
    expect(warnings(ctx)).toMatch(/EIO/);
  });

  it('restoring a backup Navette removed says when Navette removed it', async () => {
    const f = await standard();
    await deleteBackup(dataDir, site, f.p10.file, { runtime, now }, createTestContext());
    const restoreRuntime = { localTarget: () => local, status: () => Promise.resolve({ state: 'running' as const }) };
    await expect(planBackupRestore({ siteId: site.id, items: [f.p10.file] }, { dataDir, site, runtime: restoreRuntime, now }, createTestContext())).rejects.toMatchObject({
      code: 'BACKUP_MISSING',
      message: expect.stringContaining('removed by Navette on 2026-12-11') as unknown,
    });
  });
});

// ---------------------------------------------------------------------------
// T178: last review round of T175
// ---------------------------------------------------------------------------

/** What removeItem names a pre-push files folder before deleting it: `.navette-removing-<8 hex>-<backup id>`. */
const LEFT_ID = '20261101T000000Z-production-pre-push-files';
const LEFT = `${REMOVING}0a1b2c3d-${LEFT_ID}`;

describe('T178: the leftover sweep removes only what Navette wrote', () => {
  it('only real folders named .navette-removing-<8 hex>-<backup id>; anything else with the prefix (a regular file included) is left alone and reported', async () => {
    const f = await standard();
    await put(path.join(LEFT, 'x', 'y.txt'), 33);
    // T180: Navette only ever renames a folder: a regular file of that exact shape is someone else's
    const leftFile = `${REMOVING}0a1b2c3e-20261101T000000Z-production-pre-push.sql.gz`;
    await put(leftFile, 4);
    const foreignFolders = [
      `${REMOVING}keep-20261201T101010Z-prod-pre-push-files`, // a hand-renamed copy: no 8 hex
      `${REMOVING}ABCDEF12-20261101T000000Z-production-pre-push-files`, // Navette writes lower-case hex
      `${REMOVING}0a1b2c3d-notes`, // no backup id
      `${REMOVING}0a1b2c3d-20261101T000000Z-production-pre-push.sql.gz`, // a folder with a file backup's id
    ];
    for (const n of foreignFolders) await put(path.join(n, 'z.txt'), 11);
    const fileWithFolderId = `${REMOVING}0a1b2c3f-20261101T000000Z-production-pre-push-files`;
    await put(fileWithFolderId, 6);
    const outside = path.join(dir, 'outside');
    await put('keep.txt', 9, outside);
    const link = `${REMOVING}1a2b3c4d-20261102T000000Z-production-pre-push-files`;
    await symlink(outside, path.join(bdir, link));
    const foreign = [...foreignFolders, leftFile, fileWithFolderId, link];

    // the plan: the one folder it removes counted, the others named as left alone
    const plan = await planBackupPrune(dataDir, site, { keep: 1 }, { runtime, now });
    expect(plan.leftovers).toEqual({ count: 1, bytes: 33 });
    const planWarnings = plan.warnings.join('\n');
    for (const n of foreign) expect(planWarnings).toContain(`${path.join(bdir, n)} `);
    expect(planWarnings).toMatch(/left alone/);
    // listBackupFolders counts the same leftovers as the sweep removes
    expect((await listBackupFolders(dataDir))[0]).toMatchObject({ slug: 'acme', count: 8, totalBytes: 150 + 140 + 120 + 110 + 101 + 55 + 12 + 5 + 33 });

    const ctx = createTestContext();
    const result = await deleteBackup(dataDir, site, f.p50.file, { runtime, now }, ctx);
    expect(result.deleted).toEqual([f.p50.file]);
    expect(result.swept).toEqual([{ id: LEFT_ID, path: path.join(bdir, LEFT), bytes: 33 }]);
    expect(await exists(path.join(bdir, LEFT))).toBe(false);
    for (const n of foreign) expect(await exists(path.join(bdir, n))).toBe(true);
    expect(await exists(path.join(outside, 'keep.txt'))).toBe(true);
    for (const n of foreign) expect(warnings(ctx)).toContain(path.join(bdir, n));
  });

  it('T180: a regular file with an exact Navette-shaped name is never swept (prune, delete), never counted, and is warned about', async () => {
    const f = await standard();
    const without = (await listBackupFolders(dataDir))[0];
    // the two shapes a regular file could take: a file backup's id, and a folder backup's id
    const files = [`${REMOVING}0a1b2c3e-20261101T000000Z-production-pre-push.sql.gz`, `${REMOVING}0a1b2c3d-${LEFT_ID}`].map((n) => path.join(bdir, n));
    for (const p of files) await writeFile(p, Buffer.alloc(7, 1));
    // not counted by listBackupFolders (as a leftover or a backup)
    expect((await listBackupFolders(dataDir))[0]).toEqual(without);

    const plan = await planBackupPrune(dataDir, site, { keep: 1 }, { runtime, now });
    expect(plan.leftovers).toBeUndefined();
    for (const p of files) expect(plan.warnings).toContainEqual(`${p} starts with ${REMOVING} but is not what Navette leaves when it removes a backup: left alone`);

    const ctx = createTestContext();
    const result = await executeBackupPrune(plan, deps, ctx);
    expect(result.deleted).toContain(f.p50.file);
    expect(result.swept).toBeUndefined();
    for (const p of files) {
      expect(await exists(p)).toBe(true);
      expect(warnings(ctx)).toContain(`${p} starts with ${REMOVING}`);
    }

    const del = createTestContext();
    expect(await deleteBackup(dataDir, site, f.p1.file, { runtime, now }, del)).toEqual({ deleted: [f.p1.file], freedBytes: 101, failed: [] });
    for (const p of files) {
      expect(await exists(p)).toBe(true);
      expect(warnings(del)).toContain(`${p} starts with ${REMOVING}`);
    }
  });

  it.runIf(process.platform === 'darwin')('a folder with a long name is renamed to a name of that exact shape (shortened), so the next prune frees it', async () => {
    const id = `20261101T000000Z-${'a'.repeat(199)}-pre-push-files`;
    await put(path.join(id, 'sub', 'b.txt'), 20);
    await run('chflags', ['uchg', path.join(bdir, id, 'sub', 'b.txt')]);
    try {
      const result = await deleteBackup(dataDir, site, id, { runtime, now, allowUnverified: true }, createTestContext());
      expect(result.deleted).toEqual([id]);
      const left = await leftovers();
      expect(left).toHaveLength(1);
      expect(Buffer.byteLength(left[0]!)).toBeLessThanOrEqual(200);
      expect(left[0]).toMatch(/^\.navette-removing-[0-9a-f]{8}-20261101T000000Z-a+-pre-push-files$/);
      expect(result.leftovers).toEqual([{ id, path: path.join(bdir, left[0]!), bytes: 20 }]);
      await run('chflags', ['-R', 'nouchg', bdir]);
      const plan = await planBackupPrune(dataDir, site, { keep: 1 }, { runtime, now });
      expect(plan.leftovers).toEqual({ count: 1, bytes: 20 });
      await executeBackupPrune(plan, deps, createTestContext());
      expect(await leftovers()).toEqual([]);
    } finally {
      await run('chflags', ['-R', 'nouchg', bdir]).catch(() => undefined);
    }
  });
});

describe('T178: a prune whose only work is a leftover', () => {
  it('the plan exposes the leftovers (count, bytes); execute frees them and says so (swept)', async () => {
    await pushFiles(3);
    expect((await planBackupPrune(dataDir, site, { keep: 1 }, { runtime, now })).leftovers).toBeUndefined();
    await put(path.join(LEFT, 'x', 'y.txt'), 33);
    const plan = await planBackupPrune(dataDir, site, { keep: 1 }, { runtime, now });
    expect(plan.delete).toEqual([]);
    expect(plan.leftovers).toEqual({ count: 1, bytes: 33 });
    expect(plan.warnings.join('\n')).not.toMatch(/next prune/);
    const result = await executeBackupPrune(plan, deps, createTestContext());
    expect(result).toEqual({ deleted: [], freedBytes: 0, failed: [], swept: [{ id: LEFT_ID, path: path.join(bdir, LEFT), bytes: 33 }] });
    expect(PruneResultSchema.parse(result)).toEqual(result);
    expect(await leftovers()).toEqual([]);
  });
});

describe('T178: a folder whose deletion failed after the rename', () => {
  it.runIf(process.platform === 'darwin')('is reported in leftovers (id, path, bytes not freed), still deleted and not failed: prune and delete', async () => {
    const old = await pushFiles(9);
    const older = await pushFiles(12);
    await pushFiles(3);
    await run('chflags', ['uchg', path.join(old.folder, 'wp-content', 'sub', 'b.txt')]);
    await run('chflags', ['uchg', path.join(older.folder, 'wp-content', 'sub', 'b.txt')]);
    try {
      const plan = await planBackupPrune(dataDir, site, { keep: 2 }, { runtime, now });
      expect(ids(plan.delete)).toEqual([older.id]);
      const result = await executeBackupPrune(plan, deps, createTestContext());
      expect(result.deleted).toEqual([older.id]);
      expect(result.failed).toEqual([]);
      const first = await leftovers();
      expect(first).toHaveLength(1);
      expect(result.leftovers).toEqual([{ id: older.id, path: path.join(bdir, first[0]!), bytes: 40 - result.freedBytes }]);
      expect(PruneResultSchema.parse(result)).toEqual(result);

      const del = await deleteBackup(dataDir, site, old.id, { runtime, now }, createTestContext());
      expect(del.deleted).toEqual([old.id]);
      expect(del.failed).toEqual([]);
      const both = await leftovers();
      expect(both).toHaveLength(2);
      const mine = both.find((n) => n !== first[0])!;
      // the earlier leftover could not be swept either: still on disk, reported with the backup id it was
      expect(del.leftovers).toEqual(
        expect.arrayContaining([
          { id: older.id, path: path.join(bdir, first[0]!), bytes: expect.any(Number) as unknown },
          { id: old.id, path: path.join(bdir, mine), bytes: 40 - del.freedBytes },
        ]),
      );
      expect(del.leftovers).toHaveLength(2);
    } finally {
      await run('chflags', ['-R', 'nouchg', bdir]).catch(() => undefined);
    }
  });
});

describe('T178: undoing a history entry whose backups Navette removed', () => {
  const restoreRuntime = (): { localTarget: () => FakeLocal; status: () => Promise<{ state: 'running' }> } => ({
    localTarget: () => local,
    status: () => Promise.resolve({ state: 'running' as const }),
  });

  it('without a list of the files it added: refused, saying Navette removed its backups and when', async () => {
    const f = await standard();
    await deleteBackup(dataDir, site, f.p10.file, { runtime, now }, createTestContext());
    await deleteBackup(dataDir, site, f.p10.snap, { runtime, now }, createTestContext());
    await expect(
      planBackupRestore({ siteId: site.id, items: [], historyEntryId: 'pull-staging-10' }, { dataDir, site, runtime: restoreRuntime(), now }, createTestContext()),
    ).rejects.toMatchObject({
      code: 'BACKUP_MISSING',
      message: expect.stringContaining('removed by Navette on 2026-12-11') as unknown,
      details: { historyEntryId: 'pull-staging-10', removedAt: NOW.toISOString() },
    });
  });

  it('with a list of the files it added: the plan says its archive and its snapshot were removed by Navette on <date>', async () => {
    const d = ago(5);
    const ts = fileTimestamp(d);
    const docroot = path.join(dir, 'public');
    await mkdir(path.join(docroot, 'wp-content'), { recursive: true });
    await writeFile(path.join(docroot, 'wp-content', 'new.php'), 'new');
    await mkdir(bdir, { recursive: true });
    const list = path.join(bdir, `${ts}-staging-pre-pull-added.json.gz`);
    await writeAddedList(list, docroot, ['wp-content/new.php']);
    const file = `${ts}-staging-pre-pull-files.tar.gz`;
    const p = await put(file, 100);
    const snap = `navette-${ts}-pre-pull`;
    local.snapshots.push({ name: snap, at: d.toISOString(), sizeBytes: 1000 });
    await appendSyncHistory(
      dataDir,
      entry({
        id: 'pull-added',
        startedAt: d.toISOString(),
        files: { paths: ['wp-content'], delete: false, addedList: list },
        backups: [
          { kind: 'local-db-snapshot', name: snap, description: 'Local database before the pull' },
          { kind: 'local-files', path: p, description: 'Local files the pull overwrites' },
        ],
      }),
    );
    await deleteBackup(dataDir, site, file, { runtime, now }, createTestContext());
    await deleteBackup(dataDir, site, `snapshot:${snap}`, { runtime, now }, createTestContext());
    const plan = await planBackupRestore({ siteId: site.id, items: [], historyEntryId: 'pull-added' }, { dataDir, site, runtime: restoreRuntime(), now }, createTestContext());
    const all = plan.warnings.join('\n');
    expect(all).toContain(`made a files archive (${file}) that was removed by Navette on 2026-12-11`);
    expect(all).toContain(`made a database snapshot (${snap}) that was removed by Navette on 2026-12-11`);
    expect(all).not.toMatch(/not part of this restore/);
  });
});

describe('T180: a removal is said neutrally (prune or backups delete), on the local day', () => {
  const restoreRuntime = (): { localTarget: () => FakeLocal; status: () => Promise<{ state: 'running' }> } => ({
    localTarget: () => local,
    status: () => Promise.resolve({ state: 'running' as const }),
  });
  let tz: string | undefined;
  beforeEach(() => {
    tz = process.env.TZ;
  });
  afterEach(() => {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  });

  it('removalDay is the local calendar day of the removal time', () => {
    process.env.TZ = 'America/Toronto';
    expect(removalDay('2026-12-12T01:30:00.000Z')).toBe('2026-12-11');
    expect(removalDay('2026-12-11T12:00:00.000Z')).toBe('2026-12-11');
    process.env.TZ = 'Asia/Tokyo';
    expect(removalDay('2026-12-11T20:00:00.000Z')).toBe('2026-12-12');
    process.env.TZ = 'UTC';
    expect(removalDay('2026-12-12T01:30:00.000Z')).toBe('2026-12-12');
    // not a time: its first ten characters, as before
    expect(removalDay('garbage-time')).toBe('garbage-ti');
  });

  it('a backup deleted by hand at 20:30 (UTC-5) on 11 December reads "removed by Navette on 2026-12-11", never "cleanup"', async () => {
    process.env.TZ = 'America/Toronto';
    const late = (): Date => new Date('2026-12-12T01:30:00.000Z');
    const f = await standard();
    await deleteBackup(dataDir, site, f.p10.file, { runtime, now: late }, createTestContext());
    const one = await planBackupRestore({ siteId: site.id, items: [f.p10.file] }, { dataDir, site, runtime: restoreRuntime(), now }, createTestContext()).catch(
      (e: unknown) => e as Error,
    );
    expect(one).toMatchObject({ code: 'BACKUP_MISSING', message: `${f.p10.file} was removed by Navette on 2026-12-11: it can no longer be restored` });

    await deleteBackup(dataDir, site, f.p10.snap, { runtime, now: late }, createTestContext());
    const entry = await planBackupRestore({ siteId: site.id, items: [], historyEntryId: 'pull-staging-10' }, { dataDir, site, runtime: restoreRuntime(), now }, createTestContext()).catch(
      (e: unknown) => e as Error,
    );
    expect(entry).toMatchObject({ code: 'BACKUP_MISSING', message: expect.stringContaining('(its backup(s) were removed by Navette on 2026-12-11)') as unknown });
    expect((entry as Error).message).not.toMatch(/cleanup|2026-12-12/);
  });
});
