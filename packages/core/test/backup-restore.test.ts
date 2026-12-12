import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, rmdir, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acquireSiteLock,
  appendSyncHistory,
  BACKUP_RESTORE_JOB_KIND,
  backupsDir,
  enqueueBackupRestore,
  executeBackupRestore,
  executeSync,
  isVerifiedBackup,
  JobManager,
  listSiteBackups,
  NavetteError,
  planBackupRestore,
  planSync,
  readAddedList,
  readSyncHistory,
  readTarGzMembers,
  RestorePlanSchema,
  RestoreResultSchema,
  SiteSchema,
  SyncHistoryEntrySchema,
  writeAddedList,
} from '../src/index.js';
import type {
  FileChange,
  FileTransferOptions,
  FileTransferResult,
  FileTransferSpec,
  JobContext,
  RestoreDeps,
  RestorePlan,
  RuntimeState,
  Site,
  SyncDeps,
  SyncHistoryEntry,
} from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { FakeLocal, FakeTransport } from './helpers/fake-sync.js';
import { lockHolder } from './helpers/site-lock.js';
import { tarGz } from './helpers/tar-builder.js';

// Every test runs on a scratch data dir and docroot (mkdtemp): nothing here reads the real Navette data folder.
let dir: string;
let dataDir: string;
let docroot: string;
let site: Site;
let bdir: string;
let local: FakeLocal;
let state: RuntimeState;
let deps: RestoreDeps;

const STG = { id: 'env-stg', name: 'staging', host: { type: 'wpengine' as const, install: 'acmestg' } };
const PROD = { id: 'env-prod', name: 'production', host: { type: 'wpengine' as const, install: 'acmeprod' } };
const THEME = 'wp-content/themes/acme';

/** A transport whose pull really writes the local docroot: adds/updates get `remote <path>`, deletes are removed. */
class WritingTransport extends FakeTransport {
  constructor(private readonly root: () => string) {
    super();
  }
  override async transferFiles(spec: FileTransferSpec, ctx?: JobContext, opts?: FileTransferOptions): Promise<FileTransferResult> {
    const res = await super.transferFiles(spec, ctx, opts);
    if (spec.direction !== 'pull') return res;
    const skipped = new Set(this.transferSkipped.map((s) => `${s.action} ${s.path}`));
    for (const c of this.changes) {
      if (skipped.has(`${c.action} ${c.path}`)) continue;
      const p = path.join(this.root(), c.path);
      if (c.kind === 'dir') {
        if (c.action === 'add') await mkdir(p, { recursive: true });
        continue;
      }
      if (c.action === 'delete') await rm(p, { force: true });
      else {
        await mkdir(path.dirname(p), { recursive: true });
        await writeFile(p, `remote ${c.path}`);
      }
    }
    return res;
  }
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-restore-'));
  dataDir = path.join(dir, 'data');
  docroot = path.join(dir, 'public');
  await mkdir(path.join(docroot, THEME), { recursive: true });
  await writeFile(path.join(docroot, THEME, 'style.css'), 'local style');
  await writeFile(path.join(docroot, THEME, 'old.php'), 'local old');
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
  state = 'running';
  deps = { dataDir, site, runtime: { localTarget: () => local, status: () => Promise.resolve({ state }) } };
});

afterEach(async () => {
  await chmod(path.join(docroot, THEME), 0o755).catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
});

function syncDeps(transport: FakeTransport, env: typeof STG | typeof PROD = STG): SyncDeps {
  return { site, env: site.environments.find((e) => e.id === env.id)!, local, dataDir, transport, httpStatus: () => Promise.resolve(200) };
}

/**
 * A real files + DB pull from staging (delete on): style.css updated, old.php deleted, new.php and
 * lib/helper.php (in a new folder) added. Returns its history entry.
 */
async function pull(changes?: FileChange[], db = true): Promise<SyncHistoryEntry> {
  const transport = new WritingTransport(() => docroot);
  transport.changes = changes ?? [
    { path: `${THEME}/style.css`, action: 'update', kind: 'file', bytes: 10 },
    { path: `${THEME}/old.php`, action: 'delete', kind: 'file', bytes: 0 },
    { path: `${THEME}/new.php`, action: 'add', kind: 'file', bytes: 20 },
    { path: `${THEME}/lib/`, action: 'add', kind: 'dir', bytes: 0 },
    { path: `${THEME}/lib/helper.php`, action: 'add', kind: 'file', bytes: 20 },
  ];
  transport.restrictsToPlan = true;
  const plan = await planSync(
    { siteId: site.id, envId: STG.id, direction: 'pull', files: { paths: [], delete: true }, ...(db ? { db: { mode: 'full' as const } } : {}) },
    syncDeps(transport),
    createTestContext(),
  );
  await executeSync(plan, createTestContext(), syncDeps(transport));
  return (await readSyncHistory(dataDir, site.id))[0]!;
}

const read = (rel: string): Promise<string> => readFile(path.join(docroot, rel), 'utf8');
const exists = (rel: string): Promise<boolean> =>
  readFile(path.join(docroot, rel)).then(
    () => true,
    () => false,
  );
const localItems = (e: SyncHistoryEntry): string[] =>
  e.backups.map((b) => (b.kind === 'local-db-snapshot' ? `snapshot:${b.name!}` : path.relative(bdir, b.path!)));
const req = (items: string[], extra: { keepAdded?: boolean; allowUnverified?: boolean; historyEntryId?: string; removeAddedWithoutArchive?: boolean } = {}) => ({
  siteId: site.id,
  items,
  ...extra,
});

describe('pulls record the files they added (sidecar)', () => {
  it('writes <ts>-<env>-pre-pull-added.json.gz with path, size and mtime of each added file and folder; history points to it', async () => {
    const entry = await pull();
    expect(entry.files?.addedList).toMatch(/^.+\/\d{8}T\d{6}Z-staging-pre-pull-added\.json\.gz$/);
    expect(path.dirname(entry.files!.addedList!)).toBe(bdir);
    const list = await readAddedList(entry.files!.addedList!);
    expect(list.map((a) => a.path).sort()).toEqual([`${THEME}/lib/`, `${THEME}/lib/helper.php`, `${THEME}/new.php`]);
    const file = list.find((a) => a.path === `${THEME}/new.php`)!;
    expect(file.size).toBe(Buffer.byteLength(`remote ${THEME}/new.php`));
    expect(typeof file.mtimeMs).toBe('number');
    // not a backup: the inventory does not list it
    const inv = await listSiteBackups(dataDir, site, { runtime: deps.runtime });
    expect(inv.items.some((i) => i.id.includes('added'))).toBe(false);
  });

  it('leaves out adds the transport skipped, and writes no sidecar when the pull added nothing', async () => {
    const transport = new WritingTransport(() => docroot);
    transport.changes = [
      { path: `${THEME}/new.php`, action: 'add', kind: 'file', bytes: 20 },
      { path: `${THEME}/raced.php`, action: 'add', kind: 'file', bytes: 20 },
    ];
    transport.transferSkipped = [{ path: `${THEME}/raced.php`, action: 'add', kind: 'file', reason: 'exists' }];
    const plan = await planSync({ siteId: site.id, envId: STG.id, direction: 'pull', files: { paths: [] } }, syncDeps(transport), createTestContext());
    await executeSync(plan, createTestContext(), syncDeps(transport));
    const [entry] = await readSyncHistory(dataDir, site.id);
    expect((await readAddedList(entry!.files!.addedList!)).map((a) => a.path)).toEqual([`${THEME}/new.php`]);

    const only = await pull([{ path: `${THEME}/style.css`, action: 'update', kind: 'file', bytes: 10 }], false);
    expect(only.files).toBeDefined();
    expect(only.files!.addedList).toBeUndefined();
  });

  it('history entries without addedList (older pulls) and restore entries parse', () => {
    const base = {
      id: 'sync_x',
      planId: 'p',
      siteId: 's',
      siteSlug: 'acme',
      envId: 'e',
      envName: 'staging',
      direction: 'pull',
      status: 'succeeded',
      startedAt: '2026-12-01T00:00:00.000Z',
      endedAt: '2026-12-01T00:00:01.000Z',
      durationMs: 1000,
      backups: [],
      warnings: [],
    };
    expect(SyncHistoryEntrySchema.safeParse({ ...base, files: { paths: [], delete: false } }).success).toBe(true);
    expect(SyncHistoryEntrySchema.safeParse({ ...base, files: { paths: [], delete: false, addedList: '/x/added.json.gz' } }).success).toBe(true);
    expect(SyncHistoryEntrySchema.safeParse({ ...base, kind: 'restore' }).success).toBe(true);
  });
});

describe('planBackupRestore', () => {
  it('previews the snapshot, the files written back and the added files removed; nothing is changed', async () => {
    const entry = await pull();
    const before = [...local.calls];
    const plan = await planBackupRestore(req(localItems(entry)), deps, createTestContext());
    expect(plan.siteId).toBe(site.id);
    expect(plan.items.map((i) => i.kind).sort()).toEqual(['local-db-snapshot', 'local-files']);
    expect(plan.db).toMatchObject({ snapshot: entry.backups.find((b) => b.kind === 'local-db-snapshot')!.name, at: entry.startedAt });
    expect(plan.files).toMatchObject({
      archive: entry.backups.find((b) => b.kind === 'local-files')!.path,
      overwrite: [`${THEME}/old.php`, `${THEME}/style.css`],
      count: 2,
      truncated: false,
    });
    expect(plan.added).toMatchObject({ remove: [`${THEME}/lib/helper.php`, `${THEME}/new.php`], changed: [], count: 2, truncated: false });
    expect(plan.preRestore).toEqual({ db: true, files: true });
    expect(plan.blockers).toEqual([]);
    expect(plan.warnings.join('\n')).toMatch(/REPLACED/);
    expect(plan.warnings.join('\n')).toMatch(/REMOVED/);
    expect(RestorePlanSchema.parse(JSON.parse(JSON.stringify(plan)))).toEqual(plan);
    // a preview changes nothing
    expect(local.calls).toEqual(before);
    expect(await read(`${THEME}/style.css`)).toBe(`remote ${THEME}/style.css`);
  });

  it('refuses remote backups (BACKUP_RESTORE_UNSUPPORTED), gone or unknown ones (BACKUP_MISSING) and two of a kind', async () => {
    const transport = new WritingTransport(() => docroot);
    const push = await planSync(
      { siteId: site.id, envId: PROD.id, direction: 'push', files: { paths: [] }, db: { mode: 'full' } },
      syncDeps(transport, PROD),
      createTestContext(),
    );
    await executeSync(push, createTestContext(), { ...syncDeps(transport, PROD), confirmation: 'acmeprod' });
    const [pushed] = await readSyncHistory(dataDir, site.id);
    const remoteDb = path.relative(bdir, pushed!.backups.find((b) => b.kind === 'remote-db')!.path!);
    await expect(planBackupRestore(req([remoteDb]), deps, createTestContext())).rejects.toMatchObject({ code: 'BACKUP_RESTORE_UNSUPPORTED' });

    const entry = await pull();
    await expect(planBackupRestore(req(['nope.tar.gz']), deps, createTestContext())).rejects.toMatchObject({ code: 'BACKUP_MISSING' });
    await expect(planBackupRestore(req(['snapshot:navette-nope']), deps, createTestContext())).rejects.toMatchObject({ code: 'BACKUP_MISSING' });
    const archive = entry.backups.find((b) => b.kind === 'local-files')!.path!;
    const second = path.join(bdir, '20261201T000000Z-staging-pre-pull-files.tar.gz');
    await writeFile(second, tarGz([{ name: 'a.txt', data: 'a' }]));
    await appendSyncHistory(dataDir, { ...entry, id: 'sync_second', backups: [{ kind: 'local-files', path: second, description: 'x' }] });
    await expect(planBackupRestore(req([path.relative(bdir, archive), path.relative(bdir, second)]), deps, createTestContext())).rejects.toMatchObject({
      code: 'SYNC_BAD_REQUEST',
    });
    await rm(archive);
    await expect(planBackupRestore(req(localItems(entry)), deps, createTestContext())).rejects.toMatchObject({ code: 'BACKUP_MISSING' });
  });

  it('refuses a snapshot the inventory could not check (state unknown: the snapshots could not be listed)', async () => {
    const entry = await pull();
    const snapId = localItems(entry).find((i) => i.startsWith('snapshot:'))!;
    local.listSnapshots = () => Promise.reject(new NavetteError('SITE_ROOT_MISSING', 'The site folder is gone'));
    const inv = await listSiteBackups(dataDir, site, { runtime: deps.runtime });
    expect(inv.snapshots).toBe('unreachable');
    expect(inv.items.find((i) => i.id === snapId)).toMatchObject({ state: 'unknown', verified: true });
    const err = await planBackupRestore(req([snapId]), deps, createTestContext()).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'BACKUP_MISSING', message: `${snapId} could not be checked (its listing failed): it is not restored`, details: { state: 'unknown' } });
    // allowUnverified does not get past it
    await expect(planBackupRestore(req([snapId], { allowUnverified: true }), deps, createTestContext())).rejects.toMatchObject({ code: 'BACKUP_MISSING' });
  });

  it('refuses a backup the sync history does not name (BACKUP_UNVERIFIED) unless allowUnverified', async () => {
    await mkdir(bdir, { recursive: true });
    const stray = '20261201T000000Z-staging-pre-pull-files.tar.gz';
    await writeFile(path.join(bdir, stray), tarGz([{ name: `${THEME}/style.css`, data: 'stray' }]));
    const inv = await listSiteBackups(dataDir, site, { runtime: deps.runtime });
    const item = inv.items.find((i) => i.id === stray)!;
    expect(isVerifiedBackup(item)).toBe(false);
    const err = await planBackupRestore(req([stray]), deps, createTestContext()).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'BACKUP_UNVERIFIED',
      message: `${stray} is not named in this site's sync history: it may belong to another site that used the same name, or be incomplete. Restore it only if you know where it came from`,
    });
    const plan = await planBackupRestore(req([stray], { allowUnverified: true }), deps, createTestContext());
    expect(plan.files?.overwrite).toEqual([`${THEME}/style.css`]);
    // allowed, the preview still says why it is not trusted
    expect(plan.warnings[0]).toBe(`${stray} is not named in this site's sync history: it may belong to another site that used the same name, or be incomplete`);
    expect(plan.added).toBeUndefined();

    // a name-only Navette snapshot (`navette db snapshot`): in the inventory, verified false; same refusal, same way past it
    const own = 'navette-20261203000000'; // T175: the name `navette db snapshot` writes
    local.snapshots = [{ name: own, at: '2026-12-03T00:00:00.000Z' }];
    const listed = (await listSiteBackups(dataDir, site, { runtime: deps.runtime })).items.find((i) => i.id === `snapshot:${own}`)!;
    expect(listed).toMatchObject({ state: 'present', verified: false });
    await expect(planBackupRestore(req([`snapshot:${own}`]), deps, createTestContext())).rejects.toMatchObject({
      code: 'BACKUP_UNVERIFIED',
      message: `snapshot:${own} is not named in this site's sync history: it may belong to another site that used the same name, or be incomplete. Restore it only if you know where it came from`,
    });
    const ownPlan = await planBackupRestore(req([`snapshot:${own}`], { allowUnverified: true }), deps, createTestContext());
    expect(ownPlan.db?.snapshot).toBe(own);
    expect(ownPlan.warnings).toContain(`snapshot:${own} is not named in this site's sync history: it may belong to another site that used the same name, or be incomplete`);

    // any snapshot the runtime lists (navette db restore), not only Navette's own
    local.snapshots = [{ name: 'before-upgrade', at: '2026-12-02T10:00:00.000Z' }];
    await expect(planBackupRestore(req(['snapshot:before-upgrade']), deps, createTestContext())).rejects.toMatchObject({ code: 'BACKUP_UNVERIFIED' });
    const db = await planBackupRestore(req(['snapshot:before-upgrade'], { allowUnverified: true }), deps, createTestContext());
    expect(db.db).toMatchObject({ snapshot: 'before-upgrade', at: '2026-12-02T10:00:00.000Z' });
    expect(db.preRestore).toEqual({ db: true, files: false });
  });

  it('a database restore of a stopped site is blocked ("Start the site first"); a files-only one is not', async () => {
    const entry = await pull();
    state = 'stopped';
    const both = await planBackupRestore(req(localItems(entry)), deps, createTestContext());
    expect(both.blockers).toEqual([expect.stringContaining('Start the site first')]);
    const files = await planBackupRestore(req(localItems(entry).filter((i) => !i.startsWith('snapshot:'))), deps, createTestContext());
    expect(files.blockers).toEqual([]);
    await expect(executeBackupRestore(both, deps, createTestContext())).rejects.toMatchObject({ code: 'SYNC_BLOCKED' });
    expect(local.calls.some((c) => c.includes('pre-restore'))).toBe(false);
  });

  it('an older pull (no list of added files) says added files stay in place; changed added files are left too', async () => {
    const entry = await pull();
    const { addedList: _gone, ...files } = entry.files!;
    await appendSyncHistory(dataDir, { ...entry, id: 'sync_old', files });
    const old = await planBackupRestore(req(localItems(entry)), deps, createTestContext());
    expect(old.added).toEqual({ unknown: true });
    expect(old.warnings.join('\n')).toMatch(/stay in place/);

    await appendSyncHistory(dataDir, { ...entry, id: 'sync_new' });
    await writeFile(path.join(docroot, THEME, 'new.php'), 'edited locally since the pull');
    const plan = await planBackupRestore(req(localItems(entry)), deps, createTestContext());
    expect(plan.added).toMatchObject({ remove: [`${THEME}/lib/helper.php`], changed: [`${THEME}/new.php`], count: 1, truncated: false });
    expect(plan.warnings.join('\n')).toMatch(/changed since/);
  });

  it('rejects an unsafe archive with a blocker (and execute refuses it)', async () => {
    const entry = await pull();
    const archive = entry.backups.find((b) => b.kind === 'local-files')!.path!;
    await writeFile(archive, tarGz([{ name: `${THEME}/style.css`, data: 'x' }, { name: '../../escape.php', data: '<?php' }]));
    const plan = await planBackupRestore(req(localItems(entry)), deps, createTestContext());
    expect(plan.blockers).toEqual([expect.stringContaining('../../escape.php')]);
    await expect(executeBackupRestore(plan, deps, createTestContext())).rejects.toMatchObject({ code: 'SYNC_BLOCKED' });
  });
});

describe('executeBackupRestore', () => {
  it('backs up the current state, restores the snapshot and the files, removes the added files, records a restore entry', async () => {
    const entry = await pull();
    const pulledSnapshot = entry.backups.find((b) => b.kind === 'local-db-snapshot')!.name!;
    const plan = await planBackupRestore(req(localItems(entry)), deps, createTestContext());
    let lockOp: unknown;
    const restore = local.restoreSnapshot.bind(local);
    local.restoreSnapshot = async (name: string, ctx?: JobContext) => {
      lockOp = (await lockHolder(dataDir, site.id))?.op;
      return restore(name, ctx);
    };
    const result = await executeBackupRestore(plan, deps, createTestContext());
    expect(RestoreResultSchema.parse(JSON.parse(JSON.stringify(result)))).toEqual(result);
    expect(lockOp).toBe('restore');
    expect(await lockHolder(dataDir, site.id)).toBeUndefined();

    // pre-restore backup first, then the database
    const snapIdx = local.calls.findIndex((c) => /^snapshot:navette-\d{8}T\d{6}Z-pre-restore$/.test(c));
    expect(snapIdx).toBeGreaterThan(-1);
    expect(local.calls.indexOf(`restore:${pulledSnapshot}`)).toBeGreaterThan(snapIdx);
    expect(result.preRestoreBackups.map((b) => b.kind)).toEqual(['local-db-snapshot', 'local-files']);
    const preArchive = result.preRestoreBackups[1]!.path!;
    expect(path.basename(preArchive)).toMatch(/^\d{8}T\d{6}Z-local-pre-restore-files\.tar\.gz$/);
    expect(path.dirname(preArchive)).toBe(bdir);
    // it holds the current version of what the restore overwrites or removes (old.php did not exist)
    expect((await readTarGzMembers(preArchive)).filter((m) => !path.basename(m.name).startsWith('._')).map((m) => m.name).sort()).toEqual([
      `${THEME}/lib/helper.php`,
      `${THEME}/new.php`,
      `${THEME}/style.css`,
    ]);

    // the docroot is back to its pre-pull state
    expect(await read(`${THEME}/style.css`)).toBe('local style');
    expect(await read(`${THEME}/old.php`)).toBe('local old');
    expect(await exists(`${THEME}/new.php`)).toBe(false);
    expect((await readdir(path.join(docroot, THEME))).sort()).toEqual(['old.php', 'style.css']); // the pull's lib/ folder is gone too
    expect(result.restored).toEqual({ db: pulledSnapshot, files: 2, removed: 2 });

    const [restoreEntry] = await readSyncHistory(dataDir, site.id);
    expect(restoreEntry).toMatchObject({
      id: result.historyId,
      planId: plan.id,
      kind: 'restore',
      direction: 'pull',
      envId: STG.id,
      envName: 'staging',
      status: 'succeeded',
      backups: result.preRestoreBackups,
    });

    // the inventory lists the pre-restore backups (archive: local-files, no direction), verified by the restore entry
    const inv = await listSiteBackups(dataDir, site, { runtime: deps.runtime });
    const pre = inv.items.find((i) => i.id === path.basename(preArchive))!;
    expect(pre).toMatchObject({ kind: 'local-files', state: 'present', verified: true, historyEntryId: result.historyId, envNameSource: 'history' });
    expect(pre.direction).toBeUndefined();
    const preSnap = inv.items.find((i) => i.name === result.preRestoreBackups[0]!.name)!;
    expect(preSnap).toMatchObject({ kind: 'local-db-snapshot', state: 'present', verified: true, historyEntryId: result.historyId });
    expect(preSnap.direction).toBeUndefined();
    expect(inv.warnings ?? []).not.toContainEqual(expect.stringMatching(/not a regular backup|another site/));
  });

  it('the restore itself can be undone from its pre-restore backups (files it put back are removed again)', async () => {
    const entry = await pull();
    const result = await executeBackupRestore(await planBackupRestore(req(localItems(entry)), deps, createTestContext()), deps, createTestContext());
    const [restoreEntry] = await readSyncHistory(dataDir, site.id);
    const undoItems = localItems(restoreEntry!);
    const undo = await planBackupRestore(req(undoItems), deps, createTestContext());
    expect(undo.added).toMatchObject({ remove: [`${THEME}/old.php`], changed: [], count: 1, truncated: false });
    await executeBackupRestore(undo, deps, createTestContext());
    expect(local.calls.at(-1)).toBe(`restore:${result.preRestoreBackups[0]!.name!}`);
    expect(await read(`${THEME}/style.css`)).toBe(`remote ${THEME}/style.css`);
    expect(await read(`${THEME}/new.php`)).toBe(`remote ${THEME}/new.php`);
    expect(await read(`${THEME}/lib/helper.php`)).toBe(`remote ${THEME}/lib/helper.php`);
    expect(await exists(`${THEME}/old.php`)).toBe(false);
  });

  it('keepAdded leaves the added files in place (and out of the pre-restore archive)', async () => {
    const entry = await pull();
    const plan = await planBackupRestore(req(localItems(entry), { keepAdded: true }), deps, createTestContext());
    expect(plan.added).toMatchObject({ remove: [`${THEME}/lib/helper.php`, `${THEME}/new.php`], count: 2 });
    expect(plan.warnings.join('\n')).toMatch(/Keeping the 2 file\(s\)/);
    const result = await executeBackupRestore(plan, deps, createTestContext());
    expect(await read(`${THEME}/new.php`)).toBe(`remote ${THEME}/new.php`);
    expect(await read(`${THEME}/style.css`)).toBe('local style');
    expect(result.restored.removed ?? 0).toBe(0);
    const members = (await readTarGzMembers(result.preRestoreBackups.find((b) => b.kind === 'local-files')!.path!)).map((m) => m.name);
    expect(members.filter((m) => !path.basename(m).startsWith('._'))).toEqual([`${THEME}/style.css`]);
  });

  it('only the snapshot of a pull that also has a files archive: the database only, files untouched', async () => {
    const entry = await pull();
    const plan = await planBackupRestore(req(localItems(entry).filter((i) => i.startsWith('snapshot:'))), deps, createTestContext());
    expect(plan.files).toBeUndefined();
    expect(plan.added).toBeUndefined();
    expect(plan.preRestore).toEqual({ db: true, files: false });
    const result = await executeBackupRestore(plan, deps, createTestContext());
    expect(result.preRestoreBackups.map((b) => b.kind)).toEqual(['local-db-snapshot']);
    expect(await read(`${THEME}/new.php`)).toBe(`remote ${THEME}/new.php`);
  });

  it('T172: only the snapshot of a pull that only added files: the database only, the added files stay (the preview says so); the history entry id removes them', async () => {
    const entry = await pull([{ path: `${THEME}/new.php`, action: 'add', kind: 'file', bytes: 20 }]);
    expect(entry.backups.map((b) => b.kind)).toEqual(['local-db-snapshot']);
    const plan = await planBackupRestore(req(localItems(entry)), deps, createTestContext());
    expect(plan.added).toBeUndefined();
    expect(plan.preRestore).toEqual({ db: true, files: false });
    expect(plan.warnings).toContainEqual(expect.stringMatching(/Only the database is restored: the files the pull added stay in place/));
    const result = await executeBackupRestore(plan, deps, createTestContext());
    expect(result.restored).toEqual({ db: entry.backups[0]!.name });
    expect(result.preRestoreBackups.map((b) => b.kind)).toEqual(['local-db-snapshot']);
    expect(await read(`${THEME}/new.php`)).toBe(`remote ${THEME}/new.php`);

    // the whole pull (its history entry id): the database, and the files it added are removed
    const whole = await planBackupRestore(req(localItems(entry), { historyEntryId: entry.id }), deps, createTestContext());
    expect(whole.added).toMatchObject({ remove: [`${THEME}/new.php`], count: 1 });
    expect(whole.preRestore).toEqual({ db: true, files: true });
    const r2 = await executeBackupRestore(whole, deps, createTestContext());
    expect(r2.restored).toEqual({ db: entry.backups[0]!.name, removed: 1 });
    expect(await exists(`${THEME}/new.php`)).toBe(false);
  });

  it('refuses a stale plan (SYNC_PLAN_STALE) without changing anything or writing history', async () => {
    const entry = await pull();
    const plan = await planBackupRestore(req(localItems(entry)), deps, createTestContext());
    await writeFile(path.join(docroot, THEME, 'new.php'), 'edited after the preview');
    const calls = local.calls.length;
    await expect(executeBackupRestore(plan, deps, createTestContext())).rejects.toMatchObject({ code: 'SYNC_PLAN_STALE' });
    expect(local.calls.length).toBe(calls);
    expect(await read(`${THEME}/style.css`)).toBe(`remote ${THEME}/style.css`);
    expect((await readSyncHistory(dataDir, site.id))[0]!.id).toBe(entry.id);
  });

  it('a failure names the pre-restore backups and what was already applied (BACKUP_RESTORE_FAILED)', async () => {
    const entry = await pull();
    const plan = await planBackupRestore(req(localItems(entry)), deps, createTestContext());
    // the database restore works, then the docroot folder turns read-only: the files cannot be written
    const restore = local.restoreSnapshot.bind(local);
    local.restoreSnapshot = async (name: string, ctx?: JobContext) => {
      await restore(name, ctx);
      await chmod(path.join(docroot, THEME), 0o555);
    };
    const err = await executeBackupRestore(plan, deps, createTestContext()).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'BACKUP_RESTORE_FAILED' });
    const e = err as Error & { details: { preRestoreBackups: { kind: string; name?: string; path?: string }[]; restored: Record<string, unknown> } };
    const [snap, files] = e.details.preRestoreBackups;
    expect(snap!.name).toMatch(/-pre-restore$/);
    expect(e.message).toContain(snap!.name!);
    expect(e.message).toContain(files!.path!);
    expect(e.details.restored).toEqual({ db: entry.backups.find((b) => b.kind === 'local-db-snapshot')!.name });
    const [failed] = await readSyncHistory(dataDir, site.id);
    expect(failed).toMatchObject({ kind: 'restore', status: 'failed', error: { code: 'BACKUP_RESTORE_FAILED' } });
    expect(failed!.backups).toEqual(e.details.preRestoreBackups);
  });

  it('a failure before anything is restored says so', async () => {
    const entry = await pull();
    const plan = await planBackupRestore(req(localItems(entry)), deps, createTestContext());
    local.restoreSnapshot = () => Promise.reject(new Error('ddev snapshot restore failed'));
    const err = (await executeBackupRestore(plan, deps, createTestContext()).catch((e: unknown) => e)) as Error & { code: string; details: { restored: object } };
    expect(err.code).toBe('BACKUP_RESTORE_FAILED');
    expect(err.message).toMatch(/ddev snapshot restore failed/);
    expect(err.message).toMatch(/-pre-restore/);
    expect(err.details.restored).toEqual({});
    expect(await read(`${THEME}/style.css`)).toBe(`remote ${THEME}/style.css`);
  });

  it('a failed pre-restore backup leaves no partial snapshot or archive behind, and nothing is restored', async () => {
    const entry = await pull();
    // the snapshot fails after writing part of itself: removed again, its own error reported
    const take = local.snapshot.bind(local);
    local.snapshot = async (name: string) => {
      await take(name);
      throw new Error('snapshot interrupted');
    };
    const plan = await planBackupRestore(req(localItems(entry)), deps, createTestContext());
    const err = (await executeBackupRestore(plan, deps, createTestContext()).catch((e: unknown) => e)) as Error & { code: string };
    expect(err.code).toBe('BACKUP_RESTORE_FAILED');
    expect(err.message).toMatch(/snapshot interrupted/);
    expect(local.calls).toContainEqual(expect.stringMatching(/^removeSnapshot:navette-\d{8}T\d{6}Z-pre-restore$/));
    expect(local.snapshots.map((s) => s.name)).not.toContainEqual(expect.stringMatching(/-pre-restore$/));
    expect(local.calls.filter((c) => c.startsWith('restore:'))).toEqual([]);

    // the archive fails (a file it must save is unreadable): the half-written archive is removed
    const archiveOnly = localItems(entry).filter((i) => !i.startsWith('snapshot:'));
    const filesPlan = await planBackupRestore(req(archiveOnly), deps, createTestContext());
    await chmod(path.join(docroot, THEME, 'style.css'), 0o000);
    try {
      await expect(executeBackupRestore(filesPlan, deps, createTestContext())).rejects.toMatchObject({ code: 'BACKUP_RESTORE_FAILED' });
    } finally {
      await chmod(path.join(docroot, THEME, 'style.css'), 0o644);
    }
    expect((await readdir(bdir)).filter((f) => f.includes('pre-restore-files'))).toEqual([]);
    expect(await read(`${THEME}/style.css`)).toBe(`remote ${THEME}/style.css`);
  });

  it('never overlaps another operation on the site: SYNC_SITE_BUSY under the cross-process lock, queued under the site job key', async () => {
    const entry = await pull();
    const plan = await planBackupRestore(req(localItems(entry)), deps, createTestContext());
    const held = await acquireSiteLock(dataDir, site.id, { op: 'sync' });
    await expect(executeBackupRestore(plan, deps, createTestContext())).rejects.toMatchObject({ code: 'SYNC_SITE_BUSY' });
    await held.release();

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
    const job = enqueueBackupRestore(jobs, plan, deps);
    expect(job.kind).toBe(BACKUP_RESTORE_JOB_KIND);
    expect(BACKUP_RESTORE_JOB_KIND).toBe('backup.restore');
    job.subscribe((e) => {
      if (e.type === 'status' && e.status === 'running') order.push('restore start');
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(order).toEqual(['sync start']);
    releaseSync();
    await blocking.done;
    const snap = await job.done;
    expect(snap.status).toBe('succeeded');
    expect(order).toEqual(['sync start', 'sync end', 'restore start']);
  });
});

describe('T172: restoring by history entry id, partial restores, plan identity', () => {
  const ADDS: FileChange[] = [
    { path: `${THEME}/new.php`, action: 'add', kind: 'file', bytes: 20 },
    { path: `${THEME}/lib/`, action: 'add', kind: 'dir', bytes: 0 },
    { path: `${THEME}/lib/helper.php`, action: 'add', kind: 'file', bytes: 20 },
  ];

  it('a pull that only added files (no backup item) is restored by its history entry id: previewed, archived first, removed', async () => {
    const entry = await pull(ADDS, false);
    expect(entry.backups).toEqual([]);
    expect(entry.files?.addedList).toBeDefined();
    const plan = await planBackupRestore(req([], { historyEntryId: entry.id }), deps, createTestContext());
    expect(plan.items).toEqual([]);
    expect(plan.blockers).toEqual([]);
    expect(plan.request?.historyEntryId).toBe(entry.id);
    expect(plan.added).toMatchObject({ remove: [`${THEME}/lib/helper.php`, `${THEME}/new.php`], changed: [], count: 2, truncated: false });
    expect(plan.preRestore).toEqual({ db: false, files: true });
    expect(plan.warnings.join('\n')).toMatch(/2 file\(s\) the pull added are REMOVED/);
    expect(RestorePlanSchema.parse(JSON.parse(JSON.stringify(plan)))).toEqual(plan);

    const result = await executeBackupRestore(plan, deps, createTestContext());
    expect(result.restored).toEqual({ removed: 2 });
    expect(await exists(`${THEME}/new.php`)).toBe(false);
    expect((await readdir(path.join(docroot, THEME))).sort()).toEqual(['old.php', 'style.css']);
    // the files were archived before they were removed
    expect(result.preRestoreBackups.map((b) => b.kind)).toEqual(['local-files']);
    const members = (await readTarGzMembers(result.preRestoreBackups[0]!.path!)).map((m) => m.name).filter((m) => !path.basename(m).startsWith('._'));
    expect(members.sort()).toEqual([`${THEME}/lib/helper.php`, `${THEME}/new.php`]);
    const [h] = await readSyncHistory(dataDir, site.id);
    expect(h).toMatchObject({ id: result.historyId, kind: 'restore', direction: 'pull', envId: STG.id, envName: 'staging', status: 'succeeded' });
  });

  it('refuses an empty request, an unknown entry, an entry that is not a pull or a restore, and an entry with nothing to restore', async () => {
    await expect(planBackupRestore(req([]), deps, createTestContext())).rejects.toMatchObject({ code: 'SYNC_BAD_REQUEST' });
    await expect(planBackupRestore(req([], { historyEntryId: 'sync_nope' }), deps, createTestContext())).rejects.toMatchObject({ code: 'BACKUP_MISSING' });
    const hand = (over: Partial<SyncHistoryEntry> & Pick<SyncHistoryEntry, 'id'>): SyncHistoryEntry => ({
      planId: `plan-${over.id}`,
      siteId: site.id,
      siteSlug: site.slug,
      envId: STG.id,
      envName: STG.name,
      direction: 'pull',
      status: 'succeeded',
      startedAt: '2026-12-01T00:00:00.000Z',
      endedAt: '2026-12-01T00:00:01.000Z',
      durationMs: 1000,
      backups: [],
      warnings: [],
      ...over,
    });
    const list = path.join(bdir, '20261201T000000Z-staging-pre-pull-added.json.gz');
    await writeAddedList(list, docroot, [`${THEME}/style.css`]);
    await appendSyncHistory(dataDir, hand({ id: 'sync_push', direction: 'push', files: { paths: [], delete: false, addedList: list } }));
    await expect(planBackupRestore(req([], { historyEntryId: 'sync_push' }), deps, createTestContext())).rejects.toMatchObject({ code: 'SYNC_BAD_REQUEST' });
    // a pull that backed up nothing local and listed no added file
    await appendSyncHistory(dataDir, hand({ id: 'sync_db', db: { mode: 'full', tables: 2 } }));
    await expect(planBackupRestore(req([], { historyEntryId: 'sync_db' }), deps, createTestContext())).rejects.toMatchObject({ code: 'BACKUP_MISSING' });
    // a files archive of another pull than the entry named
    const other = await pull();
    const archiveId = localItems(other).find((i) => !i.startsWith('snapshot:'))!;
    const adds = await pull([{ path: `${THEME}/more.php`, action: 'add', kind: 'file', bytes: 20 }], false);
    await expect(planBackupRestore(req([archiveId], { historyEntryId: adds.id }), deps, createTestContext())).rejects.toMatchObject({ code: 'SYNC_BAD_REQUEST' });
  });

  it('a files-only restore that overwrote nothing can be undone by its history entry id (what it put back is removed)', async () => {
    const entry = await pull([{ path: `${THEME}/old.php`, action: 'delete', kind: 'file', bytes: 0 }], false);
    const result = await executeBackupRestore(await planBackupRestore(req(localItems(entry)), deps, createTestContext()), deps, createTestContext());
    expect(result.preRestoreBackups).toEqual([]);
    expect(await read(`${THEME}/old.php`)).toBe('local old');
    const [restoreEntry] = await readSyncHistory(dataDir, site.id);
    expect(restoreEntry!.files?.addedList).toBeDefined();

    const undo = await planBackupRestore(req([], { historyEntryId: restoreEntry!.id }), deps, createTestContext());
    expect(undo.added).toMatchObject({ remove: [`${THEME}/old.php`], count: 1 });
    expect(undo.warnings.join('\n')).toMatch(/file\(s\) the restore added are REMOVED/);
    await executeBackupRestore(undo, deps, createTestContext());
    expect(await exists(`${THEME}/old.php`)).toBe(false);
    expect(await read(`${THEME}/style.css`)).toBe('local style');
  });

  it('a tar extraction that fails midway is reported and recorded as PARTLY applied; undoing it removes what it put back', async () => {
    await mkdir(path.join(docroot, THEME, 'sub'));
    await writeFile(path.join(docroot, THEME, 'sub', 'gone.txt'), 'local gone');
    const entry = await pull(
      [
        { path: `${THEME}/old.php`, action: 'delete', kind: 'file', bytes: 0 },
        { path: `${THEME}/sub/gone.txt`, action: 'delete', kind: 'file', bytes: 0 },
      ],
      false,
    );
    const plan = await planBackupRestore(req(localItems(entry)), deps, createTestContext());
    expect(plan.files?.count).toBe(2);
    // the sub folder turns read-only after the preview: tar writes old.php, not sub/gone.txt
    await chmod(path.join(docroot, THEME, 'sub'), 0o555);
    let err: unknown;
    try {
      err = await executeBackupRestore(plan, deps, createTestContext()).catch((e: unknown) => e);
    } finally {
      await chmod(path.join(docroot, THEME, 'sub'), 0o755);
    }
    expect(err).toMatchObject({ code: 'BACKUP_RESTORE_FAILED' });
    const e = err as Error & { details: { restored: object; interrupted?: string; historyId?: string; preRestoreBackups: unknown[] } };
    expect(e.message).toMatch(/while restoring files/);
    expect(e.message).toMatch(/PARTLY applied/);
    expect(e.details.interrupted).toBe('files');
    expect(e.details.preRestoreBackups).toEqual([]);
    expect(await read(`${THEME}/old.php`)).toBe('local old');

    const [failed] = await readSyncHistory(dataDir, site.id);
    expect(failed).toMatchObject({ id: e.details.historyId, kind: 'restore', status: 'failed' });
    expect(failed!.warnings.join('\n')).toMatch(/PARTLY applied/);
    expect((await readAddedList(failed!.files!.addedList!)).map((a) => a.path)).toEqual([`${THEME}/old.php`]);

    const undo = await planBackupRestore(req([], { historyEntryId: failed!.id }), deps, createTestContext());
    expect(undo.added).toMatchObject({ remove: [`${THEME}/old.php`], count: 1 });
    await executeBackupRestore(undo, deps, createTestContext());
    expect(await exists(`${THEME}/old.php`)).toBe(false);
  });

  it('a database restore cancelled midway is reported as PARTLY applied, recorded as a cancelled restore', async () => {
    const entry = await pull();
    const plan = await planBackupRestore(req(localItems(entry).filter((i) => i.startsWith('snapshot:'))), deps, createTestContext());
    const ctx = createTestContext();
    local.restoreSnapshot = () => {
      ctx.abort();
      return Promise.reject(new Error('aborted'));
    };
    const err = (await executeBackupRestore(plan, deps, ctx).catch((e: unknown) => e)) as Error & {
      code: string;
      details: { interrupted?: string; historyId?: string; preRestoreBackups: { name?: string }[]; restored: object };
    };
    expect(err.code).toBe('BACKUP_RESTORE_FAILED');
    expect(err.message).toMatch(/while restoring the database/);
    expect(err.message).toMatch(/PARTLY applied/);
    expect(err.details.interrupted).toBe('db');
    expect(err.details.restored).toEqual({});
    expect(err.details.preRestoreBackups[0]!.name).toMatch(/-pre-restore$/);
    const [h] = await readSyncHistory(dataDir, site.id);
    expect(h).toMatchObject({ id: err.details.historyId, kind: 'restore', status: 'cancelled' });
  });

  it('every restore history entry has kind restore: succeeded, failed, cancelled, by history entry id', async () => {
    const entry = await pull();
    const snapOnly = localItems(entry).filter((i) => i.startsWith('snapshot:'));
    await executeBackupRestore(await planBackupRestore(req(snapOnly), deps, createTestContext()), deps, createTestContext());
    const restore = local.restoreSnapshot.bind(local);
    local.restoreSnapshot = () => Promise.reject(new Error('ddev failed'));
    await executeBackupRestore(await planBackupRestore(req(snapOnly), deps, createTestContext()), deps, createTestContext()).catch(() => undefined);
    const ctx = createTestContext();
    local.restoreSnapshot = () => {
      ctx.abort();
      return Promise.reject(new Error('aborted'));
    };
    await executeBackupRestore(await planBackupRestore(req(snapOnly), deps, createTestContext()), deps, ctx).catch(() => undefined);
    local.restoreSnapshot = restore;
    await executeBackupRestore(await planBackupRestore(req(localItems(entry), { historyEntryId: entry.id }), deps, createTestContext()), deps, createTestContext());
    const restores = (await readSyncHistory(dataDir, site.id)).filter((h) => h.id !== entry.id);
    expect(restores.map((h) => [h.kind, h.status])).toEqual([
      ['restore', 'succeeded'],
      ['restore', 'cancelled'],
      ['restore', 'failed'],
      ['restore', 'succeeded'],
    ]);
  });

  it('a folder member of the archive over a file of the docroot is blocked (nothing written)', async () => {
    const entry = await pull();
    const archive = entry.backups.find((b) => b.kind === 'local-files')!.path!;
    await writeFile(path.join(docroot, THEME, 'conf'), 'a file of the user');
    await writeFile(archive, tarGz([{ name: `${THEME}/style.css`, data: 'x' }, { name: `${THEME}/conf/`, type: '5' }]));
    const plan = await planBackupRestore(req(localItems(entry).filter((i) => !i.startsWith('snapshot:'))), deps, createTestContext());
    expect(plan.blockers).toEqual([expect.stringMatching(/conf\/ \(a file stands there now, the archive has a folder\)/)]);
    await expect(executeBackupRestore(plan, deps, createTestContext())).rejects.toMatchObject({ code: 'SYNC_BLOCKED' });
    expect(await read(`${THEME}/conf`)).toBe('a file of the user');
  });

  it('a snapshot made for another database type or version is a blocker, before any pre-restore snapshot', async () => {
    const entry = await pull();
    const name = entry.backups.find((b) => b.kind === 'local-db-snapshot')!.name!;
    local.snapshots = [{ name, at: '2026-12-07T12:00:00.000Z', sizeBytes: 10, dbType: 'mariadb', dbVersion: '10.11' }];
    const plan = await planBackupRestore(req([`snapshot:${name}`]), deps, createTestContext());
    expect(plan.blockers).toEqual([expect.stringMatching(new RegExp(`Snapshot ${name} was made for MariaDB 10\\.11; acme runs MySQL 8\\.0`))]);
    await expect(executeBackupRestore(plan, deps, createTestContext())).rejects.toMatchObject({ code: 'SYNC_BLOCKED' });
    expect(local.calls.some((c) => c.includes('pre-restore'))).toBe(false);
    // the same name for two databases: DDEV may pick either
    local.snapshots = [
      { name, at: '2026-12-07T12:00:00.000Z', sizeBytes: 10, dbType: 'mysql', dbVersion: '8.0' },
      { name, at: '2026-12-07T11:00:00.000Z', sizeBytes: 10, dbType: 'mariadb', dbVersion: '10.11' },
    ];
    expect((await planBackupRestore(req([`snapshot:${name}`]), deps, createTestContext())).blockers).toEqual([expect.stringMatching(/MariaDB 10\.11/)]);
    // made for this database: fine
    local.snapshots = [{ name, at: '2026-12-07T12:00:00.000Z', sizeBytes: 10, dbType: 'mysql', dbVersion: '8.0' }];
    expect((await planBackupRestore(req([`snapshot:${name}`]), deps, createTestContext())).blockers).toEqual([]);
  });

  it('a snapshot or an archive replaced under the same name after the preview: SYNC_PLAN_STALE, nothing written', async () => {
    const entry = await pull();
    const name = entry.backups.find((b) => b.kind === 'local-db-snapshot')!.name!;
    const snapPlan = await planBackupRestore(req([`snapshot:${name}`]), deps, createTestContext());
    expect(snapPlan.db).toMatchObject({ snapshot: name, sizeBytes: expect.any(Number), modifiedAt: expect.any(String) });
    local.snapshots = local.snapshots.map((s) => (s.name === name ? { ...s, at: '2030-01-01T00:00:00.000Z' } : s));
    await expect(executeBackupRestore(snapPlan, deps, createTestContext())).rejects.toMatchObject({ code: 'SYNC_PLAN_STALE' });
    expect(local.calls.some((c) => c.includes('pre-restore'))).toBe(false);

    const archive = entry.backups.find((b) => b.kind === 'local-files')!.path!;
    const filesPlan = await planBackupRestore(req(localItems(entry).filter((i) => !i.startsWith('snapshot:'))), deps, createTestContext());
    expect(filesPlan.files).toMatchObject({ sizeBytes: expect.any(Number), modifiedAt: expect.any(String), digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    // same member names, other content
    await writeFile(archive, tarGz([{ name: `${THEME}/old.php`, data: 'another old, much longer than the first one' }, { name: `${THEME}/style.css`, data: 'another style' }]));
    await expect(executeBackupRestore(filesPlan, deps, createTestContext())).rejects.toMatchObject({ code: 'SYNC_PLAN_STALE' });
    expect(await read(`${THEME}/style.css`)).toBe(`remote ${THEME}/style.css`);
  });

  it('more than 500 files to remove: the plan says how many are not listed, and a swap past the cap is SYNC_PLAN_STALE', async () => {
    const at = new Date('2026-12-01T00:00:00.000Z');
    const paths = Array.from({ length: 503 }, (_, i) => `wp-content/uploads/f${String(i).padStart(4, '0')}.jpg`);
    await mkdir(path.join(docroot, 'wp-content/uploads'), { recursive: true });
    for (const p of paths) {
      await writeFile(path.join(docroot, p), `img ${p}`);
      await utimes(path.join(docroot, p), at, at);
    }
    const list = path.join(bdir, '20261201T000000Z-staging-pre-pull-added.json.gz');
    await writeAddedList(list, docroot, paths);
    await appendSyncHistory(dataDir, {
      id: 'sync_uploads',
      planId: 'plan-uploads',
      siteId: site.id,
      siteSlug: site.slug,
      envId: STG.id,
      envName: STG.name,
      direction: 'pull',
      status: 'succeeded',
      startedAt: '2026-12-01T00:00:00.000Z',
      endedAt: '2026-12-01T00:00:10.000Z',
      durationMs: 10000,
      files: { paths: ['wp-content/uploads'], delete: false, counts: { add: 503, update: 0, delete: 0, dirsAdded: 0, dirsDeleted: 0 }, addedList: list },
      backups: [],
      warnings: [],
    });
    // the last one is gone at preview time
    const last = path.join(docroot, paths[502]!);
    await rm(last);
    const plan = await planBackupRestore(req([], { historyEntryId: 'sync_uploads' }), deps, createTestContext());
    expect(plan.added).toMatchObject({ count: 502, truncated: true, digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(plan.warnings).toContainEqual('2 of the 502 file(s) to remove are not listed in this preview (it lists the first 500)');
    // past the cap: the gone one comes back as it was, another one goes: same count, same listed paths, another set
    await writeFile(last, `img ${paths[502]!}`);
    await utimes(last, at, at);
    await rm(path.join(docroot, paths[501]!));
    await expect(executeBackupRestore(plan, deps, createTestContext())).rejects.toMatchObject({ code: 'SYNC_PLAN_STALE' });
    expect(await exists(paths[0]!)).toBe(true);
  });
});

describe('T174: added folders, the entry undone, plan identity at the first write, another spelling of the data folder', () => {
  const ADDS: FileChange[] = [
    { path: `${THEME}/new.php`, action: 'add', kind: 'file', bytes: 20 },
    { path: `${THEME}/lib/`, action: 'add', kind: 'dir', bytes: 0 },
    { path: `${THEME}/lib/helper.php`, action: 'add', kind: 'file', bytes: 20 },
  ];
  const isDir = (rel: string): Promise<boolean> => lstat(path.join(docroot, rel)).then((s) => s.isDirectory(), () => false);
  const snapshotOf = (e: SyncHistoryEntry): string => `snapshot:${e.backups.find((b) => b.kind === 'local-db-snapshot')!.name!}`;
  const archiveOf = (e: SyncHistoryEntry): string => path.relative(bdir, e.backups.find((b) => b.kind === 'local-files')!.path!);

  it('the folders the pull added are previewed (count, list, warning) and part of the digest: one gone since the preview is SYNC_PLAN_STALE', async () => {
    const entry = await pull([...ADDS, { path: 'wp-content/uploads/2026/', action: 'add', kind: 'dir', bytes: 0 }], false);
    const plan = await planBackupRestore(req([], { historyEntryId: entry.id }), deps, createTestContext());
    expect(plan.blockers).toEqual([]);
    expect(plan.added).toMatchObject({ remove: [`${THEME}/lib/helper.php`, `${THEME}/new.php`], count: 2, dirs: [`${THEME}/lib`, 'wp-content/uploads/2026'], dirCount: 2 });
    expect(plan.warnings).toContainEqual('2 folder(s) the pull added are removed if left empty');
    expect(RestorePlanSchema.parse(JSON.parse(JSON.stringify(plan)))).toEqual(plan);

    // the empty folder goes after the preview: another set of folders
    await rmdir(path.join(docroot, 'wp-content/uploads/2026'));
    await expect(executeBackupRestore(plan, deps, createTestContext())).rejects.toMatchObject({ code: 'SYNC_PLAN_STALE' });
    expect(await exists(`${THEME}/new.php`)).toBe(true);

    const again = await planBackupRestore(req([], { historyEntryId: entry.id }), deps, createTestContext());
    expect(again.added).toMatchObject({ dirs: [`${THEME}/lib`], dirCount: 1 });
    await executeBackupRestore(again, deps, createTestContext());
    expect(await isDir(`${THEME}/lib`)).toBe(false);
    expect(await exists(`${THEME}/new.php`)).toBe(false);
  });

  it('a plan whose only effect would be removing folders is blocked as "Nothing to restore": the folders stay', async () => {
    const entry = await pull(ADDS, false);
    // since the pull: helper.php deleted, new.php edited: only the (now empty) lib folder is left as the pull wrote it
    await rm(path.join(docroot, THEME, 'lib', 'helper.php'));
    await writeFile(path.join(docroot, THEME, 'new.php'), 'edited since the pull');
    const plan = await planBackupRestore(req([], { historyEntryId: entry.id }), deps, createTestContext());
    expect(plan.blockers).toEqual([expect.stringMatching(/^Nothing to restore/)]);
    expect(plan.added).toMatchObject({ remove: [], changed: [`${THEME}/new.php`], count: 0, dirs: [], dirCount: 0 });
    expect(plan.warnings.join('\n')).not.toMatch(/folder/);
    await expect(executeBackupRestore(plan, deps, createTestContext())).rejects.toMatchObject({ code: 'SYNC_BLOCKED' });
    expect(await isDir(`${THEME}/lib`)).toBe(true);
  });

  it('with a files archive but no added file left to remove, the folders the pull added stay (never removed outside the preview)', async () => {
    const entry = await pull(
      [
        { path: `${THEME}/style.css`, action: 'update', kind: 'file', bytes: 10 },
        { path: `${THEME}/cache/`, action: 'add', kind: 'dir', bytes: 0 },
      ],
      false,
    );
    expect(await isDir(`${THEME}/cache`)).toBe(true);
    const plan = await planBackupRestore(req([archiveOf(entry)]), deps, createTestContext());
    expect(plan.blockers).toEqual([]);
    expect(plan.added).toMatchObject({ remove: [], count: 0, dirs: [], dirCount: 0 });
    const result = await executeBackupRestore(plan, deps, createTestContext());
    expect(result.restored).toEqual({ files: 1 });
    expect(await read(`${THEME}/style.css`)).toBe('local style');
    expect(await isDir(`${THEME}/cache`)).toBe(true);
  });

  it('with historyEntryId, a snapshot of another entry (or one no entry names) is SYNC_BAD_REQUEST', async () => {
    const entry = await pull();
    // a restore of its snapshot: that restore's own pre-restore snapshot belongs to the restore entry
    const r = await executeBackupRestore(await planBackupRestore(req([snapshotOf(entry)]), deps, createTestContext()), deps, createTestContext());
    const other = `snapshot:${r.preRestoreBackups[0]!.name!}`;
    const err = await planBackupRestore(req([other], { historyEntryId: entry.id }), deps, createTestContext()).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'SYNC_BAD_REQUEST', message: `${other} is not a backup of ${entry.id}: restore that entry's own snapshot, or the snapshot alone` });
    local.snapshots.push({ name: 'before-upgrade', at: '2026-12-02T10:00:00.000Z', sizeBytes: 10 });
    await expect(planBackupRestore(req(['snapshot:before-upgrade'], { historyEntryId: entry.id, allowUnverified: true }), deps, createTestContext())).rejects.toMatchObject({
      code: 'SYNC_BAD_REQUEST',
    });
    // its own snapshot: fine
    expect((await planBackupRestore(req([snapshotOf(entry)], { historyEntryId: entry.id }), deps, createTestContext())).blockers).toEqual([]);
  });

  it('with historyEntryId, a files archive or a snapshot of the entry left out of the restore is a warning: what it holds is NOT put back', async () => {
    const entry = await pull();
    const archive = entry.backups.find((b) => b.kind === 'local-files')!.path!;
    const snapName = entry.backups.find((b) => b.kind === 'local-db-snapshot')!.name!;
    const filesNote = `${entry.id} made a files archive (${path.basename(archive)}) that is not part of this restore: the files it overwrote or deleted are NOT put back`;
    const dbNote = `${entry.id} made a database snapshot (${snapName}) that is not part of this restore: the database is NOT put back`;
    const snapOnly = await planBackupRestore(req([snapshotOf(entry)], { historyEntryId: entry.id }), deps, createTestContext());
    expect(snapOnly.warnings).toContain(filesNote);
    expect(snapOnly.warnings).not.toContain(dbNote);
    // T177: its files archive left out: the files it added are kept (the files part cannot be undone)
    expect(snapOnly.added).toMatchObject({ count: 2, kept: 'archiveLeftOut' });
    const filesOnly = await planBackupRestore(req([archiveOf(entry)], { historyEntryId: entry.id }), deps, createTestContext());
    expect(filesOnly.warnings).toContain(dbNote);
    expect(filesOnly.warnings).not.toContain(filesNote);
    const both = await planBackupRestore(req(localItems(entry), { historyEntryId: entry.id }), deps, createTestContext());
    expect(both.warnings.join('\n')).not.toMatch(/not part of this restore/);
    // the archive is gone (missing): undoing the rest of the entry says so
    await rm(archive);
    const left = await planBackupRestore(req([snapshotOf(entry)], { historyEntryId: entry.id }), deps, createTestContext());
    expect(left.warnings).toContain(filesNote);
  });

  it('the plan and its backups are checked again right before the first write, after the pre-restore backup: SYNC_PLAN_STALE, nothing restored, the backup kept and named', async () => {
    const entry = await pull();
    const archive = entry.backups.find((b) => b.kind === 'local-files')!.path!;
    const snapName = entry.backups.find((b) => b.kind === 'local-db-snapshot')!.name!;
    const plan = await planBackupRestore(req(localItems(entry)), deps, createTestContext());
    // while the pre-restore snapshot is taken, the archive is replaced (same member names, other content)
    const take = local.snapshot.bind(local);
    local.snapshot = async (name: string) => {
      const made = await take(name);
      await writeFile(archive, tarGz([{ name: `${THEME}/old.php`, data: 'another old, much longer than the first one' }, { name: `${THEME}/style.css`, data: 'another style' }]));
      return made;
    };
    const err = (await executeBackupRestore(plan, deps, createTestContext()).catch((e: unknown) => e)) as Error & {
      code: string;
      details: { preRestoreBackups: { kind: string; name?: string; path?: string }[]; historyId: string };
    };
    expect(err.code).toBe('SYNC_PLAN_STALE');
    expect(err.message).toMatch(/changed since the preview: nothing was restored/);
    const [snap, files] = err.details.preRestoreBackups;
    expect(snap!.name).toMatch(/-pre-restore$/);
    expect(files!.path).toMatch(/-local-pre-restore-files\.tar\.gz$/);
    expect(err.message).toContain(`snapshot ${snap!.name!}`);
    expect(err.message).toContain(files!.path!);
    // nothing written: no database restore, the docroot as it was; the pre-restore backups exist
    expect(local.calls.filter((c) => c.startsWith('restore:'))).toEqual([]);
    expect(await read(`${THEME}/style.css`)).toBe(`remote ${THEME}/style.css`);
    expect(await exists(`${THEME}/new.php`)).toBe(true);
    expect(local.snapshots.map((s) => s.name)).toContain(snap!.name);
    expect((await readTarGzMembers(files!.path!)).length).toBeGreaterThan(0);
    const [h] = await readSyncHistory(dataDir, site.id);
    expect(h).toMatchObject({ id: err.details.historyId, kind: 'restore', status: 'failed', error: { code: 'SYNC_PLAN_STALE' }, backups: err.details.preRestoreBackups });

    // the snapshot to restore replaced while the pre-restore one is taken: the same
    local.snapshot = async (name: string) => {
      const made = await take(name);
      local.snapshots = local.snapshots.map((s) => (s.name === snapName ? { ...s, at: '2030-01-01T00:00:00.000Z' } : s));
      return made;
    };
    const snapPlan = await planBackupRestore(req([`snapshot:${snapName}`]), deps, createTestContext());
    await expect(executeBackupRestore(snapPlan, deps, createTestContext())).rejects.toMatchObject({ code: 'SYNC_PLAN_STALE', message: expect.stringMatching(/nothing was restored/) });
    expect(local.calls.filter((c) => c.startsWith('restore:'))).toEqual([]);
  });

  it('the archive replaced while the database is restored: no file is written from it; reported PARTLY applied with the way back', async () => {
    const entry = await pull();
    const archive = entry.backups.find((b) => b.kind === 'local-files')!.path!;
    const plan = await planBackupRestore(req(localItems(entry)), deps, createTestContext());
    const restore = local.restoreSnapshot.bind(local);
    local.restoreSnapshot = async (name: string, ctx?: JobContext) => {
      await restore(name, ctx);
      await writeFile(archive, tarGz([{ name: `${THEME}/old.php`, data: 'another old, much longer than the first one' }, { name: `${THEME}/style.css`, data: 'another style' }]));
    };
    const err = (await executeBackupRestore(plan, deps, createTestContext()).catch((e: unknown) => e)) as Error & {
      code: string;
      details: { restored: object; interrupted?: string; causeCode?: string; historyId: string };
    };
    expect(err.code).toBe('BACKUP_RESTORE_FAILED');
    expect(err.details.causeCode).toBe('SYNC_PLAN_STALE');
    expect(err.details.interrupted).toBeUndefined();
    expect(err.details.restored).toEqual({ db: entry.backups.find((b) => b.kind === 'local-db-snapshot')!.name });
    expect(err.message).toMatch(/changed after the preview/);
    expect(err.message).toMatch(/PARTLY applied/);
    expect(await read(`${THEME}/style.css`)).toBe(`remote ${THEME}/style.css`);
    expect(await exists(`${THEME}/old.php`)).toBe(false);
  });

  it('the list of files a pull added is found through another spelling of the data folder (a symlink): adds only, and archive plus adds', async () => {
    const real = dataDir;
    await mkdir(real, { recursive: true });
    const alias = path.join(dir, 'data-alias');
    await symlink(real, alias);
    const pullVia = async (changes?: FileChange[], db = true): Promise<SyncHistoryEntry> => {
      dataDir = alias;
      try {
        return await pull(changes, db);
      } finally {
        dataDir = real;
      }
    };

    const adds = await pullVia(ADDS, false);
    expect(adds.files!.addedList!.startsWith(alias + path.sep)).toBe(true);
    const plan = await planBackupRestore(req([], { historyEntryId: adds.id }), deps, createTestContext());
    expect(plan.blockers).toEqual([]);
    expect(plan.added).toMatchObject({ remove: [`${THEME}/lib/helper.php`, `${THEME}/new.php`], count: 2, dirs: [`${THEME}/lib`] });
    expect(plan.warnings.join('\n')).not.toMatch(/outside the backups folder/);
    await executeBackupRestore(plan, deps, createTestContext());
    expect(await exists(`${THEME}/new.php`)).toBe(false);
    expect(await isDir(`${THEME}/lib`)).toBe(false);

    const full = await pullVia();
    const items = (await listSiteBackups(dataDir, site, { runtime: deps.runtime })).items.filter((i) => i.historyEntryId === full.id).map((i) => i.id);
    expect(items).toHaveLength(2);
    const both = await planBackupRestore(req(items, { historyEntryId: full.id }), deps, createTestContext());
    expect(both.added).toMatchObject({ remove: [`${THEME}/lib/helper.php`, `${THEME}/new.php`], count: 2 });
    await executeBackupRestore(both, deps, createTestContext());
    expect(await exists(`${THEME}/new.php`)).toBe(false);
    expect(await read(`${THEME}/old.php`)).toBe('local old');
  });

  it('a list recorded in another folder is not followed into the backups folder: only folders are resolved, never the file', async () => {
    const entry = await pull(ADDS, false);
    const elsewhere = path.join(dir, 'elsewhere');
    await mkdir(elsewhere);
    const link = path.join(elsewhere, path.basename(entry.files!.addedList!));
    await symlink(entry.files!.addedList!, link);
    await appendSyncHistory(dataDir, { ...entry, id: 'sync_linked', files: { ...entry.files!, addedList: link } });
    const plan = await planBackupRestore(req([], { historyEntryId: 'sync_linked' }), deps, createTestContext());
    expect(plan.added).toEqual({ unknown: true });
    expect(plan.warnings.join('\n')).toMatch(/outside the backups folder/);
  });
});

describe('T177: the files part without its archive, members that appear before extraction, the list lstat-ed, folders not put back, blocked after the backup', () => {
  const ADDS: FileChange[] = [
    { path: `${THEME}/new.php`, action: 'add', kind: 'file', bytes: 20 },
    { path: `${THEME}/lib/`, action: 'add', kind: 'dir', bytes: 0 },
    { path: `${THEME}/lib/helper.php`, action: 'add', kind: 'file', bytes: 20 },
  ];
  const isDir = (rel: string): Promise<boolean> => lstat(path.join(docroot, rel)).then((s) => s.isDirectory(), () => false);
  const snapshotOf = (e: SyncHistoryEntry): string => `snapshot:${e.backups.find((b) => b.kind === 'local-db-snapshot')!.name!}`;
  const archiveOf = (e: SyncHistoryEntry): string => path.relative(bdir, e.backups.find((b) => b.kind === 'local-files')!.path!);
  type Failed = Error & {
    code: string;
    details: { preRestoreBackups: { kind: string; name?: string; path?: string }[]; historyId: string; restored?: object; causeCode?: string; interrupted?: string };
  };

  it('undoing a pull whose files archive is not part of the restore keeps the files it added; the snapshot is still restored', async () => {
    const entry = await pull();
    await rm(entry.backups.find((b) => b.kind === 'local-files')!.path!); // pruned
    const plan = await planBackupRestore(req([snapshotOf(entry)], { historyEntryId: entry.id }), deps, createTestContext());
    expect(plan.blockers).toEqual([]);
    expect(plan.added).toMatchObject({ remove: [`${THEME}/lib/helper.php`, `${THEME}/new.php`], count: 2, kept: 'archiveLeftOut' });
    expect(plan.warnings.join('\n')).toMatch(/files part of .* cannot be undone/);
    expect(plan.warnings.join('\n')).not.toMatch(/REMOVED/);
    expect(plan.preRestore).toEqual({ db: true, files: false });
    expect(RestorePlanSchema.parse(JSON.parse(JSON.stringify(plan)))).toEqual(plan);

    const result = await executeBackupRestore(plan, deps, createTestContext());
    expect(result.restored).toEqual({ db: snapshotOf(entry).slice('snapshot:'.length) });
    expect(result.preRestoreBackups.map((b) => b.kind)).toEqual(['local-db-snapshot']);
    expect(local.calls.filter((c) => c.startsWith('restore:'))).toEqual([`restore:${snapshotOf(entry).slice('snapshot:'.length)}`]);
    expect(await read(`${THEME}/new.php`)).toBe(`remote ${THEME}/new.php`);
    expect(await read(`${THEME}/lib/helper.php`)).toBe(`remote ${THEME}/lib/helper.php`);
  });

  it('removeAddedWithoutArchive removes them anyway (asked, never implied); keepAdded still wins', async () => {
    const entry = await pull();
    await rm(entry.backups.find((b) => b.kind === 'local-files')!.path!);
    const plan = await planBackupRestore(req([snapshotOf(entry)], { historyEntryId: entry.id, removeAddedWithoutArchive: true }), deps, createTestContext());
    expect(plan.blockers).toEqual([]);
    expect(plan.added).toMatchObject({ count: 2 });
    expect(plan.added).not.toHaveProperty('kept');
    expect(plan.request?.removeAddedWithoutArchive).toBe(true);
    expect(plan.warnings.join('\n')).toMatch(/2 file\(s\) the pull added are REMOVED/);
    expect(plan.preRestore).toEqual({ db: true, files: true });
    const kept = await planBackupRestore(req([snapshotOf(entry)], { historyEntryId: entry.id, removeAddedWithoutArchive: true, keepAdded: true }), deps, createTestContext());
    expect(kept.added).toMatchObject({ kept: 'keepAdded' });

    const result = await executeBackupRestore(plan, deps, createTestContext());
    expect(result.restored).toMatchObject({ removed: 2 });
    expect(await exists(`${THEME}/new.php`)).toBe(false);
    expect(await isDir(`${THEME}/lib`)).toBe(false);
  });

  it('nothing left to restore once the added files are kept (snapshot gone too): "Nothing to restore"; removeAddedWithoutArchive removes them', async () => {
    const entry = await pull();
    await rm(entry.backups.find((b) => b.kind === 'local-files')!.path!);
    const plan = await planBackupRestore(req([], { historyEntryId: entry.id }), deps, createTestContext());
    expect(plan.blockers).toEqual([expect.stringMatching(/^Nothing to restore/)]);
    expect(plan.added).toMatchObject({ count: 2, kept: 'archiveLeftOut' });
    await expect(executeBackupRestore(plan, deps, createTestContext())).rejects.toMatchObject({ code: 'SYNC_BLOCKED' });
    expect(await exists(`${THEME}/new.php`)).toBe(true);

    const anyway = await planBackupRestore(req([], { historyEntryId: entry.id, removeAddedWithoutArchive: true }), deps, createTestContext());
    expect(anyway.blockers).toEqual([]);
    await executeBackupRestore(anyway, deps, createTestContext());
    expect(await exists(`${THEME}/new.php`)).toBe(false);
  });

  it('a file that appears at an archive member path during the database restore: the files step stops before writing (PARTLY applied), the file is kept and never listed as created', async () => {
    const entry = await pull(); // deleted old.php: absent at backup time, a member of the archive
    const plan = await planBackupRestore(req(localItems(entry)), deps, createTestContext());
    const restore = local.restoreSnapshot.bind(local);
    local.restoreSnapshot = async (name: string, ctx?: JobContext) => {
      await restore(name, ctx);
      await writeFile(path.join(docroot, THEME, 'old.php'), 'written by the user meanwhile');
    };
    const err = (await executeBackupRestore(plan, deps, createTestContext()).catch((e: unknown) => e)) as Failed;
    expect(err.code).toBe('BACKUP_RESTORE_FAILED');
    expect(err.details.causeCode).toBe('SYNC_PLAN_STALE');
    expect(err.message).toContain(`${THEME}/old.php`);
    expect(err.message).toMatch(/PARTLY applied/);
    expect(err.details.restored).toEqual({ db: entry.backups.find((b) => b.kind === 'local-db-snapshot')!.name });
    expect(await read(`${THEME}/old.php`)).toBe('written by the user meanwhile');
    expect(await read(`${THEME}/style.css`)).toBe(`remote ${THEME}/style.css`);
    expect(await exists(`${THEME}/new.php`)).toBe(true);
    const [h] = await readSyncHistory(dataDir, site.id);
    expect(h).toMatchObject({ id: err.details.historyId, kind: 'restore', status: 'failed' });
    expect(h!.files?.addedList).toBeUndefined();
  });

  it('T178: the archive unreadable before the pre-write check (a file appeared meanwhile): nothing recorded as created, no "some files may be written"', async () => {
    const entry = await pull(); // deleted old.php: absent at backup time, a member of the archive
    const plan = await planBackupRestore(req(localItems(entry)), deps, createTestContext());
    const restore = local.restoreSnapshot.bind(local);
    local.restoreSnapshot = async (name: string, ctx?: JobContext) => {
      await restore(name, ctx);
      // after the 1b re-check: the user re-creates old.php, and the archive goes away (another process's cleanup)
      await writeFile(path.join(docroot, THEME, 'old.php'), 'written by the user meanwhile');
      await rm(entry.backups.find((b) => b.kind === 'local-files')!.path!);
    };
    const err = (await executeBackupRestore(plan, deps, createTestContext()).catch((e: unknown) => e)) as Failed;
    expect(err.code).toBe('BACKUP_RESTORE_FAILED');
    expect(err.details.interrupted).toBeUndefined();
    expect(err.message).not.toMatch(/some files may be written/);
    expect(err.details.restored).toEqual({ db: entry.backups.find((b) => b.kind === 'local-db-snapshot')!.name });
    expect(await read(`${THEME}/old.php`)).toBe('written by the user meanwhile');
    const [h] = await readSyncHistory(dataDir, site.id);
    expect(h).toMatchObject({ id: err.details.historyId, kind: 'restore', status: 'failed' });
    expect(h!.files?.addedList).toBeUndefined();
    expect(h!.files?.counts?.add ?? 0).toBe(0);
    expect(h!.warnings.join('\n')).not.toMatch(/some files may be written/);
  });

  it('a files-only restore: a file that appears after the backup stops it before any write (SYNC_PLAN_STALE, the backup named); a folder that appears is not listed as created', async () => {
    await mkdir(path.join(docroot, THEME, 'sub'));
    await writeFile(path.join(docroot, THEME, 'sub', 'a.php'), 'local a');
    const entry = await pull(
      [
        { path: `${THEME}/style.css`, action: 'update', kind: 'file', bytes: 10 },
        { path: `${THEME}/old.php`, action: 'delete', kind: 'file', bytes: 0 },
        { path: `${THEME}/sub/a.php`, action: 'delete', kind: 'file', bytes: 0 },
      ],
      false,
    );
    await rmdir(path.join(docroot, THEME, 'sub'));
    const archives = async (): Promise<number> => (await readdir(bdir)).filter((n) => n.endsWith('-local-pre-restore-files.tar.gz')).length;
    /** Runs `fn` once a new pre-restore files archive exists (the backup step is done), on the next snapshot listing. */
    const afterBackup = async (fn: () => Promise<unknown>): Promise<void> => {
      const list = local.listSnapshots.bind(local);
      const before = await archives();
      let done = false;
      local.listSnapshots = async () => {
        if (!done && (await archives()) > before) {
          done = true;
          await fn();
        }
        return list();
      };
    };

    await afterBackup(() => writeFile(path.join(docroot, THEME, 'old.php'), 'written by the user meanwhile'));
    const plan = await planBackupRestore(req([archiveOf(entry)]), deps, createTestContext());
    const err = (await executeBackupRestore(plan, deps, createTestContext()).catch((e: unknown) => e)) as Failed;
    expect(err.code).toBe('SYNC_PLAN_STALE');
    expect(err.message).toContain(`${THEME}/old.php`);
    expect(err.message).toMatch(/no file was written/);
    expect(err.message).toContain(err.details.preRestoreBackups[0]!.path!);
    expect(await read(`${THEME}/old.php`)).toBe('written by the user meanwhile');
    expect(await read(`${THEME}/style.css`)).toBe(`remote ${THEME}/style.css`);
    expect(await exists(`${THEME}/sub/a.php`)).toBe(false);
    await rm(path.join(docroot, THEME, 'old.php'));
    const [failed] = await readSyncHistory(dataDir, site.id);
    expect(failed).toMatchObject({ kind: 'restore', status: 'failed', error: { code: 'SYNC_PLAN_STALE' } });

    // a folder the extraction would create appears meanwhile: the restore goes on, the folder is not "created by the restore"
    await afterBackup(() => mkdir(path.join(docroot, THEME, 'sub')));
    const again = await planBackupRestore(req([archiveOf(entry)]), deps, createTestContext());
    const result = await executeBackupRestore(again, deps, createTestContext());
    expect(await read(`${THEME}/sub/a.php`)).toBe('local a');
    const h = (await readSyncHistory(dataDir, site.id)).find((x) => x.id === result.historyId)!;
    const listed = (await readAddedList(h.files!.addedList!)).map((a) => a.path).sort();
    expect(listed).toEqual([`${THEME}/old.php`, `${THEME}/sub/a.php`]);
  });

  it('the list of files a pull added is lstat-ed: a symbolic link (to a valid list) or a folder at its name is unknown, nothing is removed', async () => {
    const entry = await pull();
    const list = entry.files!.addedList!;
    const elsewhere = path.join(dir, 'elsewhere.json.gz');
    await writeFile(elsewhere, await readFile(list));
    await rm(list);
    await symlink(elsewhere, list);
    await expect(readAddedList(list)).rejects.toThrow();
    const plan = await planBackupRestore(req(localItems(entry), { historyEntryId: entry.id }), deps, createTestContext());
    expect(plan.added).toEqual({ unknown: true });
    expect(plan.warnings.join('\n')).toMatch(/not a regular file/);
    await executeBackupRestore(plan, deps, createTestContext());
    expect(await read(`${THEME}/new.php`)).toBe(`remote ${THEME}/new.php`);
    expect(await read(`${THEME}/old.php`)).toBe('local old');

    const adds = await pull(ADDS, false);
    await rm(adds.files!.addedList!);
    await mkdir(adds.files!.addedList!);
    const folder = await planBackupRestore(req([], { historyEntryId: adds.id }), deps, createTestContext());
    expect(folder.added).toEqual({ unknown: true });
    expect(folder.warnings.join('\n')).toMatch(/not a regular file/);
  });

  it('empty folders a restore removes are not put back when that restore is undone: the preview says so', async () => {
    const entry = await pull([...ADDS, { path: 'wp-content/uploads/2026/', action: 'add', kind: 'dir', bytes: 0 }], false);
    const plan = await planBackupRestore(req([], { historyEntryId: entry.id }), deps, createTestContext());
    expect(plan.warnings).toContainEqual(expect.stringMatching(/undo.*empty .*not put back|not put back.*undo/i));
    const result = await executeBackupRestore(plan, deps, createTestContext());
    expect(await isDir('wp-content/uploads/2026')).toBe(false);
    expect(await isDir(`${THEME}/lib`)).toBe(false);

    const restoreEntry = (await readSyncHistory(dataDir, site.id)).find((h) => h.id === result.historyId)!;
    const undo = await planBackupRestore(req(localItems(restoreEntry), { historyEntryId: result.historyId }), deps, createTestContext());
    await executeBackupRestore(undo, deps, createTestContext());
    expect(await read(`${THEME}/new.php`)).toBe(`remote ${THEME}/new.php`);
    expect(await read(`${THEME}/lib/helper.php`)).toBe(`remote ${THEME}/lib/helper.php`);
    expect(await isDir('wp-content/uploads/2026')).toBe(false); // empty: not put back
    // no warning when no folder is removed
    const noDirs = await pull([{ path: `${THEME}/solo.php`, action: 'add', kind: 'file', bytes: 20 }], false);
    const solo = await planBackupRestore(req([], { historyEntryId: noDirs.id }), deps, createTestContext());
    expect(solo.warnings.join('\n')).not.toMatch(/not put back/);
  });

  it('blocked after the pre-restore backup (the site stopped meanwhile): SYNC_BLOCKED naming the backup, nothing restored, a failed history entry', async () => {
    const entry = await pull();
    const plan = await planBackupRestore(req(localItems(entry)), deps, createTestContext());
    expect(plan.blockers).toEqual([]);
    const take = local.snapshot.bind(local);
    local.snapshot = async (name: string) => {
      const made = await take(name);
      state = 'stopped';
      return made;
    };
    const err = (await executeBackupRestore(plan, deps, createTestContext()).catch((e: unknown) => e)) as Failed;
    expect(err.code).toBe('SYNC_BLOCKED');
    expect(err.message).toMatch(/Start the site first/);
    expect(err.message).toMatch(/Nothing was restored/);
    const [snap, files] = err.details.preRestoreBackups;
    expect(snap).toMatchObject({ kind: 'local-db-snapshot', name: expect.stringMatching(/-pre-restore$/) });
    expect(files).toMatchObject({ kind: 'local-files', path: expect.stringMatching(/-local-pre-restore-files\.tar\.gz$/) });
    expect(err.message).toContain(`snapshot ${snap!.name!}`);
    expect(err.message).toContain(files!.path!);
    expect(typeof err.details.historyId).toBe('string');
    expect(local.calls.filter((c) => c.startsWith('restore:'))).toEqual([]);
    expect(await read(`${THEME}/style.css`)).toBe(`remote ${THEME}/style.css`);
    expect(await exists(`${THEME}/old.php`)).toBe(false);
    expect(await exists(`${THEME}/new.php`)).toBe(true);
    const [h] = await readSyncHistory(dataDir, site.id);
    expect(h).toMatchObject({ id: err.details.historyId, kind: 'restore', status: 'failed', error: { code: 'SYNC_BLOCKED' }, backups: err.details.preRestoreBackups });
  });
});

describe('T180: the environment a restore records', () => {
  const entryOf = async (id: string): Promise<SyncHistoryEntry> => (await readSyncHistory(dataDir, site.id)).find((h) => h.id === id)!;

  it("undoing a restore (its pre-restore backups) records local, not the environment of the pull the first restore undid", async () => {
    const entry = await pull();
    const a = await executeBackupRestore(await planBackupRestore(req(localItems(entry)), deps, createTestContext()), deps, createTestContext());
    const restoreA = await entryOf(a.historyId);
    // restore A undoes the pull: it keeps the pull's environment
    expect(restoreA).toMatchObject({ kind: 'restore', envId: STG.id, envName: 'staging' });
    // its pre-restore backups are listed with that environment (from the history)
    const inv = await listSiteBackups(dataDir, site, { runtime: deps.runtime });
    expect(inv.items.filter((i) => i.historyEntryId === a.historyId).map((i) => i.envName)).toEqual(['staging', 'staging']);

    const b = await executeBackupRestore(await planBackupRestore(req(localItems(restoreA)), deps, createTestContext()), deps, createTestContext());
    expect(await entryOf(b.historyId)).toMatchObject({ kind: 'restore', envId: '', envName: 'local' });
    expect(await entryOf(a.historyId)).toMatchObject({ envId: STG.id, envName: 'staging' });
  });

  it('undoing a restore by its history entry id records local too; undoing the pull by its id keeps the pull environment', async () => {
    const entry = await pull();
    const a = await executeBackupRestore(await planBackupRestore(req(localItems(entry), { historyEntryId: entry.id }), deps, createTestContext()), deps, createTestContext());
    const restoreA = await entryOf(a.historyId);
    expect(restoreA).toMatchObject({ envId: STG.id, envName: 'staging' });
    const b = await executeBackupRestore(
      await planBackupRestore(req(localItems(restoreA), { historyEntryId: a.historyId }), deps, createTestContext()),
      deps,
      createTestContext(),
    );
    expect(await entryOf(b.historyId)).toMatchObject({ kind: 'restore', envId: '', envName: 'local' });
    // and a restore of B's own backups (a restore of a restore of a restore) is local as well
    const c = await executeBackupRestore(
      await planBackupRestore(req(localItems(await entryOf(b.historyId)), { historyEntryId: b.historyId }), deps, createTestContext()),
      deps,
      createTestContext(),
    );
    expect(await entryOf(c.historyId)).toMatchObject({ envId: '', envName: 'local' });
  });
});

describe('inventory: pre-restore archives', () => {
  it('lists <ts>-local-pre-restore-files.tar.gz as local-files with no direction (and no environment from the name)', async () => {
    await mkdir(bdir, { recursive: true });
    await writeFile(path.join(bdir, '20261205T080000Z-local-pre-restore-files.tar.gz'), tarGz([{ name: 'a.txt', data: 'a' }]));
    await writeFile(path.join(bdir, '20261205T080000Z-local-pre-restore-added.json.gz'), 'not a backup');
    const inv = await listSiteBackups(dataDir, site, { runtime: deps.runtime });
    expect(inv.items.map((i) => i.id)).toEqual(['20261205T080000Z-local-pre-restore-files.tar.gz']);
    const [item] = inv.items;
    expect(item).toMatchObject({ kind: 'local-files', at: '2026-12-05T08:00:00.000Z', state: 'present' });
    expect(item!.direction).toBeUndefined();
    expect(item!.envName).toBeUndefined();
  });
});

describe('added-files list helpers', () => {
  it('round-trips path, size and mtime (folders end with /)', async () => {
    await mkdir(path.join(docroot, 'x/y'), { recursive: true });
    await writeFile(path.join(docroot, 'x/y/z.txt'), 'abc');
    await utimes(path.join(docroot, 'x/y/z.txt'), new Date('2026-12-01T00:00:00.000Z'), new Date('2026-12-01T00:00:00.000Z'));
    const file = path.join(bdir, 'list.json.gz');
    const n = await writeAddedList(file, docroot, ['x/y/', 'x/y/z.txt', 'not/there.txt']);
    expect(n).toBe(2);
    const list = await readAddedList(file);
    expect(list).toEqual([
      { path: 'x/y/', size: 0, mtimeMs: expect.any(Number) },
      { path: 'x/y/z.txt', size: 3, mtimeMs: Date.parse('2026-12-01T00:00:00.000Z') },
    ]);
  });
});

/** Keep the plan type in use (the tests above build plans through planBackupRestore only). */
export type _Plan = RestorePlan;
