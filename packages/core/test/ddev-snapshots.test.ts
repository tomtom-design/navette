import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DbSnapshotInfoSchema, DdevRuntime, listDdevSnapshots, parseDdevSnapshotFileName, SiteSchema } from '../src/index.js';
import type { Site } from '../src/index.js';

let dir: string;
let snapDir: string;
let site: Site;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-ddev-snaps-'));
  snapDir = path.join(dir, '.ddev', 'db_snapshots');
  site = SiteSchema.parse({
    id: 'site-acme',
    slug: 'acme',
    name: 'Acme',
    root: dir,
    docroot: path.join(dir, 'public'),
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mariadb', version: '11.8' }, webserver: 'nginx-fpm' },
    environments: [],
  });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function snap(name: string, bytes: number, mtime: string): Promise<void> {
  const p = path.join(snapDir, name);
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, Buffer.alloc(bytes, 1));
  const t = new Date(mtime);
  await utimes(p, t, t);
}

describe('parseDdevSnapshotFileName', () => {
  // Names as DDEV v1.25 writes them (checked on throwaway projects): `<name>-<db type>_<db version>.zst`.
  it.each([
    ['navette-20261211T120000Z-pre-pull-mariadb_11.8.zst', { name: 'navette-20261211T120000Z-pre-pull', dbType: 'mariadb', dbVersion: '11.8', compression: 'zstd' }],
    ['navette-20261211T120000Z-pre-pull-mysql_8.0.zst', { name: 'navette-20261211T120000Z-pre-pull', dbType: 'mysql', dbVersion: '8.0', compression: 'zstd' }],
    ['acme_20261211110419-mariadb_11.8.zst', { name: 'acme_20261211110419', dbType: 'mariadb', dbVersion: '11.8', compression: 'zstd' }],
    ['navette-php-20261211083000-ab12-mysql_8.4.zst', { name: 'navette-php-20261211083000-ab12', dbType: 'mysql', dbVersion: '8.4', compression: 'zstd' }],
    // older DDEV (gzip) and a name that itself looks like a db suffix
    ['before.upgrade-mariadb_10.4.gz', { name: 'before.upgrade', dbType: 'mariadb', dbVersion: '10.4', compression: 'gzip' }],
    ['x-mysql_5.7-mariadb_10.11.zst', { name: 'x-mysql_5.7', dbType: 'mariadb', dbVersion: '10.11', compression: 'zstd' }],
    ['pg-postgres_16.zst', { name: 'pg', dbType: 'postgres', dbVersion: '16', compression: 'zstd' }],
  ])('%s', (file, expected) => {
    expect(parseDdevSnapshotFileName(file)).toEqual(expected);
  });

  it.each(['.DS_Store', 'notes.txt', 'navette-x.zst', 'navette-x-mariadb_11.8.zst.tmp', '-mariadb_11.8.zst', 'navette-x-mariadb_.zst', 'navette-x-sqlite_3.zst'])(
    'not a snapshot: %s',
    (file) => {
      expect(parseDdevSnapshotFileName(file)).toBeUndefined();
    },
  );
});

describe('listDdevSnapshots / DdevLocalTarget.listSnapshots', () => {
  it('an absent snapshot folder is an empty list', async () => {
    expect(await listDdevSnapshots(snapDir)).toEqual([]);
  });

  it('reads names, times (mtime) and sizes from the folder, newest first; old-style folders count, other files do not', async () => {
    await snap('navette-20261211T120000Z-pre-pull-mariadb_11.8.zst', 100, '2026-12-11T12:00:05.000Z');
    await snap('acme_20261211110419-mariadb_11.8.zst', 50, '2026-12-11T11:04:20.000Z');
    await snap('navette-20261001-old/ibdata1', 30, '2026-10-01T00:00:00.000Z');
    await snap('navette-20261001-old/sub/xtrabackup_info', 12, '2026-10-01T00:00:00.000Z');
    await utimes(path.join(snapDir, 'navette-20261001-old'), new Date('2026-10-01T00:00:00.000Z'), new Date('2026-10-01T00:00:00.000Z'));
    await snap('notes.txt', 7, '2026-12-12T00:00:00.000Z');
    await snap('.DS_Store', 7, '2026-12-12T00:00:00.000Z');

    const list = await listDdevSnapshots(snapDir);
    expect(list).toEqual([
      // T172: the database a snapshot file was made for (DDEV's `<type>_<version>` suffix); none for an old-style folder
      { name: 'navette-20261211T120000Z-pre-pull', at: '2026-12-11T12:00:05.000Z', sizeBytes: 100, dbType: 'mariadb', dbVersion: '11.8' },
      { name: 'acme_20261211110419', at: '2026-12-11T11:04:20.000Z', sizeBytes: 50, dbType: 'mariadb', dbVersion: '11.8' },
      { name: 'navette-20261001-old', at: '2026-10-01T00:00:00.000Z', sizeBytes: 42 },
    ]);
    for (const s of list) expect(DbSnapshotInfoSchema.parse(s)).toEqual(s);
  });

  it("the DDEV target reads the project's .ddev/db_snapshots without running anything (the site may be stopped)", async () => {
    await snap('navette-20261211T120000Z-pre-pull-mysql_8.0.zst', 64, '2026-12-11T12:00:05.000Z');
    const ran: string[] = [];
    const runtime = new DdevRuntime({
      binaries: { ddev: '/nonexistent/ddev', docker: '/nonexistent/docker' },
      exec: (cmd, args) => {
        ran.push([cmd, ...(args ?? [])].join(' '));
        return Promise.reject(new Error('no process may run'));
      },
    });
    expect(await runtime.localTarget(site).listSnapshots()).toEqual([
      { name: 'navette-20261211T120000Z-pre-pull', at: '2026-12-11T12:00:05.000Z', sizeBytes: 64, dbType: 'mysql', dbVersion: '8.0' },
    ]);
    expect(ran).toEqual([]);
  });

  it('T167: a site folder that is gone (or not a folder) is an error, not an empty list; a present folder without snapshots is empty', async () => {
    const runtime = new DdevRuntime({
      binaries: { ddev: '/nonexistent/ddev', docker: '/nonexistent/docker' },
      exec: () => Promise.reject(new Error('no process may run')),
    });
    const away = path.join(dir, 'moved-away');
    await expect(runtime.localTarget({ ...site, root: away, docroot: path.join(away, 'public') }).listSnapshots()).rejects.toThrow(
      `The site folder ${away} was not found`,
    );
    const notDir = path.join(dir, 'a-file');
    await writeFile(notDir, 'x');
    await expect(runtime.localTarget({ ...site, root: notDir, docroot: path.join(notDir, 'public') }).listSnapshots()).rejects.toThrow(
      `The site folder ${notDir} was not found`,
    );
    // the root exists, no .ddev/db_snapshots yet
    expect(await runtime.localTarget(site).listSnapshots()).toEqual([]);
  });
});

describe('DdevLocalTarget.removeSnapshot (T170)', () => {
  const noProcess = (ran: string[]): DdevRuntime =>
    new DdevRuntime({
      binaries: { ddev: '/nonexistent/ddev', docker: '/nonexistent/docker' },
      exec: (cmd, args) => {
        ran.push([cmd, ...(args ?? [])].join(' '));
        return Promise.reject(new Error('no process may run'));
      },
    });

  it("removes host-side every file whose parsed snapshot name is the name, and an old-style folder named exactly so; nothing else; runs nothing", async () => {
    const name = 'navette-20261211T120000Z-pre-pull';
    await snap(`${name}-mariadb_11.8.zst`, 10, '2026-12-11T12:00:05.000Z');
    await snap(`${name}-mysql_8.0.gz`, 10, '2026-12-11T12:00:05.000Z');
    await snap(`${name}/ibdata1`, 10, '2026-12-11T12:00:05.000Z');
    // other snapshots, a name that only starts like it, and files that are not snapshots stay
    await snap('navette-20261211T120000Z-pre-pull-2-mariadb_11.8.zst', 10, '2026-12-11T12:00:05.000Z');
    await snap('navette-20261210T120000Z-pre-pull-mariadb_11.8.zst', 10, '2026-12-10T12:00:05.000Z');
    await snap(`${name}-mariadb_11.8.zst.tmp`, 10, '2026-12-11T12:00:05.000Z');
    await snap('notes.txt', 10, '2026-12-11T12:00:05.000Z');
    const ran: string[] = [];
    await noProcess(ran).localTarget(site).removeSnapshot(name);
    expect(ran).toEqual([]);
    expect((await readdir(snapDir)).sort()).toEqual([
      'navette-20261210T120000Z-pre-pull-mariadb_11.8.zst',
      'navette-20261211T120000Z-pre-pull-2-mariadb_11.8.zst',
      `${name}-mariadb_11.8.zst.tmp`,
      'notes.txt',
    ]);
  });

  it('no snapshot folder, no matching snapshot: nothing to do, no error', async () => {
    const ran: string[] = [];
    await expect(noProcess(ran).localTarget(site).removeSnapshot('navette-x')).resolves.toBeUndefined();
    await snap('acme_20261211110419-mariadb_11.8.zst', 10, '2026-12-11T11:04:20.000Z');
    await expect(noProcess(ran).localTarget(site).removeSnapshot('navette-x')).resolves.toBeUndefined();
    expect(await readdir(snapDir)).toEqual(['acme_20261211110419-mariadb_11.8.zst']);
    expect(ran).toEqual([]);
  });
});
