import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendSyncHistory, BackupInventorySchema, backupsDir, DbSnapshotInfoSchema, SiteRegistry } from '@navette/core';
import type { Site, SyncHistoryEntry } from '@navette/core';
import { runCli } from '../src/program.js';
import type { CliIO } from '../src/io.js';

// Scratch data dir only (NAVETTE_DATA_DIR = a mkdtemp folder): the real Navette data folder is never read.
let dir: string;
let dataDir: string;
let acme: Site;
let beta: Site;

function memoryIO(): CliIO & { stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    env: { NAVETTE_DATA_DIR: dataDir },
    stdout: () => out.join('\n'),
    stderr: () => err.join('\n'),
  };
}

async function put(p: string, bytes: number, mtime?: string): Promise<string> {
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, Buffer.alloc(bytes, 1));
  if (mtime) await utimes(p, new Date(mtime), new Date(mtime));
  return p;
}

function entry(site: Site, over: Partial<SyncHistoryEntry> & Pick<SyncHistoryEntry, 'id' | 'startedAt' | 'backups'>): SyncHistoryEntry {
  return {
    planId: `plan-${over.id}`,
    siteId: site.id,
    siteSlug: site.slug,
    envId: site.environments[0]!.id,
    envName: site.environments[0]!.name,
    direction: 'pull',
    status: 'succeeded',
    endedAt: over.startedAt,
    durationMs: 1500,
    warnings: [],
    ...over,
  };
}

async function addSite(registry: SiteRegistry, slug: string): Promise<Site> {
  const root = path.join(dir, slug);
  const docroot = path.join(root, 'public');
  await mkdir(docroot, { recursive: true });
  return registry.addSite({
    slug,
    name: slug,
    root,
    docroot,
    localUrl: `https://${slug}.ddev.site:8443`,
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mariadb', version: '11.8' }, webserver: 'nginx-fpm' },
    environments: [{ name: 'staging', host: { type: 'wpengine', install: `${slug}stg` } }],
  });
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-backups-cli-'));
  dataDir = path.join(dir, 'data');
  const registry = new SiteRegistry({ dataDir });
  acme = await addSite(registry, 'acme');
  beta = await addSite(registry, 'beta');

  const bdir = backupsDir(dataDir, 'acme');
  const tar = await put(path.join(bdir, '20261207T125959Z-staging-pre-pull-files.tar.gz'), 2048);
  await put(path.join(bdir, '20261208T100000Z-staging-pre-push.sql.gz'), 1024);
  const snapDir = path.join(acme.root, '.ddev', 'db_snapshots');
  await put(path.join(snapDir, 'navette-20261207T125959Z-pre-pull-mariadb_11.8.zst'), 4096, '2026-12-07T13:00:01.000Z');
  await put(path.join(snapDir, 'acme_20261211110419-mariadb_11.8.zst'), 512, '2026-12-11T11:04:20.000Z');
  // appended in time order (the history file is chronological)
  await appendSyncHistory(
    dataDir,
    entry(acme, {
      id: 'sync_push0',
      direction: 'push',
      status: 'failed',
      startedAt: '2026-12-01T08:00:00.000Z',
      backups: [
        { kind: 'remote-db', path: path.join(bdir, '20261201T080000Z-staging-pre-push.sql.gz'), description: 'staging database before the push' },
        { kind: 'wpe-backup-point', name: 'bp-777', description: 'WP Engine backup point of acmestg before the push' },
      ],
    }),
  );
  await appendSyncHistory(
    dataDir,
    entry(acme, {
      id: 'sync_pull1',
      startedAt: '2026-12-07T12:59:58.000Z',
      backups: [
        { kind: 'local-db-snapshot', name: 'navette-20261207T125959Z-pre-pull', description: 'Local database before the pull' },
        { kind: 'local-files', path: tar, description: '2 local file(s) that the pull overwrites or deletes' },
      ],
    }),
  );

  await put(path.join(backupsDir(dataDir, 'beta'), '20261209T000000Z-staging-pre-push.sql.gz'), 3000);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('navette backups list', () => {
  it('prints when, kind, env, size, verified and path (snapshot name), missing ones as missing, then the total', async () => {
    const io = memoryIO();
    expect(await runCli(['backups', 'list', 'acme'], io)).toBe(0);
    const lines = io.stdout().split('\n');
    expect(lines[0]).toMatch(/^WHEN\s+KIND\s+ENV\s+SIZE\s+VERIFIED\s+PATH$/);
    const rows = lines.slice(2, 6);
    // no history entry names it: env from the file name, name only
    expect(rows[0]).toMatch(
      /^2026-12-08 10:00:00\s+remote-db\s+staging \(file name\)\s+1\.0 KB\s+name only\s+\S.*20261208T100000Z-staging-pre-push\.sql\.gz$/,
    );
    // same sync, same time: ordered by id
    expect(rows[1]).toMatch(/^2026-12-07 12:59:58\s+local-files\s+staging\s+2\.0 KB\s+yes\s+\S.*20261207T125959Z-staging-pre-pull-files\.tar\.gz$/);
    expect(rows[2]).toMatch(/^2026-12-07 12:59:58\s+local-db-snapshot\s+staging\s+4\.0 KB\s+yes\s+navette-20261207T125959Z-pre-pull$/);
    expect(rows[3]).toMatch(/^2026-12-01 08:00:00\s+remote-db\s+staging\s+missing\s+yes\s+\S.*20261201T080000Z-staging-pre-push\.sql\.gz$/);
    // the legend right under the table, then the total
    expect(lines[6]).toBe('name only: no sync history entry names it; restore and cleanup ask before using it');
    expect(io.stdout()).not.toContain('acme_20261211110419'); // DDEV's own snapshot: not Navette's backup
    expect(io.stdout()).not.toContain('bp-777'); // WP Engine backup points are not local backups
    expect(io.stdout()).toMatch(/Total: 7\.0 KB in 3 backup\(s\), 1 missing/);
  });

  it('no legend when every row is named by a sync history entry', async () => {
    await rm(path.join(backupsDir(dataDir, 'acme'), '20261208T100000Z-staging-pre-push.sql.gz'));
    const io = memoryIO();
    expect(await runCli(['backups', 'list', 'acme'], io)).toBe(0);
    expect(io.stdout()).not.toContain('name only');
    expect(io.stdout()).not.toContain('(file name)');
  });

  it('a site folder that is gone: the snapshots the history names show SIZE unknown and count neither as backups nor as missing (T170)', async () => {
    await rm(acme.root, { recursive: true, force: true });
    const io = memoryIO();
    expect(await runCli(['backups', 'list', 'acme'], io)).toBe(0);
    expect(io.stdout()).toMatch(/^2026-12-07 12:59:58\s+local-db-snapshot\s+staging\s+unknown\s+yes\s+navette-20261207T125959Z-pre-pull$/m);
    expect(io.stdout()).toMatch(/Total: 3\.0 KB in 2 backup\(s\), 1 missing \(/);
    expect(io.stderr()).toContain('Local database snapshots could not be listed');
    const all = memoryIO();
    expect(await runCli(['backups', 'list', '--all'], all)).toBe(0);
    expect(all.stdout()).toMatch(/^acme\s+2\s+1\s+3\.0 KB$/m);
    const json = memoryIO();
    expect(await runCli(['backups', 'list', 'acme', '--json'], json)).toBe(0);
    expect(BackupInventorySchema.parse(JSON.parse(json.stdout()))).toMatchObject({ snapshots: 'unreachable', snapshotsErrorCode: 'SITE_ROOT_MISSING' });
  });

  it('--json prints the inventory (zod-valid)', async () => {
    const io = memoryIO();
    expect(await runCli(['backups', 'list', 'acme', '--json'], io)).toBe(0);
    const inv = BackupInventorySchema.parse(JSON.parse(io.stdout()));
    expect(inv.siteId).toBe(acme.id);
    expect(inv.totalBytes).toBe(2048 + 1024 + 4096);
    expect(inv.items).toHaveLength(4);
  });

  it('--all gives a total per site and a grand total; --all --json too', async () => {
    const io = memoryIO();
    expect(await runCli(['backups', 'list', '--all'], io)).toBe(0);
    const out = io.stdout();
    expect(out).toMatch(/^SITE\s+BACKUPS\s+MISSING\s+SIZE$/m);
    expect(out).toMatch(/^acme\s+3\s+1\s+7\.0 KB$/m);
    expect(out).toMatch(/^beta\s+1\s+0\s+2\.9 KB$/m);
    expect(out).toMatch(/Total: 9\.9 KB/);

    const json = memoryIO();
    expect(await runCli(['backups', 'list', '--all', '--json'], json)).toBe(0);
    const parsed = JSON.parse(json.stdout()) as { totalBytes: number; sites: { slug: string; inventory: unknown }[] };
    expect(parsed.totalBytes).toBe(2048 + 1024 + 4096 + 3000);
    expect(parsed.sites.map((s) => s.slug)).toEqual(['acme', 'beta']);
    for (const s of parsed.sites) BackupInventorySchema.parse(s.inventory);
  });

  it('a site without backups says so; no slug and no --all is an error; an unknown site is an error', async () => {
    await rm(path.join(dataDir, 'backups', 'beta'), { recursive: true });
    const empty = memoryIO();
    expect(await runCli(['backups', 'list', 'beta'], empty)).toBe(0);
    expect(empty.stdout()).toContain('No backups for beta.');
    const none = memoryIO();
    expect(await runCli(['backups', 'list'], none)).toBe(1);
    expect(none.stderr()).toMatch(/--all/);
    const unknown = memoryIO();
    expect(await runCli(['backups', 'list', 'nope'], unknown)).toBe(1);
    expect(unknown.stderr()).toMatch(/nope/);
  });
});

describe('navette db snapshots', () => {
  it("lists every local DB snapshot (not only Navette's), newest first; --json", async () => {
    const io = memoryIO();
    expect(await runCli(['db', 'snapshots', 'acme'], io)).toBe(0);
    const lines = io.stdout().split('\n');
    expect(lines[0]).toMatch(/^NAME\s+WHEN\s+SIZE$/);
    expect(lines[2]).toMatch(/^acme_20261211110419\s+2026-12-11 11:04:20\s+512 B$/);
    expect(lines[3]).toMatch(/^navette-20261207T125959Z-pre-pull\s+2026-12-07 13:00:01\s+4\.0 KB$/);

    const json = memoryIO();
    expect(await runCli(['db', 'snapshots', 'acme', '--json'], json)).toBe(0);
    const list = (JSON.parse(json.stdout()) as unknown[]).map((s) => DbSnapshotInfoSchema.parse(s));
    expect(list.map((s) => s.name)).toEqual(['acme_20261211110419', 'navette-20261207T125959Z-pre-pull']);
  });

  it('a site without snapshots says so', async () => {
    const io = memoryIO();
    expect(await runCli(['db', 'snapshots', 'beta'], io)).toBe(0);
    expect(io.stdout()).toContain('No database snapshots for beta.');
  });
});

describe('navette sync history', () => {
  it('shows the backup paths and snapshot names of each entry', async () => {
    const io = memoryIO();
    expect(await runCli(['sync', 'history', 'acme'], io)).toBe(0);
    const out = io.stdout();
    expect(out).toMatch(/pull\s+staging\s+\S*\s+succeeded/);
    const lines = out.split('\n');
    const pull = lines.findIndex((l) => l.startsWith('2026-12-07 12:59:58'));
    const push = lines.findIndex((l) => l.startsWith('2026-12-01 08:00:00'));
    expect(pull).toBeGreaterThan(1);
    expect(push).toBeGreaterThan(pull);
    // the entry's backups follow its row
    expect(lines.slice(pull + 1, push)).toEqual([
      '    local-db-snapshot: navette-20261207T125959Z-pre-pull',
      `    local-files: ${path.join(backupsDir(dataDir, 'acme'), '20261207T125959Z-staging-pre-pull-files.tar.gz')}`,
    ]);
    expect(lines.slice(push + 1)).toEqual([
      `    remote-db: ${path.join(backupsDir(dataDir, 'acme'), '20261201T080000Z-staging-pre-push.sql.gz')}`,
      '    wpe-backup-point: bp-777',
    ]);
    void beta;
  });
});
