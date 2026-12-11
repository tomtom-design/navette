/*
 * T173: a restore of local backups (engine T133: `navette backups restore`, `navette db restore`) is recorded in the
 * site's sync history with `kind: 'restore'`, `direction: 'pull'` and the restored pull's environment (`local` when
 * there is none). The desktop shows it as "Restored local backup", never as a pull, and the environment cards' "Pulled …"
 * / "Pushed …" ignore it. Core's kind is used as it is (historyEntryKind); an entry without kind is a pull or push.
 */
import { rm } from 'node:fs/promises';
import path from 'node:path';
import type { Site, SyncHistoryEntry } from '@navette/core';
import { afterEach, describe, expect, it } from 'vitest';
import { DemoSync } from '../src/main/service/demo/sync.js';
import { lastSyncByEnv, recentSyncs } from '../src/shared/recent-syncs.js';
import type { SyncHistoryItem } from '../src/shared/types.js';
import { createFixture, createTestService, siteInput, wpeEnv } from './helpers.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

const PROD = wpeEnv('env_prod', 'production', 'acmeprod', { url: 'https://acme.example' });
const STG = wpeEnv('env_stg', 'staging', 'acmestg');

function entry(id: string, endedAt: string, extra: Partial<SyncHistoryEntry> = {}): SyncHistoryEntry {
  return {
    id,
    planId: `plan_${id}`,
    jobId: `job_${id}`,
    siteId: 'site_acme',
    siteSlug: 'acme',
    envId: 'env_stg',
    envName: 'staging',
    direction: 'pull',
    status: 'succeeded',
    startedAt: endedAt,
    endedAt,
    durationMs: 1000,
    files: { paths: ['wp-content'], delete: false },
    db: { mode: 'full', tables: 12 },
    backups: [],
    warnings: [],
    ...extra,
  };
}

/** What core's runRestore writes (packages/core/src/sync/restore.ts): pre-restore backups, no `db`, files counts. */
const restoreOf = (id: string, endedAt: string, extra: Partial<SyncHistoryEntry> = {}): SyncHistoryEntry =>
  entry(id, endedAt, {
    kind: 'restore',
    db: undefined,
    files: { paths: [], delete: false, counts: { add: 0, update: 3, delete: 0, dirsAdded: 0, dirsDeleted: 0 } },
    backups: [
      { kind: 'local-db-snapshot', name: 'navette-20261209T100000Z-pre-restore', description: 'Local database before the restore' },
      { kind: 'local-files', path: '/data/backups/acme/20261209T100000Z-local-pre-restore-files.tar.gz', description: '3 local file(s) that the restore overwrites or removes' },
    ],
    ...extra,
  });

async function service(entries: SyncHistoryEntry[]) {
  const t = await createTestService({
    sites: (fx) => [siteInput(fx, 'acme', [PROD, STG])],
    sync: (demo) => Object.assign(demo, { history: () => Promise.resolve(entries) }),
  });
  cleanup.push(() => rm(t.fx.base, { recursive: true, force: true }));
  return t;
}

describe('T173: restore entries in the site history', () => {
  it('main maps core’s kind `restore` to a restore row (what it restored), never a pull with backups', async () => {
    const t = await service([
      restoreOf('sync_restore', '2026-12-09T10:00:00.000Z'),
      restoreOf('sync_dbrestore', '2026-12-08T10:00:00.000Z', { envId: 'local', envName: 'local', files: undefined, jobId: undefined }),
      entry('sync_pull', '2026-12-07T10:00:00.000Z'),
    ]);
    const [restore, dbRestore, pull] = await t.service.sync.history('site_acme');
    expect(restore).toMatchObject({ id: 'sync_restore', kind: 'restore', direction: 'pull', envId: 'env_stg', envName: 'staging', scope: { files: true, db: true }, jobId: 'job_sync_restore' });
    // Its backups are the restore's own (pre-restore): not offered as the pull's (Show Backups, Reveal).
    expect(restore).not.toHaveProperty('backups');
    expect(dbRestore).toMatchObject({ id: 'sync_dbrestore', kind: 'restore', envId: 'local', scope: { files: false, db: true } });
    // An entry without kind (every pull and push before T133, and since): no kind, as before.
    // (A restore on the remote, engine T136: see the next test.)
    expect(pull).not.toHaveProperty('kind');
    expect(pull).toMatchObject({ id: 'sync_pull', direction: 'pull', scope: { files: true, db: true } });
  });

  it('a restore on the remote (engine T136: direction push, `db` / `files` like a push) keeps its direction and what it restored', async () => {
    const t = await service([
      entry('sync_rr', '2026-12-10T10:00:00.000Z', {
        kind: 'restore',
        direction: 'push',
        backups: [
          { kind: 'remote-db', path: '/data/backups/acme/20261210T100000Z-staging-pre-restore.sql.gz', description: 'staging database before the restore' },
          { kind: 'remote-files', path: '/data/backups/acme/20261210T100000Z-staging-pre-restore-files', description: '2 remote file(s)' },
        ],
      }),
      entry('sync_rf', '2026-12-09T10:00:00.000Z', { kind: 'restore', direction: 'push', db: undefined, backups: [] }),
    ]);
    const [both, filesOnly] = await t.service.sync.history('site_acme');
    expect(both).toMatchObject({ kind: 'restore', direction: 'push', envId: 'env_stg', scope: { files: true, db: true } });
    expect(both).not.toHaveProperty('backups');
    expect(filesOnly).toMatchObject({ kind: 'restore', direction: 'push', scope: { files: true, db: false } });
  });

  it('Recent Syncs lists it as its own row kind', () => {
    const items: SyncHistoryItem[] = [
      { id: 'r', siteId: 'site_acme', envId: 'env_stg', envName: 'staging', direction: 'pull', at: '2026-12-09T10:00:00.000Z', status: 'succeeded', source: 'navette', kind: 'restore' },
      { id: 'p', siteId: 'site_acme', envId: 'env_stg', envName: 'staging', direction: 'pull', at: '2026-12-07T10:00:00.000Z', status: 'succeeded', source: 'navette' },
    ];
    expect(recentSyncs(items, undefined).rows.map((r) => `${r.kind}:${r.key}`)).toEqual(['restore:h:r', 'sync:h:p']);
  });

  it('the environment cards’ last pull or push ignores restores and git deploys', () => {
    const base = { siteId: 'site_acme', source: 'navette' as const, status: 'succeeded' as const };
    const history: SyncHistoryItem[] = [
      { ...base, id: 'restore', envId: 'env_stg', envName: 'staging', direction: 'pull', at: '2026-12-09T10:00:00.000Z', kind: 'restore' },
      { ...base, id: 'local-restore', envId: 'local', envName: 'local', direction: 'pull', at: '2026-12-09T09:00:00.000Z', kind: 'restore' },
      { ...base, id: 'deploy', envId: 'env_prod', envName: 'production', direction: 'push', at: '2026-12-08T10:00:00.000Z', kind: 'deploy', deploy: { mode: 'push', repo: 'o/r', branch: 'main', sha: 'abc1234' } },
      { ...base, id: 'pull', envId: 'env_stg', envName: 'staging', direction: 'pull', at: '2026-12-07T10:00:00.000Z' },
      { ...base, id: 'push', envId: 'env_prod', envName: 'production', direction: 'push', at: '2026-12-06T10:00:00.000Z' },
    ];
    const last = lastSyncByEnv(history);
    expect(Object.fromEntries(Object.entries(last).map(([k, v]) => [k, v.id]))).toEqual({ env_stg: 'pull', env_prod: 'push' });
    // Engine T136: a restore on the remote (direction push) is not the card's "Pushed …" either.
    const remote: SyncHistoryItem = { ...base, id: 'remote-restore', envId: 'env_prod', envName: 'production', direction: 'push', at: '2026-12-10T10:00:00.000Z', kind: 'restore' };
    expect(lastSyncByEnv([remote, ...history]).env_prod?.id).toBe('push');
    expect(lastSyncByEnv([remote])).toEqual({});
    expect(lastSyncByEnv([history[0]!])).toEqual({});
    expect(lastSyncByEnv(undefined)).toEqual({});
  });
});

describe('T173: the demo’s past history has a restore (scratch data dir only)', () => {
  it('a restore of the pull’s backups, newer than the pull, with core’s fields', async () => {
    const fx = await createFixture();
    cleanup.push(() => rm(fx.base, { recursive: true, force: true }));
    const now = Date.UTC(2026, 11, 11, 12, 0, 0);
    const demo = new DemoSync({ speed: 0, now: () => now, dataDir: fx.dataDir, home: path.join(fx.base, 'home'), env: {} });
    const history = await demo.history(siteInput(fx, 'acme', [PROD, STG]) as Site, 50);
    const restores = history.filter((h) => h.kind === 'restore');
    expect(restores).toHaveLength(1);
    const [restore] = restores;
    const pull = history.find((h) => h.kind === undefined && h.direction === 'pull')!;
    expect(restore).toMatchObject({ direction: 'pull', envId: pull.envId, envName: pull.envName, status: 'succeeded' });
    expect(Date.parse(restore!.endedAt)).toBeGreaterThan(Date.parse(pull.endedAt));
    expect(restore!.backups.map((b) => b.kind)).toEqual(['local-db-snapshot', 'local-files']);
    expect(restore!.backups[0]!.name).toMatch(/^navette-\d{8}T\d{6}Z-pre-restore$/);
    expect(path.basename(restore!.backups[1]!.path!)).toMatch(/^\d{8}T\d{6}Z-local-pre-restore-files\.tar\.gz$/);
    // Newest first, as core's history is read.
    expect(history.map((h) => Date.parse(h.endedAt))).toEqual([...history.map((h) => Date.parse(h.endedAt))].sort((a, b) => b - a));
  });

  it('through the service: a restore row, and the staging card still says when it was last pulled', async () => {
    const t = await createTestService({ sites: (fx) => [siteInput(fx, 'acme', [PROD, STG])], running: ['site_acme'], demoSyncDataDir: true });
    cleanup.push(() => rm(t.fx.base, { recursive: true, force: true }));
    const rows = await t.service.sync.history('site_acme');
    const restore = rows.find((r) => r.kind === 'restore');
    expect(restore).toMatchObject({ direction: 'pull', envId: 'env_stg' });
    expect(lastSyncByEnv(rows).env_stg).toMatchObject({ direction: 'pull' });
    expect(lastSyncByEnv(rows).env_stg?.kind).toBeUndefined();
  });
});
