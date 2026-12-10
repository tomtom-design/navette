/*
 * "Nothing to push / pull" (T93, CONTRACTS.md#sync-empty-plan): the empty preview's view (sentence, what was
 * compared, git-deployed paths left out, why Push / Pull is disabled), core's duplicate warning and the
 * protected-push banner left out of the warnings, SYNC_NOTHING_TO_DO as a neutral outcome (syncProblem, the
 * notification), and the demo engine doing what core does (planEmpty, refused run, no history entry).
 */
import type { JobSnapshot, SyncPlan } from '@navette/core';
import { describe, expect, it } from 'vitest';
import { jobNotification } from '../src/main/job-notification.js';
import type { NotifiedSite } from '../src/main/job-notification.js';
import {
  emptyPlanView,
  isNothingToDo,
  nothingToSyncText,
  planWarnings,
  scopeWords,
  SYNC_NOTHING_TO_DO,
  syncDirectionOf,
  syncProblem,
} from '../src/shared/sync-view.js';
import { createTestService, siteInput, wpeEnv } from './helpers.js';
import type { Fixture } from './helpers.js';

const filesPlan = (over: Partial<NonNullable<SyncPlan['files']>> = {}): NonNullable<SyncPlan['files']> => ({
  paths: ['wp-content'],
  delete: false,
  filters: [{ type: 'exclude', pattern: '/wp-config.php', source: 'default' }],
  ignoreFiles: [],
  counts: { add: 0, update: 0, delete: 0, dirsAdded: 0, dirsDeleted: 0 },
  bytes: 0,
  entries: [],
  truncated: false,
  ...over,
});

/** A plan as core builds it: empty unless `files` / `db` say otherwise. */
function plan(over: Partial<SyncPlan> & { protected?: boolean } = {}): SyncPlan {
  const { protected: prot = false, ...rest } = over;
  const direction = rest.direction ?? 'push';
  return {
    version: 1,
    id: 'plan_1',
    createdAt: '',
    request: { siteId: 'site_acme', envId: 'env_stg', direction },
    direction,
    site: { id: 'site_acme', slug: 'acme', name: 'Acme' },
    env: { id: 'env_stg', name: 'staging', hostType: 'wpengine', protected: prot, label: 'acmestg' },
    local: {} as SyncPlan['local'],
    remote: {} as SyncPlan['remote'],
    source: { side: 'local', url: '' },
    destination: { side: 'remote', url: '' },
    transport: { kind: 'ssh', label: 'acmestg' },
    warnings: [`Nothing to ${direction}: staging already matches`],
    blockers: [],
    requiresConfirmation: prot,
    planEmpty: true,
    files: filesPlan(),
    ...rest,
  };
}

describe('the empty preview (T93)', () => {
  it('scope in words, and the one sentence for push, pull and an unknown direction', () => {
    expect(scopeWords([])).toBe('the whole site');
    expect(scopeWords(['wp-content'])).toBe('wp-content');
    expect(scopeWords(['wp-content/themes', 'wp-content/plugins'])).toBe('wp-content/themes and wp-content/plugins');
    expect(scopeWords(['a', 'b', 'c'])).toBe('a, b and c');
    expect(scopeWords(['a', 'b', 'c', 'd', 'e'])).toBe('a, b and 3 more paths');

    expect(nothingToSyncText('push', 'staging', 'wp-content')).toBe('Nothing to push: staging already matches for wp-content');
    expect(nothingToSyncText('pull', 'staging', 'the whole site')).toBe('Nothing to pull: Local already matches staging for the whole site');
    expect(nothingToSyncText('push', 'development')).toBe('Nothing to push: development already matches');
    expect(nothingToSyncText('pull', undefined)).toBe('Nothing to pull: Local already matches the environment');
    expect(nothingToSyncText(undefined, 'staging')).toBe('Nothing to sync: the destination already matches');
  });

  it('a plan with changes has no empty state', () => {
    const changes = plan({ planEmpty: false, warnings: [], files: filesPlan({ counts: { add: 2, update: 0, delete: 0, dirsAdded: 0, dirsDeleted: 0 } }) });
    expect(emptyPlanView(changes)).toBeUndefined();
    // Engines before T92 set no flag: never read as empty.
    const { planEmpty: _drop, ...older } = changes;
    expect(emptyPlanView(older as SyncPlan)).toBeUndefined();
  });

  it('push: the sentence with its scope, what was compared, and why Push is disabled', () => {
    expect(emptyPlanView(plan())).toEqual({
      title: 'Nothing to push: staging already matches for wp-content',
      detail:
        'The dry run found no file to add, change or delete on staging, so there is nothing to back up or upload. Go back to pick other files or include the database.',
      compared: [
        { label: 'Files', value: 'wp-content', detail: 'Delete extraneous files is off: files only on staging stay as they are' },
        { label: 'Database', value: 'Not included' },
      ],
      reason: 'Nothing to push: staging already matches',
    });
  });

  it('pull of the whole site with delete on', () => {
    const view = emptyPlanView(plan({ direction: 'pull', files: filesPlan({ paths: [], delete: true }) }));
    expect(view?.title).toBe('Nothing to pull: Local already matches staging for the whole site');
    expect(view?.detail).toMatch(/^The dry run found no file to add, change or delete on your Mac, so there is nothing to back up or download\./);
    expect(view?.compared[0]).toEqual({ label: 'Files', value: 'Whole site', detail: 'Delete extraneous files is on: no file found only on your Mac' });
    expect(view?.reason).toBe('Nothing to pull: Local already matches staging');
  });

  it('a push to a git-deployed environment lists the code paths left out', () => {
    const codeDeployed = { repo: 'example-studio/acme-theme', branch: 'staging', paths: ['wp-content/themes/acme'] };
    const view = emptyPlanView(plan({ files: filesPlan({ paths: ['wp-content/themes'], codeDeployed }) }));
    expect(view?.title).toBe('Nothing to push: staging already matches for wp-content/themes');
    expect(view?.leftOut).toEqual({ paths: ['wp-content/themes/acme'], text: 'Theme files are deployed by GitHub', repo: 'example-studio/acme-theme', branch: 'staging' });
    // A pull overwrites the git-managed copy: nothing is left out of it.
    expect(emptyPlanView(plan({ direction: 'pull', files: filesPlan({ codeDeployed }) }))?.leftOut).toBeUndefined();
  });

  it('warnings: core’s "Nothing to …" line and the protected-push banner are left out of an empty plan only', () => {
    const empty = plan({ protected: true, warnings: ['Nothing to push: production already matches', 'Configured URL differs'] });
    expect(planWarnings(empty)).toEqual([{ level: 'info', message: 'Configured URL differs' }]);
    const pull = plan({ direction: 'pull', warnings: ['Nothing to pull: staging already matches'] });
    expect(planWarnings(pull)).toEqual([]);
    // With changes: the danger banner stays, and a line that only looks alike is kept.
    const changes = plan({
      protected: true,
      planEmpty: false,
      warnings: ['Nothing to push: a stray line'],
      files: filesPlan({ counts: { add: 1, update: 0, delete: 0, dirsAdded: 0, dirsDeleted: 0 } }),
    });
    expect(planWarnings(changes)).toEqual([
      { level: 'danger', message: 'This overwrites staging (files). Visitors see the result immediately.' },
      { level: 'info', message: 'Nothing to push: a stray line' },
    ]);
  });
});

describe('SYNC_NOTHING_TO_DO: a neutral outcome (T93)', () => {
  it('syncProblem says the same sentence, neutral; other codes are unchanged', () => {
    expect(syncProblem(SYNC_NOTHING_TO_DO, 'wpengine', { direction: 'push', envName: 'staging' })).toEqual({
      title: 'Nothing to push: staging already matches',
      fix: 'Nothing was copied, backed up or changed. Build a new preview after you change something.',
      neutral: true,
    });
    expect(syncProblem(SYNC_NOTHING_TO_DO, 'ftp', { direction: 'pull', envName: 'staging' })?.title).toBe('Nothing to pull: Local already matches staging');
    expect(syncProblem(SYNC_NOTHING_TO_DO)).toMatchObject({ title: 'Nothing to sync: the destination already matches', neutral: true });
    expect(syncProblem('SFTP_AUTH_FAILED', 'sftp', { direction: 'push', envName: 'staging' })).toEqual({
      title: 'The server refused the login',
      fix: 'Check the user and the password, then test again.',
    });
    expect(syncProblem('SYNC_FAILED')).toBeUndefined();
  });

  it('isNothingToDo and syncDirectionOf', () => {
    expect(isNothingToDo({ status: 'failed', error: { code: SYNC_NOTHING_TO_DO } })).toBe(true);
    expect(isNothingToDo({ status: 'failed', error: { code: 'SYNC_FAILED' } })).toBe(false);
    expect(isNothingToDo({ status: 'succeeded' })).toBe(false);
    expect(syncDirectionOf('sync.push')).toBe('push');
    expect(syncDirectionOf('sync.pull')).toBe('pull');
    expect(syncDirectionOf('site.deploy')).toBeUndefined();
  });

  it('notification: a success without changes (no failure, no log to open); a watched short one stays silent', () => {
    const T0 = Date.UTC(2026, 11, 9, 14, 0, 0);
    const site: NotifiedSite = { id: 'site_acme', name: 'Acme Corp', environments: [{ id: 'env_stg', name: 'staging', host: { type: 'wpengine' } }] };
    const job = (kind: string, ms: number): JobSnapshot => ({
      id: 'job_1',
      kind,
      title: 'A job',
      status: 'failed',
      createdAt: T0,
      startedAt: T0 + ms - 5,
      endedAt: T0 + ms,
      lastSeq: 3,
      meta: { siteId: site.id, envId: 'env_stg' },
      error: { name: 'NavetteError', code: SYNC_NOTHING_TO_DO, message: 'Nothing to push: the destination already matches' },
    });
    // Queued behind another job while the user looked away: it ends long after the click.
    expect(jobNotification({ job: job('sync.push', 60_000), site, enabled: true, unfocusedSince: T0 - 1 })).toEqual({
      jobId: 'job_1',
      siteId: site.id,
      outcome: 'succeeded',
      title: 'Acme Corp',
      body: 'Nothing to push: staging already matches.',
      openLog: false,
    });
    expect(jobNotification({ job: job('sync.pull', 60_000), site, enabled: true, unfocusedSince: T0 - 1 })?.body).toBe('Nothing to pull: Local already matches staging.');
    // Clicked with a window focused and ended at once: seen, like any short job.
    expect(jobNotification({ job: job('sync.push', 20), site, enabled: true, unfocusedSince: T0 + 10 })).toBeUndefined();
  });
});

describe('demo engine: like core (T92 / T93)', () => {
  const REPO = 'example-studio/acme-theme';
  const THEME = 'wp-content/themes/acme';
  const acme = (fx: Fixture) =>
    siteInput(fx, 'acme', [
      wpeEnv('env_prod', 'production', 'acmeprod'),
      wpeEnv('env_stg', 'staging', 'acmestg', { codeDeploy: { method: 'git', repo: REPO, branch: 'staging', paths: [THEME] } }),
    ]);

  it('a files-only scope without changes is planEmpty; executing it is refused before anything, with no history entry', async () => {
    const t = await createTestService({ sites: (fx) => [acme(fx)], running: ['site_acme'] });
    const empty = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_prod', direction: 'push', files: { paths: ['wp-content/mu-plugins'] } });
    expect(empty.planEmpty).toBe(true);
    expect(empty.warnings).toContain('Nothing to push: production already matches');
    expect(planWarnings(empty)).toEqual([]);
    expect(emptyPlanView(empty)?.title).toBe('Nothing to push: production already matches for wp-content/mu-plugins');

    const job = await t.service.sync.execute(empty.id, { confirmation: empty.confirmationPhrase! });
    const snap = await t.service.hub.manager.get(job.id)!.done;
    expect(snap).toMatchObject({ status: 'failed', error: { code: SYNC_NOTHING_TO_DO, message: 'Nothing to push: the destination already matches' } });
    expect(isNothingToDo(snap)).toBe(true);
    expect(t.service.hub.events(job.id).some((e) => e.type === 'step-start')).toBe(false);
    expect(await t.service.sync.history('site_acme')).toEqual([]);

    // The database makes any plan non-empty; so does a scope with demo changes.
    const withDb = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_prod', direction: 'pull', files: { paths: ['wp-content/mu-plugins'] }, db: { mode: 'full' } });
    expect(withDb.planEmpty).toBe(false);
    expect(withDb.warnings.some((w) => w.startsWith('Nothing to'))).toBe(false);
    const changes = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_prod', direction: 'pull', files: { paths: ['wp-content'] } });
    expect(changes.planEmpty).toBe(false);
  });

  it('Themes pushed to an environment whose theme GitHub deploys: nothing to push, the theme listed as left out', async () => {
    const t = await createTestService({ sites: (fx) => [acme(fx)], running: ['site_acme'] });
    const themes = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_stg', direction: 'push', files: { paths: ['wp-content/themes'] } });
    expect(themes.planEmpty).toBe(true);
    const view = emptyPlanView(themes);
    expect(view?.title).toBe('Nothing to push: staging already matches for wp-content/themes');
    expect(view?.leftOut?.paths).toEqual([THEME]);
    // Its "excluded from this push" line is folded into that section, the "Nothing to push" one into the title.
    expect(planWarnings(themes)).toEqual([]);
  });
});
