import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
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
const req = (items: string[], extra: { keepAdded?: boolean; allowUnverified?: boolean } = {}) => ({ siteId: site.id, items, ...extra });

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
    expect(plan.db).toEqual({ snapshot: entry.backups.find((b) => b.kind === 'local-db-snapshot')!.name, at: entry.startedAt });
    expect(plan.files).toEqual({
      archive: entry.backups.find((b) => b.kind === 'local-files')!.path,
      overwrite: [`${THEME}/old.php`, `${THEME}/style.css`],
      count: 2,
      truncated: false,
    });
    expect(plan.added).toEqual({ remove: [`${THEME}/lib/helper.php`, `${THEME}/new.php`], changed: [], count: 2, truncated: false });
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
    const own = 'navette-20261203T000000Z';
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
    expect(db.db).toEqual({ snapshot: 'before-upgrade', at: '2026-12-02T10:00:00.000Z' });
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
    expect(plan.added).toEqual({ remove: [`${THEME}/lib/helper.php`], changed: [`${THEME}/new.php`], count: 1, truncated: false });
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
    expect(undo.added).toEqual({ remove: [`${THEME}/old.php`], changed: [], count: 1, truncated: false });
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

  it('the snapshot of a pull that only added files also removes what it added', async () => {
    const entry = await pull([{ path: `${THEME}/new.php`, action: 'add', kind: 'file', bytes: 20 }]);
    expect(entry.backups.map((b) => b.kind)).toEqual(['local-db-snapshot']);
    const plan = await planBackupRestore(req(localItems(entry)), deps, createTestContext());
    expect(plan.added).toMatchObject({ remove: [`${THEME}/new.php`], count: 1 });
    const result = await executeBackupRestore(plan, deps, createTestContext());
    expect(result.restored).toEqual({ db: entry.backups[0]!.name, removed: 1 });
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
