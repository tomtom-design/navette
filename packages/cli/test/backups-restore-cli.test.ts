import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendSyncHistory, backupsDir, createTarGz, readSyncHistory, RestorePlanSchema, SiteRegistry, writeAddedList } from '@navette/core';
import type { RuntimeState, Site, SyncHistoryEntry } from '@navette/core';
import { runCli } from '../src/program.js';
import { backupsCliDeps } from '../src/commands/backups.js';
import type { CliIO } from '../src/io.js';
import { FakeLocal } from '../../core/test/helpers/fake-sync.js';
import { createTestContext } from '../../core/test/helpers/fake-context.js';

// Scratch data dir and docroot only (mkdtemp): the real Navette data folder and real sites are never touched.
let dir: string;
let dataDir: string;
let site: Site;
let local: FakeLocal;
let state: RuntimeState;
let prompts: string[];
let answers: string[];
let archiveId: string;

const THEME = 'wp-content/themes/acme';
const SNAP = 'navette-20261207T125959Z-pre-pull';
const PULL_ID = 'sync_pull1';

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

const read = (rel: string): Promise<string | undefined> => readFile(path.join(site.docroot, rel), 'utf8').catch(() => undefined);

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-restore-cli-'));
  dataDir = path.join(dir, 'data');
  const root = path.join(dir, 'acme');
  const docroot = path.join(root, 'app', 'public');
  await mkdir(path.join(docroot, THEME), { recursive: true });
  const registry = new SiteRegistry({ dataDir });
  site = await registry.addSite({
    slug: 'acme',
    name: 'Acme',
    root,
    docroot,
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [{ name: 'staging', host: { type: 'wpengine', install: 'acmestg' } }],
  });
  const env = site.environments[0]!;

  // A pull from staging, by hand: style.css overwritten (backed up first), new.php added (listed in the sidecar).
  const bdir = backupsDir(dataDir, site.slug);
  await writeFile(path.join(docroot, THEME, 'style.css'), 'pre-pull style');
  archiveId = '20261207T125959Z-staging-pre-pull-files.tar.gz';
  await createTarGz(docroot, [`${THEME}/style.css`], path.join(bdir, archiveId), path.join(dir, 'tmp'), createTestContext());
  await writeFile(path.join(docroot, THEME, 'style.css'), 'pulled style');
  await writeFile(path.join(docroot, THEME, 'new.php'), 'pulled new');
  const addedList = path.join(bdir, '20261207T125958Z-staging-pre-pull-added.json.gz');
  await writeAddedList(addedList, docroot, [`${THEME}/new.php`]);
  const entry: SyncHistoryEntry = {
    id: PULL_ID,
    planId: 'plan-1',
    siteId: site.id,
    siteSlug: site.slug,
    envId: env.id,
    envName: env.name,
    direction: 'pull',
    status: 'succeeded',
    startedAt: '2026-12-07T12:59:58.000Z',
    endedAt: '2026-12-07T13:00:10.000Z',
    durationMs: 12000,
    files: { paths: [], delete: false, counts: { add: 1, update: 1, delete: 0, dirsAdded: 0, dirsDeleted: 0 }, addedList },
    db: { mode: 'full', tables: 2 },
    backups: [
      { kind: 'local-db-snapshot', name: SNAP, description: 'Local database before the pull' },
      { kind: 'local-files', path: path.join(bdir, archiveId), description: '1 local file(s) that the pull overwrites or deletes' },
    ],
    warnings: [],
  };
  await appendSyncHistory(dataDir, entry);

  local = new FakeLocal(site, docroot);
  local.snapshots = [
    { name: SNAP, at: '2026-12-07T12:59:59.000Z', sizeBytes: 100 },
    { name: 'before-upgrade', at: '2026-12-01T09:00:00.000Z', sizeBytes: 100 },
  ];
  state = 'running';
  prompts = [];
  answers = [];
  backupsCliDeps.runtime = () => ({ localTarget: () => local, status: () => Promise.resolve({ state }) });
  backupsCliDeps.prompt = (q) => {
    prompts.push(q);
    return Promise.resolve(answers.shift() ?? '');
  };
});

afterEach(async () => {
  delete backupsCliDeps.runtime;
  delete backupsCliDeps.prompt;
  await chmod(path.join(site.docroot, THEME), 0o755).catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
});

const restoreCalls = (): string[] => local.calls.filter((c) => c.startsWith('restore:') || c.startsWith('snapshot:'));

describe('navette backups restore', () => {
  it('--dry-run prints what is overwritten and removed, and changes nothing', async () => {
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', PULL_ID, '--dry-run'], io)).toBe(0);
    const out = io.stdout();
    expect(out).toContain(`Database: REPLACED by snapshot ${SNAP}`);
    expect(out).toContain(`  ~ ${THEME}/style.css`);
    expect(out).toContain(`  - ${THEME}/new.php`);
    expect(out).toContain('Before the restore: a snapshot of the database, an archive of the current files it overwrites or removes');
    expect(out).toContain('Dry run: nothing changed.');
    expect(restoreCalls()).toEqual([]);
    expect(prompts).toEqual([]);
    expect(await read(`${THEME}/style.css`)).toBe('pulled style');
  });

  it('--dry-run --json prints the plan as JSON (RestorePlanSchema)', async () => {
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', `snapshot:${SNAP}`, archiveId, '--dry-run', '--json'], io)).toBe(0);
    const plan = RestorePlanSchema.parse(JSON.parse(io.stdout()));
    expect(plan.db?.snapshot).toBe(SNAP);
    expect(plan.added).toMatchObject({ remove: [`${THEME}/new.php`] });
  });

  it('a history entry id means every local backup of that pull; asks before restoring (no: nothing done)', async () => {
    answers.push('n');
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', PULL_ID], io)).toBe(0);
    expect(prompts).toEqual([expect.stringMatching(/Restore these backups onto acme\? \[y\/N\]/)]);
    expect(io.stdout()).toContain('Nothing done.');
    expect(restoreCalls()).toEqual([]);
  });

  it('yes at the prompt: pre-restore backup, then the restore; prints how to undo it', async () => {
    answers.push('y');
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', PULL_ID], io)).toBe(0);
    expect(restoreCalls()).toEqual([expect.stringMatching(/^snapshot:navette-\d{8}T\d{6}Z-pre-restore$/), `restore:${SNAP}`]);
    expect(await read(`${THEME}/style.css`)).toBe('pre-pull style');
    expect(await read(`${THEME}/new.php`)).toBeUndefined();
    const out = io.stdout();
    expect(out).toMatch(/Restored: database from snapshot navette-20261207T125959Z-pre-pull, 1 file\(s\), 1 added file\(s\) removed/);
    expect(out).toMatch(/Before the restore: snapshot navette-\d{8}T\d{6}Z-pre-restore/);
    expect(out).toMatch(/To undo: navette backups restore acme restore_\w+/);
    const [h] = await readSyncHistory(dataDir, site.id);
    expect(h).toMatchObject({ kind: 'restore', status: 'succeeded' });
  });

  it('refuses without --yes when not interactive, and with --json', async () => {
    delete backupsCliDeps.prompt;
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', PULL_ID], io)).toBe(1);
    expect(io.stderr()).toMatch(/not interactive: pass --yes/);
    backupsCliDeps.prompt = () => Promise.resolve('y');
    const json = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', PULL_ID, '--json'], json)).toBe(1);
    expect(json.stderr()).toMatch(/--json: pass --yes/);
    expect(restoreCalls()).toEqual([]);
  });

  it('--yes --json --keep-added: one JSON document, the added file kept', async () => {
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', PULL_ID, '--yes', '--json', '--keep-added'], io)).toBe(0);
    const out = JSON.parse(io.stdout()) as { plan: unknown; result: { restored: { removed?: number }; preRestoreBackups: unknown[] } };
    expect(RestorePlanSchema.parse(out.plan).request?.keepAdded).toBe(true);
    expect(out.result.restored.removed ?? 0).toBe(0);
    expect(await read(`${THEME}/new.php`)).toBe('pulled new');
    expect(await read(`${THEME}/style.css`)).toBe('pre-pull style');
  });

  it('a backup the history does not name needs --unverified', async () => {
    const stray = '20261201T000000Z-staging-pre-pull-files.tar.gz';
    await createTarGz(site.docroot, [`${THEME}/style.css`], path.join(backupsDir(dataDir, site.slug), stray), path.join(dir, 'tmp'), createTestContext());
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', stray, '--yes'], io)).toBe(1);
    expect(io.stderr()).toContain(
      `${stray} is not named in this site's sync history: it may belong to another site that used the same name, or be incomplete. Restore it only if you know where it came from (--unverified)`,
    );
    expect(restoreCalls()).toEqual([]);

    // --unverified: the confirmation says why it is not trusted (no: nothing done)
    answers.push('n');
    const asked = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', stray, '--unverified'], asked)).toBe(0);
    expect(prompts).toEqual([
      expect.stringContaining(
        "1 of these backups is not named in acme's sync history: it may belong to another site that used the same name, or be incomplete. Restore anyway onto acme? [y/N]",
      ),
    ]);
    expect(asked.stdout()).toContain('Nothing done.');

    const ok = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', stray, '--yes', '--unverified'], ok)).toBe(0);
    expect(ok.stdout()).toContain('may belong to another site that used the same name, or be incomplete');
    expect(await read(`${THEME}/style.css`)).toBe('pulled style');
  });

  it('an unknown backup or history id is an error naming it', async () => {
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', 'nope', '--dry-run'], io)).toBe(1);
    expect(io.stderr()).toMatch(/nope/);
  });

  it('a database restore of a stopped site is refused with the blocker', async () => {
    state = 'stopped';
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', PULL_ID, '--yes'], io)).toBe(1);
    expect(io.stderr()).toMatch(/Start the site first/);
    expect(restoreCalls()).toEqual([]);
  });

  it('a failed restore names the pre-restore backups and how to go back', async () => {
    // the database is restored, then the theme folder turns read-only: the files cannot be written back
    const restore = local.restoreSnapshot.bind(local);
    local.restoreSnapshot = async (name, ctx) => {
      await restore(name, ctx);
      await chmod(path.join(site.docroot, THEME), 0o555);
    };
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', PULL_ID, '--yes'], io)).toBe(1);
    const err = io.stderr();
    expect(err).toMatch(/Restore failed/);
    expect(err).toMatch(/navette-\d{8}T\d{6}Z-pre-restore/);
    // T172: the restore's own history entry id (its pre-restore backups, and what it put back)
    expect(err).toMatch(/To go back: navette backups restore acme restore_\w+/);
    const [failed] = await readSyncHistory(dataDir, site.id);
    expect(err).toContain(`To go back: navette backups restore acme ${failed!.id}`);
  });

  it('T172: a tar extraction that fails midway says PARTLY applied, prints how to go back, and going back removes what it put back', async () => {
    // A pull that deleted style.css and other/a.css (its archive holds both). Restoring it overwrites nothing (no
    // pre-restore archive); the other folder turns read-only: tar writes style.css back, not a.css.
    const OTHER = 'wp-content/themes/other';
    await mkdir(path.join(site.docroot, OTHER), { recursive: true });
    await writeFile(path.join(site.docroot, OTHER, 'a.css'), 'other a');
    await writeFile(path.join(site.docroot, THEME, 'style.css'), 'pre-pull style');
    const bdir = backupsDir(dataDir, site.slug);
    const two = '20261208T000000Z-staging-pre-pull-files.tar.gz';
    await createTarGz(site.docroot, [`${THEME}/style.css`, `${OTHER}/a.css`], path.join(bdir, two), path.join(dir, 'tmp'), createTestContext());
    await rm(path.join(site.docroot, THEME, 'style.css'));
    await rm(path.join(site.docroot, OTHER, 'a.css'));
    const [pulled] = await readSyncHistory(dataDir, site.id);
    await appendSyncHistory(dataDir, {
      ...pulled!,
      id: 'sync_pull2',
      startedAt: '2026-12-08T00:00:00.000Z',
      files: { paths: [], delete: true, counts: { add: 0, update: 0, delete: 2, dirsAdded: 0, dirsDeleted: 0 } },
      db: undefined,
      backups: [{ kind: 'local-files', path: path.join(bdir, two), description: '2 local file(s)' }],
    });
    await chmod(path.join(site.docroot, OTHER), 0o555);
    const io = memoryIO();
    try {
      expect(await runCli(['backups', 'restore', 'acme', 'sync_pull2', '--yes'], io)).toBe(1);
    } finally {
      await chmod(path.join(site.docroot, OTHER), 0o755);
    }
    const err = io.stderr();
    expect(err).toMatch(/while restoring files/);
    expect(err).toMatch(/PARTLY applied/);
    const [failed] = await readSyncHistory(dataDir, site.id);
    expect(failed).toMatchObject({ kind: 'restore', status: 'failed' });
    expect(err).toContain(`To go back: navette backups restore acme ${failed!.id}`);
    expect(await read(`${THEME}/style.css`)).toBe('pre-pull style');

    const back = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', failed!.id, '--yes'], back)).toBe(0);
    expect(back.stdout()).toContain(`  - ${THEME}/style.css`);
    expect(await read(`${THEME}/style.css`)).toBeUndefined();
  });

  it('T172: a pull that only added files is restored by its history entry id (no backup item)', async () => {
    const bdir = backupsDir(dataDir, site.slug);
    await writeFile(path.join(site.docroot, THEME, 'added.php'), 'pulled added');
    const list = path.join(bdir, '20261208T000000Z-staging-pre-pull-added.json.gz');
    await writeAddedList(list, site.docroot, [`${THEME}/added.php`]);
    const [pulled] = await readSyncHistory(dataDir, site.id);
    await appendSyncHistory(dataDir, {
      ...pulled!,
      id: 'sync_adds',
      startedAt: '2026-12-08T00:00:00.000Z',
      files: { paths: [], delete: false, counts: { add: 1, update: 0, delete: 0, dirsAdded: 0, dirsDeleted: 0 }, addedList: list },
      db: undefined,
      backups: [],
    });
    const dry = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', 'sync_adds', '--dry-run'], dry)).toBe(0);
    expect(dry.stdout()).toContain('Files the pull added: 1 REMOVED');
    expect(dry.stdout()).toContain(`  - ${THEME}/added.php`);
    expect(dry.stdout()).toContain('Before the restore: an archive of the current files it overwrites or removes');

    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', 'sync_adds', '--yes'], io)).toBe(0);
    expect(io.stdout()).toMatch(/Restored: 1 added file\(s\) removed/);
    expect(io.stdout()).toMatch(/To undo: navette backups restore acme restore_\w+/);
    expect(await read(`${THEME}/added.php`)).toBeUndefined();
    expect(await read(`${THEME}/new.php`)).toBe('pulled new');
    expect(restoreCalls()).toEqual([]);
  });

  it('T172: a files-only restore that overwrote nothing prints how to undo it, and the undo removes what it put back', async () => {
    await rm(path.join(site.docroot, THEME, 'style.css'));
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', archiveId, '--yes', '--keep-added'], io)).toBe(0);
    expect(await read(`${THEME}/style.css`)).toBe('pre-pull style');
    const [h] = await readSyncHistory(dataDir, site.id);
    expect(h!.backups).toEqual([]);
    expect(io.stdout()).toContain(`To undo: navette backups restore acme ${h!.id}`);

    const undo = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', h!.id, '--yes'], undo)).toBe(0);
    expect(await read(`${THEME}/style.css`)).toBeUndefined();
    expect(await read(`${THEME}/new.php`)).toBe('pulled new');
  });

  it("T174: prints the inventory's warnings; a history entry whose files archive is not a regular file: the preview says its files are NOT put back", async () => {
    // the archive the pull's history names is now a symbolic link: listed name-only, not part of the entry's restore
    const archive = path.join(backupsDir(dataDir, site.slug), archiveId);
    const moved = path.join(dir, 'moved.tar.gz');
    await rename(archive, moved);
    await symlink(moved, archive);
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', PULL_ID, '--dry-run'], io)).toBe(0);
    expect(io.stderr()).toContain('! 1 backup(s) named in the sync history are not a regular backup file or folder: not verified');
    const out = io.stdout();
    expect(out).toContain(`${PULL_ID} made a files archive (${archiveId}) that is not part of this restore: the files it overwrote or deleted are NOT put back`);
    expect(out).toContain(`Database: REPLACED by snapshot ${SNAP}`);
    expect(out).not.toContain('Files: ');
    // T177: without its files archive, the files it added are kept
    expect(out).toContain('Files the pull added: 1 KEPT (its files archive is not part of this restore; --remove-added removes them)');
    expect(out).toContain(`  = ${THEME}/new.php`);
  });

  it('T174: a history entry whose files archive is gone (missing): the rest is restored, the preview says its files are NOT put back', async () => {
    await rm(path.join(backupsDir(dataDir, site.slug), archiveId));
    const dry = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', PULL_ID, '--dry-run'], dry)).toBe(0);
    expect(dry.stdout()).toContain(`${PULL_ID} made a files archive (${archiveId}) that is not part of this restore: the files it overwrote or deleted are NOT put back`);
    expect(dry.stdout()).not.toContain('Files: ');
    // the archive named alone is still refused: it is gone
    const alone = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', archiveId, '--dry-run'], alone)).toBe(1);
    expect(alone.stderr()).toMatch(/no longer on disk/);

    // T177: the database is restored, the file the pull added is KEPT (--yes never removes it without the archive)
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', PULL_ID, '--yes'], io)).toBe(0);
    expect(restoreCalls()).toEqual([expect.stringMatching(/-pre-restore$/), `restore:${SNAP}`]);
    expect(await read(`${THEME}/new.php`)).toBe('pulled new');
    expect(await read(`${THEME}/style.css`)).toBe('pulled style');
  });

  it('T177: undoing a pull whose files archive is gone keeps the files it added (the preview says the files part cannot be undone); --remove-added removes them', async () => {
    await rm(path.join(backupsDir(dataDir, site.slug), archiveId));
    const dry = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', PULL_ID, '--dry-run'], dry)).toBe(0);
    expect(dry.stdout()).toContain('Files the pull added: 1 KEPT (its files archive is not part of this restore; --remove-added removes them)');
    expect(dry.stdout()).toContain(`  = ${THEME}/new.php`);
    expect(dry.stdout()).toMatch(/files part of sync_pull1 cannot be undone/);
    const json = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', PULL_ID, '--dry-run', '--json'], json)).toBe(0);
    expect(RestorePlanSchema.parse(JSON.parse(json.stdout())).added).toMatchObject({ count: 1, kept: 'archiveLeftOut' });

    const asked = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', PULL_ID, '--dry-run', '--remove-added'], asked)).toBe(0);
    expect(asked.stdout()).toContain('Files the pull added: 1 REMOVED');
    expect(asked.stdout()).toContain(`  - ${THEME}/new.php`);
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', PULL_ID, '--yes', '--remove-added'], io)).toBe(0);
    expect(io.stdout()).toMatch(/1 added file\(s\) removed/);
    expect(await read(`${THEME}/new.php`)).toBeUndefined();
    expect(await read(`${THEME}/style.css`)).toBe('pulled style');
  });

  it('T177: with the archive and the snapshot gone, nothing is left to restore (blocked, the error names --remove-added); --remove-added removes the added files', async () => {
    await rm(path.join(backupsDir(dataDir, site.slug), archiveId));
    local.snapshots = local.snapshots.filter((s) => s.name !== SNAP);
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', PULL_ID, '--yes'], io)).toBe(1);
    expect(io.stderr()).toMatch(/Nothing to restore/);
    expect(io.stderr()).toMatch(/--remove-added/);
    expect(await read(`${THEME}/new.php`)).toBe('pulled new');

    const anyway = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', PULL_ID, '--yes', '--remove-added'], anyway)).toBe(0);
    expect(await read(`${THEME}/new.php`)).toBeUndefined();
    expect(restoreCalls().filter((c) => c.startsWith('restore:'))).toEqual([]);
  });

  it('T178: the --remove-added hint only on the blocker it lifts: archive gone, snapshot there, site stopped says "Start the site first" alone', async () => {
    await rm(path.join(backupsDir(dataDir, site.slug), archiveId));
    state = 'stopped';
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', PULL_ID, '--yes'], io)).toBe(1);
    expect(io.stderr()).toMatch(/restore blocked: Start the site first/);
    expect(io.stderr()).not.toMatch(/--remove-added/);
    expect(restoreCalls()).toEqual([]);
    expect(await read(`${THEME}/new.php`)).toBe('pulled new');
  });

  it('T177: --keep-added and --remove-added together are refused', async () => {
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', PULL_ID, '--dry-run', '--keep-added', '--remove-added'], io)).toBe(1);
    expect(io.stderr()).toMatch(/--keep-added.*--remove-added|--remove-added.*--keep-added/);
  });

  it('T174: the preview lists the folders the pull added, removed if left empty', async () => {
    const bdir = backupsDir(dataDir, site.slug);
    await mkdir(path.join(site.docroot, THEME, 'lib'));
    await writeFile(path.join(site.docroot, THEME, 'lib', 'x.php'), 'pulled x');
    const list = path.join(bdir, '20261208T000000Z-staging-pre-pull-added.json.gz');
    await writeAddedList(list, site.docroot, [`${THEME}/lib/`, `${THEME}/lib/x.php`]);
    const [pulled] = await readSyncHistory(dataDir, site.id);
    await appendSyncHistory(dataDir, {
      ...pulled!,
      id: 'sync_lib',
      startedAt: '2026-12-08T00:00:00.000Z',
      files: { paths: [], delete: false, counts: { add: 1, update: 0, delete: 0, dirsAdded: 1, dirsDeleted: 0 }, addedList: list },
      db: undefined,
      backups: [],
    });
    const dry = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', 'sync_lib', '--dry-run'], dry)).toBe(0);
    expect(dry.stdout()).toContain('Folders the pull added: 1 removed if left empty');
    expect(dry.stdout()).toContain(`  - ${THEME}/lib/`);
    const kept = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', 'sync_lib', '--dry-run', '--keep-added'], kept)).toBe(0);
    expect(kept.stdout()).toContain('Folders the pull added: 1 KEPT (--keep-added)');

    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', 'sync_lib', '--yes'], io)).toBe(0);
    expect(await read(`${THEME}/lib/x.php`)).toBeUndefined();
    expect(await lstat(path.join(site.docroot, THEME, 'lib')).catch(() => undefined)).toBeUndefined();
  });

  it('T172: choosing only the database snapshot never removes files; the preview says the added files stay', async () => {
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', `snapshot:${SNAP}`, '--yes'], io)).toBe(0);
    expect(io.stdout()).toMatch(/Only the database is restored: the files the pull added stay in place/);
    expect(restoreCalls()).toEqual([expect.stringMatching(/-pre-restore$/), `restore:${SNAP}`]);
    expect(await read(`${THEME}/new.php`)).toBe('pulled new');
    expect(await read(`${THEME}/style.css`)).toBe('pulled style');
  });
});

describe('navette db restore', () => {
  it('restores any named snapshot (not only Navette ones) after a pre-restore snapshot', async () => {
    const io = memoryIO();
    expect(await runCli(['db', 'restore', 'acme', 'before-upgrade'], io)).toBe(0);
    expect(restoreCalls()).toEqual([expect.stringMatching(/^snapshot:navette-\d{8}T\d{6}Z-pre-restore$/), 'restore:before-upgrade']);
    expect(io.stdout()).toMatch(/restored snapshot before-upgrade \(the database before: snapshot navette-\d{8}T\d{6}Z-pre-restore; to undo: navette db restore acme navette-\d{8}T\d{6}Z-pre-restore\)/);
    // the files are untouched
    expect(await read(`${THEME}/new.php`)).toBe('pulled new');
  });

  it('the snapshot of a pull that only added files: the database only, the added files stay', async () => {
    const [pulled] = await readSyncHistory(dataDir, site.id);
    await appendSyncHistory(dataDir, { ...pulled!, id: 'sync_adds_only', backups: [pulled!.backups[0]!] });
    const io = memoryIO();
    expect(await runCli(['db', 'restore', 'acme', SNAP], io)).toBe(0);
    expect(restoreCalls()).toEqual([expect.stringMatching(/-pre-restore$/), `restore:${SNAP}`]);
    expect(await read(`${THEME}/new.php`)).toBe('pulled new');
    expect(await read(`${THEME}/style.css`)).toBe('pulled style');
  });

  it("T172: prints the plan's warnings (REPLACED, the unverified note) before restoring", async () => {
    const io = memoryIO();
    expect(await runCli(['db', 'restore', 'acme', 'before-upgrade'], io)).toBe(0);
    expect(io.stderr()).toContain('! The local database is REPLACED by snapshot before-upgrade');
    expect(io.stderr()).toContain("! snapshot:before-upgrade is not named in this site's sync history: it may belong to another site that used the same name, or be incomplete");
  });

  it('T172: --dry-run prints the plan and changes nothing (--json: the plan as JSON)', async () => {
    const io = memoryIO();
    expect(await runCli(['db', 'restore', 'acme', 'before-upgrade', '--dry-run'], io)).toBe(0);
    expect(io.stdout()).toContain('Database: REPLACED by snapshot before-upgrade');
    expect(io.stdout()).toContain('Before the restore: a snapshot of the database');
    expect(io.stdout()).toContain('Dry run: nothing changed.');
    const json = memoryIO();
    expect(await runCli(['db', 'restore', 'acme', 'before-upgrade', '--dry-run', '--json'], json)).toBe(0);
    expect(RestorePlanSchema.parse(JSON.parse(json.stdout())).db?.snapshot).toBe('before-upgrade');
    expect(restoreCalls()).toEqual([]);
  });

  it('T172: a failure midway prints how to go back', async () => {
    local.restoreSnapshot = () => Promise.reject(new Error('ddev snapshot restore died'));
    const io = memoryIO();
    expect(await runCli(['db', 'restore', 'acme', 'before-upgrade'], io)).toBe(1);
    const [failed] = await readSyncHistory(dataDir, site.id);
    expect(failed).toMatchObject({ kind: 'restore', status: 'failed' });
    expect(io.stderr()).toMatch(/while restoring the database/);
    expect(io.stderr()).toContain(`To go back: navette backups restore acme ${failed!.id}`);
  });

  it('an unknown snapshot is an error', async () => {
    const io = memoryIO();
    expect(await runCli(['db', 'restore', 'acme', 'nope'], io)).toBe(1);
    expect(io.stderr()).toMatch(/nope/);
    expect(restoreCalls()).toEqual([]);
  });
});
