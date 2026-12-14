/*
 * T142: a site's backups list (core's inventory, CONTRACTS.md#backups-inventory) behind the bridge's `backups`
 * namespace. `backups.list` validates core's answer with BackupInventorySchema in main and passes the runtime, so the
 * local database snapshots are listed (read on the host: the site is never started). `backups.reveal` takes an item id,
 * never a path: main finds the item in a fresh inventory and reveals it only through T141's guard (its realpath inside
 * the realpath of <dataDir>/backups). `backups.showFolder` shows <dataDir>/backups/<slug> and creates nothing. The demo
 * invents an inventory covering every kind and state, on a scratch data dir only (T168's rule).
 */
import { mkdir, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { appendRemovedLog, appendSyncHistory, BackupInventorySchema, backupsDir, defaultDataDir, NavetteError } from '@navette/core';
import type { BackupInventory, DbSnapshotInfo, LocalTarget, Site, SyncHistoryEntry } from '@navette/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { DemoBackups } from '../src/main/service/demo/backups.js';
import { DemoSync } from '../src/main/service/demo/sync.js';
import { CoreBackupsBackend } from '../src/main/service/real/backups.js';
import {
  BACKUP_NAME_ONLY_LABEL,
  BACKUP_YOURS_LABEL,
  backupListRows,
  backupsRefreshAfter,
  backupsSummary,
  inventoryNotes,
  snapshotsNote,
} from '../src/shared/backups-list.js';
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

/** A LocalTarget whose only use here is listSnapshots (read on the host); anything else fails the test. */
function snapshotsTarget(answer: () => Promise<DbSnapshotInfo[]>, calls: string[]): LocalTarget {
  return new Proxy({} as LocalTarget, {
    get(_t, prop) {
      if (prop === 'listSnapshots') {
        return () => {
          calls.push('listSnapshots');
          return answer();
        };
      }
      if (prop === 'then') return undefined;
      return () => {
        throw new Error(`LocalTarget.${String(prop)} must not be called to list backups`);
      };
    },
  });
}

/** A service whose backups come from core's listSiteBackups (CoreBackupsBackend) over the fixture's data dir. */
async function realSetup(snapshots: () => Promise<DbSnapshotInfo[]> = () => Promise.resolve([])) {
  const calls: string[] = [];
  const t = await createTestService({
    sites: (fx) => [siteInput(fx, 'acme', [PROD, STG])],
    backups: ({ dataDir }) => new CoreBackupsBackend(dataDir, { localTarget: () => snapshotsTarget(snapshots, calls) }),
  });
  cleanup.push(() => rm(t.fx.base, { recursive: true, force: true }));
  const dir = backupsDir(t.fx.dataDir, 'acme');
  const reveals = () => t.shell.calls.filter((c) => c[0] === 'reveal');
  return { ...t, dir, calls, reveals };
}

/** A pull and a push in core's history, their files on disk (the push's folder deleted since), plus a leftover. */
async function seedBackups(t: { fx: Fixture; dir: string }) {
  await mkdir(t.dir, { recursive: true });
  const archive = path.join(t.dir, '20261205T090000Z-staging-pre-pull-files.tar.gz');
  const dump = path.join(t.dir, '20261207T115900Z-production-pre-push.sql.gz');
  const folder = path.join(t.dir, '20261207T115900Z-production-pre-push-files');
  const leftover = path.join(t.dir, '20261201T080000Z-staging-pre-pull-files.tar.gz');
  await writeFile(archive, 'a'.repeat(300));
  await writeFile(dump, 'd'.repeat(500));
  await writeFile(leftover, 'l'.repeat(70));
  await appendSyncHistory(
    t.fx.dataDir,
    entry(
      'sync_pull',
      [
        { kind: 'local-db-snapshot', name: 'navette-20261205T090000Z-pre-pull', description: 'Local database before the pull' },
        { kind: 'local-files', path: archive, description: '2 local file(s) that the pull overwrites or deletes' },
      ],
      { direction: 'pull', envId: 'env_stg', envName: 'staging', startedAt: '2026-12-05T09:00:00.000Z', endedAt: '2026-12-05T09:01:00.000Z' },
    ),
  );
  await appendSyncHistory(
    t.fx.dataDir,
    entry('sync_push', [
      { kind: 'remote-db', path: dump, description: 'production database before the push' },
      { kind: 'remote-files', path: folder, description: '3 remote file(s) that the push overwrites or deletes' },
      { kind: 'wpe-backup-point', name: '48213977', description: 'WP Engine backup point of acmeprod before the push' },
    ]),
  );
  return { archive, dump, folder, leftover };
}

describe('backups.list: core’s inventory, validated in main, snapshots listed through the runtime (T142)', () => {
  it('every backup of the site newest first, the snapshots listed on the host, the total of what is there; the site is never started', async () => {
    const t = await realSetup(() =>
      Promise.resolve([
        { name: 'navette-20261205T090000Z-pre-pull', at: '2026-12-05T09:00:05.000Z', sizeBytes: 4000 },
        { name: 'navette-20261209101500', at: '2026-12-09T10:15:00.000Z', sizeBytes: 6000 },
        { name: 'acme_20261209', sizeBytes: 9000 },
      ]),
    );
    const files = await seedBackups(t);
    const start = vi.spyOn(t.runtime, 'start');
    const inv = await t.service.backups.list('site_acme');

    expect(() => BackupInventorySchema.parse(inv)).not.toThrow();
    expect(t.calls).toEqual(['listSnapshots']);
    expect(start).not.toHaveBeenCalled();
    expect((await t.runtime.status((await t.registry.getSite('site_acme'))!)).state).not.toBe('running');
    expect(inv.siteId).toBe('site_acme');
    expect(inv.snapshots).toBe('listed');
    expect(inv.items.map((i) => [i.id, i.kind, i.state, i.verified])).toEqual([
      ['snapshot:navette-20261209101500', 'local-db-snapshot', 'present', false],
      ['20261207T115900Z-production-pre-push-files', 'remote-files', 'missing', true],
      ['20261207T115900Z-production-pre-push.sql.gz', 'remote-db', 'present', true],
      ['20261205T090000Z-staging-pre-pull-files.tar.gz', 'local-files', 'present', true],
      ['snapshot:navette-20261205T090000Z-pre-pull', 'local-db-snapshot', 'present', true],
      ['20261201T080000Z-staging-pre-pull-files.tar.gz', 'local-files', 'present', false],
    ]);
    expect(inv.items[0]).toMatchObject({ userMade: true });
    expect(inv.items[2]).toMatchObject({ envId: 'env_prod', envName: 'production', envNameSource: 'history', direction: 'push', path: files.dump, sizeBytes: 500 });
    expect(inv.items[5]).toMatchObject({ envName: 'staging', envNameSource: 'file-name', direction: 'pull' });
    expect(inv.items[5]).not.toHaveProperty('envId');
    expect(inv.totalBytes).toBe(6000 + 500 + 300 + 4000 + 70);
    // Through the bridge: the same, as data (no class instances, nothing a renderer could not read).
    expect(await dispatch(t.service, 'backups.list', ['site_acme'])).toEqual({ ok: true, value: inv });
  });

  it('snapshots that cannot be listed (the site folder gone): the ones the history names are unknown, and the inventory says so', async () => {
    const t = await realSetup(() => Promise.reject(new NavetteError('SITE_ROOT_MISSING', 'The site folder /gone was not found')));
    await seedBackups(t);
    const inv = await t.service.backups.list('site_acme');
    expect(inv.snapshots).toBe('unreachable');
    expect(inv.snapshotsErrorCode).toBe('SITE_ROOT_MISSING');
    const snap = inv.items.find((i) => i.kind === 'local-db-snapshot');
    expect(snap).toMatchObject({ id: 'snapshot:navette-20261205T090000Z-pre-pull', state: 'unknown', verified: true });
    expect(snap).not.toHaveProperty('sizeBytes');
    expect(inv.warnings?.some((w) => w.startsWith('Local database snapshots could not be listed'))).toBe(true);
  });

  it('a backup Navette’s cleanup removed reads removed (missing, with when), not only missing', async () => {
    const t = await realSetup();
    const { archive } = await seedBackups(t);
    await rm(archive);
    await appendRemovedLog(t.dir, { id: path.basename(archive), removedAt: '2026-12-10T08:00:00.000Z', bytes: 300 });
    const inv = await t.service.backups.list('site_acme');
    expect(inv.items.find((i) => i.id === path.basename(archive))).toMatchObject({ state: 'missing', removedAt: '2026-12-10T08:00:00.000Z' });
  });

  it('an empty site: no item, nothing created on disk', async () => {
    const t = await realSetup();
    const inv = await t.service.backups.list('site_acme');
    expect(inv).toMatchObject({ siteId: 'site_acme', totalBytes: 0, items: [], snapshots: 'listed' });
    await expect(stat(t.dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('an answer outside core’s schema is refused in main; an unknown site and a missing backend say so', async () => {
    const bad = await createTestService({
      sites: (fx) => [siteInput(fx, 'acme', [PROD])],
      backups: () => ({ list: () => Promise.resolve({ siteId: 'site_acme', totalBytes: -1, items: [{ id: 'x' }], snapshots: 'listed' } as unknown as BackupInventory) }),
    });
    cleanup.push(() => rm(bad.fx.base, { recursive: true, force: true }));
    await expect(bad.service.backups.list('site_acme')).rejects.toMatchObject({ code: 'BACKUPS_INVALID' });
    await expect(bad.service.backups.list('site_nope')).rejects.toMatchObject({ code: 'SITE_NOT_FOUND' });

    const none = await createTestService({ sites: (fx) => [siteInput(fx, 'acme', [PROD])], backups: null });
    cleanup.push(() => rm(none.fx.base, { recursive: true, force: true }));
    await expect(none.service.backups.list('site_acme')).rejects.toMatchObject({ code: 'BACKUPS_UNAVAILABLE' });
    await expect(none.service.backups.showFolder('site_acme')).rejects.toMatchObject({ code: 'BACKUPS_UNAVAILABLE' });
  });
});

describe('backups.reveal: an item id from a fresh inventory, never a path, through T141’s guard (T142)', () => {
  it('reveals the real path of a file or a folder of the list', async () => {
    const t = await realSetup();
    const { dump, archive } = await seedBackups(t);
    const folder = path.join(t.dir, '20261208T100000Z-production-pre-push-files');
    await mkdir(folder);
    await writeFile(path.join(folder, 'style.css'), 'x');
    await t.service.backups.reveal('site_acme', path.basename(dump));
    await t.service.backups.reveal('site_acme', path.basename(archive));
    await t.service.backups.reveal('site_acme', path.basename(folder));
    expect(t.reveals()).toEqual([
      ['reveal', await realpath(dump)],
      ['reveal', await realpath(archive)],
      ['reveal', await realpath(folder)],
    ]);
  });

  it('refuses an id not in the list, a snapshot, a backup deleted since, and a history path that leads out of the backups folder', async () => {
    const t = await realSetup(() => Promise.resolve([{ name: 'navette-20261205T090000Z-pre-pull' }]));
    const { dump, folder } = await seedBackups(t);
    const secret = path.join(t.fx.base, 'secret.sql.gz');
    await writeFile(secret, 'not a backup');
    const link = path.join(t.dir, '20261206T100000Z-production-pre-push.sql.gz');
    await symlink(secret, link);
    await appendSyncHistory(t.fx.dataDir, entry('sync_link', [{ kind: 'remote-db', path: link, description: 'a link' }], { startedAt: '2026-12-06T10:00:00.000Z' }));
    const inv = await t.service.backups.list('site_acme');
    // Listed (core: name-only, it is not what the history says), never revealed: its realpath is outside.
    expect(inv.items.find((i) => i.id === path.basename(link))).toMatchObject({ state: 'present', verified: false });

    await expect(t.service.backups.reveal('site_acme', 'nope.sql.gz')).rejects.toMatchObject({ code: 'BACKUP_NOT_FOUND' });
    await expect(t.service.backups.reveal('site_acme', 'snapshot:navette-20261205T090000Z-pre-pull')).rejects.toMatchObject({ code: 'BACKUP_NOT_A_FILE' });
    await expect(t.service.backups.reveal('site_acme', path.basename(folder))).rejects.toMatchObject({ code: 'BACKUP_MISSING' });
    await expect(t.service.backups.reveal('site_acme', path.basename(link))).rejects.toMatchObject({ code: 'BACKUP_OUTSIDE_BACKUPS' });
    await rm(dump);
    await expect(t.service.backups.reveal('site_acme', path.basename(dump))).rejects.toMatchObject({ code: 'BACKUP_MISSING' });
    await expect(t.service.backups.reveal('site_nope', path.basename(dump))).rejects.toMatchObject({ code: 'SITE_NOT_FOUND' });
    expect(t.reveals()).toEqual([]);
  });
});

describe('backups.showFolder: <dataDir>/backups/<slug>, created by nothing (T142)', () => {
  it('shows the site’s backups folder in Finder (its real path), also when the backups folder was moved behind a link', async () => {
    const t = await realSetup();
    await seedBackups(t);
    await t.service.backups.showFolder('site_acme');
    expect(t.reveals()).toEqual([['reveal', await realpath(t.dir)]]);

    const moved = path.join(t.fx.base, 'external', 'navette-backups');
    await mkdir(path.join(moved, 'acme'), { recursive: true });
    await rm(path.join(t.fx.dataDir, 'backups'), { recursive: true, force: true });
    await symlink(moved, path.join(t.fx.dataDir, 'backups'));
    await t.service.backups.showFolder('site_acme');
    expect(t.reveals().at(-1)).toEqual(['reveal', await realpath(path.join(moved, 'acme'))]);
  });

  it('no backups folder yet: says so and creates nothing; a site folder that is a link out of the backups folder is refused', async () => {
    const t = await realSetup();
    await expect(t.service.backups.showFolder('site_acme')).rejects.toMatchObject({ code: 'BACKUP_FOLDER_MISSING' });
    await expect(readdir(t.fx.dataDir)).resolves.not.toContain('backups');

    const outside = path.join(t.fx.base, 'elsewhere');
    await mkdir(outside);
    await mkdir(path.join(t.fx.dataDir, 'backups'), { recursive: true });
    await symlink(outside, t.dir);
    await expect(t.service.backups.showFolder('site_acme')).rejects.toMatchObject({ code: 'BACKUP_OUTSIDE_BACKUPS' });
    await expect(t.service.backups.showFolder('site_nope')).rejects.toMatchObject({ code: 'SITE_NOT_FOUND' });
    expect(t.reveals()).toEqual([]);
  });
});

describe('IPC: site ids and item ids only, never a path (T142)', () => {
  it('list and showFolder take the site id; reveal the site id and an item id from the list', async () => {
    const t = await realSetup(() => Promise.resolve([{ name: 'navette-20261205T090000Z-pre-pull' }]));
    const { dump } = await seedBackups(t);
    const invalid: Array<[Parameters<typeof dispatch>[1], unknown[]]> = [
      ['backups.list', []],
      ['backups.list', ['site_acme', 'extra']],
      ['backups.list', ['../site_acme']],
      ['backups.list', [{ siteId: 'site_acme' }]],
      ['backups.showFolder', [t.dir]],
      ['backups.showFolder', ['site_acme', t.dir]],
      ['backups.reveal', ['site_acme']],
      ['backups.reveal', ['site_acme', dump]],
      ['backups.reveal', ['site_acme', '/etc/hosts']],
      ['backups.reveal', ['site_acme', '../secret.sql.gz']],
      ['backups.reveal', ['site_acme', 'sub/../../secret.sql.gz']],
      ['backups.reveal', ['site_acme', '']],
      ['backups.reveal', ['site_acme', 'a\nb.sql.gz']],
      ['backups.reveal', ['site_acme', 0]],
      ['backups.reveal', ['site_acme', { id: path.basename(dump) }]],
      ['backups.reveal', ['site_acme', 'x'.repeat(2000)]],
      ['backups.reveal', ['site_acme', path.basename(dump), dump]],
    ];
    for (const [method, args] of invalid) {
      expect(await dispatch(t.service, method, args), `${method} ${JSON.stringify(args)}`).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
    expect(t.reveals()).toEqual([]);
    expect(await dispatch(t.service, 'backups.reveal', ['site_acme', path.basename(dump)])).toEqual({ ok: true, value: undefined });
    expect(await dispatch(t.service, 'backups.reveal', ['site_acme', 'snapshot:navette-20261205T090000Z-pre-pull'])).toMatchObject({ ok: false, error: { code: 'BACKUP_NOT_A_FILE' } });
    expect(await dispatch(t.service, 'backups.showFolder', ['site_acme'])).toEqual({ ok: true, value: undefined });
    expect(t.reveals()).toEqual([
      ['reveal', await realpath(dump)],
      ['reveal', await realpath(t.dir)],
    ]);
  });
});

describe('demo backend: an inventory of every kind and state, on a scratch data dir only (T142, T168)', () => {
  const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
  const site = (fx: Fixture, envs = [PROD, STG]): Site => siteInput(fx, 'acme', envs) as Site;
  const demoOn = (fx: Fixture, dataDir: string | undefined, env: NodeJS.ProcessEnv = {}) => {
    const home = path.join(fx.base, 'home');
    const sync = new DemoSync({ speed: 0, now: () => NOW, ...(dataDir ? { dataDir } : {}), home, env: {} });
    return { sync, backups: new DemoBackups({ sync, ...(dataDir ? { dataDir } : {}), home, now: () => NOW, env }) };
  };

  it('a scratch data dir: each kind; present, missing and removed; name-only and yours; files present on disk as stand-ins', async () => {
    const fx = await createFixture();
    cleanup.push(() => rm(fx.base, { recursive: true, force: true }));
    const demo = demoOn(fx, fx.dataDir);
    const inv = await demo.backups.list(site(fx));
    expect(() => BackupInventorySchema.parse(inv)).not.toThrow();
    expect(inv.snapshots).toBe('listed');
    expect(new Set(inv.items.map((i) => i.kind))).toEqual(new Set(['local-db-snapshot', 'local-files', 'remote-db', 'remote-files']));
    expect(new Set(inv.items.map((i) => i.state))).toEqual(new Set(['present', 'missing']));
    expect(inv.items.filter((i) => i.state === 'missing' && i.removedAt)).toHaveLength(1);
    expect(inv.items.filter((i) => i.state === 'missing' && !i.removedAt)).toHaveLength(1);
    expect(inv.items.filter((i) => !i.verified && !i.userMade).map((i) => i.kind)).toEqual(['local-files']);
    expect(inv.items.filter((i) => i.userMade).map((i) => i.kind)).toEqual(['local-db-snapshot']);
    expect(inv.items.some((i) => i.direction === undefined && i.kind === 'local-files' && i.verified)).toBe(true); // a restore's
    // Newest first, every date in the past.
    const times = inv.items.map((i) => Date.parse(i.at));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(times.every((x) => x < NOW)).toBe(true);
    // Sizes only for what is there, and the total is theirs.
    expect(inv.items.every((i) => (i.state === 'present') === (i.sizeBytes !== undefined))).toBe(true);
    expect(inv.totalBytes).toBe(inv.items.reduce((n, i) => n + (i.sizeBytes ?? 0), 0));
    // Files in the site's backups folder: present ones are there (stand-ins), missing ones are not.
    const dir = backupsDir(fx.dataDir, 'acme');
    for (const i of inv.items.filter((x) => x.path !== undefined)) {
      expect(path.dirname(i.path!)).toBe(dir);
      expect(await stat(i.path!).then(() => 'present', () => 'missing'), i.id).toBe(i.state);
    }
    // The same answer again (the history is seeded once, the stand-ins are not written twice).
    expect(await demo.backups.list(site(fx))).toEqual(inv);
  });

  it('NAVETTE_DEMO_BACKUPS=snapshots-unreachable: the history’s snapshots are unknown, yours not listed; =none: nothing', async () => {
    const fx = await createFixture();
    cleanup.push(() => rm(fx.base, { recursive: true, force: true }));
    const inv = await demoOn(fx, fx.dataDir, { NAVETTE_DEMO_BACKUPS: 'snapshots-unreachable' }).backups.list(site(fx));
    expect(inv.snapshots).toBe('unreachable');
    expect(inv.snapshotsErrorCode).toBe('SITE_ROOT_MISSING');
    const snaps = inv.items.filter((i) => i.kind === 'local-db-snapshot');
    expect(snaps.length).toBeGreaterThan(0);
    expect(snaps.every((i) => i.state === 'unknown' && i.verified && i.sizeBytes === undefined)).toBe(true);
    expect(inv.warnings?.length).toBe(1);
    expect(await demoOn(fx, fx.dataDir, { NAVETTE_DEMO_BACKUPS: 'none' }).backups.list(site(fx))).toEqual({ siteId: 'site_acme', totalBytes: 0, items: [], snapshots: 'listed' });
  });

  it('on the real data dir, no data dir, or a site with no environment: nothing invented, nothing written', async () => {
    const fx = await createFixture();
    cleanup.push(() => rm(fx.base, { recursive: true, force: true }));
    const real = defaultDataDir({}, path.join(fx.base, 'home'));
    const empty = { siteId: 'site_acme', totalBytes: 0, items: [], snapshots: 'listed' };
    expect(await demoOn(fx, real).backups.list(site(fx))).toEqual(empty);
    await expect(readdir(real)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await demoOn(fx, undefined).backups.list(site(fx))).toEqual(empty);
    expect(await demoOn(fx, fx.dataDir).backups.list(site(fx, []))).toEqual(empty);
  });

  it('through the service: Reveal of a demo file, and a new push’s backups in the next list', async () => {
    const t = await createTestService({ sites: (fx) => [siteInput(fx, 'acme', [PROD, STG])], running: ['site_acme'], demoSyncDataDir: true });
    cleanup.push(() => rm(t.fx.base, { recursive: true, force: true }));
    const before = await t.service.backups.list('site_acme');
    const file = before.items.find((i) => i.state === 'present' && i.kind === 'local-files' && i.verified)!;
    await t.service.backups.reveal('site_acme', file.id);
    expect(t.shell.calls.filter((c) => c[0] === 'reveal')).toEqual([['reveal', await realpath(file.path!)]]);

    const plan = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_stg', direction: 'push', files: { paths: ['wp-content'] }, db: { mode: 'full' } });
    const job = await t.service.sync.execute(plan.id);
    expect((await t.service.hub.manager.get(job.id)!.done).status).toBe('succeeded');
    const after = await t.service.backups.list('site_acme');
    const fresh = after.items.filter((i) => !before.items.some((b) => b.id === i.id));
    expect(fresh.map((i) => i.kind)).toContain('remote-db');
    expect(fresh.every((i) => i.verified && i.state === 'present' && i.envName === 'staging' && i.direction === 'push')).toBe(true);
    expect(after.items[0]!.id).toBe(fresh[0]!.id);
  });
});

describe('the list as shown (shared/backups-list.ts)', () => {
  const inv: BackupInventory = {
    siteId: 'site_acme',
    totalBytes: 12_300,
    snapshots: 'listed',
    items: [
      { id: 'snapshot:navette-20261209101500', kind: 'local-db-snapshot', at: '2026-12-09T10:15:00.000Z', name: 'navette-20261209101500', sizeBytes: 6000, state: 'present', verified: false, userMade: true },
      {
        id: '20261208T120000Z-local-pre-restore-files.tar.gz',
        kind: 'local-files',
        at: '2026-12-08T12:00:00.000Z',
        envName: 'staging',
        envNameSource: 'history',
        envId: 'env_stg',
        path: '/data/backups/acme/20261208T120000Z-local-pre-restore-files.tar.gz',
        sizeBytes: 100,
        state: 'present',
        verified: true,
        historyEntryId: 'sync_r',
        description: '2 local file(s) that the restore overwrites or removes',
      },
      {
        id: '20261207T115900Z-production-pre-push-files',
        kind: 'remote-files',
        at: '2026-12-07T11:59:00.000Z',
        envName: 'production',
        envNameSource: 'history',
        envId: 'env_prod',
        direction: 'push',
        path: '/data/backups/acme/20261207T115900Z-production-pre-push-files',
        state: 'missing',
        verified: true,
        historyEntryId: 'sync_push',
      },
      {
        id: 'snapshot:navette-20261205T090000Z-pre-pull',
        kind: 'local-db-snapshot',
        at: '2026-12-05T09:00:00.000Z',
        envName: 'staging',
        envNameSource: 'history',
        envId: 'env_stg',
        direction: 'pull',
        name: 'navette-20261205T090000Z-pre-pull',
        state: 'unknown',
        verified: true,
        historyEntryId: 'sync_pull',
      },
      {
        id: '20261121T120000Z-production-pre-push.sql.gz',
        kind: 'remote-db',
        at: '2026-11-21T12:00:00.000Z',
        envName: 'production',
        envNameSource: 'history',
        envId: 'env_prod',
        direction: 'push',
        path: '/data/backups/acme/20261121T120000Z-production-pre-push.sql.gz',
        state: 'missing',
        removedAt: '2026-12-01T12:00:00.000Z',
        verified: true,
        historyEntryId: 'sync_old',
      },
      {
        id: '20261201T080000Z-stg_2-pre-pull-files.tar.gz',
        kind: 'local-files',
        at: '2026-12-01T08:00:00.000Z',
        envName: 'stg_2',
        envNameSource: 'file-name',
        direction: 'pull',
        path: '/data/backups/acme/20261201T080000Z-stg_2-pre-pull-files.tar.gz',
        sizeBytes: 6200,
        state: 'present',
        verified: false,
      },
    ],
  };

  it('newest first: the kind in plain words, the environment (its current name) and direction, size, state, and Reveal only for a file or folder there', () => {
    const rows = backupListRows(inv, { env_prod: 'live' });
    expect(rows.map((r) => [r.title, r.context, r.name, r.sizeBytes, r.state, r.reveal])).toEqual([
      ['Local database snapshot', 'Taken on request', 'navette-20261209101500', 6000, 'present', false],
      ['Local files archive', 'Before a restore', '20261208T120000Z-local-pre-restore-files.tar.gz', 100, 'present', true],
      ['Remote files copy', 'Before a push to Live', '20261207T115900Z-production-pre-push-files', undefined, 'missing', false],
      ['Local database snapshot', 'Before a pull from Staging', 'navette-20261205T090000Z-pre-pull', undefined, 'unknown', false],
      ['Local files archive', 'Before a pull from stg_2', '20261201T080000Z-stg_2-pre-pull-files.tar.gz', 6200, 'present', true],
      ['Remote database copy', 'Before a push to Live', '20261121T120000Z-production-pre-push.sql.gz', undefined, 'removed', false],
    ]);
    // Out of order from main: still newest first.
    expect(backupListRows({ items: [...inv.items].reverse() }).map((r) => r.id)).toEqual(rows.map((r) => r.id));
    expect(rows[1]!.nameHint).toBe('/data/backups/acme/20261208T120000Z-local-pre-restore-files.tar.gz');
    expect(rows[0]!.nameHint).toBe('DDEV snapshot: ddev snapshot restore navette-20261209101500');
    expect(rows[1]!.contextHint).toBe('2 local file(s) that the restore overwrites or removes');
    expect(rows[4]!.contextHint).toMatch(/read from the file name/);
  });

  it('what is not normal, as text: yours, name-only, missing, removed (when), unknown', () => {
    const flags = backupListRows(inv).map((r) => r.flags.map((f) => f.label));
    expect(flags).toEqual([[BACKUP_YOURS_LABEL], [], ['Missing'], ['Unknown'], [BACKUP_NAME_ONLY_LABEL], ['Removed']]);
    expect(BACKUP_YOURS_LABEL).toBe('Yours');
    expect(BACKUP_NAME_ONLY_LABEL).toBe('Not in this site’s sync history');
    const removed = backupListRows(inv).find((r) => r.state === 'removed')!;
    expect(removed.removedAt).toBe('2026-12-01T12:00:00.000Z');
    expect(removed.flags[0]!.hint).toContain('Dec 1, 2026');
  });

  it('the summary, the snapshots note and the other warnings', () => {
    // Missing: gone unexpectedly; what cleanup removed is not counted.
    expect(backupsSummary(inv)).toEqual({ count: 6, totalBytes: 12_300, newestAt: '2026-12-09T10:15:00.000Z', missing: 1 });
    expect(backupsSummary({ ...inv, items: [], totalBytes: 0 })).toEqual({ count: 0, totalBytes: 0, missing: 0 });
    expect(snapshotsNote(inv)).toBeUndefined();
    const unreachable = { ...inv, snapshots: 'unreachable' as const, snapshotsErrorCode: 'SITE_ROOT_MISSING', warnings: ['Local database snapshots could not be listed: The site folder /x was not found', '1 backup(s) named in the sync history are outside /x: not listed'] };
    expect(snapshotsNote(unreachable)).toBe(
      'The local database snapshots could not be listed: the site folder was not found. Those the sync history names are shown as Unknown: they may still exist.',
    );
    expect(snapshotsNote({ ...unreachable, snapshotsErrorCode: undefined })).toBe(
      'The local database snapshots could not be listed. Those the sync history names are shown as Unknown: they may still exist.',
    );
    expect(snapshotsNote({ ...inv, snapshots: 'not-listed' })).toBe('The local database snapshots are not listed here.');
    // The snapshot listing's own warning is the note; the others stay.
    expect(inventoryNotes(unreachable)).toEqual(['1 backup(s) named in the sync history are outside /x: not listed']);
    expect(inventoryNotes(inv)).toEqual([]);
  });

  it('refreshes after the jobs that make or change backups: a pull or push, a database job, a runtime change, a backup job', () => {
    for (const kind of ['sync.pull', 'sync.push', 'db.export', 'db.import', 'db.snapshot', 'site.runtime', 'backup.restore', 'backup.prune']) expect(backupsRefreshAfter(kind), kind).toBe(true);
    for (const kind of ['sync.plan', 'sync.tables', 'runtime.start', 'site.updates', 'site.deploy']) expect(backupsRefreshAfter(kind), kind).toBe(false);
  });
});
