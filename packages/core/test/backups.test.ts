import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendSyncHistory,
  BackupInventorySchema,
  BackupItemSchema,
  backupsDir,
  executeSync,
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
    expect(inv).toEqual({ siteId: site.id, totalBytes: 0, items: [] });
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
      direction: 'push',
      path: path.join(bdir, '20261209T000000Z-staging-pre-push-files'),
      sizeBytes: 7,
      state: 'present',
    });
    // no history entry: still listed, env from the file name, no historyEntryId
    expect(dump).toEqual({
      id: '20261208T100000Z-production-pre-push.sql.gz',
      kind: 'remote-db',
      at: '2026-12-08T10:00:00.000Z',
      envName: 'production',
      direction: 'push',
      path: sql,
      sizeBytes: 20,
      state: 'present',
    });
    // matched: time, env and description from the history entry
    expect(pulled).toEqual({
      id: '20261207T125959Z-staging-pre-pull-files.tar.gz',
      kind: 'local-files',
      at: '2026-12-07T12:59:58.000Z',
      envName: 'staging',
      envId: 'env-stg',
      direction: 'pull',
      path: tar,
      sizeBytes: 10,
      state: 'present',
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
      envId: 'env-prod',
      direction: 'push',
      path: gone,
      state: 'missing',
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
      { id: 'snapshot:navette-php-20261211083000-ab12', kind: 'local-db-snapshot', at: '2026-12-11T08:30:02.000Z', name: 'navette-php-20261211083000-ab12', sizeBytes: 300, state: 'present' },
      { id: 'snapshot:navette-20261210120000', kind: 'local-db-snapshot', at: '2026-12-10T12:00:00.000Z', name: 'navette-20261210120000', sizeBytes: 200, state: 'present' },
      {
        id: 'snapshot:navette-20261206T090001Z-pre-pull',
        kind: 'local-db-snapshot',
        at: '2026-12-06T09:00:00.000Z',
        envName: 'staging',
        envId: 'env-stg',
        direction: 'pull',
        name: 'navette-20261206T090001Z-pre-pull',
        sizeBytes: 1000,
        state: 'present',
        historyEntryId: 'sync_pullB',
        description: 'Local database before the pull',
      },
      {
        id: 'snapshot:navette-20261205T090001Z-pre-pull',
        kind: 'local-db-snapshot',
        at: '2026-12-05T09:00:00.000Z',
        envName: 'staging',
        envId: 'env-stg',
        direction: 'pull',
        name: 'navette-20261205T090001Z-pre-pull',
        state: 'missing',
        historyEntryId: 'sync_pullA',
        description: 'Local database before the pull',
      },
    ]);
    expect(inv.totalBytes).toBe(1500);
  });

  it('without a runtime: files only, no snapshot items (not even missing ones) and one warning', async () => {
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
    expect(inv.warnings).toHaveLength(1);
    expect(inv.warnings![0]).toMatch(/snapshot/i);
    expect(inv.totalBytes).toBe(20);
  });

  it('when listing throws: files only, no snapshot items and one warning naming the error', async () => {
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
    expect(inv.items.map((i) => i.kind)).toEqual(['remote-db']);
    expect(inv.warnings).toEqual([expect.stringContaining('EACCES: permission denied')]);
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
    for (const item of inv.items) expect(item.historyEntryId).toMatch(/^sync/);
    expect(byKind['local-files']).toMatchObject({ state: 'present', envName: 'staging', direction: 'pull' });
    expect(byKind['local-db-snapshot']).toMatchObject({ state: 'present', name: expect.stringMatching(/^navette-\d{8}T\d{6}Z-pre-pull$/) });
    expect(byKind['remote-db']).toMatchObject({ state: 'present', envName: 'production', direction: 'push' });
    // the fake transport never writes the downloaded folder: the history still names it, so it is missing
    expect(byKind['remote-files']).toMatchObject({ state: 'missing', envName: 'production', direction: 'push' });
    expect(inv.items.every((i) => i.path === undefined || i.path.startsWith(bdir + path.sep))).toBe(true);
  });
});
