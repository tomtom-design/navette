/*
 * Job notifications (T71): the pure decision (each kind and outcome, cancelled, focused, setting off, the
 * short watched job), the text (durations, reasons without secrets, URLs or the home folder), the notifier
 * fed with real job events (core's JobManager, then the service's demo pull), the focus tracker, the
 * background recorder (never the real port; scripted focus and click) and the setting's default.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { JobManager, NavetteError } from '@navette/core';
import type { JobSnapshot } from '@navette/core';
import { describe, expect, it, vi } from 'vitest';
import type { ServiceEvent } from '../src/shared/types.js';
import { jobNotification, MIN_WATCHED_JOB_MS, mayNotify, shortReason, spokenDuration } from '../src/main/job-notification.js';
import type { JobEndInput, JobNotification, NotifiedSite } from '../src/main/job-notification.js';
import { FocusTracker, JobNotifier, notificationPort } from '../src/main/notifier.js';
import type { NotificationPort } from '../src/main/notifier.js';
import { DEFAULT_SETTINGS, SettingsStore } from '../src/main/service/settings.js';
import { createTestService, siteInput, wpeEnv } from './helpers.js';

const T0 = Date.UTC(2026, 11, 9, 14, 0, 0);
/** vi.waitFor under load (T127: the default second flaked with other builds and e2e runs). */
const WAIT = { timeout: 15_000, interval: 20 };
const HOME = '/Users/someone';

const SITE: NotifiedSite = {
  id: 'site_acme',
  name: 'Acme Corp',
  environments: [
    { id: 'env_stg', name: 'staging', host: { type: 'wpengine' } },
    { id: 'env_prod', name: 'production', host: { type: 'wpengine' } },
    { id: 'env_sftp', name: 'shared host', host: { type: 'sftp' } },
  ],
};

const syncResult = (over: { warnings?: string[]; ok?: boolean } = {}) => ({
  planId: 'plan_1',
  siteId: SITE.id,
  envId: 'env_stg',
  direction: 'pull',
  startedAt: '',
  endedAt: '',
  durationMs: 0,
  backups: [],
  verification: { ok: over.ok ?? true, checks: [] },
  warnings: over.warnings ?? [],
  historyId: 'sync_1',
});

/** A finished job: created at T0, ran `ms` (default 12 s). */
function job(kind: string, status: JobSnapshot['status'], over: Partial<JobSnapshot> & { ms?: number } = {}): JobSnapshot {
  const { ms = 12_000, ...rest } = over;
  return {
    id: 'job_1',
    kind,
    title: 'A job',
    status,
    createdAt: T0,
    startedAt: T0,
    endedAt: T0 + ms,
    lastSeq: 9,
    meta: { siteId: SITE.id, envId: 'env_stg' },
    ...rest,
  };
}

/** Ended while unfocused since before it started, setting on (each test overrides what it checks). */
function decide(j: JobSnapshot, over: Partial<JobEndInput> = {}): JobNotification | undefined {
  return jobNotification({ job: j, site: SITE, enabled: true, unfocusedSince: T0 - 1, home: HOME, ...over });
}

const failed = (message: string, code?: string) => ({ name: 'NavetteError', message, ...(code ? { code } : {}) });

describe('jobNotification: outcomes and wording (T71)', () => {
  it('pull and push: succeeded, needs attention (warnings, failed verification), failed', () => {
    expect(decide(job('sync.pull', 'succeeded', { result: syncResult() }))).toEqual({
      jobId: 'job_1',
      siteId: SITE.id,
      outcome: 'succeeded',
      title: 'Acme Corp',
      body: 'Pulled staging into Local in 12 s.',
      openLog: false,
    });
    expect(decide(job('sync.push', 'succeeded', { result: syncResult(), meta: { siteId: SITE.id, envId: 'env_prod' }, ms: 64_000 }))?.body).toBe(
      'Pushed Local to production in 1 min 4 s.',
    );
    const skipped = decide(job('sync.pull', 'succeeded', { result: syncResult({ warnings: ['Skipped updating a.php: it changed since the preview', 'x'] }) }));
    expect(skipped).toMatchObject({ outcome: 'attention', body: 'Pulled staging into Local in 12 s, with 2 warnings.', openLog: true });
    expect(decide(job('sync.push', 'succeeded', { result: syncResult({ ok: false, warnings: ['Verification failed: check the site'] }) }))).toMatchObject({
      outcome: 'attention',
      body: 'Pushed Local to staging in 12 s, but verification failed.',
    });
    expect(decide(job('sync.push', 'failed', { meta: { siteId: SITE.id, envId: 'env_prod' }, error: failed('rsync exited with code 23') }))).toMatchObject({
      outcome: 'failed',
      body: 'Push to production failed: rsync exited with code 23.',
      openLog: true,
    });
    // A known SFTP problem reads as the app shows it.
    expect(decide(job('sync.pull', 'failed', { meta: { siteId: SITE.id, envId: 'env_sftp' }, error: failed('host:22: auth failed', 'SFTP_AUTH_FAILED') }))?.body).toBe(
      'Pull from shared host failed: The server refused the login.',
    );
  });

  it('deploy, redeploy, setup, database re-import, new site (blank, clone, warnings), failures', () => {
    const deployMeta = { siteId: SITE.id, envId: 'env_prod', branch: 'main', mode: 'push' };
    expect(decide(job('site.deploy', 'succeeded', { meta: deployMeta, ms: 150_000 }))?.body).toBe('Deployed main to production in 2 min 30 s.');
    expect(decide(job('site.deploy', 'succeeded', { meta: { ...deployMeta, mode: 'redeploy' }, ms: 1_500_000 }))?.body).toBe('Redeployed main to production in 25 min.');
    // The run's URL goes (a GitHub URL here; any URL may carry a token).
    const run = failed('The GitHub Actions run ended with "failure" (deploy): https://github.com/acme/site/actions/runs/42', 'DEPLOY_RUN_FAILED');
    expect(decide(job('site.deploy', 'failed', { meta: deployMeta, error: run }))?.body).toBe('Deploy to production failed: The GitHub Actions run ended with "failure" (deploy).');

    expect(decide(job('site.adopt', 'succeeded', { meta: { siteId: SITE.id, reimport: false }, ms: 48_000 }))?.body).toBe('Set up in Navette in 48 s.');
    expect(decide(job('site.adopt', 'succeeded', { meta: { siteId: SITE.id, reimport: true }, ms: 3_700_000 }))?.body).toBe('Database re-imported from Local in 1 h 2 min.');
    expect(decide(job('site.adopt', 'failed', { meta: { siteId: SITE.id }, error: failed(`${HOME}/LocalSites/acme already exists: Navette never overwrites a folder`) }))?.body).toBe(
      'Setup failed: ~/LocalSites/acme already exists: Navette never overwrites a folder.',
    );
    expect(decide(job('site.adopt', 'failed', { meta: { siteId: SITE.id, reimport: true }, error: failed('no database') }))?.body).toBe('Database re-import failed: no database.');

    expect(decide(job('site.create', 'succeeded', { meta: { siteId: SITE.id, source: 'blank' }, result: { warnings: [] }, ms: 70_000 }))?.body).toBe('Site created in 1 min 10 s.');
    const clone = { site: { environments: [{ name: 'production' }] }, warnings: ['The home page answered 500'] };
    expect(decide(job('site.create', 'succeeded', { meta: { siteId: SITE.id, source: 'environment' }, result: clone, ms: 600_000 }))).toMatchObject({
      outcome: 'attention',
      body: 'Site created from production in 10 min, with 1 warning.',
    });
    // A failed creation removed its site: titled from the job, nothing to select.
    const gone = decide(job('site.create', 'failed', { meta: { siteId: 'site_new', siteName: 'Lakeside Yoga' }, error: failed('the DDEV project did not start (state: stopped)') }), { site: undefined });
    expect(gone).toEqual({
      jobId: 'job_1',
      outcome: 'failed',
      title: 'Lakeside Yoga',
      body: 'Site creation failed: the DDEV project did not start (state: stopped).',
      openLog: true,
    });
  });

  it('a start only when it failed (Docker down in the app’s words); other kinds never', () => {
    expect(decide(job('runtime.start', 'failed', { meta: { siteId: SITE.id }, error: failed('ddev start: Cannot connect to the Docker daemon', 'DOCKER_NOT_RUNNING') }))).toMatchObject({
      outcome: 'failed',
      body: 'Start failed: Docker isn’t running.',
      openLog: true,
    });
    expect(decide(job('runtime.start', 'succeeded'))).toBeUndefined();
    for (const kind of ['runtime.stop', 'runtime.restart', 'site.runtime', 'sync.plan', 'sync.tables', 'deploy.plan', 'wpe.test']) {
      expect(decide(job(kind, 'failed', { error: failed('boom') })), kind).toBeUndefined();
      expect(decide(job(kind, 'succeeded')), kind).toBeUndefined();
    }
    expect(mayNotify({ kind: 'sync.pull', status: 'running' })).toBe(false);
  });

  it('never for a cancelled job, a focused window, the setting off, nor a short job the user watched', () => {
    const pull = job('sync.pull', 'succeeded', { result: syncResult() });
    expect(decide(job('sync.push', 'cancelled', { error: failed('Cancelled by user', 'CANCELLED') }))).toBeUndefined();
    expect(decide(pull, { unfocusedSince: undefined })).toBeUndefined();
    expect(decide(pull, { enabled: false })).toBeUndefined();
    // Started while focused (unfocused only later): notified only from MIN_WATCHED_JOB_MS after its creation.
    const watched = (ms: number) => decide(job('sync.pull', 'failed', { ms, error: failed('x') }), { unfocusedSince: T0 + 1_000 });
    expect(watched(MIN_WATCHED_JOB_MS - 1)).toBeUndefined();
    expect(watched(MIN_WATCHED_JOB_MS)?.outcome).toBe('failed');
    // Queued behind another job: the wait counts.
    expect(decide(job('sync.pull', 'succeeded', { startedAt: T0 + 9_000, endedAt: T0 + 11_000, result: syncResult() }), { unfocusedSince: T0 + 500 })?.body).toBe(
      'Pulled staging into Local in 2 s.',
    );
    // Started while away (menu-bar item, opened at login): even a quick failure notifies.
    expect(decide(job('runtime.start', 'failed', { ms: 300, error: failed('x') }), { unfocusedSince: T0 })?.body).toBe('Start failed: x.');
  });
});

describe('notification text (T71)', () => {
  it('spokenDuration', () => {
    expect([0, 400, 600, 12_000, 59_400, 60_000, 64_000, 599_000, 600_000, 3_599_000, 3_600_000, 3_900_000].map(spokenDuration)).toEqual([
      'under a second',
      'under a second',
      '1 s',
      '12 s',
      '59 s',
      '1 min',
      '1 min 4 s',
      '9 min 59 s',
      '10 min',
      '1 h',
      '1 h',
      '1 h 5 min',
    ]);
  });

  it('shortReason: first line, no URL, home as ~, bounded', () => {
    expect(shortReason(failed('first line\nsecond line with more'))).toBe('first line');
    expect(shortReason(failed('Cannot GET https://user:tok3n@example.test/a?token=abc (status 401)'))).toBe('Cannot GET (status 401)');
    expect(shortReason(failed('read /Users/other/Sites/x/wp-config.php: denied'), { home: HOME })).toBe('read ~/Sites/x/wp-config.php: denied');
    expect(shortReason(failed(`${HOME}/a and ${HOME}/b`), { home: HOME })).toBe('~/a and ~/b');
    const long = shortReason(failed(`word `.repeat(60)));
    expect(long!.length).toBeLessThanOrEqual(100);
    expect(long!.endsWith('word…')).toBe(true);
    expect(shortReason(failed('https://example.test/only-a-url'))).toBeUndefined();
    expect(shortReason(undefined)).toBeUndefined();
    // No reason left: the sentence ends after "failed".
    expect(decide(job('sync.pull', 'failed', { error: failed('  \n ') }))?.body).toBe('Pull from staging failed.');
  });

  it('a real failed job: core masked its secrets; the notification adds no URL, token or home path', async () => {
    const secret = 'S3cr3t-p4ss-word';
    const manager = new JobManager();
    const j = manager.enqueue(
      'sync.push',
      (ctx) => {
        ctx.addSecret(secret);
        throw new NavetteError(
          'SYNC_FAILED',
          `mysql -p${secret} failed for https://deploy:${secret}@git.example.test/repo.git?access_token=ghp_abcdef in ${HOME}/LocalSites/acme\nstderr: ${secret}`,
        );
      },
      { title: 'Push', meta: { siteId: SITE.id, envId: 'env_prod' } },
    );
    const snap = await j.done;
    expect(snap.status).toBe('failed');
    const n = jobNotification({ job: snap, site: SITE, enabled: true, unfocusedSince: 0, home: HOME })!;
    expect(n.body).toBe('Push to production failed: mysql -p*** failed for in ~/LocalSites/acme.');
    const text = `${n.title} ${n.body}`;
    for (const leak of [secret, 'ghp_', 'access_token', 'https://', 'git.example.test', HOME, '/Users/', 'stderr']) expect(text).not.toContain(leak);
  });
});

describe('JobNotifier, focus and the background recorder (T71)', () => {
  function recorder() {
    const shown: JobNotification[] = [];
    const clicks: Array<() => void> = [];
    const port: NotificationPort = {
      show: (n, onClick) => {
        shown.push(n);
        clicks.push(onClick);
      },
    };
    return { port, shown, clicks };
  }

  it('one notification per ended job, with the focus read when it ended; click opens it', async () => {
    const { port, shown, clicks } = recorder();
    let since: number | undefined = 0;
    let enabled = true;
    const open = vi.fn();
    const site = vi.fn((id: string) => Promise.resolve(id === SITE.id ? SITE : undefined));
    const notifier = new JobNotifier({ enabled: () => Promise.resolve(enabled), site, unfocusedSince: () => since, port, open, home: HOME });
    const ended = (j: JobSnapshot): ServiceEvent => ({ type: 'job-updated', job: j });
    const settle = () => new Promise((r) => setTimeout(r, 0));

    notifier.onEvent({ type: 'job-added', job: job('sync.pull', 'queued') });
    notifier.onEvent(ended(job('sync.pull', 'running')));
    notifier.onEvent(ended(job('sync.plan', 'succeeded')));
    await settle();
    expect(site).not.toHaveBeenCalled(); // no read for jobs that never notify

    notifier.onEvent(ended(job('sync.pull', 'failed', { error: failed('boom') })));
    // Focused right after it ended: too late, it ended in the background.
    since = undefined;
    notifier.onEvent(ended(job('sync.pull', 'failed', { error: failed('boom') }))); // same job again
    await settle();
    expect(shown.map((n) => n.body)).toEqual(['Pull from staging failed: boom.']);
    clicks[0]!();
    expect(open).toHaveBeenCalledWith(shown[0]);

    // Focused when it ended; the setting off.
    notifier.onEvent(ended(job('sync.push', 'succeeded', { id: 'job_2', result: syncResult() })));
    since = 0;
    enabled = false;
    notifier.onEvent(ended(job('sync.push', 'succeeded', { id: 'job_3', result: syncResult() })));
    await settle();
    expect(shown).toHaveLength(1);
  });

  it('FocusTracker: unfocused since the first blur, cleared by focus', () => {
    let now = 100;
    const f = new FocusTracker({ focused: false, now: () => now });
    expect(f.unfocusedSince()).toBe(100);
    f.focus();
    expect(f.unfocusedSince()).toBeUndefined();
    now = 200;
    f.blur();
    now = 300;
    f.blur(); // a second window losing focus does not move it
    expect(f.unfocusedSince()).toBe(200);
  });

  it('a background launch records, never shows; its script scripts the focus and clicks', () => {
    const real = { show: vi.fn() };
    const log = vi.fn();
    const focus = new FocusTracker({ focused: false });
    const port = notificationPort({ background: true, real, focus, log });
    const opened: string[] = [];
    const n1 = { jobId: 'job_1', outcome: 'succeeded', title: 'Acme Corp', body: 'Pulled staging into Local in 12 s.', openLog: false } as const;
    const n2 = { ...n1, jobId: 'job_2', outcome: 'failed', body: 'Push to production failed: boom.', openLog: true } as const;
    port.show(n1, () => opened.push('job_1'));
    port.show(n2, () => opened.push('job_2'));
    expect(real.show).not.toHaveBeenCalled();
    expect(port.script!.recorded).toEqual([n1, n2]);
    expect(log).toHaveBeenCalledWith('background launch: not showing the notification “Acme Corp: Pulled staging into Local in 12 s.” (recorded)');
    expect(port.script!.click()).toBe(true);
    expect(port.script!.click('job_1')).toBe(true);
    expect(port.script!.click('job_9')).toBe(false);
    expect(opened).toEqual(['job_2', 'job_1']);
    port.script!.setFocused(true);
    expect(focus.unfocusedSince()).toBeUndefined();
    port.script!.setFocused(false);
    expect(focus.unfocusedSince()).toEqual(expect.any(Number));

    const shown = notificationPort({ background: false, real, focus });
    expect(shown.script).toBeUndefined();
    shown.show(n1, () => undefined);
    expect(real.show).toHaveBeenCalledTimes(1);
  });

  it('the service’s demo pull, ended in the background: recorded with the site and environment names; off: nothing', async () => {
    const t = await createTestService({ sites: (fx) => [siteInput(fx, 'acme', [wpeEnv('env_stg', 'staging', 'acmestg')])], running: ['site_acme'] });
    try {
      const focus = new FocusTracker({ focused: false, now: () => 0 });
      const port = notificationPort({ background: true, real: { show: vi.fn() }, focus });
      // T127: the notifier reads the setting and the site after the job ended (slow under load): the test waits on
      // what it decided and recorded, never on a timer.
      const decided: boolean[] = [];
      const notifier = new JobNotifier({
        enabled: async () => {
          const on = (await t.service.settings.get()).notifyBackgroundJobs;
          decided.push(on);
          return on;
        },
        site: (id) => t.registry.getSite(id),
        unfocusedSince: () => focus.unfocusedSince(),
        port,
        open: () => undefined,
      });
      t.service.onEvent((e) => notifier.onEvent(e));
      const pull = async () => {
        const plan = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_stg', direction: 'pull', files: { paths: ['wp-content'] } });
        const snap = await t.service.sync.execute(plan.id);
        await vi.waitFor(async () => expect((await t.service.jobs.list()).find((j) => j.id === snap.id)?.status).toBe('succeeded'), WAIT);
        return snap.id;
      };
      const id = await pull();
      await vi.waitFor(() => expect(port.script!.recorded).toHaveLength(1), WAIT);
      expect(port.script!.recorded).toEqual([
        { jobId: id, siteId: 'site_acme', outcome: 'succeeded', title: 'Acme', body: expect.stringMatching(/^Pulled staging into Local in (under a second|\d+ s)\.$/), openLog: false },
      ]);
      await t.service.settings.update({ notifyBackgroundJobs: false });
      await pull();
      // Off: the notifier has decided for this job too (the setting read as off), and recorded nothing more.
      await vi.waitFor(() => expect(decided).toEqual([true, false]), WAIT);
      expect(port.script!.recorded).toHaveLength(1);
    } finally {
      await t.service.dispose();
      await rm(t.fx.base, { recursive: true, force: true });
    }
  });
});

describe('Settings › General › Notifications (T71)', () => {
  it('on by default, also for a file written before T71; saved when turned off', async () => {
    expect(DEFAULT_SETTINGS.notifyBackgroundJobs).toBe(true);
    const dir = await mkdtemp(path.join(tmpdir(), 'navette-notify-settings-'));
    try {
      await writeFile(path.join(dir, 'desktop-settings.json'), JSON.stringify({ theme: 'dark', checkForUpdates: false }));
      expect(await new SettingsStore(dir).get()).toMatchObject({ theme: 'dark', checkForUpdates: false, notifyBackgroundJobs: true });
      await new SettingsStore(dir).update({ notifyBackgroundJobs: false });
      expect((await new SettingsStore(dir).get()).notifyBackgroundJobs).toBe(false);
      await writeFile(path.join(dir, 'desktop-settings.json'), JSON.stringify({ notifyBackgroundJobs: 'yes' }));
      expect((await new SettingsStore(dir).get()).notifyBackgroundJobs).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
