import { appendFile, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendSyncHistory,
  BackupInventorySchema,
  BackupItemSchema,
  backupBaseName,
  backupsDir,
  DdevRuntime,
  executeSync,
  historyFile,
  listSiteBackups,
  planSync,
  SiteSchema,
} from '../src/index.js';
import type { DbSnapshotInfo, LocalTarget, RuntimeProvider, Site, SyncDeps, SyncHistoryEntry } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { FakeLocal, FakeTransport } from './helpers/fake-sync.js';

// Every test runs on a scratch data dir (mkdtemp): nothing here reads the real Navette data folder.
let dir: string;
let dataDir: string;
let site: Site;
let bdir: string;

const STG = { id: 'env-stg', name: 'staging', host: { type: 'wpengine' as const, install: 'acmestg' } };
const PROD = { id: 'env-prod', name: 'production', host: { type: 'wpengine' as const, install: 'acmeprod' } };

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-backups-'));
  dataDir = path.join(dir, 'data');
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
    environments: [PROD, STG],
  });
  bdir = backupsDir(dataDir, site.slug);
});

afterEach(async () => {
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

async function file(rel: string, bytes: number): Promise<string> {
  const p = path.join(bdir, rel);
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, Buffer.alloc(bytes, 1));
  return p;
}

/** A runtime whose local target only lists snapshots (the rest is never called by the inventory). */
function runtimeListing(list: () => Promise<DbSnapshotInfo[]>): Pick<RuntimeProvider, 'localTarget'> {
  return { localTarget: () => ({ listSnapshots: list }) as unknown as LocalTarget };
}

describe('listSiteBackups: files in the backups folder', () => {
  it('returns an empty inventory when there is no folder and no history', async () => {
    const inv = await listSiteBackups(dataDir, site, { runtime: runtimeListing(() => Promise.resolve([])) });
    expect(inv).toEqual({ siteId: site.id, totalBytes: 0, items: [], snapshots: 'listed' });
  });

  it('classifies files by name, sizes folders recursively, matches history entries and skips anything else', async () => {
    const tar = await file('20261207T125959Z-staging-pre-pull-files.tar.gz', 10);
    const sql = await file('20261208T100000Z-production-pre-push.sql.gz', 20);
    await file('20261209T000000Z-staging-pre-push-files/wp-content/a.txt', 3);
    await file('20261209T000000Z-staging-pre-push-files/wp-content/deep/b.txt', 4);
    // not backups: unknown names, a stray folder, a plain .sql.gz without the pre-push suffix
    await file('notes.txt', 5);
    await file('.DS_Store', 6);
    await file('random/inner.txt', 7);
    await file('20261209T000000Z-staging-pre-pull.sql.gz', 8);
    await file('20261210T000000Z-staging-pre-push-files.tar.gz', 9);

    await appendSyncHistory(
      dataDir,
      entry({
        id: 'sync_pull1',
        startedAt: '2026-12-07T12:59:58.000Z',
        backups: [{ kind: 'local-files', path: tar, description: '2 local file(s) that the pull overwrites or deletes' }],
      }),
    );

    const inv = await listSiteBackups(dataDir, site, { runtime: runtimeListing(() => Promise.resolve([])) });
    expect(inv.items.map((i) => i.id)).toEqual([
      '20261209T000000Z-staging-pre-push-files',
      '20261208T100000Z-production-pre-push.sql.gz',
      '20261207T125959Z-staging-pre-pull-files.tar.gz',
    ]);
    const [folder, dump, pulled] = inv.items;
    expect(folder).toEqual({
      id: '20261209T000000Z-staging-pre-push-files',
      kind: 'remote-files',
      at: '2026-12-09T00:00:00.000Z',
      envName: 'staging',
      envNameSource: 'file-name',
      direction: 'push',
      path: path.join(bdir, '20261209T000000Z-staging-pre-push-files'),
      sizeBytes: 7,
      state: 'present',
      verified: false,
    });
    // no history entry: still listed, env from the file name, no historyEntryId, name-only (not verified)
    expect(dump).toEqual({
      id: '20261208T100000Z-production-pre-push.sql.gz',
      kind: 'remote-db',
      at: '2026-12-08T10:00:00.000Z',
      envName: 'production',
      envNameSource: 'file-name',
      direction: 'push',
      path: sql,
      sizeBytes: 20,
      state: 'present',
      verified: false,
    });
    // matched: time, env and description from the history entry
    expect(pulled).toEqual({
      id: '20261207T125959Z-staging-pre-pull-files.tar.gz',
      kind: 'local-files',
      at: '2026-12-07T12:59:58.000Z',
      envName: 'staging',
      envNameSource: 'history',
      envId: 'env-stg',
      direction: 'pull',
      path: tar,
      sizeBytes: 10,
      state: 'present',
      verified: true,
      historyEntryId: 'sync_pull1',
      description: '2 local file(s) that the pull overwrites or deletes',
    });
    expect(inv.totalBytes).toBe(37);
  });

  it('reports a backup whose file is gone as missing (not an error), counted out of totalBytes', async () => {
    const kept = await file('20261207T125959Z-staging-pre-pull-files.tar.gz', 10);
    const gone = path.join(bdir, '20261201T080000Z-production-pre-push.sql.gz');
    const goneDir = path.join(bdir, '20261201T080000Z-production-pre-push-files');
    await appendSyncHistory(
      dataDir,
      entry({
        id: 'sync_push1',
        envId: PROD.id,
        envName: PROD.name,
        direction: 'push',
        status: 'failed',
        startedAt: '2026-12-01T08:00:00.000Z',
        backups: [
          { kind: 'remote-db', path: gone, description: 'production database before the push' },
          { kind: 'remote-files', path: goneDir, description: '3 remote file(s) that the push overwrites or deletes' },
          { kind: 'wpe-backup-point', name: 'bp-123', description: 'WP Engine backup point of acmeprod before the push' },
        ],
      }),
    );
    await appendSyncHistory(
      dataDir,
      entry({ id: 'sync_pull2', startedAt: '2026-12-07T12:59:58.000Z', backups: [{ kind: 'local-files', path: kept, description: 'files' }] }),
    );

    const inv = await listSiteBackups(dataDir, site, { runtime: runtimeListing(() => Promise.resolve([])) });
    expect(inv.items.map((i) => [i.id, i.state])).toEqual([
      ['20261207T125959Z-staging-pre-pull-files.tar.gz', 'present'],
      ['20261201T080000Z-production-pre-push-files', 'missing'],
      ['20261201T080000Z-production-pre-push.sql.gz', 'missing'],
    ]);
    const missing = inv.items.find((i) => i.kind === 'remote-db')!;
    expect(missing).toEqual({
      id: '20261201T080000Z-production-pre-push.sql.gz',
      kind: 'remote-db',
      at: '2026-12-01T08:00:00.000Z',
      envName: 'production',
      envNameSource: 'history',
      envId: 'env-prod',
      direction: 'push',
      path: gone,
      state: 'missing',
      verified: true,
      historyEntryId: 'sync_push1',
      description: 'production database before the push',
    });
    expect(missing).not.toHaveProperty('sizeBytes');
    // WP Engine backup points are not inventory items
    expect(inv.items.some((i) => i.id.includes('bp-123') || i.name === 'bp-123')).toBe(false);
    expect(inv.totalBytes).toBe(10);
  });

  it('leaves out history paths outside the backups folder (with a warning)', async () => {
    const outside = path.join(dir, 'elsewhere', '20261201T080000Z-production-pre-push.sql.gz');
    await appendSyncHistory(
      dataDir,
      entry({ id: 'sync_x', startedAt: '2026-12-01T08:00:00.000Z', backups: [{ kind: 'remote-db', path: outside, description: 'db' }] }),
    );
    const inv = await listSiteBackups(dataDir, site, { runtime: runtimeListing(() => Promise.resolve([])) });
    expect(inv.items).toEqual([]);
    expect(inv.warnings).toEqual([expect.stringContaining('outside')]);
  });
});

describe('listSiteBackups: local database snapshots', () => {
  it("lists only Navette's snapshots, at from the listing else the name, and a history snapshot gone from the listing as missing", async () => {
    await appendSyncHistory(
      dataDir,
      entry({
        id: 'sync_pullA',
        startedAt: '2026-12-05T09:00:00.000Z',
        backups: [{ kind: 'local-db-snapshot', name: 'navette-20261205T090001Z-pre-pull', description: 'Local database before the pull' }],
      }),
    );
    await appendSyncHistory(
      dataDir,
      entry({
        id: 'sync_pullB',
        startedAt: '2026-12-06T09:00:00.000Z',
        backups: [{ kind: 'local-db-snapshot', name: 'navette-20261206T090001Z-pre-pull', description: 'Local database before the pull' }],
      }),
    );
    const listing: DbSnapshotInfo[] = [
      { name: 'navette-20261206T090001Z-pre-pull', at: '2026-12-06T09:00:05.000Z', sizeBytes: 1000 },
      { name: 'navette-20261210120000', sizeBytes: 200 }, // `navette db snapshot` default name, no time in the listing
      { name: 'navette-php-20261211083000-ab12', at: '2026-12-11T08:30:02.000Z', sizeBytes: 300 },
      { name: 'acme_20261211110419', at: '2026-12-11T11:04:19.000Z', sizeBytes: 999 }, // DDEV's own default name: not Navette's
      { name: 'before-upgrade', sizeBytes: 999 },
    ];
    const inv = await listSiteBackups(dataDir, site, { runtime: runtimeListing(() => Promise.resolve(listing)) });
    expect(inv.warnings).toBeUndefined();
    expect(inv.items).toEqual([
      // no history entry (a runtime change, `navette db snapshot`): name-only
      {
        id: 'snapshot:navette-php-20261211083000-ab12',
        kind: 'local-db-snapshot',
        at: '2026-12-11T08:30:02.000Z',
        name: 'navette-php-20261211083000-ab12',
        sizeBytes: 300,
        state: 'present',
        verified: false,
      },
      // T175: `navette db snapshot`'s: the user's own
      {
        id: 'snapshot:navette-20261210120000',
        kind: 'local-db-snapshot',
        at: '2026-12-10T12:00:00.000Z',
        name: 'navette-20261210120000',
        sizeBytes: 200,
        state: 'present',
        verified: false,
        userMade: true,
      },
      {
        id: 'snapshot:navette-20261206T090001Z-pre-pull',
        kind: 'local-db-snapshot',
        at: '2026-12-06T09:00:00.000Z',
        envName: 'staging',
        envNameSource: 'history',
        envId: 'env-stg',
        direction: 'pull',
        name: 'navette-20261206T090001Z-pre-pull',
        sizeBytes: 1000,
        state: 'present',
        verified: true,
        historyEntryId: 'sync_pullB',
        description: 'Local database before the pull',
      },
      {
        id: 'snapshot:navette-20261205T090001Z-pre-pull',
        kind: 'local-db-snapshot',
        at: '2026-12-05T09:00:00.000Z',
        envName: 'staging',
        envNameSource: 'history',
        envId: 'env-stg',
        direction: 'pull',
        name: 'navette-20261205T090001Z-pre-pull',
        state: 'missing',
        verified: true,
        historyEntryId: 'sync_pullA',
        description: 'Local database before the pull',
      },
    ]);
    expect(inv.totalBytes).toBe(1500);
  });

  it('without a runtime: files only, no snapshot items (not even missing ones), snapshots not-listed and one warning', async () => {
    await file('20261208T100000Z-production-pre-push.sql.gz', 20);
    await appendSyncHistory(
      dataDir,
      entry({
        id: 'sync_pullA',
        startedAt: '2026-12-05T09:00:00.000Z',
        backups: [{ kind: 'local-db-snapshot', name: 'navette-20261205T090001Z-pre-pull', description: 'Local database before the pull' }],
      }),
    );
    const inv = await listSiteBackups(dataDir, site);
    expect(inv.items.map((i) => i.kind)).toEqual(['remote-db']);
    expect(inv.snapshots).toBe('not-listed');
    expect(inv).not.toHaveProperty('snapshotsErrorCode');
    expect(inv.warnings).toHaveLength(1);
    expect(inv.warnings![0]).toMatch(/snapshot/i);
    expect(inv.totalBytes).toBe(20);
  });

  it('when listing throws: snapshots unreachable, the history-named snapshots unknown (T170) and one warning naming the error', async () => {
    await file('20261208T100000Z-production-pre-push.sql.gz', 20);
    await appendSyncHistory(
      dataDir,
      entry({
        id: 'sync_pullA',
        startedAt: '2026-12-05T09:00:00.000Z',
        backups: [{ kind: 'local-db-snapshot', name: 'navette-20261205T090001Z-pre-pull', description: 'Local database before the pull' }],
      }),
    );
    const inv = await listSiteBackups(dataDir, site, { runtime: runtimeListing(() => Promise.reject(new Error('EACCES: permission denied'))) });
    expect(inv.items.map((i) => [i.kind, i.state])).toEqual([
      ['remote-db', 'present'],
      ['local-db-snapshot', 'unknown'],
    ]);
    expect(inv.snapshots).toBe('unreachable');
    expect(inv).not.toHaveProperty('snapshotsErrorCode'); // not a NavetteError: no code
    expect(inv.totalBytes).toBe(20);
    expect(inv.warnings).toEqual([expect.stringContaining('EACCES: permission denied')]);
  });
});

describe("listSiteBackups: what proves an item is this site's (T167)", () => {
  it("leaves out files another site id's history names (a removed site that had the same slug): not listed, not counted, one warning", async () => {
    // site-old (removed from the registry) had slug acme too: its history file is still there
    const oldDump = await file('20261201T080000Z-production-pre-push.sql.gz', 100);
    const oldFolder = path.join(bdir, '20261201T080000Z-production-pre-push-files');
    await file('20261201T080000Z-production-pre-push-files/wp-content/a.txt', 50);
    await appendSyncHistory(
      dataDir,
      entry({
        id: 'sync_old1',
        siteId: 'site-old',
        envId: 'env-old-prod',
        envName: 'production',
        direction: 'push',
        startedAt: '2026-12-01T08:00:00.000Z',
        backups: [
          { kind: 'remote-db', path: oldDump, description: 'production database before the push' },
          { kind: 'remote-files', path: oldFolder, description: '1 remote file(s) that the push overwrites or deletes' },
        ],
      }),
    );
    // read with the same parsing as readSyncHistory: a corrupt line is skipped, not fatal
    await appendFile(historyFile(dataDir, 'site-old'), '{not json\n');
    // a third site's history naming its own folder changes nothing here
    await appendSyncHistory(
      dataDir,
      entry({
        id: 'sync_beta1',
        siteId: 'site-beta',
        siteSlug: 'beta',
        startedAt: '2026-12-02T08:00:00.000Z',
        backups: [{ kind: 'remote-db', path: path.join(backupsDir(dataDir, 'beta'), '20261202T080000Z-staging-pre-push.sql.gz'), description: 'db' }],
      }),
    );
    // this site: one backup its history names, one leftover nobody's history names
    const tar = await file('20261207T125959Z-staging-pre-pull-files.tar.gz', 10);
    await file('20261209T000000Z-staging-pre-push.sql.gz', 20);
    await appendSyncHistory(
      dataDir,
      entry({ id: 'sync_pull1', startedAt: '2026-12-07T12:59:58.000Z', backups: [{ kind: 'local-files', path: tar, description: 'files' }] }),
    );

    const inv = await listSiteBackups(dataDir, site, { runtime: runtimeListing(() => Promise.resolve([])) });
    expect(inv.items.map((i) => [i.id, i.verified])).toEqual([
      ['20261209T000000Z-staging-pre-push.sql.gz', false],
      ['20261207T125959Z-staging-pre-pull-files.tar.gz', true],
    ]);
    expect(inv.totalBytes).toBe(30);
    expect(inv.warnings).toEqual([`2 backup(s) in ${bdir} belong to another site (removed, same slug): not listed`]);
  });

  it('a file or snapshot no history entry of this site names is name-only (verified false), even next to a cancelled entry of the same time', async () => {
    // a pull cancelled while tar was writing: the entry names no backup, the leftover archive is not proven
    await file('20261211T150000Z-staging-pre-pull-files.tar.gz', 10);
    await appendSyncHistory(dataDir, entry({ id: 'sync_cancelled', status: 'cancelled', startedAt: '2026-12-11T15:00:00.000Z', backups: [] }));
    const inv = await listSiteBackups(dataDir, site, {
      runtime: runtimeListing(() => Promise.resolve([{ name: 'navette-20261210120000', sizeBytes: 200 }])),
    });
    expect(inv.items).toEqual([
      expect.objectContaining({ id: '20261211T150000Z-staging-pre-pull-files.tar.gz', state: 'present', verified: false }),
      expect.objectContaining({ id: 'snapshot:navette-20261210120000', state: 'present', verified: false }),
    ]);
    for (const i of inv.items) expect(i).not.toHaveProperty('historyEntryId');
  });

  it("an unmatched file's environment is the sanitised name from the file name (envNameSource file-name), never resolved to an envId", async () => {
    // `QA 1` is written QA_1 in file names; an environment named exactly QA_1 is not picked either
    const qa = SiteSchema.parse({
      ...site,
      environments: [
        { id: 'env-qa', name: 'QA 1', host: { type: 'wpengine', install: 'acmeqa' } },
        { id: 'env-qa2', name: 'QA_1', host: { type: 'wpengine', install: 'acmeqa2' } },
      ],
    });
    const name = `${backupBaseName(new Date('2026-12-08T10:00:00.000Z'), 'QA 1', 'pre-push')}.sql.gz`;
    expect(name).toBe('20261208T100000Z-QA_1-pre-push.sql.gz');
    await file(name, 20);
    const inv = await listSiteBackups(dataDir, qa, { runtime: runtimeListing(() => Promise.resolve([])) });
    expect(inv.items).toHaveLength(1);
    expect(inv.items[0]).toMatchObject({ envName: 'QA_1', envNameSource: 'file-name', verified: false });
    expect(inv.items[0]).not.toHaveProperty('envId');
  });

  it('no environment named anywhere: neither envName nor envNameSource', async () => {
    const inv = await listSiteBackups(dataDir, site, {
      runtime: runtimeListing(() => Promise.resolve([{ name: 'navette-20261210120000', sizeBytes: 200 }])),
    });
    expect(inv.items).toHaveLength(1);
    expect(inv.items[0]).not.toHaveProperty('envName');
    expect(inv.items[0]).not.toHaveProperty('envNameSource');
  });

  it('a site folder that is gone: one warning, snapshots unreachable (SITE_ROOT_MISSING); the snapshots the history names are unknown, never missing (T170)', async () => {
    const away = path.join(dir, 'moved-away');
    const gone = SiteSchema.parse({ ...site, root: away, docroot: path.join(away, 'public') });
    await file('20261208T100000Z-production-pre-push.sql.gz', 20);
    await appendSyncHistory(
      dataDir,
      entry({
        id: 'sync_pullA',
        startedAt: '2026-12-05T09:00:00.000Z',
        backups: [{ kind: 'local-db-snapshot', name: 'navette-20261205T090001Z-pre-pull', description: 'Local database before the pull' }],
      }),
    );
    const runtime = new DdevRuntime({
      binaries: { ddev: '/nonexistent/ddev', docker: '/nonexistent/docker' },
      exec: () => Promise.reject(new Error('no process may run')),
    });
    const inv = await listSiteBackups(dataDir, gone, { runtime });
    expect(inv.snapshots).toBe('unreachable');
    expect(inv.snapshotsErrorCode).toBe('SITE_ROOT_MISSING');
    expect(inv.items).toEqual([
      expect.objectContaining({ kind: 'remote-db', state: 'present', sizeBytes: 20 }),
      {
        id: 'snapshot:navette-20261205T090001Z-pre-pull',
        kind: 'local-db-snapshot',
        at: '2026-12-05T09:00:00.000Z',
        envName: 'staging',
        envNameSource: 'history',
        envId: 'env-stg',
        direction: 'pull',
        name: 'navette-20261205T090001Z-pre-pull',
        state: 'unknown',
        verified: true,
        historyEntryId: 'sync_pullA',
        description: 'Local database before the pull',
      },
    ]);
    expect(inv.totalBytes).toBe(20);
    expect(inv.warnings).toEqual([`Local database snapshots could not be listed: The site folder ${away} was not found`]);
  });
});

describe('listSiteBackups: schema and engine round trip', () => {
  it('the result is zod-valid and survives a JSON round trip (IPC)', async () => {
    await file('20261208T100000Z-production-pre-push.sql.gz', 20);
    const inv = await listSiteBackups(dataDir, site);
    expect(BackupInventorySchema.parse(JSON.parse(JSON.stringify(inv)))).toEqual(inv);
    for (const item of inv.items) expect(BackupItemSchema.safeParse(item).success).toBe(true);
    expect(BackupInventorySchema.safeParse({ ...inv, items: [{ ...inv.items[0], kind: 'wpe-backup-point' }] }).success).toBe(false);
    expect(BackupInventorySchema.safeParse({ ...inv, items: [{ ...inv.items[0], state: 'gone' }] }).success).toBe(false);
    expect(BackupInventorySchema.safeParse({ ...inv, items: [{ ...inv.items[0], state: 'unknown' }] }).success).toBe(true);
    // snapshots is required, one of listed / not-listed / unreachable
    const { snapshots: _snapshots, ...noStatus } = inv;
    expect(BackupInventorySchema.safeParse(noStatus).success).toBe(false);
    expect(BackupInventorySchema.safeParse({ ...inv, snapshots: 'gone' }).success).toBe(false);
    // verified is required; envNameSource is history or file-name only
    const { verified: _verified, ...unverified } = inv.items[0]!;
    expect(BackupItemSchema.safeParse(unverified).success).toBe(false);
    expect(BackupItemSchema.safeParse({ ...inv.items[0], envNameSource: 'guess' }).success).toBe(false);
  });

  it('lists the backups a real pull and push wrote, each matched to its history entry', async () => {
    const local = new FakeLocal(site, site.docroot);
    const transport = new FakeTransport();
    const deps = (env: typeof STG | typeof PROD): SyncDeps => ({
      site,
      env: site.environments.find((e) => e.id === env.id)!,
      local,
      dataDir,
      transport,
      httpStatus: () => Promise.resolve(200),
    });
    const pull = await planSync(
      { siteId: site.id, envId: STG.id, direction: 'pull', files: { paths: [], delete: true }, db: { mode: 'full' } },
      deps(STG),
      createTestContext(),
    );
    await executeSync(pull, createTestContext(), deps(STG));
    const push = await planSync(
      { siteId: site.id, envId: PROD.id, direction: 'push', files: { paths: [], delete: true }, db: { mode: 'full' } },
      deps(PROD),
      createTestContext(),
    );
    await executeSync(push, createTestContext(), { ...deps(PROD), confirmation: 'acmeprod' });

    const inv = await listSiteBackups(dataDir, site, { runtime: { localTarget: () => local } });
    const byKind = Object.fromEntries(inv.items.map((i) => [i.kind, i]));
    expect(Object.keys(byKind).sort()).toEqual(['local-db-snapshot', 'local-files', 'remote-db', 'remote-files']);
    for (const item of inv.items) expect(item).toMatchObject({ historyEntryId: expect.stringMatching(/^sync/), verified: true, envNameSource: 'history' });
    expect(byKind['local-files']).toMatchObject({ state: 'present', envName: 'staging', direction: 'pull' });
    expect(byKind['local-db-snapshot']).toMatchObject({ state: 'present', name: expect.stringMatching(/^navette-\d{8}T\d{6}Z-pre-pull$/) });
    expect(byKind['remote-db']).toMatchObject({ state: 'present', envName: 'production', direction: 'push' });
    // the fake transport never writes the downloaded folder: the history still names it, so it is missing
    expect(byKind['remote-files']).toMatchObject({ state: 'missing', envName: 'production', direction: 'push' });
    expect(inv.items.every((i) => i.path === undefined || i.path.startsWith(bdir + path.sep))).toBe(true);
  });
});

describe("listSiteBackups: another site id's history (T170)", () => {
  const OLD_DUMP = '20261201T080000Z-production-pre-push.sql.gz';
  /** This site: one backup its history names (verified), one file nobody's readable history names. */
  async function ownBackups(): Promise<void> {
    const tar = await file('20261207T125959Z-staging-pre-pull-files.tar.gz', 10);
    await file('20261209T000000Z-staging-pre-push.sql.gz', 20);
    await appendSyncHistory(
      dataDir,
      entry({ id: 'sync_pull1', startedAt: '2026-12-07T12:59:58.000Z', backups: [{ kind: 'local-files', path: tar, description: 'files' }] }),
    );
  }
  const oldEntry = (p: string): SyncHistoryEntry =>
    entry({
      id: 'sync_old1',
      siteId: 'site-old',
      envId: 'env-old-prod',
      envName: 'production',
      direction: 'push',
      startedAt: '2026-12-01T08:00:00.000Z',
      backups: [{ kind: 'remote-db', path: p, description: 'production database before the push' }],
    });

  it('matches on the place in the backups folder (backups/<slug>/<name>): a path written through another spelling of the data folder (a symlink) is still that site\'s', async () => {
    await file(OLD_DUMP, 100);
    const linked = path.join(dir, 'data-link');
    await symlink(dataDir, linked);
    await appendSyncHistory(dataDir, oldEntry(path.join(backupsDir(linked, site.slug), OLD_DUMP)));
    await ownBackups();
    const inv = await listSiteBackups(dataDir, site, { runtime: runtimeListing(() => Promise.resolve([])) });
    expect(inv.items.map((i) => i.id)).toEqual(['20261209T000000Z-staging-pre-push.sql.gz', '20261207T125959Z-staging-pre-pull-files.tar.gz']);
    expect(inv.totalBytes).toBe(30);
    expect(inv.warnings).toEqual([`1 backup(s) in ${bdir} belong to another site (removed, same slug): not listed`]);
  });

  it('fails closed: when another history file cannot be read, the unmatched files are not listed (one warning); verified ones are', async () => {
    await ownBackups();
    await mkdir(historyFile(dataDir, 'site-zzz')); // a history "file" that can't be read
    const inv = await listSiteBackups(dataDir, site, { runtime: runtimeListing(() => Promise.resolve([])) });
    expect(inv.items.map((i) => [i.id, i.verified])).toEqual([['20261207T125959Z-staging-pre-pull-files.tar.gz', true]]);
    expect(inv.totalBytes).toBe(10);
    expect(inv.warnings).toEqual(["1 unmatched backup(s) not listed: another site's sync history could not be read"]);
  });

  it('fails closed on a corrupt line of another history that names an unmatched file; a corrupt line naming none changes nothing', async () => {
    await ownBackups();
    await mkdir(path.dirname(historyFile(dataDir, 'site-old')), { recursive: true });
    const cut = JSON.stringify(oldEntry(path.join(bdir, '20261209T000000Z-staging-pre-push.sql.gz'))).slice(0, -40);
    await appendFile(historyFile(dataDir, 'site-old'), `{not json\n${cut}\n`);
    const inv = await listSiteBackups(dataDir, site, { runtime: runtimeListing(() => Promise.resolve([])) });
    expect(inv.items.map((i) => i.id)).toEqual(['20261207T125959Z-staging-pre-pull-files.tar.gz']);
    expect(inv.warnings).toEqual(["1 unmatched backup(s) not listed: another site's sync history could not be read"]);
  });

  it('reads no further once every unmatched file is found, and parses only the lines that may name one', async () => {
    await file(OLD_DUMP, 100);
    await appendSyncHistory(dataDir, oldEntry(path.join(bdir, OLD_DUMP)));
    await appendSyncHistory(
      dataDir,
      entry({
        id: 'sync_beta1',
        siteId: 'site-beta',
        siteSlug: 'beta',
        startedAt: '2026-12-02T08:00:00.000Z',
        backups: [{ kind: 'remote-db', path: path.join(backupsDir(dataDir, 'beta'), '20261202T080000Z-staging-pre-push.sql.gz'), description: 'db' }],
      }),
    );
    await mkdir(historyFile(dataDir, 'site-zzz')); // after site-old: never reached
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const inv = await listSiteBackups(dataDir, site, { runtime: runtimeListing(() => Promise.resolve([])) });
      expect(inv.items).toEqual([]);
      expect(inv.warnings).toEqual([`1 backup(s) in ${bdir} belong to another site (removed, same slug): not listed`]);
      expect(parse.mock.calls.filter(([text]) => String(text).includes('sync_beta1'))).toEqual([]);
      expect(parse.mock.calls.filter(([text]) => String(text).includes('sync_old1'))).toHaveLength(1);
    } finally {
      parse.mockRestore();
    }
  });
});

describe('listSiteBackups: verified means the history path holds what the history says (T170)', () => {
  const NOT_REGULAR = '4 backup(s) named in the sync history are not a regular backup file or folder: not verified';

  it('a symlink, a file where the history says a folder, a nested path, a name of another kind: name-only, never verified, one warning', async () => {
    const elsewhere = path.join(dir, 'elsewhere.sql.gz');
    await writeFile(elsewhere, Buffer.alloc(100, 1));
    await mkdir(bdir, { recursive: true });
    const link = path.join(bdir, '20261201T080000Z-production-pre-push.sql.gz');
    await symlink(elsewhere, link);
    const notFolder = await file('20261202T080000Z-production-pre-push-files', 10);
    const nested = await file('sub/20261203T080000Z-production-pre-push.sql.gz', 30);
    const otherKind = await file('20261204T080000Z-production-pre-push.sql.gz', 20);
    await appendSyncHistory(
      dataDir,
      entry({
        id: 'sync_push1',
        envId: PROD.id,
        envName: PROD.name,
        direction: 'push',
        startedAt: '2026-12-05T08:00:00.000Z',
        backups: [
          { kind: 'remote-db', path: link, description: 'db' },
          { kind: 'remote-files', path: notFolder, description: 'files' },
          { kind: 'remote-db', path: nested, description: 'db' },
          { kind: 'local-files', path: otherKind, description: 'files' },
        ],
      }),
    );
    const inv = await listSiteBackups(dataDir, site, { runtime: runtimeListing(() => Promise.resolve([])) });
    expect(inv.warnings).toEqual([NOT_REGULAR]);
    const byId = Object.fromEntries(inv.items.map((i) => [i.id, i]));
    expect(Object.keys(byId).sort()).toEqual([
      '20261201T080000Z-production-pre-push.sql.gz',
      '20261202T080000Z-production-pre-push-files',
      '20261204T080000Z-production-pre-push.sql.gz',
      path.join('sub', '20261203T080000Z-production-pre-push.sql.gz'),
    ]);
    for (const i of inv.items) {
      expect(i).toMatchObject({ state: 'present', verified: false });
      for (const k of ['historyEntryId', 'envId', 'description']) expect(i).not.toHaveProperty(k);
      expect(i.envNameSource).not.toBe('history');
    }
    // the link is not followed: no size; the scanned file of another kind keeps its own kind and size
    expect(byId['20261201T080000Z-production-pre-push.sql.gz']).toEqual({
      id: '20261201T080000Z-production-pre-push.sql.gz',
      kind: 'remote-db',
      at: '2026-12-01T08:00:00.000Z',
      envName: 'production',
      envNameSource: 'file-name',
      direction: 'push',
      path: link,
      state: 'present',
      verified: false,
    });
    expect(byId['20261202T080000Z-production-pre-push-files']).not.toHaveProperty('sizeBytes');
    expect(byId[path.join('sub', '20261203T080000Z-production-pre-push.sql.gz')]).not.toHaveProperty('sizeBytes');
    expect(byId['20261204T080000Z-production-pre-push.sql.gz']).toMatchObject({ kind: 'remote-db', sizeBytes: 20 });
    expect(inv.totalBytes).toBe(20);
  });

  it('a history path spelled with another case (macOS disks are case-insensitive) is the scanned file: one item, counted once, newest entry wins', async () => {
    const real = await file('20261207T125959Z-staging-pre-pull-files.tar.gz', 10);
    const variant = path.join(bdir, '20261207T125959Z-STAGING-pre-pull-files.tar.gz');
    await appendSyncHistory(dataDir, entry({ id: 'sync_a', startedAt: '2026-12-07T12:59:50.000Z', backups: [{ kind: 'local-files', path: real, description: 'a' }] }));
    await appendSyncHistory(dataDir, entry({ id: 'sync_b', startedAt: '2026-12-07T12:59:58.000Z', backups: [{ kind: 'local-files', path: variant, description: 'b' }] }));
    const caseInsensitive = await lstat(variant).then(
      () => true,
      () => false,
    );
    const inv = await listSiteBackups(dataDir, site, { runtime: runtimeListing(() => Promise.resolve([])) });
    if (caseInsensitive) {
      expect(inv.items).toEqual([
        expect.objectContaining({ id: '20261207T125959Z-staging-pre-pull-files.tar.gz', path: real, sizeBytes: 10, state: 'present', verified: true, historyEntryId: 'sync_b' }),
      ]);
      expect(inv.warnings).toBeUndefined();
    } else {
      // a case-sensitive disk: another name, gone
      expect(inv.items.map((i) => [i.id, i.state, i.historyEntryId])).toEqual([
        ['20261207T125959Z-STAGING-pre-pull-files.tar.gz', 'missing', 'sync_b'],
        ['20261207T125959Z-staging-pre-pull-files.tar.gz', 'present', 'sync_a'],
      ]);
    }
    expect(inv.totalBytes).toBe(10);
  });
});

describe("listSiteBackups: this site's history written through another spelling of the data folder (T172)", () => {
  const TAR = '20261207T125959Z-staging-pre-pull-files.tar.gz';

  it('a history path through a symlink to the data folder still verifies the backup (and the other way round)', async () => {
    await file(TAR, 10);
    const linked = path.join(dir, 'data-link');
    await symlink(dataDir, linked);
    await appendSyncHistory(
      dataDir,
      entry({ id: 'sync_pull1', startedAt: '2026-12-07T12:59:58.000Z', backups: [{ kind: 'local-files', path: path.join(backupsDir(linked, site.slug), TAR), description: 'files' }] }),
    );
    for (const through of [dataDir, linked]) {
      const inv = await listSiteBackups(through, site, { runtime: runtimeListing(() => Promise.resolve([])) });
      expect(inv.items).toEqual([
        expect.objectContaining({ id: TAR, path: path.join(backupsDir(through, site.slug), TAR), sizeBytes: 10, state: 'present', verified: true, historyEntryId: 'sync_pull1' }),
      ]);
      expect(inv.warnings).toBeUndefined();
    }
  });

  it('does not loosen verified: another folder named like a backups folder stays outside; a missing file through the link is missing', async () => {
    await file(TAR, 10);
    const other = path.join(dir, 'other', 'backups', site.slug);
    await mkdir(other, { recursive: true });
    await writeFile(path.join(other, TAR), Buffer.alloc(10, 1));
    const linked = path.join(dir, 'data-link');
    await symlink(dataDir, linked);
    const gone = '20261206T000000Z-staging-pre-pull-files.tar.gz';
    await appendSyncHistory(
      dataDir,
      entry({
        id: 'sync_pull1',
        startedAt: '2026-12-07T12:59:58.000Z',
        backups: [
          { kind: 'local-files', path: path.join(other, TAR), description: 'files' },
          { kind: 'local-files', path: path.join(backupsDir(linked, site.slug), gone), description: 'files' },
        ],
      }),
    );
    const inv = await listSiteBackups(dataDir, site, { runtime: runtimeListing(() => Promise.resolve([])) });
    expect(inv.items.map((i) => [i.id, i.state, i.verified])).toEqual([
      [TAR, 'present', false],
      [gone, 'missing', true],
    ]);
    expect(inv.warnings).toEqual([`1 backup(s) named in the sync history are outside ${path.resolve(bdir)}: not listed`]);
  });
});
