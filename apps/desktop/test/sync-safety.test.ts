/*
 * Sync safety outcomes in the app (T81, over engine T62): SYNC_NAME_COLLISION's groups and SYNC_BACKUP_FAILED's
 * file in the sync problem, core's "Skipped …" result / history warnings as expandable groups (Activity, Recent
 * Syncs, the job summary), the preview's "remote folder listed empty" callout (never a line among the warnings),
 * and the demo backend's scenarios (NAVETTE_DEMO_SYNC) with core's wording.
 */
import type { SyncPlan, SyncResult } from '@navette/core';
import { describe, expect, it } from 'vitest';
import { DEMO_SYNC_SCENARIO_ENV, demoSyncScenario } from '../src/main/service/demo/sync.js';
import { shortReason } from '../src/main/job-notification.js';
import {
  backupFailedPath,
  collisionGroupView,
  isListedEmptyWarning,
  listedEmptyView,
  nameCollisionGroups,
  parseListedEmpty,
  parseSkippedWarning,
  SKIPPED_SHOWN,
  skippedChanges,
  skippedCount,
  skippedList,
} from '../src/shared/sync-safety.js';
import { describeSyncResult, planWarnings, syncProblem } from '../src/shared/sync-view.js';
import { createTestService, siteInput, wpeEnv } from './helpers.js';

describe('SYNC_NAME_COLLISION', () => {
  const details = {
    paths: [
      ['wp-content/uploads/2025/03/Logo.png', 'wp-content/uploads/2025/03/logo.png'],
      ['wp-content/Fonts', 'wp-content/fonts', 'wp-content/FONTS'],
    ],
  };

  it('the groups come from core’s details.paths; anything else is ignored', () => {
    expect(nameCollisionGroups({ code: 'SYNC_NAME_COLLISION', details })).toEqual(details.paths);
    expect(nameCollisionGroups({ code: 'SYNC_NAME_COLLISION', details: { paths: [['a'], ['B', 'b'], [1, 2], 'x'] } })).toEqual([['B', 'b']]);
    expect(nameCollisionGroups({ code: 'SYNC_NAME_COLLISION', details: { paths: 'a / A' } })).toBeUndefined();
    expect(nameCollisionGroups({ code: 'SYNC_NAME_COLLISION' })).toBeUndefined();
    expect(nameCollisionGroups({ code: 'SYNC_BACKUP_FAILED', details })).toBeUndefined();
  });

  it('a group shows its shared folder dimmed, then the names ("Logo.png / logo.png")', () => {
    expect(collisionGroupView(details.paths[0]!)).toEqual({ folder: 'wp-content/uploads/2025/03/', names: ['Logo.png', 'logo.png'], text: 'Logo.png / logo.png' });
    expect(collisionGroupView(['README.md', 'readme.md'])).toEqual({ folder: '', names: ['README.md', 'readme.md'], text: 'README.md / readme.md' });
    // Names in different folders (never from core): the whole paths.
    expect(collisionGroupView(['a/X', 'b/x'])).toEqual({ folder: '', names: ['a/X', 'b/x'], text: 'a/X / b/x' });
  });

  it('the problem: the cause in one sentence, nothing changed (nothing on the server either), what to do; the groups (T123 wording)', () => {
    const p = syncProblem('SYNC_NAME_COLLISION', 'sftp', { direction: 'pull', envName: 'staging', details });
    // Core's details from before T122 (paths only): not resolvable, so skip a folder or rename on the server.
    expect(p).toEqual({
      title: 'Some names would overwrite each other on this Mac',
      fix: 'These names differ only by upper/lower case or accents, and this Mac’s disk stores each set as one file. Nothing was changed. Skip their folder for this site (nothing on the server changes), or rename one of each set on the server, then preview again.',
      collisions: details.paths,
    });
    // Without details (an older core, a notification's short reason): the same words, no list.
    expect(syncProblem('SYNC_NAME_COLLISION', 'ftp')).toEqual({ title: p!.title, fix: p!.fix });
    expect(syncProblem('SYNC_NAME_COLLISION', 'wpengine')?.title).toBe(p!.title);
  });
});

describe('SYNC_BACKUP_FAILED', () => {
  it('names the file core could not back up (details.path), and that nothing was written; where depends on the direction', () => {
    expect(backupFailedPath({ code: 'SYNC_BACKUP_FAILED', details: { path: 'wp-content/uploads/brochure.pdf' } })).toBe('wp-content/uploads/brochure.pdf');
    expect(backupFailedPath({ code: 'SYNC_BACKUP_FAILED', details: { path: ' ' } })).toBeUndefined();
    expect(backupFailedPath({ code: 'SYNC_NAME_COLLISION', details: { path: 'x' } })).toBeUndefined();

    const pull = syncProblem('SYNC_BACKUP_FAILED', 'sftp', { direction: 'pull', envName: 'staging', details: { path: 'wp-content/uploads/brochure.pdf' } });
    expect(pull).toEqual({
      title: 'Couldn’t back up brochure.pdf, so nothing was written',
      fix: 'Navette backs up every file it overwrites or deletes before changing anything, and couldn’t read this one on this Mac. Check that it can be read (permissions, or an app still writing it), then run the sync again.',
      file: 'wp-content/uploads/brochure.pdf',
    });
    const push = syncProblem('SYNC_BACKUP_FAILED', 'wpengine', { direction: 'push', envName: 'production', details: { path: 'index.php' } });
    expect(push?.title).toBe('Couldn’t back up index.php, so nothing was written');
    expect(push?.fix).toContain('couldn’t read this one on production.');
    expect(push?.file).toBe('index.php');
  });

  it('a notification’s short reason names the file too', () => {
    const error = { name: 'NavetteError', code: 'SYNC_BACKUP_FAILED', message: 'Could not back up …', details: { path: 'wp-content/uploads/brochure.pdf' } };
    expect(shortReason(error)).toBe('Couldn’t back up brochure.pdf, so nothing was written');
    expect(shortReason({ ...error, details: {} })).toBe('The backup before the sync failed, so nothing was written');
  });

  it('without a file (the remote database dump, a WP Engine backup point): the backup failed, nothing written', () => {
    expect(syncProblem('SYNC_BACKUP_FAILED', 'wpengine', { direction: 'push', details: { code: 'WPE_API_ERROR' } })).toEqual({
      title: 'The backup before the sync failed, so nothing was written',
      fix: 'Navette stops before changing anything when it can’t back up the destination first. See why in the log, then run the sync again.',
    });
  });
});

// Core's skippedWarnings (packages/core/src/sync/engine.ts), word for word.
const UNPLANNED = 'Skipped 3 change(s) not in the preview (the files changed since; preview again to include them): adding wp-content/a, b.png, updating wp-content/c.css, deleting wp-content/d.txt';
const CHANGED = 'Skipped 1 previewed change(s) that changed since the preview (preview again to include them): updating wp-content/themes/acme/style.css';
const GONE = 'Skipped 2 change(s) whose file is gone since the preview: deleting old.txt, updating gone.css';
const UNCHANGED = 'Skipped 2 previewed update(s) that the local site already had (same size and time, nothing transferred): updating a.css, updating b.css';
const NEW_FILE = 'Skipped wp-content/x.png, wp-content/y.png: previewed as a new file, but staging has it now and it was never backed up (preview again to replace it)';
const EXISTS = 'Skipped deleting wp-content/old: staging has something there that the preview did not have, never backed up (preview again)';
const many = (n: number) => Array.from({ length: n }, (_, i) => `adding wp-content/uploads/f${i + 1}.jpg`);
const LONG = `Skipped 45 change(s) not in the preview (the files changed since; preview again to include them): ${many(20).join(', ')}, … (25 more in the job log)`;

describe('changes skipped because they were not what the preview showed', () => {
  it('"not in the preview": the count, then each change (a path with ", " stays whole)', () => {
    expect(parseSkippedWarning(UNPLANNED)).toEqual({
      reason: 'unplanned',
      count: 3,
      items: [
        { action: 'add', path: 'wp-content/a, b.png' },
        { action: 'update', path: 'wp-content/c.css' },
        { action: 'delete', path: 'wp-content/d.txt' },
      ],
      title: '3 changes skipped (not in the preview)',
      hint: 'These files changed after the preview, so nothing was done to them. Preview again to include them.',
    });
  });

  it('every other reason core reports, and nothing else', () => {
    expect(parseSkippedWarning(CHANGED)).toMatchObject({ reason: 'changed', count: 1, title: '1 change skipped (changed since the preview)', items: [{ action: 'update', path: 'wp-content/themes/acme/style.css' }] });
    expect(parseSkippedWarning(GONE)).toMatchObject({ reason: 'gone', count: 2, title: '2 changes skipped (file gone since the preview)' });
    expect(parseSkippedWarning(UNCHANGED)).toMatchObject({ reason: 'unchanged', count: 2, title: '2 updates skipped (already up to date)' });
    expect(parseSkippedWarning(NEW_FILE)).toMatchObject({
      reason: 'new-file',
      count: 2,
      title: '2 new files skipped (already on the destination)',
      items: [{ path: 'wp-content/x.png' }, { path: 'wp-content/y.png' }],
    });
    expect(parseSkippedWarning(EXISTS)).toMatchObject({ reason: 'exists', count: 1, items: [{ action: 'delete', path: 'wp-content/old' }] });
    // Not a list of changes: stays an ordinary warning.
    expect(parseSkippedWarning('Skipped deletion(s): source changed during the sync: run it again')).toBeUndefined();
    expect(parseSkippedWarning('WP Engine page cache not purged (rate limit): page cache may be stale for up to 60 s')).toBeUndefined();
    expect(parseSkippedWarning('12 file(s) will be DELETED on staging')).toBeUndefined();
  });

  it('beyond the 20 core lists: the count stays core’s, the rest is "in the job log"; the shown list is capped', () => {
    const g = parseSkippedWarning(LONG)!;
    expect(g.count).toBe(45);
    expect(g.items).toHaveLength(20);
    expect(g.items.at(-1)).toEqual({ action: 'add', path: 'wp-content/uploads/f20.jpg' });
    expect(skippedList(g)).toEqual({ items: g.items.slice(0, SKIPPED_SHOWN), more: 45 - SKIPPED_SHOWN });
    // Expanded: everything core listed, then "and 25 more".
    expect(skippedList(g, g.items.length)).toEqual({ items: g.items, more: 25 });
    expect(skippedList(parseSkippedWarning(CHANGED)!)).toEqual({ items: [{ action: 'update', path: 'wp-content/themes/acme/style.css' }], more: 0 });
  });

  it('a result’s groups, "not in the preview" first; the summary line counts all but updates already up to date', () => {
    const warnings = ['Remote folder x was listed empty: 3 local file(s) under it will be DELETED', CHANGED, UNCHANGED, UNPLANNED, 'Could not store the remote home URL'];
    const groups = skippedChanges(warnings);
    expect(groups.map((g) => g.reason)).toEqual(['unplanned', 'changed', 'unchanged']);
    expect(skippedCount(groups)).toBe(6);
    expect(skippedChanges(undefined)).toEqual([]);

    const result = {
      planId: 'p',
      siteId: 's',
      envId: 'e',
      direction: 'pull',
      startedAt: '',
      endedAt: '',
      durationMs: 1,
      files: { counts: { add: 10, update: 2, delete: 0, dirsAdded: 0, dirsDeleted: 0 }, bytes: 1 },
      backups: [],
      verification: { ok: true, checks: [] },
      warnings,
      historyId: 'h',
    } satisfies SyncResult;
    expect(describeSyncResult(result, 'staging')).toBe('Pulled 12 files from staging · 4 changes skipped');
    expect(describeSyncResult({ ...result, warnings: [CHANGED] }, 'staging')).toBe('Pulled 12 files from staging · 1 change skipped');
    expect(describeSyncResult({ ...result, warnings: [UNCHANGED] }, 'staging')).toBe('Pulled 12 files from staging');
  });
});

describe('a remote folder listed empty: the preview’s callout, not a yellow line', () => {
  const FOLDER = 'Remote folder wp-content/uploads/2024 was listed empty: 48 local file(s) under it will be DELETED';
  const ROOT = 'The remote root was listed empty: 1203 local file(s) will be DELETED';
  const plan = (warnings: string[]) => ({ warnings }) as Pick<SyncPlan, 'warnings'>;

  it('core’s two wordings', () => {
    expect(parseListedEmpty(FOLDER)).toEqual({ path: 'wp-content/uploads/2024', deletes: 48 });
    expect(parseListedEmpty(ROOT)).toEqual({ path: '', deletes: 1203 });
    expect(parseListedEmpty('48 file(s) will be DELETED on the local site')).toBeUndefined();
    expect(isListedEmptyWarning(FOLDER)).toBe(true);
  });

  it('one folder, the root, several: what would be deleted, why it is likely a glitch, what to do', () => {
    expect(listedEmptyView(plan([FOLDER, '48 file(s) will be DELETED on the local site']))).toEqual({
      title: 'The server listed wp-content/uploads/2024 as empty: 48 local files would be deleted',
      detail:
        'An empty listing is usually a server glitch (a timeout or a permission problem), not a folder that was emptied. Check the folder on the server and preview again, or turn off Delete extraneous files to keep your files.',
      folders: [{ path: 'wp-content/uploads/2024', deletes: 48 }],
      deletes: 48,
    });
    expect(listedEmptyView(plan([ROOT]))?.title).toBe('The server listed the whole site as empty: 1,203 local files would be deleted');
    const two = listedEmptyView(plan([FOLDER, 'Remote folder wp-content/plugins/forms was listed empty: 1 local file(s) under it will be DELETED']));
    expect(two?.title).toBe('The server listed 2 folders as empty: 49 local files would be deleted');
    expect(two?.folders).toHaveLength(2);
    expect(listedEmptyView(plan(['3 file(s) will be DELETED on the local site']))).toBeUndefined();
  });

  it('planWarnings leaves it to the callout (the other DELETED line stays a warning)', () => {
    const p = { direction: 'pull', env: { name: 'staging', protected: false }, warnings: [FOLDER, '48 file(s) will be DELETED on the local site'], blockers: [] } as unknown as SyncPlan;
    expect(planWarnings(p)).toEqual([{ level: 'warn', message: '48 file(s) will be DELETED on the local site' }]);
  });
});

describe('demo scenarios (NAVETTE_DEMO_SYNC)', () => {
  const sites = (fx: Parameters<typeof siteInput>[0]) => [siteInput(fx, 'acme', [wpeEnv('env_stg', 'staging', 'acmestg')])];
  const service = (scenario: string) => createTestService({ sites, running: ['site_acme'], syncEnv: { [DEMO_SYNC_SCENARIO_ENV]: scenario } });
  const pull = { siteId: 'site_acme', envId: 'env_stg', direction: 'pull' as const };

  it('reads only its four values', () => {
    expect(demoSyncScenario({ [DEMO_SYNC_SCENARIO_ENV]: ' skipped ' })).toBe('skipped');
    expect(demoSyncScenario({ [DEMO_SYNC_SCENARIO_ENV]: 'www' })).toBeUndefined();
    expect(demoSyncScenario({})).toBeUndefined();
  });

  it('name-collision: the preview fails like core, its groups in details.paths (fictional names; T123: sync-name-collisions.test.ts)', async () => {
    const t = await service('name-collision');
    const err = await t.service.sync.plan({ ...pull, files: { paths: [] } }).then(
      () => undefined,
      (e: unknown) => e as { code?: string; message: string; details?: Record<string, unknown> },
    );
    expect(err?.code).toBe('SYNC_NAME_COLLISION');
    expect(err?.message).toMatch(/^acmestg@acmestg\.ssh\.wpengine\.net has 3 set\(s\) of names that differ only by case or accent: /);
    expect(err?.message).toMatch(/Each set is one file on this Mac, so nothing changed on either side\. Keep the newest of each, or exclude the folder, then preview again$/);
    const groups = nameCollisionGroups(err);
    expect(groups?.map((g) => collisionGroupView(g).text)).toEqual(['Logo.png / logo.png', 'CV.pdf / cv.pdf', 'Lettre-pre\u0301sentation.pdf / Lettre-pr\u00e9sentation.pdf']);
    // A database-only preview compares no files: nothing to refuse.
    await expect(t.service.sync.plan({ ...pull, db: { mode: 'full' } })).resolves.toMatchObject({ blockers: [] });
  });

  it('backup-failed: the run stops in "Back up destination" on a named file; the history keeps the failure', async () => {
    const t = await service('backup-failed');
    const plan = await t.service.sync.plan({ ...pull, files: { paths: ['wp-content'] } });
    const job = await t.service.sync.execute(plan.id);
    const snap = await t.service.hub.manager.get(job.id)!.done;
    expect(snap.status).toBe('failed');
    expect(snap.error?.code).toBe('SYNC_BACKUP_FAILED');
    const file = backupFailedPath(snap.error);
    expect(file).toBeDefined();
    expect(snap.error?.message).toBe(`Could not back up ${file} (tar exited with code 1): stopped before changing anything`);
    expect(t.service.hub.events(job.id).some((e) => e.type === 'step-start' && e.title === 'Transfer files')).toBe(false);
    expect((await t.service.sync.history('site_acme'))[0]).toMatchObject({ status: 'failed' });
  });

  it('skipped: the result carries core’s warnings; the history row has them as groups', async () => {
    const t = await service('skipped');
    const plan = await t.service.sync.plan({ ...pull, files: { paths: ['wp-content/uploads', 'wp-content/themes'] } });
    const job = await t.service.sync.execute(plan.id);
    const snap = await t.service.hub.manager.get(job.id)!.done;
    expect(snap.status).toBe('succeeded');
    const result = snap.result as SyncResult;
    const groups = skippedChanges(result.warnings);
    expect(groups[0]).toMatchObject({ reason: 'unplanned', count: 3, title: '3 changes skipped (not in the preview)' });
    expect(groups[0]!.items.map((i) => i.path)).toEqual([
      'wp-content/uploads/2025/12/poster-draft.png',
      'wp-content/uploads/2025/12/poster-final.png',
      'wp-content/uploads/2025/12/menu-hiver.pdf',
    ]);
    const changed = plan.files!.entries.find((e) => e.action === 'update');
    if (changed) {
      expect(groups[1]).toMatchObject({ reason: 'changed', count: 1, items: [{ action: 'update', path: changed.path }] });
      expect(result.files?.counts.update).toBe(plan.files!.counts.update - 1);
    }
    const [row] = await t.service.sync.history('site_acme');
    expect(row?.skipped).toEqual(groups);
  });

  it('listed-empty: a pull with Delete extraneous files gets core’s warning and the deletes; without delete, nothing', async () => {
    const t = await service('listed-empty');
    const plan = await t.service.sync.plan({ ...pull, files: { paths: [], delete: true } });
    expect(plan.warnings).toContain('Remote folder wp-content/uploads/2024 was listed empty: 48 local file(s) under it will be DELETED');
    expect(plan.files!.entries.filter((e) => e.action === 'delete' && e.path.startsWith('wp-content/uploads/2024/'))).toHaveLength(48);
    expect(listedEmptyView(plan)?.deletes).toBe(48);
    const kept = await t.service.sync.plan({ ...pull, files: { paths: [], delete: false } });
    expect(listedEmptyView(kept)).toBeUndefined();
  });
});
