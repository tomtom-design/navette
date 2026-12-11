/*
 * T141: the backups a pull or push made before writing (core's SyncHistoryEntry.backups) reach the renderer, each file
 * or folder with its state (present, missing), and Reveal in Finder takes a history entry id and a backup index, never
 * a path: main finds the path in the site's history and refuses anything outside the realpath of <dataDir>/backups
 * (another folder, `..`, a symbolic link that leads out). The demo backend's history has every kind, one of them missing.
 */
import { mkdir, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { backupsDir, defaultDataDir } from '@navette/core';
import type { Site, SyncHistoryEntry } from '@navette/core';
import { afterEach, describe, expect, it } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { DemoSync } from '../src/main/service/demo/sync.js';
import { backupRows, backupsCount, jobBackups } from '../src/shared/sync-backups.js';
import type { JobSnapshot, SyncBackupItem, SyncHistoryItem } from '../src/shared/types.js';
import { createFixture, createTestService, siteInput, wpeEnv } from './helpers.js';
import type { Fixture } from './helpers.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

const PROD = wpeEnv('env_prod', 'production', 'acmeprod', { url: 'https://acme.example' });
const STG = wpeEnv('env_stg', 'staging', 'acmestg');

function entry(id: string, backups: SyncHistoryEntry['backups'], extra: Partial<SyncHistoryEntry> = {}): SyncHistoryEntry {
  return {
    id,
    planId: `plan_${id}`,
    jobId: `job_${id}`,
    siteId: 'site_acme',
    siteSlug: 'acme',
    envId: 'env_prod',
    envName: 'production',
    direction: 'push',
    status: 'succeeded',
    startedAt: '2026-12-07T11:59:00.000Z',
    endedAt: '2026-12-07T12:00:00.000Z',
    durationMs: 60_000,
    files: { paths: ['wp-content'], delete: false },
    db: { mode: 'full', tables: 12 },
    backups,
    warnings: [],
    ...extra,
  };
}

/** A service over the demo backend whose history is `entries` (core's entries, as the history file holds them). */
async function setup() {
  let entries: SyncHistoryEntry[] = [];
  const t = await createTestService({
    sites: (fx) => [siteInput(fx, 'acme', [PROD, STG])],
    sync: (demo) => Object.assign(demo, { history: () => Promise.resolve(entries) }),
  });
  cleanup.push(() => rm(t.fx.base, { recursive: true, force: true }));
  const dir = backupsDir(t.fx.dataDir, 'acme');
  await mkdir(dir, { recursive: true });
  const reveals = () => t.shell.calls.filter((c) => c[0] === 'reveal');
  return {
    ...t,
    dir,
    reveals,
    setHistory: (list: SyncHistoryEntry[]) => {
      entries = list;
    },
  };
}

describe('history rows carry their backups (T141)', () => {
  it('each backup in core’s order, kind with its path or name and description, and each file’s or folder’s state', async () => {
    const t = await setup();
    const db = path.join(t.dir, '20261207T115900Z-production-pre-push.sql.gz');
    const files = path.join(t.dir, '20261207T115900Z-production-pre-push-files');
    const archive = path.join(t.dir, '20261205T090000Z-staging-pre-pull-files.tar.gz');
    await writeFile(db, 'x');
    await mkdir(files);
    t.setHistory([
      entry('sync_push', [
        { kind: 'remote-db', path: db, description: 'production database before the push' },
        { kind: 'remote-files', path: files, description: '3 remote file(s) that the push overwrites or deletes' },
        { kind: 'wpe-backup-point', name: '48213977', description: 'WP Engine backup point of acmeprod before the push' },
      ]),
      entry(
        'sync_pull',
        [
          { kind: 'local-db-snapshot', name: 'navette-20261205T090000-pre-pull', description: 'Local database before the pull' },
          // Deleted since (archive never written here).
          { kind: 'local-files', path: archive, description: '2 local file(s) that the pull overwrites or deletes' },
        ],
        { direction: 'pull', envId: 'env_stg', envName: 'staging', endedAt: '2026-12-05T09:01:00.000Z' },
      ),
      entry('sync_none', [], { endedAt: '2026-12-01T09:00:00.000Z' }),
    ]);

    const [push, pull, none] = await t.service.sync.history('site_acme');
    expect(push!.backups).toEqual([
      { kind: 'remote-db', path: db, description: 'production database before the push', state: 'present' },
      { kind: 'remote-files', path: files, description: '3 remote file(s) that the push overwrites or deletes', state: 'present' },
      { kind: 'wpe-backup-point', name: '48213977', description: 'WP Engine backup point of acmeprod before the push' },
    ]);
    expect(pull!.backups).toEqual([
      { kind: 'local-db-snapshot', name: 'navette-20261205T090000-pre-pull', description: 'Local database before the pull' },
      { kind: 'local-files', path: archive, description: '2 local file(s) that the pull overwrites or deletes', state: 'missing' },
    ]);
    // No backup (nothing on the destination was overwritten): no key, like `skipped`.
    expect(none).not.toHaveProperty('backups');
  });

  it('a path outside the backups folder (a hand-edited history) is never offered: state elsewhere', async () => {
    const t = await setup();
    const outside = path.join(t.fx.base, 'elsewhere.sql.gz');
    await writeFile(outside, 'x');
    t.setHistory([
      entry('sync_out', [
        { kind: 'remote-db', path: outside, description: 'production database before the push' },
        { kind: 'remote-db', path: 'backups/acme/relative.sql.gz', description: 'a relative path' },
      ]),
    ]);
    const [row] = await t.service.sync.history('site_acme');
    expect(row!.backups!.map((b) => b.state)).toEqual(['elsewhere', 'elsewhere']);
  });

  it('T168: a backup outside main’s bounds stays in its place as text only, and every row still comes back', async () => {
    const t = await setup();
    const db = path.join(t.dir, '20261207T115900Z-production-pre-push.sql.gz');
    const files = path.join(t.dir, '20261207T115900Z-production-pre-push-files');
    await writeFile(db, 'x');
    await mkdir(files);
    t.setHistory([
      entry('sync_newer', [{ kind: 'remote-db', path: db, description: 'production database before the push' }], { endedAt: '2026-12-08T09:00:00.000Z' }),
      // A hand-edited history or a future core kind: core accepts it, main's bounds do not.
      entry('sync_odd', [
        { kind: 'remote-db', path: db, description: 'production database before the push' },
        { kind: 'remote-files', path: '', name: '', description: 'd'.repeat(2500) },
        { kind: 'k'.repeat(65), name: '48213977', description: 'a kind from a later version' },
        { kind: 'remote-files', path: files, description: '3 remote file(s) that the push overwrites or deletes' },
      ]),
      entry('sync_older', [{ kind: 'wpe-backup-point', name: '48213977', description: 'WP Engine backup point' }], { endedAt: '2026-12-01T09:00:00.000Z' }),
    ]);

    const rows = await t.service.sync.history('site_acme');
    expect(rows.map((r) => r.id)).toEqual(['sync_newer', 'sync_odd', 'sync_older']);
    expect(rows[0]!.backups).toEqual([{ kind: 'remote-db', path: db, description: 'production database before the push', state: 'present' }]);
    expect(rows[2]!.backups).toEqual([{ kind: 'wpe-backup-point', name: '48213977', description: 'WP Engine backup point' }]);
    // Same length and order as core's array: Reveal names a backup by its index there.
    expect(rows[1]!.backups).toEqual([
      { kind: 'remote-db', path: db, description: 'production database before the push', state: 'present' },
      { kind: 'remote-files', description: 'd'.repeat(2000) },
      { kind: 'unknown', description: 'a kind from a later version' },
      { kind: 'remote-files', path: files, description: '3 remote file(s) that the push overwrites or deletes', state: 'present' },
    ]);
    expect(await dispatch(t.service, 'sync.history', ['site_acme'])).toMatchObject({ ok: true });
    await t.service.sync.revealBackup('site_acme', 'sync_odd', 3);
    expect(t.reveals()).toEqual([['reveal', await realpath(files)]]);
    // The neutralised one is still refused by main, from core's entry.
    await expect(t.service.sync.revealBackup('site_acme', 'sync_odd', 1)).rejects.toMatchObject({ code: 'BACKUP_OUTSIDE_BACKUPS' });
  });
});

describe('sync.revealBackup: an entry id and an index, never a path (T141)', () => {
  it('reveals the real path of a file or a folder inside the backups folder', async () => {
    const t = await setup();
    const db = path.join(t.dir, '20261207T115900Z-production-pre-push.sql.gz');
    const files = path.join(t.dir, '20261207T115900Z-production-pre-push-files');
    await writeFile(db, 'x');
    await mkdir(files);
    t.setHistory([
      entry('sync_push', [
        { kind: 'remote-db', path: db, description: 'db' },
        { kind: 'remote-files', path: files, description: 'files' },
      ]),
    ]);
    await t.service.sync.revealBackup('site_acme', 'sync_push', 0);
    await t.service.sync.revealBackup('site_acme', 'sync_push', 1);
    expect(t.reveals()).toEqual([
      ['reveal', await realpath(db)],
      ['reveal', await realpath(files)],
    ]);
  });

  it('the backups folder may itself be a link (moved to another disk): its realpath is the boundary', async () => {
    const t = await setup();
    const moved = path.join(t.fx.base, 'external', 'navette-backups');
    await mkdir(path.join(moved, 'acme'), { recursive: true });
    await rm(path.join(t.fx.dataDir, 'backups'), { recursive: true, force: true });
    await symlink(moved, path.join(t.fx.dataDir, 'backups'));
    const db = path.join(t.dir, 'moved.sql.gz');
    await writeFile(db, 'x');
    t.setHistory([entry('sync_moved', [{ kind: 'remote-db', path: db, description: 'db' }])]);
    expect((await t.service.sync.history('site_acme'))[0]!.backups![0]!.state).toBe('present');
    await t.service.sync.revealBackup('site_acme', 'sync_moved', 0);
    expect(t.reveals()).toEqual([['reveal', await realpath(path.join(moved, 'acme', 'moved.sql.gz'))]]);
  });

  it('refuses another folder, `..`, symbolic links that lead out, the backups folder itself and relative paths', async () => {
    const t = await setup();
    const secret = path.join(t.fx.base, 'secret.sql.gz');
    await writeFile(secret, 'not a backup');
    const outsideDir = path.join(t.fx.base, 'outside-dir');
    await mkdir(outsideDir);
    await writeFile(path.join(outsideDir, 'inner.sql.gz'), 'x');
    // A link inside the backups folder to a file outside it, and a linked folder whose files are outside.
    await symlink(secret, path.join(t.dir, 'link.sql.gz'));
    await symlink(outsideDir, path.join(t.dir, 'linked-dir'));
    const attempts = [
      secret,
      path.join(t.dir, '..', '..', '..', 'secret.sql.gz'),
      `${t.dir}/../../../secret.sql.gz`,
      path.join(t.dir, 'link.sql.gz'),
      path.join(t.dir, 'linked-dir'),
      path.join(t.dir, 'linked-dir', 'inner.sql.gz'),
      path.join(t.fx.dataDir, 'backups'),
      path.join(t.fx.dataDir, 'backups', '..', 'notes.txt'),
      'backups/acme/link.sql.gz',
    ];
    // Each attempt exists on disk (the `..` ones resolve to the secret or a file of the data dir).
    await writeFile(path.join(t.fx.dataDir, 'notes.txt'), 'x');
    t.setHistory([entry('sync_evil', attempts.map((p) => ({ kind: 'remote-db', path: p, description: 'db' })))]);
    for (const [i, p] of attempts.entries()) {
      await expect(t.service.sync.revealBackup('site_acme', 'sync_evil', i), p).rejects.toMatchObject({ code: 'BACKUP_OUTSIDE_BACKUPS' });
    }
    expect(t.reveals()).toEqual([]);
    expect((await t.service.sync.history('site_acme'))[0]!.backups!.every((b) => b.state === 'elsewhere')).toBe(true);
  });

  it('refuses an unknown entry or index, a backup with no file, and a file deleted since', async () => {
    const t = await setup();
    const gone = path.join(t.dir, 'gone.sql.gz');
    t.setHistory([
      entry('sync_a', [
        { kind: 'local-db-snapshot', name: 'navette-20261207-pre-pull', description: 'Local database before the pull' },
        { kind: 'wpe-backup-point', name: '48213977', description: 'WP Engine backup point of acmeprod before the push' },
        { kind: 'remote-db', path: gone, description: 'db' },
      ]),
    ]);
    await expect(t.service.sync.revealBackup('site_acme', 'sync_nope', 0)).rejects.toMatchObject({ code: 'BACKUP_NOT_FOUND' });
    await expect(t.service.sync.revealBackup('site_acme', 'sync_a', 3)).rejects.toMatchObject({ code: 'BACKUP_NOT_FOUND' });
    await expect(t.service.sync.revealBackup('site_acme', 'sync_a', 0)).rejects.toMatchObject({ code: 'BACKUP_NOT_A_FILE' });
    await expect(t.service.sync.revealBackup('site_acme', 'sync_a', 1)).rejects.toMatchObject({ code: 'BACKUP_NOT_A_FILE' });
    await expect(t.service.sync.revealBackup('site_acme', 'sync_a', 2)).rejects.toMatchObject({ code: 'BACKUP_MISSING' });
    await expect(t.service.sync.revealBackup('site_nope', 'sync_a', 2)).rejects.toMatchObject({ code: 'SITE_NOT_FOUND' });
    expect(t.reveals()).toEqual([]);
  });

  it('IPC: a site id, an entry id and an index; a path, a negative or fractional index or extra arguments are refused', async () => {
    const t = await setup();
    const db = path.join(t.dir, 'ok.sql.gz');
    await writeFile(db, 'x');
    t.setHistory([entry('sync_ipc', [{ kind: 'remote-db', path: db, description: 'db' }])]);
    const invalid = [
      ['site_acme', 'sync_ipc'],
      ['site_acme', 'sync_ipc', '0'],
      ['site_acme', 'sync_ipc', -1],
      ['site_acme', 'sync_ipc', 0.5],
      ['site_acme', 'sync_ipc', 1_000],
      ['site_acme', db, 0],
      ['site_acme', '../sync_ipc', 0],
      ['site_acme', { path: db }, 0],
      ['site_acme', 'sync_ipc', 0, db],
    ];
    for (const args of invalid) {
      expect(await dispatch(t.service, 'sync.revealBackup', args), JSON.stringify(args)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
    expect(t.reveals()).toEqual([]);
    expect(await dispatch(t.service, 'sync.revealBackup', ['site_acme', 'sync_ipc', 0])).toEqual({ ok: true, value: undefined });
    expect(t.reveals()).toEqual([['reveal', await realpath(db)]]);
    expect(await dispatch(t.service, 'sync.revealBackup', ['site_acme', 'sync_ipc', 1])).toMatchObject({ ok: false, error: { code: 'BACKUP_NOT_FOUND' } });
  });
});

describe('demo backend: backups of every kind, one missing (T141)', () => {
  const site = (fx: Fixture, envs = [PROD, STG]): Site => siteInput(fx, 'acme', envs) as Site;

  it('a scratch data dir: past syncs with each kind, their files written as stand-ins, one deleted since', async () => {
    const fx = await createFixture();
    cleanup.push(() => rm(fx.base, { recursive: true, force: true }));
    const demo = new DemoSync({ speed: 0, now: () => Date.UTC(2026, 11, 11, 12, 0, 0), dataDir: fx.dataDir, home: path.join(fx.base, 'home'), env: {} });
    const history = await demo.history(site(fx), 50);
    const backups = history.flatMap((h) => h.backups);
    expect(new Set(backups.map((b) => b.kind))).toEqual(new Set(['local-db-snapshot', 'local-files', 'remote-db', 'remote-files', 'wpe-backup-point']));
    expect(history.every((h) => h.status === 'succeeded' && Date.parse(h.endedAt) < Date.UTC(2026, 11, 11, 12, 0, 0))).toBe(true);
    const dir = backupsDir(fx.dataDir, 'acme');
    const withPath = backups.filter((b) => b.path !== undefined);
    expect(withPath.every((b) => path.dirname(b.path!) === dir)).toBe(true);
    const present = await Promise.all(withPath.map((b) => stat(b.path!).then(() => true, () => false)));
    expect(present.filter((p) => !p)).toHaveLength(1);
    expect(backups.find((b) => b.kind === 'wpe-backup-point')?.name).toMatch(/^\d{8}$/);
    // The same history on the next call (seeded once per site).
    expect(await demo.history(site(fx), 50)).toEqual(history);
  });

  it('T168: on the real data dir, no invented past syncs, a run’s backups keep the demo’s short paths (never Missing), nothing written', async () => {
    const homeFx = await createFixture();
    cleanup.push(() => rm(homeFx.base, { recursive: true, force: true }));
    const home = path.join(homeFx.base, 'home');
    const real = defaultDataDir({}, home);
    const demo = new DemoSync({ speed: 0, dataDir: real, home, env: {} });
    const t = await createTestService({ sites: (fx) => [siteInput(fx, 'acme', [PROD, STG])], running: ['site_acme'], sync: () => demo });
    cleanup.push(() => rm(t.fx.base, { recursive: true, force: true }));
    expect(await demo.history(site(t.fx), 50)).toEqual([]);
    expect(await t.service.sync.history('site_acme')).toEqual([]);

    const plan = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_stg', direction: 'push', files: { paths: ['wp-content'] }, db: { mode: 'full' } });
    const job = await t.service.sync.execute(plan.id);
    expect((await t.service.hub.manager.get(job.id)!.done).status).toBe('succeeded');
    const [entry, ...older] = await demo.history(site(t.fx), 50);
    expect(older).toEqual([]);
    expect(entry!.backups.length).toBeGreaterThan(0);
    expect(entry!.backups.filter((b) => b.path !== undefined && path.isAbsolute(b.path))).toEqual([]);
    const rows = await t.service.sync.history('site_acme');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.backups!.some((b) => b.state === 'missing' || b.state === 'present')).toBe(false);
    await expect(readdir(real)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('no data dir (unit tests): no past syncs', async () => {
    const fx = await createFixture();
    cleanup.push(() => rm(fx.base, { recursive: true, force: true }));
    expect(await new DemoSync({ speed: 0, env: {} }).history(site(fx), 50)).toEqual([]);
  });

  it('through the service: the demo’s rows offer Reveal for the files present, the deleted one is missing, and a new push’s backups are revealable', async () => {
    const t = await createTestService({ sites: (fx) => [siteInput(fx, 'acme', [PROD, STG])], running: ['site_acme'], demoSyncDataDir: true });
    cleanup.push(() => rm(t.fx.base, { recursive: true, force: true }));
    const rows = await t.service.sync.history('site_acme');
    const items = rows.flatMap((r) => r.backups ?? []);
    expect(items.filter((b) => b.state === 'missing')).toHaveLength(1);
    expect(items.filter((b) => b.state === 'present')).toHaveLength(2);
    expect(items.some((b) => b.state === 'elsewhere')).toBe(false);

    const plan = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_stg', direction: 'push', files: { paths: ['wp-content'] }, db: { mode: 'full' } });
    const job = await t.service.sync.execute(plan.id);
    const snap = await t.service.hub.manager.get(job.id)!.done;
    expect(snap.status).toBe('succeeded');
    const [latest] = await t.service.sync.history('site_acme');
    expect(latest!.jobId).toBe(job.id);
    const db = latest!.backups!.findIndex((b) => b.kind === 'remote-db');
    expect(latest!.backups![db]).toMatchObject({ state: 'present', path: expect.stringMatching(/\/backups\/acme\/\d{8}T\d{6}Z?-staging-pre-push\.sql\.gz$/) });
    await t.service.sync.revealBackup('site_acme', latest!.id, db);
    expect(t.shell.calls.filter((c) => c[0] === 'reveal')).toEqual([['reveal', await realpath(latest!.backups![db]!.path!)]]);
  });
});

describe('backup rows as shown (shared/sync-backups.ts)', () => {
  const items: SyncBackupItem[] = [
    { kind: 'local-db-snapshot', name: 'navette-20261205T090000-pre-pull', description: 'Local database before the pull' },
    { kind: 'local-files', path: '/data/backups/acme/20261205T090000Z-staging-pre-pull-files.tar.gz', description: '2 local file(s)', state: 'present' },
    { kind: 'remote-db', path: '/data/backups/acme/20261207T115900Z-production-pre-push.sql.gz', description: 'production database before the push', state: 'missing' },
    { kind: 'remote-files', path: '/data/backups/acme/20261207T115900Z-production-pre-push-files/', description: '3 remote file(s)' },
    { kind: 'wpe-backup-point', name: '48213977', description: 'WP Engine backup point of acmeprod before the push' },
    { kind: 'remote-db', path: '/etc/hosts', description: 'tampered', state: 'elsewhere' },
  ];

  it('a file or folder: its name and Reveal in Finder, unless missing; a snapshot its name; a backup point its id and description', () => {
    expect(backupRows(items)).toEqual([
      expect.objectContaining({ index: 0, icon: 'database', title: 'Local database before the pull', detail: 'navette-20261205T090000-pre-pull', action: 'none' }),
      expect.objectContaining({ index: 1, icon: 'archive', detail: '20261205T090000Z-staging-pre-pull-files.tar.gz', action: 'reveal' }),
      expect.objectContaining({ index: 2, icon: 'database', detail: '20261207T115900Z-production-pre-push.sql.gz', action: 'missing' }),
      // Just made (a finished job's result, no state yet): Reveal is offered, main checks.
      expect.objectContaining({ index: 3, icon: 'folder', detail: '20261207T115900Z-production-pre-push-files', action: 'reveal' }),
      expect.objectContaining({ index: 4, icon: 'cloud', title: 'WP Engine backup point of acmeprod before the push', detail: 'ID 48213977', action: 'none' }),
      expect.objectContaining({ index: 5, detail: 'hosts', action: 'none' }),
    ]);
    expect(backupRows(items)[1]!.hint).toBe('/data/backups/acme/20261205T090000Z-staging-pre-pull-files.tar.gz');
    expect(backupsCount(1)).toBe('1 backup');
    expect(backupsCount(3)).toBe('3 backups');
  });

  it('a finished sync job: its history row’s backups (with their state), else its result’s; none for other jobs', () => {
    const job = (extra: Partial<JobSnapshot>): JobSnapshot => ({ id: 'job_1', kind: 'sync.push', title: 'Push', status: 'succeeded', createdAt: 1, ...extra }) as JobSnapshot;
    const result = { historyId: 'sync_9', verification: { ok: true, checks: [] }, backups: [{ kind: 'remote-db', path: '/data/backups/acme/a.sql.gz', description: 'db' }] };
    const row = { id: 'sync_9', jobId: 'job_1', source: 'navette', backups: [{ ...result.backups[0]!, state: 'missing' }] } as SyncHistoryItem;
    expect(jobBackups(job({ result }), [row])).toEqual({ historyId: 'sync_9', items: row.backups });
    expect(jobBackups(job({ result }), [])).toEqual({ historyId: 'sync_9', items: result.backups });
    // A failed push keeps the backups it made (core records them): from its row, found by job id.
    expect(jobBackups(job({ status: 'failed' }), [row])).toEqual({ historyId: 'sync_9', items: row.backups });
    expect(jobBackups(job({ status: 'failed' }), [])).toBeUndefined();
    expect(jobBackups(job({ status: 'running' }), [row])).toBeUndefined();
    expect(jobBackups(job({ kind: 'sync.plan', result }), [row])).toBeUndefined();
    expect(jobBackups(job({ result: { ...result, backups: [] } }), [])).toBeUndefined();
  });
});
