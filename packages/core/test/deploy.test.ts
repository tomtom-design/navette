import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEPLOY_JOB_KIND, deploy, enqueueDeploy, Job, JobManager, planDeploy, siteJobKey, SiteSchema } from '../src/index.js';
import type { DeployOptions, DeployPlan, DeployResult, JobEvent, PlanDeployOptions, Site } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { ghFixture, installFakeGh } from './helpers/fake-gh.js';
import type { FakeGh } from './helpers/fake-gh.js';
import { cloneOther, commitFile, git, GIT_TEST_ENV, makeRepoWithOrigin, originSha, WPE_WORKFLOW } from './helpers/git-repos.js';
import type { TestRepo } from './helpers/git-repos.js';

const RUN_ID = 12345678901;
const RUN_URL = `https://github.com/acme/acme-theme/actions/runs/${RUN_ID}`;

let dir: string;
let theme: string;
let repo: TestRepo;
let gh: FakeGh;
let site: Site;
let tools: PlanDeployOptions & DeployOptions;

const env = (name: string) => site.environments.find((e) => e.name === name)!;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-deploy-'));
  const docroot = path.join(dir, 'acme', 'app', 'public');
  theme = path.join(docroot, 'wp-content', 'themes', 'acme');
  repo = await makeRepoWithOrigin(theme, path.join(dir, 'github', 'acme-theme.git'), {
    files: { 'style.css': '/* Theme Name: Acme */\n', '.github/workflows/deploy.yml': WPE_WORKFLOW },
  });
  gh = await installFakeGh(path.join(dir, 'gh'), { auth: true });
  // dataDir: deploys append to the sync history; never the user's real Navette data
  tools = { processEnv: { ...gh.env, ...GIT_TEST_ENV }, fallbackDirs: [], pollIntervalMs: 5, runAppearTimeoutMs: 5_000, dataDir: path.join(dir, 'data') };
  const codeDeploy = { method: 'git' as const, repo: 'acme/acme-theme', branch: 'main' };
  site = SiteSchema.parse({
    id: 'site-acme',
    slug: 'acme',
    name: 'Acme',
    root: path.join(dir, 'acme'),
    docroot,
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [
      { id: 'env-stg', name: 'staging', host: { type: 'wpengine', install: 'acmestg' }, codeDeploy },
      { id: 'env-prod', name: 'production', host: { type: 'wpengine', install: 'acmeprod' }, codeDeploy: { ...codeDeploy, repo: 'git@github.com:acme/acme-theme.git' } },
      { id: 'env-dev', name: 'development', host: { type: 'wpengine', install: 'acmedev' }, codeDeploy: { ...codeDeploy, branch: 'develop' } },
      { id: 'env-other', name: 'other', host: { type: 'wpengine', install: 'acmeother' }, codeDeploy: { ...codeDeploy, repo: 'acme/another-repo' } },
      { id: 'env-plain', name: 'plain', host: { type: 'ssh', host: 'h', user: 'u', root: '/srv/acme' } },
    ],
  });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** gh replays: no run at first, then the queued run of `sha`, which goes queued → in_progress → `final`. */
async function ghRunScript(sha: string, final: 'run-view-success' | 'run-view-failure' | 'run-view-cancelled' = 'run-view-success'): Promise<void> {
  await gh.setState({
    auth: true,
    runList: [[], ghFixture('run-list-queued', { headSha: sha })],
    runView: { [String(RUN_ID)]: [ghFixture('run-view-queued'), ghFixture('run-view-in-progress'), ghFixture(final)] },
  });
}

async function runDeployJob(plan: DeployPlan, opts: DeployOptions = {}, onEvent?: (e: JobEvent, job: Job<DeployResult>) => void) {
  const job = new Job<DeployResult>({ kind: DEPLOY_JOB_KIND });
  const events: JobEvent[] = [];
  job.subscribe((e) => {
    events.push(e);
    onEvent?.(e, job);
  });
  const snap = await job.run((ctx) => deploy(plan, ctx, { ...tools, ...opts }));
  return { snap, events, logs: events.flatMap((e) => (e.type === 'log' ? [e.message] : [])) };
}

describe('planDeploy (read-only)', { timeout: 30_000 }, () => {
  it('lists what will be deployed, detects the checkout and workflow, pushes nothing', async () => {
    const before = originSha(repo);
    await commitFile(theme, 'functions.php', '<?php\n', 'Add functions.php');
    const head = await commitFile(theme, 'style.css', '/* v2 */\n', 'Bump style');
    const plan = await planDeploy(site, env('staging'), tools);
    expect(JSON.parse(JSON.stringify(plan))).toEqual(plan);
    expect(plan).toMatchObject({
      siteId: 'site-acme',
      envId: 'env-stg',
      repo: 'acme/acme-theme',
      branch: 'main',
      checkout: theme,
      localSha: head,
      remoteSha: before,
      ahead: 2,
      behind: 0,
      dirty: false,
      workflow: 'deploy.yml',
      blockers: [],
      requiresConfirmation: false,
    });
    expect(plan.commits.map((c) => c.subject)).toEqual(['Bump style', 'Add functions.php']);
    expect(plan.confirmationPhrase).toBeUndefined();
    expect(originSha(repo)).toBe(before);
    expect(await gh.calls()).toEqual([['auth', 'status', '--active', '--hostname', 'github.com']]);
  });

  it('behind or diverged is a blocker (never a force push); the fetch can be skipped', async () => {
    const other = cloneOther(repo, path.join(dir, 'other'));
    await commitFile(other, 'other.php', 'x', 'Teammate change');
    git(other, 'push', '-q', 'origin', 'main');

    const stale = await planDeploy(site, env('staging'), { ...tools, fetch: false });
    expect(stale).toMatchObject({ behind: 0, ahead: 0, blockers: [] });

    const behind = await planDeploy(site, env('staging'), tools);
    expect(behind).toMatchObject({ behind: 1, ahead: 0 });
    expect(behind.blockers.join()).toMatch(/1 commit\(s\) behind origin\/main.*never force-pushes/);

    await commitFile(theme, 'mine.php', 'x', 'My change');
    const diverged = await planDeploy(site, env('staging'), tools);
    expect(diverged).toMatchObject({ behind: 1, ahead: 1 });
    expect(diverged.blockers.join()).toMatch(/diverged/);
  });

  it('uncommitted changes are reported (not deployed)', async () => {
    await writeFile(path.join(theme, 'style.css'), '/* edited */\n');
    const plan = await planDeploy(site, env('staging'), tools);
    expect(plan.dirty).toBe(true);
    expect(plan.warnings.join('\n')).toMatch(/uncommitted changes: they are NOT deployed/);
    expect(plan.warnings.join('\n')).toMatch(/already at .*nothing new to push/);
  });

  it('gh not logged in or not installed is a blocker', async () => {
    await gh.setState({ auth: false });
    const loggedOut = await planDeploy(site, env('staging'), tools);
    expect(loggedOut.blockers).toEqual(['The GitHub CLI (gh) is not logged in to github.com: run gh auth login']);
    const missing = await planDeploy(site, env('staging'), { ...tools, processEnv: { ...process.env, ...GIT_TEST_ENV, PATH: '/usr/bin:/bin' } });
    expect(missing.blockers.join()).toMatch(/gh\) is not installed/);
  });

  it('protected environments need the same confirmation as a sync push', async () => {
    const plan = await planDeploy(site, env('production'), tools);
    expect(plan).toMatchObject({ requiresConfirmation: true, confirmationPhrase: 'acmeprod', repo: 'acme/acme-theme' });
  });

  it('a branch missing locally and on GitHub: HEAD is deployed and creates it', async () => {
    const plan = await planDeploy(site, env('development'), tools);
    expect(plan.remoteSha).toBeNull();
    expect(plan.localSha).toBe(git(theme, 'rev-parse', 'HEAD'));
    expect(plan.warnings.join('\n')).toMatch(/no local develop branch/);
    expect(plan.warnings.join('\n')).toMatch(/develop does not exist on GitHub yet/);
  });

  it('no checkout of the repo, or no git deploy at all: DEPLOY_NO_CHECKOUT', async () => {
    await expect(planDeploy(site, env('other'), tools)).rejects.toMatchObject({ code: 'DEPLOY_NO_CHECKOUT' });
    await expect(planDeploy(site, env('plain'), tools)).rejects.toMatchObject({ code: 'DEPLOY_NO_CHECKOUT' });
  });
});

describe('deploy (job)', { timeout: 30_000 }, () => {
  it('pushes the planned commit fast-forward and follows the Actions run to success', async () => {
    const sha = await commitFile(theme, 'style.css', '/* v2 */\n', 'Bump style');
    const plan = await planDeploy(site, env('staging'), tools);
    await ghRunScript(sha);
    const { snap, events, logs } = await runDeployJob(plan);
    expect(snap.status).toBe('succeeded');
    expect(snap.result).toEqual({
      pushedSha: sha,
      run: { id: RUN_ID, url: RUN_URL, status: 'completed', conclusion: 'success', workflow: 'Deploy to WP Engine' },
      mode: 'push',
      historyId: expect.stringMatching(/^deploy_/),
    });
    expect(originSha(repo)).toBe(sha);
    expect(events.flatMap((e) => (e.type === 'step-start' ? [e.title] : []))).toEqual([
      'Push main to GitHub',
      'Wait for the GitHub Actions run',
      'Follow the deploy',
    ]);
    const progress = events.flatMap((e) => (e.type === 'progress' ? [e] : []));
    expect(progress.some((p) => p.unit === 'jobs' && /deploy: in_progress \(step 4\/6/.test(p.message ?? ''))).toBe(true);
    expect(progress.at(-1)).toMatchObject({ current: 1, total: 1, unit: 'jobs' });
    expect(logs).toContain('Job deploy: completed (success)');
    expect(logs.some((l) => l.includes(`push origin ${sha}:refs/heads/main`))).toBe(true);
    expect(logs.join('\n')).not.toMatch(/--force|\s-f\s|\+refs\/heads\/main:refs\/heads/);
    const list = (await gh.calls()).find((c) => c[0] === 'run' && c[1] === 'list')!;
    expect(list).toEqual(expect.arrayContaining(['--repo=acme/acme-theme', '--branch=main', `--commit=${sha}`, '--workflow=deploy.yml']));
  });

  it('refuses a push that is not a fast-forward (DEPLOY_NOT_FAST_FORWARD), origin untouched', async () => {
    await commitFile(theme, 'mine.php', 'x', 'My change');
    const plan = await planDeploy(site, env('staging'), tools);
    const other = cloneOther(repo, path.join(dir, 'other'));
    const theirs = await commitFile(other, 'theirs.php', 'x', 'Teammate change');
    git(other, 'push', '-q', 'origin', 'main');
    await ghRunScript(plan.localSha);
    const { snap } = await runDeployJob(plan);
    expect(snap.status).toBe('failed');
    expect(snap.error).toMatchObject({ code: 'DEPLOY_NOT_FAST_FORWARD' });
    expect(snap.error!.message).toMatch(/never force-pushes/);
    expect(originSha(repo)).toBe(theirs);
  });

  it('a plan that is behind is refused before pushing', async () => {
    const other = cloneOther(repo, path.join(dir, 'other'));
    await commitFile(other, 'theirs.php', 'x', 'Teammate change');
    git(other, 'push', '-q', 'origin', 'main');
    const plan = await planDeploy(site, env('staging'), tools);
    await expect(deploy(plan, createTestContext(), tools)).rejects.toMatchObject({ code: 'DEPLOY_NOT_FAST_FORWARD' });
    git(theme, 'merge', '-q', '--ff-only', 'origin/main');
    await gh.setState({ auth: false });
    const ghPlan = await planDeploy(site, env('staging'), tools);
    await expect(deploy(ghPlan, createTestContext(), tools)).rejects.toMatchObject({ code: 'DEPLOY_GH_UNAVAILABLE' });
  });

  it('a failed or cancelled run is DEPLOY_RUN_FAILED with the run url', async () => {
    const sha = await commitFile(theme, 'style.css', '/* v2 */\n', 'Bump style');
    const plan = await planDeploy(site, env('staging'), tools);
    await ghRunScript(sha, 'run-view-failure');
    const failed = await runDeployJob(plan);
    expect(failed.snap.status).toBe('failed');
    expect(failed.snap.error).toMatchObject({ code: 'DEPLOY_RUN_FAILED', details: { url: RUN_URL, conclusion: 'failure', failedJobs: ['deploy'] } });
    expect(originSha(repo)).toBe(sha);

    await ghRunScript(sha, 'run-view-cancelled');
    const cancelled = await runDeployJob(plan);
    expect(cancelled.snap.error).toMatchObject({ code: 'DEPLOY_RUN_FAILED', details: { url: RUN_URL, conclusion: 'cancelled' } });
  });

  it('no run appearing in time is DEPLOY_NO_RUN (the push itself succeeded)', async () => {
    const sha = await commitFile(theme, 'style.css', '/* v2 */\n', 'Bump style');
    const plan = await planDeploy(site, env('staging'), tools);
    await gh.setState({ auth: true, runList: [[]] });
    const { snap } = await runDeployJob(plan, { runAppearTimeoutMs: 60, pollIntervalMs: 10 });
    expect(snap.error).toMatchObject({ code: 'DEPLOY_NO_RUN', details: { pushedSha: sha, branch: 'main' } });
    expect(originSha(repo)).toBe(sha);
  });

  it('protected environments: exact phrase required (live env re-checked), nothing pushed otherwise', async () => {
    const before = originSha(repo);
    const sha = await commitFile(theme, 'style.css', '/* v2 */\n', 'Bump style');
    const plan = await planDeploy(site, env('production'), tools);
    await ghRunScript(sha);
    const prod = { site, env: env('production') };
    await expect(deploy(plan, createTestContext(), tools)).rejects.toMatchObject({ code: 'SYNC_CONFIRMATION_REQUIRED' });
    await expect(deploy(plan, createTestContext(), { ...tools, confirmation: 'acme' })).rejects.toMatchObject({ code: 'SYNC_CONFIRMATION_MISMATCH' });
    const lowered = { ...plan, requiresConfirmation: false };
    await expect(deploy(lowered, createTestContext(), { ...tools, ...prod })).rejects.toMatchObject({ code: 'SYNC_CONFIRMATION_REQUIRED' });
    expect(originSha(repo)).toBe(before);
    const ok = await runDeployJob(plan, { ...prod, confirmation: 'acmeprod' });
    expect(ok.snap.status).toBe('succeeded');
    expect(originSha(repo)).toBe(sha);
  });

  it('cancelling stops following the run; the finished push is reported, not undone', async () => {
    const sha = await commitFile(theme, 'style.css', '/* v2 */\n', 'Bump style');
    const plan = await planDeploy(site, env('staging'), tools);
    await gh.setState({
      auth: true,
      runList: [ghFixture('run-list-queued', { headSha: sha })],
      runView: { [String(RUN_ID)]: [ghFixture('run-view-in-progress')] },
    });
    const { snap, logs } = await runDeployJob(plan, {}, (e, job) => {
      if (e.type === 'progress') job.cancel('Stop');
    });
    expect(snap.status).toBe('cancelled');
    expect(originSha(repo)).toBe(sha);
    expect(logs.join('\n')).toMatch(/Stopped following the deploy: .* is on main and the GitHub Actions run continues on GitHub/);
  });

  it('a cancel during the push lets it finish (reported), or interrupts it loudly after the grace period', async () => {
    const hook = path.join(theme, '.git', 'hooks', 'pre-push');
    const cancelOnPush = (e: JobEvent, job: Job<DeployResult>): void => {
      if (e.type === 'log' && / push origin /.test(e.message)) job.cancel('Stop');
    };
    // slow push (pre-push hook), short enough to finish within the grace period
    await writeFile(hook, '#!/bin/sh\nsleep 0.3\n', { mode: 0o755 });
    const sha = await commitFile(theme, 'style.css', '/* v2 */\n', 'Bump style');
    const plan = await planDeploy(site, env('staging'), tools);
    await ghRunScript(sha);
    const finished = await runDeployJob(plan, { pushCancelGraceMs: 10_000 }, cancelOnPush);
    expect(finished.snap.status).toBe('cancelled');
    expect(originSha(repo)).toBe(sha);
    expect(finished.logs.join('\n')).toMatch(/Cancel requested during the push: letting it finish/);
    expect(finished.logs.join('\n')).toMatch(/The push finished after the cancel: .* is on main and GitHub Actions deploys it/);

    // a push still running after the grace period is interrupted, and says so
    await writeFile(hook, '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
    const next = await commitFile(theme, 'style.css', '/* v3 */\n', 'Bump style again');
    const plan2 = await planDeploy(site, env('staging'), tools);
    const interrupted = await runDeployJob(plan2, { pushCancelGraceMs: 50 }, cancelOnPush);
    expect(interrupted.snap.status).toBe('cancelled');
    expect(interrupted.snap.error!.message).toMatch(/push was interrupted after a cancel: it may or may not have reached GitHub/);
    expect(originSha(repo)).toBe(sha);
    expect(next).not.toBe(sha);
  });

  it('rejects tampered plans and runs on the per-site exclusive key', async () => {
    const before = originSha(repo);
    const plan = await planDeploy(site, env('staging'), tools);
    await expect(deploy({ ...plan, localSha: '--force' }, createTestContext(), tools)).rejects.toMatchObject({ code: 'SYNC_BAD_REQUEST' });
    await expect(deploy({ ...plan, branch: '-f' }, createTestContext(), tools)).rejects.toMatchObject({ code: 'SYNC_BAD_REQUEST' });
    await expect(deploy(plan, createTestContext(), { ...tools, site, env: env('production') })).rejects.toMatchObject({ code: 'SYNC_BAD_REQUEST' });
    const elsewhere = path.join(dir, 'elsewhere');
    await makeRepoWithOrigin(elsewhere, path.join(dir, 'github', 'elsewhere.git'), { url: 'git@github.com:acme/elsewhere.git' });
    await expect(deploy({ ...plan, checkout: elsewhere }, createTestContext(), tools)).rejects.toMatchObject({ code: 'DEPLOY_NO_CHECKOUT' });
    expect(originSha(repo)).toBe(before);

    await ghRunScript(plan.localSha);
    const jobs = new JobManager();
    let release!: () => void;
    const blocker = jobs.enqueue('site.start', () => new Promise<void>((r) => (release = r)), { exclusiveKey: siteJobKey(site.id) });
    const job = enqueueDeploy(jobs, plan, { ...tools, env: env('staging'), site });
    expect(job.kind).toBe('site.deploy');
    expect(job.title).toBe('Deploy main to staging');
    await new Promise((r) => setTimeout(r, 20));
    expect(job.status).toBe('queued');
    release();
    await blocker.done;
    expect((await job.done).status).toBe('succeeded');
  });
});
