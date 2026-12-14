/*
 * T147: Export Database…, Import Database… and Take Snapshot from the desktop app. Main shows the panels and owns the
 * paths (the renderer sends site ids and the import choice main kept); each action is a job under the site's key, with
 * core's LocalTarget calls (the CLI's `navette db export|import|snapshot`); an import snapshots first and restores the
 * snapshot when it fails; a stopped site starts first. T173: the choice is spent before the first await; main checks the
 * file before the snapshot (gone, not gzip: nothing is touched, nothing restored); the snapshot is restored only for a
 * failure once the import step started.
 */
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { NavetteError } from '@navette/core';
import type { JobContext, JobEvent, LocalTarget, Site, SiteInput } from '@navette/core';
import { describe, expect, it, vi } from 'vitest';
import { backgroundPanelAnswer } from '../src/main/file-panels.js';
import type { FilePanelRequest, FilePanelScript } from '../src/main/file-panels.js';
import { dispatch } from '../src/main/ipc.js';
import type { DatabaseBackend } from '../src/main/service/backends.js';
import { DemoDatabase } from '../src/main/service/demo/database.js';
import { DemoRuntime } from '../src/main/service/demo/runtime.js';
import { dumpProblemBeforeImport } from '../src/main/service/database.js';
import { CoreDatabaseBackend } from '../src/main/service/real/database.js';
import {
  DB_EXPORT_JOB_KIND,
  DB_IMPORT_JOB_KIND,
  DB_SNAPSHOT_JOB_KIND,
  databaseBlocker,
  databaseJobSummary,
  databaseProblem,
  defaultExportName,
  dumpFileProblem,
  isGzipDump,
  snapshotName,
} from '../src/shared/database.js';
import { isLoggedJobKind } from '../src/shared/job-logs.js';
import { isBackgroundJob } from '../src/shared/site-jobs.js';
import { createTestService, siteInput } from './helpers.js';
import type { Fixture, ServiceFixture } from './helpers.js';

// Site menu: menu.ts imports electron; the template is enough here.
vi.mock('electron', () => ({ app: { name: 'Navette' }, Menu: { buildFromTemplate: (t: unknown) => t } }));

/** A Local import (not set up: Navette never runs it from Local's folder). */
function localSite(fx: Fixture, slug: 'acme' | 'beta'): SiteInput & { id: string } {
  return { ...siteInput(fx, slug), importedFrom: { tool: 'local', localSiteId: fx.local[slug], localDomain: `${slug}.local` } };
}

type Call = ['export', string, boolean] | ['import', string] | ['snapshot', string] | ['restore', string];

/**
 * A database backend that records its calls; `fail` makes a call throw, `hold` makes `export` wait until released.
 * T179: `onSnapshot` runs while the snapshot is taken (the file removed meanwhile, a cancel).
 */
function recordingDatabase(fail: Partial<Record<'export' | 'import' | 'snapshot' | 'restore', Error>> = {}, hooks: { onSnapshot?: () => unknown } = {}) {
  const calls: Call[] = [];
  let release: (() => void) | undefined;
  const hold = { on: false, started: false };
  const backend: DatabaseBackend = {
    async export(_site, file, _ctx, opts) {
      calls.push(['export', file, opts.gzip]);
      if (hold.on) {
        hold.started = true;
        await new Promise<void>((resolve) => (release = resolve));
      }
      if (fail.export) throw fail.export;
    },
    import(_site, file) {
      calls.push(['import', file]);
      return fail.import ? Promise.reject(fail.import) : Promise.resolve();
    },
    async snapshot(_site, name) {
      calls.push(['snapshot', name]);
      await hooks.onSnapshot?.();
      if (fail.snapshot) throw fail.snapshot;
      return name;
    },
    restore(_site, name) {
      calls.push(['restore', name]);
      return fail.restore ? Promise.reject(fail.restore) : Promise.resolve();
    },
  };
  return { backend, calls, hold, release: () => release?.() };
}

interface DbFixture extends ServiceFixture {
  panels: FilePanelRequest[];
  /** The next panel answers (a path, or undefined: cancelled), oldest first. */
  answers: Array<string | undefined>;
  /** A dump file written in the fixture (outside every site folder). */
  dump: string;
}

/** acme: set up, stopped unless `running`; beta: a Local import not set up. */
async function setup(opts: { database?: DatabaseBackend; running?: boolean; databaseEnv?: NodeJS.ProcessEnv } = {}): Promise<DbFixture> {
  const panels: FilePanelRequest[] = [];
  const answers: Array<string | undefined> = [];
  const t = await createTestService({
    sites: (fx) => [siteInput(fx, 'acme'), localSite(fx, 'beta')],
    setup: { site_beta: 'not-set-up' },
    ...(opts.running ? { running: ['site_acme'] } : {}),
    ...(opts.database ? { database: () => opts.database! } : {}),
    ...(opts.databaseEnv ? { databaseEnv: opts.databaseEnv } : {}),
    chooseDatabaseFile: (request) => {
      panels.push(request);
      return Promise.resolve(answers.shift());
    },
  });
  const dump = path.join(t.fx.base, 'Downloads', 'acme-backup.sql.gz');
  await mkdir(path.dirname(dump), { recursive: true });
  // T173: a real gzip file (main checks it before the snapshot); the demo and the fakes never import it.
  await writeFile(dump, gzipSync('-- acme: a stand-in for a database export\n'));
  return { ...t, panels, answers, dump };
}

const done = (t: ServiceFixture, jobId: string) => t.service.hub.manager.get(jobId)!.done;
const stepTitles = (events: JobEvent[]) => events.flatMap((e) => (e.type === 'step-start' && !e.parentStepId ? [e.title] : []));

describe('shared database helpers', () => {
  it('accept only .sql and .sql.gz dumps', () => {
    for (const ok of ['acme.sql', 'acme.sql.gz', 'Acme Backup.SQL', 'acme.SQL.GZ', 'a.b.sql']) expect(dumpFileProblem(ok), ok).toBeUndefined();
    for (const bad of ['acme', 'acme.gz', 'acme.zip', 'acme.sql.zip', 'acme.tar.gz', '.sql', 'acme.sql.gz.txt', '']) expect(dumpFileProblem(bad), bad).toMatch(/\.sql or \.sql\.gz/);
    expect(isGzipDump('acme.sql.gz')).toBe(true);
    expect(isGzipDump('acme.SQL.GZ')).toBe(true);
    expect(isGzipDump('acme.sql')).toBe(false);
  });

  it('name the export after the site and the day, and snapshots like the CLI', () => {
    expect(defaultExportName('atelier-nord', new Date(2026, 11, 7, 12, 0, 0))).toBe('atelier-nord-2026-12-07.sql.gz');
    const at = new Date(Date.UTC(2026, 11, 7, 9, 5, 3));
    // The CLI: `navette-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`.
    expect(snapshotName(at)).toBe(`navette-${at.toISOString().replace(/[-:T]/g, '').slice(0, 14)}`);
    expect(snapshotName(at)).toBe('navette-20261207090503');
    expect(snapshotName(at, 'pre-import')).toBe('navette-20261207090503-pre-import');
  });

  it('say why the actions are unavailable: not set up, or another job holds the site', () => {
    expect(databaseBlocker('not-set-up', undefined)).toMatch(/Set the site up in Navette first/);
    expect(databaseBlocker('set-up', { title: 'Pull production → Local · Acme' })).toBe('Wait for “Pull production → Local · Acme” to finish.');
    expect(databaseBlocker('set-up', undefined)).toBeUndefined();
    expect(databaseBlocker(undefined, undefined)).toBeUndefined();
  });

  it('word the import outcomes for Activity', () => {
    expect(databaseProblem('DB_IMPORT_RESTORED')).toMatchObject({ title: 'Import failed: the database was restored' });
    expect(databaseProblem('DB_IMPORT_RESTORED')?.fix).toMatch(/snapshot/);
    expect(databaseProblem('DB_RESTORE_FAILED', { snapshot: 'navette-20261207090503-pre-import' })?.fix).toContain('ddev snapshot restore navette-20261207090503-pre-import');
    expect(databaseProblem('DB_SNAPSHOT_FAILED')?.title).toMatch(/nothing was imported/);
    // T173: the file failed main's check before the snapshot.
    expect(databaseProblem('DB_FILE_INVALID')).toMatchObject({ title: 'Import stopped: the database was not touched' });
    expect(databaseProblem('DB_FILE_INVALID')?.fix).toMatch(/nothing changed/i);
    // T179: checked again after the snapshot (a truncated .sql.gz): never "before it takes a snapshot".
    expect(databaseProblem('DB_FILE_INVALID')?.fix).toBe(
      'Navette checks the file before it imports anything, so nothing changed. Choose a .sql file, or a complete .sql.gz compressed with gzip, and import it again.',
    );
    expect(databaseProblem('SYNC_PLAN_STALE')).toBeUndefined();
  });

  it('sum up a finished job for its toast', () => {
    expect(databaseJobSummary({ kind: 'db.export', result: { file: '/x/acme.sql.gz', fileName: 'acme.sql.gz', gzip: true } })).toBe('Saved as acme.sql.gz');
    expect(databaseJobSummary({ kind: 'db.export', result: { file: '/x/acme.sql', fileName: 'acme.sql', gzip: false, demo: true } })).toBe(
      'Saved as acme.sql · Demo backend: nothing was written',
    );
    expect(databaseJobSummary({ kind: 'db.import', result: { fileName: 'acme.sql', snapshot: 'navette-20261207090503-pre-import' } })).toBe(
      'Imported acme.sql. The snapshot taken before it is kept: navette-20261207090503-pre-import',
    );
    expect(databaseJobSummary({ kind: 'db.snapshot', result: { snapshot: 'navette-20261207090503' } })).toBe('Saved as navette-20261207090503');
    expect(databaseJobSummary({ kind: 'db.snapshot', result: undefined })).toBeUndefined();
    expect(databaseJobSummary({ kind: 'runtime.start', result: { snapshot: 'x' } })).toBeUndefined();
  });

  it('are foreground jobs, listed in Activity, with saved logs', () => {
    for (const kind of [DB_EXPORT_JOB_KIND, DB_IMPORT_JOB_KIND, DB_SNAPSHOT_JOB_KIND]) {
      expect(isBackgroundJob({ kind }), kind).toBe(false);
      expect(isLoggedJobKind(kind), kind).toBe(true);
    }
    // The CLI's job kinds (packages/cli runtime.ts).
    expect([DB_EXPORT_JOB_KIND, DB_IMPORT_JOB_KIND, DB_SNAPSHOT_JOB_KIND]).toEqual(['db.export', 'db.import', 'db.snapshot']);
  });
});

describe('file panels of background launches', () => {
  it('answer from the script, else as cancelled, and record what was asked', () => {
    const script: FilePanelScript = { answers: ['/tmp/acme.sql', null], asked: [] };
    const lines: string[] = [];
    const ask = (kind: 'save' | 'open'): FilePanelRequest => ({ kind, title: `${kind} panel` });
    expect(backgroundPanelAnswer(script, ask('save'), (l) => lines.push(l))).toBe('/tmp/acme.sql');
    expect(backgroundPanelAnswer(script, ask('open'), (l) => lines.push(l))).toBeUndefined();
    expect(backgroundPanelAnswer(script, ask('open'), (l) => lines.push(l))).toBeUndefined();
    expect(script.asked.map((r) => r.kind)).toEqual(['save', 'open', 'open']);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/“save panel” save panel skipped/);
    expect(lines[2]).toMatch(/treated as cancelled/);
  });
});

describe('IPC: the renderer names a site and an import choice, never a path', () => {
  it('validates database.* arguments', async () => {
    const t = await setup();
    const ok = (r: { ok: boolean }) => expect(r.ok).toBe(true);
    const invalid = (r: { ok: boolean; error?: { code?: string } }) => {
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('INVALID_INPUT');
    };
    invalid(await dispatch(t.service, 'database.export', ['site_acme', '/tmp/acme.sql']));
    invalid(await dispatch(t.service, 'database.export', ['/tmp/acme.sql']));
    invalid(await dispatch(t.service, 'database.chooseImport', ['site_acme', '/tmp/acme.sql']));
    invalid(await dispatch(t.service, 'database.import', ['site_acme', '/tmp/acme.sql']));
    invalid(await dispatch(t.service, 'database.import', ['site_acme']));
    invalid(await dispatch(t.service, 'database.snapshot', ['site_acme', 'my-snapshot']));
    expect(t.panels).toEqual([]);
    // Cancelled panels: nothing happens.
    ok(await dispatch(t.service, 'database.export', ['site_acme']));
    ok(await dispatch(t.service, 'database.chooseImport', ['site_acme']));
    expect(t.panels.map((p) => p.kind)).toEqual(['save', 'open']);
  });
});

describe('Export Database…', () => {
  it('a cancelled save panel does nothing', async () => {
    const db = recordingDatabase();
    const t = await setup({ database: db.backend });
    expect(await t.service.database.export('site_acme')).toBeNull();
    expect(t.panels).toEqual([
      expect.objectContaining({ kind: 'save', title: 'Export Acme’s Database', buttonLabel: 'Export', defaultPath: path.join(t.fx.base, 'home', 'Downloads', 'acme-2026-12-07.sql.gz') }),
    ]);
    expect(t.service.hub.list()).toEqual([]);
    expect(db.calls).toEqual([]);
  });

  it('exports where main was told, gzipped for .sql.gz, as a job under the site after starting it', async () => {
    const db = recordingDatabase();
    const t = await setup({ database: db.backend });
    const file = path.join(t.fx.base, 'Exports', 'acme.sql.gz');
    t.answers.push(file);
    const job = await t.service.database.export('site_acme');
    expect(job).toMatchObject({ kind: 'db.export', title: 'Export Acme’s database', meta: { siteId: 'site_acme', action: 'db-export' } });
    const snap = await done(t, job!.id);
    expect(snap.status).toBe('succeeded');
    expect(snap.result).toEqual({ file, fileName: 'acme.sql.gz', gzip: true });
    expect(db.calls).toEqual([['export', file, true]]);
    // Stopped: started first, in the same job (the existing start, with its status).
    expect(stepTitles(t.service.hub.events(job!.id))).toEqual(['Start Acme', 'Export the database']);
    expect((await t.service.runtime.statusAll()).site_acme?.state).toBe('running');

    t.answers.push(path.join(t.fx.base, 'acme.sql'));
    const plain = await t.service.database.export('site_acme');
    await done(t, plain!.id);
    expect(db.calls[1]).toEqual(['export', path.join(t.fx.base, 'acme.sql'), false]);
    // Running now: no start step.
    expect(stepTitles(t.service.hub.events(plain!.id))).toEqual(['Export the database']);
  });

  it('refuses a name that is not .sql or .sql.gz, and a relative path', async () => {
    const db = recordingDatabase();
    const t = await setup({ database: db.backend });
    t.answers.push(path.join(t.fx.base, 'acme.zip'), 'acme.sql');
    await expect(t.service.database.export('site_acme')).rejects.toMatchObject({ code: 'DB_FILE_INVALID' });
    await expect(t.service.database.export('site_acme')).rejects.toMatchObject({ code: 'DB_FILE_INVALID' });
    expect(t.service.hub.list()).toEqual([]);
  });

  it('refuses a Local import not set up before any panel', async () => {
    const t = await setup({ database: recordingDatabase().backend });
    await expect(t.service.database.export('site_beta')).rejects.toMatchObject({ code: 'SITE_NOT_SET_UP' });
    await expect(t.service.database.chooseImport('site_beta')).rejects.toMatchObject({ code: 'SITE_NOT_SET_UP' });
    await expect(t.service.database.snapshot('site_beta')).rejects.toMatchObject({ code: 'SITE_NOT_SET_UP' });
    await expect(t.service.database.export('site_nope')).rejects.toMatchObject({ code: 'SITE_NOT_FOUND' });
    expect(t.panels).toEqual([]);
  });

  it('never overlaps another job of the site: it waits for it (site job key)', async () => {
    const db = recordingDatabase();
    db.hold.on = true;
    const t = await setup({ database: db.backend, running: true });
    t.answers.push(path.join(t.fx.base, 'acme.sql.gz'));
    const exporting = await t.service.database.export('site_acme');
    await vi.waitFor(() => expect(db.hold.started).toBe(true));
    const snapshot = await t.service.database.snapshot('site_acme');
    const stop = await t.service.runtime.stop('site_acme');
    expect(t.service.hub.manager.get(snapshot.id)!.snapshot().status).toBe('queued');
    expect(t.service.hub.manager.get(stop.id)!.snapshot().status).toBe('queued');
    db.release();
    expect((await done(t, exporting!.id)).status).toBe('succeeded');
    expect((await done(t, snapshot.id)).status).toBe('succeeded');
    expect((await done(t, stop.id)).status).toBe('succeeded');
    expect(db.calls.map((c) => c[0])).toEqual(['export', 'snapshot']);
  });

  it('shows the existing runtime problem when the site cannot start, and exports nothing', async () => {
    const db = recordingDatabase();
    const t = await setup({ database: db.backend });
    vi.spyOn(t.runtime, 'start').mockRejectedValue(new NavetteError('DOCKER_NOT_RUNNING', 'Docker is not running (ddev start)'));
    t.answers.push(path.join(t.fx.base, 'acme.sql.gz'));
    const job = await t.service.database.export('site_acme');
    const snap = await done(t, job!.id);
    expect(snap.status).toBe('failed');
    // runtimeProblem() / runtimeProblemHint() key on this code (Activity's box, the failure toast).
    expect(snap.error).toMatchObject({ code: 'DOCKER_NOT_RUNNING' });
    expect(snap.error?.message).toMatch(/^Acme did not start, so nothing was exported: Docker is not running/);
    expect(db.calls).toEqual([]);
  });
});

describe('Import Database…', () => {
  it('a cancelled open panel does nothing', async () => {
    const db = recordingDatabase();
    const t = await setup({ database: db.backend });
    expect(await t.service.database.chooseImport('site_acme')).toBeNull();
    expect(t.panels).toEqual([expect.objectContaining({ kind: 'open', title: 'Import a Database into Acme', buttonLabel: 'Choose' })]);
    expect(t.service.hub.list()).toEqual([]);
  });

  it('keeps the chosen file in main; the renderer gets its name and size, then confirms by id (single use)', async () => {
    const db = recordingDatabase();
    const t = await setup({ database: db.backend, running: true });
    t.answers.push(t.dump);
    const choice = await t.service.database.chooseImport('site_acme');
    expect(choice).toEqual({ id: expect.stringMatching(/^dbimport_/) as unknown, siteId: 'site_acme', fileName: 'acme-backup.sql.gz', bytes: (await stat(t.dump)).size });
    expect(JSON.stringify(choice)).not.toContain(t.fx.base);
    // Another site's confirmation, or an unknown id, is refused.
    await expect(t.service.database.import('site_beta', choice!.id)).rejects.toMatchObject({ code: 'DB_IMPORT_EXPIRED' });
    await expect(t.service.database.import('site_acme', 'dbimport_unknown')).rejects.toMatchObject({ code: 'DB_IMPORT_EXPIRED' });

    const job = await t.service.database.import('site_acme', choice!.id);
    expect(job).toMatchObject({ kind: 'db.import', title: 'Import acme-backup.sql.gz into Acme', meta: { siteId: 'site_acme', action: 'db-import', fileName: 'acme-backup.sql.gz' } });
    const snap = await done(t, job.id);
    expect(snap.status).toBe('succeeded');
    // A snapshot first, then the import of the file main kept.
    expect(db.calls).toEqual([
      ['snapshot', expect.stringMatching(/^navette-\d{14}-pre-import$/) as unknown as string],
      ['import', t.dump],
    ]);
    expect(snap.result).toEqual({ fileName: 'acme-backup.sql.gz', snapshot: db.calls[0]![1] });
    // T179: the file is checked again, read through gunzip, once the snapshot is taken and before the import.
    expect(stepTitles(t.service.hub.events(job.id))).toEqual(['Check acme-backup.sql.gz', 'Take a snapshot', 'Check acme-backup.sql.gz again', 'Import acme-backup.sql.gz']);
    await expect(t.service.database.import('site_acme', choice!.id)).rejects.toMatchObject({ code: 'DB_IMPORT_EXPIRED' });
  });

  it('T173: the choice is spent before the first await: two confirmations sent back to back give one job, the second is refused', async () => {
    const db = recordingDatabase();
    const t = await setup({ database: db.backend, running: true });
    t.answers.push(t.dump);
    const choice = await t.service.database.chooseImport('site_acme');
    // A double-fired confirm, or a misbehaving renderer: both calls are in flight before either resolves.
    const [first, second] = await Promise.allSettled([t.service.database.import('site_acme', choice!.id), t.service.database.import('site_acme', choice!.id)]);
    expect(first.status).toBe('fulfilled');
    expect(second).toMatchObject({ status: 'rejected', reason: { code: 'DB_IMPORT_EXPIRED' } });
    const imports = t.service.hub.list().filter((j) => j.kind === DB_IMPORT_JOB_KIND);
    expect(imports).toHaveLength(1);
    expect((await done(t, imports[0]!.id)).status).toBe('succeeded');
    expect(db.calls.map((c) => c[0])).toEqual(['snapshot', 'import']);
    // Through IPC too: the same id again is refused.
    expect(await dispatch(t.service, 'database.import', ['site_acme', choice!.id])).toMatchObject({ ok: false, error: { code: 'DB_IMPORT_EXPIRED' } });
  });

  it('T173: a file gone before the job runs stops at the check: no snapshot, nothing restored, the database was not touched', async () => {
    const db = recordingDatabase();
    const t = await setup({ database: db.backend, running: true });
    t.answers.push(t.dump);
    const choice = await t.service.database.chooseImport('site_acme');
    await rm(t.dump);
    const snap = await done(t, (await t.service.database.import('site_acme', choice!.id)).id);
    expect(snap.status).toBe('failed');
    expect(snap.error).toMatchObject({ code: 'DB_FILE_INVALID' });
    expect(snap.error?.message).toBe('acme-backup.sql.gz is no longer there, so nothing was imported: Acme’s database was not touched.');
    expect(db.calls).toEqual([]);
    expect(stepTitles(t.service.hub.events(snap.id))).toEqual(['Check acme-backup.sql.gz']);
  });

  it('T173: a .sql.gz that is not gzip stops at the check, before a stopped site is even started: nothing touched', async () => {
    const db = recordingDatabase();
    const t = await setup({ database: db.backend });
    const broken = path.join(t.fx.base, 'Downloads', 'acme-broken.sql.gz');
    await writeFile(broken, '-- plain SQL, although the name says gzip\n');
    t.answers.push(broken);
    const choice = await t.service.database.chooseImport('site_acme');
    const snap = await done(t, (await t.service.database.import('site_acme', choice!.id)).id);
    expect(snap.error).toMatchObject({ code: 'DB_FILE_INVALID' });
    expect(snap.error?.message).toBe('acme-broken.sql.gz is not a gzip file, so nothing was imported: Acme’s database was not touched.');
    expect(db.calls).toEqual([]);
    expect(stepTitles(t.service.hub.events(snap.id))).toEqual(['Check acme-broken.sql.gz']);
    expect((await t.service.runtime.statusAll()).site_acme?.state).not.toBe('running');
    // A plain .sql is read as it is (only its being there and readable is checked).
    const plain = path.join(t.fx.base, 'Downloads', 'acme.sql');
    await writeFile(plain, '-- plain SQL\n');
    t.answers.push(plain);
    const again = await t.service.database.chooseImport('site_acme');
    expect((await done(t, (await t.service.database.import('site_acme', again!.id)).id)).status).toBe('succeeded');
    expect(db.calls.map((c) => c[0])).toEqual(['snapshot', 'import']);
  });

  it('T179: a truncated .sql.gz with a valid gzip header passes the first check and stops at the second, after the snapshot: nothing restored', async () => {
    const db = recordingDatabase();
    const t = await setup({ database: db.backend, running: true });
    const whole = gzipSync(`-- acme\n${'INSERT INTO wp_options VALUES (1);\n'.repeat(2000)}`);
    const cut = path.join(t.fx.base, 'Downloads', 'acme-cut.sql.gz');
    // gzip's header (1f 8b) and part of the stream: the first check, which reads two bytes, lets it through.
    await writeFile(cut, whole.subarray(0, Math.floor(whole.length / 2)));
    t.answers.push(cut);
    const choice = await t.service.database.chooseImport('site_acme');
    const snap = await done(t, (await t.service.database.import('site_acme', choice!.id)).id);
    expect(snap.status).toBe('failed');
    expect(snap.error).toMatchObject({ code: 'DB_FILE_INVALID' });
    expect(snap.error?.message).toBe('acme-cut.sql.gz is cut short or damaged (gzip: unexpected end of file), so nothing was imported: Acme’s database was not touched.');
    // The snapshot was taken; the import never ran, so it is not restored.
    expect(db.calls.map((c) => c[0])).toEqual(['snapshot']);
    expect(stepTitles(t.service.hub.events(snap.id))).toEqual(['Check acme-cut.sql.gz', 'Take a snapshot', 'Check acme-cut.sql.gz again']);
    expect(databaseProblem(snap.error?.code)?.title).toBe('Import stopped: the database was not touched');
  });

  it('T179: a file removed while the snapshot is taken stops at the second check (a plain .sql: there and readable): nothing restored', async () => {
    const plain = { file: '' };
    const db = recordingDatabase({}, { onSnapshot: () => rm(plain.file) });
    const t = await setup({ database: db.backend, running: true });
    plain.file = path.join(t.fx.base, 'Downloads', 'acme.sql');
    await writeFile(plain.file, '-- plain SQL\n');
    t.answers.push(plain.file);
    const choice = await t.service.database.chooseImport('site_acme');
    const snap = await done(t, (await t.service.database.import('site_acme', choice!.id)).id);
    expect(snap.error).toMatchObject({ code: 'DB_FILE_INVALID' });
    expect(snap.error?.message).toBe('acme.sql is no longer there, so nothing was imported: Acme’s database was not touched.');
    expect(db.calls.map((c) => c[0])).toEqual(['snapshot']);
    expect(stepTitles(t.service.hub.events(snap.id))).toEqual(['Check acme.sql', 'Take a snapshot', 'Check acme.sql again']);
  });

  it('T179: a cancel once the snapshot is taken, before the import starts, restores nothing', async () => {
    const ref: { t?: DbFixture } = {};
    const db = recordingDatabase(
      {},
      {
        onSnapshot: () => {
          const running = ref.t!.service.hub.list().find((j) => j.kind === DB_IMPORT_JOB_KIND && j.status === 'running');
          ref.t!.service.hub.cancel(running!.id);
        },
      },
    );
    const t = (ref.t = await setup({ database: db.backend, running: true }));
    t.answers.push(t.dump);
    const choice = await t.service.database.chooseImport('site_acme');
    const snap = await done(t, (await t.service.database.import('site_acme', choice!.id)).id);
    expect(snap.status).toBe('cancelled');
    expect(db.calls.map((c) => c[0])).toEqual(['snapshot']);
    expect(stepTitles(t.service.hub.events(snap.id))).not.toContain('Restore the snapshot');
  });

  it('T179: the second check reads a .sql.gz through gunzip, honours a cancel, and skips the read for a plain .sql', async () => {
    const t = await setup({ database: recordingDatabase().backend });
    expect(await dumpProblemBeforeImport(t.dump, 'acme-backup.sql.gz', new AbortController().signal)).toBeUndefined();
    const aborted = new AbortController();
    aborted.abort(new Error('Cancelled by user'));
    await expect(dumpProblemBeforeImport(t.dump, 'acme-backup.sql.gz', aborted.signal)).rejects.toThrow();
    // Not gzip inside, named .sql: only its being there and readable counts (core's import reads it as it is).
    const plain = path.join(t.fx.base, 'Downloads', 'acme.sql');
    await writeFile(plain, gzipSync('x').subarray(0, 4));
    expect(await dumpProblemBeforeImport(plain, 'acme.sql', new AbortController().signal)).toBeUndefined();
    const damaged = path.join(t.fx.base, 'Downloads', 'acme-damaged.sql.gz');
    const bytes = Buffer.from(gzipSync('-- acme\n'.repeat(50)));
    bytes.fill(0xff, 10, bytes.length - 8);
    await writeFile(damaged, bytes);
    expect(await dumpProblemBeforeImport(damaged, 'acme-damaged.sql.gz', new AbortController().signal)).toMatch(/^acme-damaged\.sql\.gz is cut short or damaged \(gzip: .+\)$/);
    expect(await dumpProblemBeforeImport(path.join(t.fx.base, 'gone.sql.gz'), 'gone.sql.gz', new AbortController().signal)).toBe('gone.sql.gz is no longer there');
  });

  it('refuses a file that is missing, a folder, or not a .sql / .sql.gz', async () => {
    const t = await setup({ database: recordingDatabase().backend });
    const folder = path.join(t.fx.base, 'folder.sql');
    await mkdir(folder);
    const zip = path.join(t.fx.base, 'acme.zip');
    await writeFile(zip, 'zip');
    t.answers.push(path.join(t.fx.base, 'missing.sql'), folder, zip);
    for (let i = 0; i < 3; i++) await expect(t.service.database.chooseImport('site_acme')).rejects.toMatchObject({ code: 'DB_FILE_INVALID' });
  });

  it('restores the snapshot when the import fails, and says so', async () => {
    const db = recordingDatabase({ import: new NavetteError('EXEC_FAILED', 'ERROR 1064 (42000) at line 12: You have an error in your SQL syntax') });
    const t = await setup({ database: db.backend, running: true });
    t.answers.push(t.dump);
    const choice = await t.service.database.chooseImport('site_acme');
    const snap = await done(t, (await t.service.database.import('site_acme', choice!.id)).id);
    expect(snap.status).toBe('failed');
    const snapshot = db.calls[0]![1];
    expect(db.calls).toEqual([
      ['snapshot', snapshot],
      ['import', t.dump],
      ['restore', snapshot],
    ]);
    expect(snap.error).toMatchObject({ code: 'DB_IMPORT_RESTORED', details: { snapshot, restored: true } });
    expect(snap.error?.message).toBe(
      `The import failed: ERROR 1064 (42000) at line 12: You have an error in your SQL syntax. Navette restored the snapshot taken before it (${snapshot}), so Acme’s database is as it was.`,
    );
    // T173: the failure came from the import step (it may have written): the snapshot is restored.
    expect(stepTitles(t.service.hub.events(snap.id))).toEqual([
      'Check acme-backup.sql.gz',
      'Take a snapshot',
      'Check acme-backup.sql.gz again',
      'Import acme-backup.sql.gz',
      'Restore the snapshot',
    ]);
  });

  it('says how to restore by hand when restoring fails too', async () => {
    const db = recordingDatabase({ import: new Error('import-db exited with 1'), restore: new Error('snapshot restore exited with 1') });
    const t = await setup({ database: db.backend, running: true });
    t.answers.push(t.dump);
    const choice = await t.service.database.chooseImport('site_acme');
    const snap = await done(t, (await t.service.database.import('site_acme', choice!.id)).id);
    const snapshot = db.calls[0]![1];
    expect(snap.error).toMatchObject({ code: 'DB_RESTORE_FAILED', details: { snapshot, restored: false } });
    expect(snap.error?.message).toContain('The import failed: import-db exited with 1');
    expect(snap.error?.message).toContain('restoring the snapshot taken before it failed too: snapshot restore exited with 1');
    expect(snap.error?.message).toContain(`ddev snapshot restore ${snapshot}`);
  });

  it('imports nothing when the snapshot fails', async () => {
    const db = recordingDatabase({ snapshot: new Error('ddev snapshot exited with 1') });
    const t = await setup({ database: db.backend, running: true });
    t.answers.push(t.dump);
    const choice = await t.service.database.chooseImport('site_acme');
    const snap = await done(t, (await t.service.database.import('site_acme', choice!.id)).id);
    expect(snap.error).toMatchObject({ code: 'DB_SNAPSHOT_FAILED' });
    expect(snap.error?.message).toBe('Could not take a snapshot of Acme’s database, so nothing was imported: ddev snapshot exited with 1');
    expect(db.calls.map((c) => c[0])).toEqual(['snapshot']);
  });
});

describe('Take Snapshot', () => {
  it('takes a snapshot named like the CLI’s, starting the site first', async () => {
    const db = recordingDatabase();
    const t = await setup({ database: db.backend });
    const job = await t.service.database.snapshot('site_acme');
    expect(job).toMatchObject({ kind: 'db.snapshot', title: 'Snapshot Acme’s database', meta: { siteId: 'site_acme', action: 'db-snapshot' } });
    const snap = await done(t, job.id);
    expect(snap.status).toBe('succeeded');
    expect(db.calls).toEqual([['snapshot', snapshotName(new Date(t.clock.now))]]);
    expect(snap.result).toEqual({ snapshot: snapshotName(new Date(t.clock.now)) });
    expect(stepTitles(t.service.hub.events(job.id))).toEqual(['Start Acme', 'Take a snapshot']);
  });

  it('reports the backend as unavailable when there is none', async () => {
    const t = await createTestService({ sites: (fx) => [siteInput(fx, 'acme')], database: null });
    await expect(t.service.database.snapshot('site_acme')).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
  });
});

describe('demo database backend', () => {
  it('fakes each job with progress, and fails the import with NAVETTE_DEMO_DB=import-fails (restored)', async () => {
    const t = await setup({ running: true, databaseEnv: { NAVETTE_DEMO_DB: 'import-fails' } });
    t.answers.push(path.join(t.fx.base, 'acme.sql.gz'));
    const exported = await done(t, (await t.service.database.export('site_acme'))!.id);
    expect(exported).toMatchObject({ status: 'succeeded', result: { fileName: 'acme.sql.gz', gzip: true, demo: true } });
    expect(t.service.hub.events(exported.id).some((e) => e.type === 'progress')).toBe(true);

    const snapshot = await done(t, (await t.service.database.snapshot('site_acme')).id);
    expect(snapshot).toMatchObject({ status: 'succeeded', result: { demo: true } });

    t.answers.push(t.dump);
    const choice = await t.service.database.chooseImport('site_acme');
    const imported = await done(t, (await t.service.database.import('site_acme', choice!.id)).id);
    expect(imported.status).toBe('failed');
    expect(imported.error).toMatchObject({ code: 'DB_IMPORT_RESTORED', details: { restored: true } });
    expect(imported.error?.message).toMatch(/^The import failed: .+ Navette restored the snapshot taken before it \(navette-\d{14}-pre-import\), so Acme’s database is as it was\.$/);
  });

  it('imports by default; NAVETTE_DEMO_DB=restore-fails also fails the restore', async () => {
    const ok = await setup({ running: true });
    ok.answers.push(ok.dump);
    const choice = await ok.service.database.chooseImport('site_acme');
    const imported = await done(ok, (await ok.service.database.import('site_acme', choice!.id)).id);
    expect(imported).toMatchObject({ status: 'succeeded', result: { fileName: 'acme-backup.sql.gz', demo: true } });

    const bad = await setup({ running: true, databaseEnv: { NAVETTE_DEMO_DB: 'restore-fails' } });
    bad.answers.push(bad.dump);
    const again = await bad.service.database.chooseImport('site_acme');
    const failed = await done(bad, (await bad.service.database.import('site_acme', again!.id)).id);
    expect(failed.error).toMatchObject({ code: 'DB_RESTORE_FAILED', details: { restored: false } });
  });

  it('T173: like the real one, a file that is not gzip stops before the snapshot (nothing touched, nothing restored)', async () => {
    const t = await setup({ running: true, databaseEnv: { NAVETTE_DEMO_DB: 'import-fails' } });
    const broken = path.join(t.fx.base, 'Downloads', 'acme-broken.sql.gz');
    await writeFile(broken, '-- plain SQL, although the name says gzip\n');
    t.answers.push(broken);
    const choice = await t.service.database.chooseImport('site_acme');
    const failed = await done(t, (await t.service.database.import('site_acme', choice!.id)).id);
    expect(failed.error).toMatchObject({ code: 'DB_FILE_INVALID' });
    expect(failed.error?.message).toMatch(/so nothing was imported: Acme’s database was not touched\.$/);
    expect(stepTitles(t.service.hub.events(failed.id))).toEqual(['Check acme-broken.sql.gz']);
  });

  it('refuses a stopped site, like DDEV (the service starts it first)', async () => {
    const runtime = new DemoRuntime({ listSites: () => Promise.resolve([]), speed: 0, initiallyRunning: [] });
    const demo = new DemoDatabase({ runtime, speed: 0, env: {} });
    const site = { id: 'site_x', slug: 'x', name: 'X', localUrl: 'https://x.ddev.site', runtime: { php: '8.2', database: { type: 'mysql', version: '8.0' } } } as Site;
    const ctx = { info: () => undefined, log: () => undefined, progress: () => undefined, signal: new AbortController().signal } as unknown as JobContext;
    await expect(demo.snapshot(site, 'navette-1', ctx)).rejects.toMatchObject({ code: 'SITE_NOT_RUNNING' });
  });
});

describe('real database backend', () => {
  it('makes the CLI’s core calls on the site’s LocalTarget', async () => {
    const calls: unknown[][] = [];
    const target = {
      dbExport: (file: string, _ctx: JobContext, opts: unknown) => (calls.push(['dbExport', file, opts]), Promise.resolve()),
      dbImport: (file: string) => (calls.push(['dbImport', file]), Promise.resolve()),
      snapshot: (name: string) => (calls.push(['snapshot', name]), Promise.resolve(name)),
      restoreSnapshot: (name: string) => (calls.push(['restoreSnapshot', name]), Promise.resolve()),
    } as unknown as LocalTarget;
    const sites: Site[] = [];
    const backend = new CoreDatabaseBackend({
      localTarget: (site) => {
        sites.push(site);
        return target;
      },
    });
    const site = { id: 'site_acme', slug: 'acme' } as Site;
    const ctx = {} as JobContext;
    await backend.export(site, '/x/acme.sql.gz', ctx, { gzip: true });
    await backend.import(site, '/x/acme.sql', ctx);
    expect(await backend.snapshot(site, 'navette-20261207090503', ctx)).toBe('navette-20261207090503');
    await backend.restore(site, 'navette-20261207090503', ctx);
    expect(calls).toEqual([
      ['dbExport', '/x/acme.sql.gz', { gzip: true }],
      ['dbImport', '/x/acme.sql'],
      ['snapshot', 'navette-20261207090503'],
      ['restoreSnapshot', 'navette-20261207090503'],
    ]);
    expect(sites.every((s) => s === site)).toBe(true);
  });
});

describe('Site menu', () => {
  interface TemplateItem {
    id?: string;
    label?: string;
    type?: string;
    accelerator?: string;
    click?: () => void;
    submenu?: TemplateItem[];
  }

  it('offers Export Database…, Import Database… and Take Snapshot after Pull… and Push…, without shortcuts', async () => {
    const { buildAppMenu } = await import('../src/main/menu.js');
    const sent: string[] = [];
    const template = buildAppMenu((c) => sent.push(c), { isDev: true }) as unknown as TemplateItem[];
    const site = template.find((m) => m.label === 'Site')?.submenu ?? [];
    const labels = site.map((i) => i.label ?? i.type);
    const at = labels.indexOf('Push…');
    expect(labels.slice(at, at + 6)).toEqual(['Push…', 'separator', 'Export Database…', 'Import Database…', 'Take Snapshot', 'separator']);
    for (const id of ['site-db-export', 'site-db-import', 'site-db-snapshot']) {
      const item = site.find((i) => i.id === id);
      expect(item?.accelerator, id).toBeUndefined();
      item?.click?.();
    }
    expect(sent).toEqual(['site.db-export', 'site.db-import', 'site.db-snapshot']);
  });
});
