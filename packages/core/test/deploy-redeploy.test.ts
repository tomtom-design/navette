/*
 * T33: redeploy (workflow_dispatch), deploy entries in the sync history, recent Action runs (listDeployRuns).
 * Fake gh only (never GitHub); the "GitHub" origin is a local bare repo (see helpers/git-repos.ts).
 */
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEPLOY_JOB_KIND, deploy, historyEntryKind, historyFile, Job, listDeployRuns, planDeploy, readSyncHistory, SiteSchema } from '../src/index.js';
import type { DeployOptions, DeployPlan, DeployResult, JobEvent, PlanDeployOptions, Site } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { ghFixture, installFakeGh } from './helpers/fake-gh.js';
import type { FakeGh } from './helpers/fake-gh.js';
import { cloneOther, commitFile, git, GIT_TEST_ENV, makeRepoWithOrigin, originSha, WPE_WORKFLOW } from './helpers/git-repos.js';
import type { TestRepo } from './helpers/git-repos.js';

const RUN_ID = 12345678901;
const RUN_URL = `https://github.com/acme/acme-theme/actions/runs/${RUN_ID}`;
const OLD_RUN_ID = 12345678900;
/** WPE_WORKFLOW that can also be started by hand. */
const DISPATCH_WORKFLOW = WPE_WORKFLOW.replace('on:\n  push:', 'on:\n  workflow_dispatch:\n  push:');

let dir: string;
let dataDir: string;
let theme: string;
let repo: TestRepo;
let gh: FakeGh;
let site: Site;
let tools: PlanDeployOptions & DeployOptions;

const env = (name: string) => site.environments.find((e) => e.name === name)!;
const soon = (): string => new Date(Date.now() + 60_000).toISOString();

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-redeploy-'));
  dataDir = path.join(dir, 'data');
  const docroot = path.join(dir, 'acme', 'app', 'public');
  theme = path.join(docroot, 'wp-content', 'themes', 'acme');
  repo = await makeRepoWithOrigin(theme, path.join(dir, 'github', 'acme-theme.git'), {
    files: { 'style.css': '/* Theme Name: Acme */\n', '.github/workflows/deploy.yml': WPE_WORKFLOW },
  });
  gh = await installFakeGh(path.join(dir, 'gh'), { auth: true });
  tools = { processEnv: { ...gh.env, ...GIT_TEST_ENV }, fallbackDirs: [], pollIntervalMs: 5, runAppearTimeoutMs: 5_000, dataDir };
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
      { id: 'env-prod', name: 'production', host: { type: 'wpengine', install: 'acmeprod' }, codeDeploy },
      { id: 'env-dev', name: 'development', host: { type: 'wpengine', install: 'acmedev' }, codeDeploy: { ...codeDeploy, branch: 'develop' } },
      { id: 'env-named', name: 'named', host: { type: 'wpengine', install: 'acmenamed' }, codeDeploy: { ...codeDeploy, workflow: 'Deploy to WP Engine' } },
      { id: 'env-missing', name: 'missing', host: { type: 'wpengine', install: 'acmemissing' }, codeDeploy: { ...codeDeploy, workflow: 'missing.yml' } },
      { id: 'env-other', name: 'other', host: { type: 'wpengine', install: 'acmeother' }, codeDeploy: { ...codeDeploy, repo: 'acme/another-repo' } },
      { id: 'env-plain', name: 'plain', host: { type: 'ssh', host: 'h', user: 'u', root: '/srv/acme' } },
    ],
  });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Commit the workflow_dispatch workflow and push it: local == remote, ready to redeploy. */
async function allowDispatch(): Promise<string> {
  const sha = await commitFile(theme, '.github/workflows/deploy.yml', DISPATCH_WORKFLOW, 'Allow manual deploys');
  git(theme, 'push', '-q', 'origin', 'main');
  git(theme, 'fetch', '-q', 'origin');
  return sha;
}

/**
 * gh replays for a redeploy: the runs listed before the dispatch (an older workflow_dispatch run, created
 * "now" too: it must be skipped because it was already there), then none, then the new run of `sha`.
 */
async function ghDispatchScript(sha: string, final: 'run-view-success' | 'run-view-failure' = 'run-view-success', workflowRun?: unknown[]): Promise<void> {
  const old = ghFixture('run-list-queued', { headSha: sha, databaseId: OLD_RUN_ID, createdAt: soon() }) as unknown[];
  const fresh = ghFixture('run-list-queued', { headSha: sha, createdAt: soon() }) as unknown[];
  await gh.setState({
    auth: true,
    runList: [old, old, [...old, ...fresh]],
    runView: { [String(RUN_ID)]: [ghFixture('run-view-queued'), ghFixture('run-view-in-progress'), ghFixture(final)] },
    ...(workflowRun ? { workflowRun } : {}),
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
  return { snap, job, events, logs: events.flatMap((e) => (e.type === 'log' ? [e.message] : [])) };
}

const workflowRuns = async (): Promise<string[][]> => (await gh.calls()).filter((c) => c[0] === 'workflow' && c[1] === 'run');

describe('planDeploy: redeploy option', { timeout: 30_000 }, () => {
  it('available when local == remote, clean, and the workflow declares workflow_dispatch', async () => {
    const sha = await allowDispatch();
    const plan = await planDeploy(site, env('staging'), tools);
    expect(plan.redeploy).toEqual({ available: true, branch: 'main', sha, subject: 'Allow manual deploys', workflow: 'deploy.yml' });
    expect(JSON.parse(JSON.stringify(plan))).toEqual(plan);
    // a workflow configured by its name resolves to its file
    expect((await planDeploy(site, env('named'), tools)).redeploy).toMatchObject({ available: true, workflow: 'deploy.yml' });
  });

  it('unavailable: no workflow_dispatch, no workflow file', async () => {
    expect((await planDeploy(site, env('staging'), tools)).redeploy).toMatchObject({ available: false, reason: 'no-dispatch', message: expect.stringMatching(/workflow_dispatch/) });
    await allowDispatch();
    expect((await planDeploy(site, env('missing'), tools)).redeploy).toMatchObject({ available: false, reason: 'no-workflow', message: expect.stringMatching(/missing\.yml/) });
    git(theme, 'rm', '-q', '.github/workflows/deploy.yml');
    git(theme, 'commit', '-q', '-m', 'No more workflow');
    git(theme, 'push', '-q', 'origin', 'main');
    expect((await planDeploy(site, env('staging'), tools)).redeploy).toMatchObject({ available: false, reason: 'no-workflow' });
  });

  it('unavailable: ahead, behind, diverged, dirty, not on GitHub', async () => {
    await allowDispatch();
    await writeFile(path.join(theme, 'style.css'), '/* edited */\n');
    expect((await planDeploy(site, env('staging'), tools)).redeploy).toMatchObject({ available: false, reason: 'dirty' });
    git(theme, 'checkout', '-q', '--', 'style.css');

    await commitFile(theme, 'mine.php', 'x', 'My change');
    expect((await planDeploy(site, env('staging'), tools)).redeploy).toMatchObject({ available: false, reason: 'ahead' });

    const other = cloneOther(repo, path.join(dir, 'other'));
    await commitFile(other, 'theirs.php', 'x', 'Teammate change');
    git(other, 'push', '-q', 'origin', 'main');
    expect((await planDeploy(site, env('staging'), tools)).redeploy).toMatchObject({ available: false, reason: 'diverged' });
    git(theme, 'reset', '-q', '--hard', 'HEAD~1');
    expect((await planDeploy(site, env('staging'), tools)).redeploy).toMatchObject({ available: false, reason: 'behind' });

    expect((await planDeploy(site, env('development'), tools)).redeploy).toMatchObject({ available: false, reason: 'no-remote' });
  });
});

describe('deploy with redeploy (job)', { timeout: 30_000 }, () => {
  it('starts the workflow on the branch, finds the run it started (not an older one), follows it, records it', async () => {
    const before = await allowDispatch();
    const plan = await planDeploy(site, env('staging'), tools);
    await ghDispatchScript(before);
    const { snap, events } = await runDeployJob(plan, { redeploy: true, site, env: env('staging') });
    expect(snap.status).toBe('succeeded');
    expect(snap.result).toEqual({
      pushedSha: before,
      run: { id: RUN_ID, url: RUN_URL, status: 'completed', conclusion: 'success', workflow: 'Deploy to WP Engine' },
      mode: 'redeploy',
      historyId: expect.stringMatching(/^deploy_/),
    });
    expect(events.flatMap((e) => (e.type === 'step-start' ? [e.title] : []))).toEqual(['Start the workflow', 'Wait for the GitHub Actions run', 'Follow the deploy']);
    expect(originSha(repo)).toBe(before); // nothing pushed
    expect(await workflowRuns()).toEqual([['workflow', 'run', 'deploy.yml', '--ref=main', '--repo=acme/acme-theme']]);
    const lists = (await gh.calls()).filter((c) => c[0] === 'run' && c[1] === 'list');
    for (const l of lists) expect(l).toEqual(expect.arrayContaining(['--repo=acme/acme-theme', '--branch=main', '--workflow=deploy.yml', '--event=workflow_dispatch']));
    expect((await gh.calls()).some((c) => c[0] === 'run' && c[1] === 'view' && c[2] === String(OLD_RUN_ID))).toBe(false);

    const [entry, ...rest] = await readSyncHistory(dataDir, site.id);
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      id: (snap.result as DeployResult).historyId,
      kind: 'deploy',
      direction: 'push',
      status: 'succeeded',
      siteSlug: 'acme',
      envId: 'env-stg',
      envName: 'staging',
      jobId: snap.id,
      deploy: { method: 'git', mode: 'redeploy', repo: 'acme/acme-theme', branch: 'main', fromSha: null, sha: before, runId: RUN_ID, runUrl: RUN_URL, conclusion: 'success' },
    });
    expect(entry!.error).toBeUndefined();
  });

  it('uses the run URL printed by gh workflow run when there is one', async () => {
    const sha = await allowDispatch();
    const plan = await planDeploy(site, env('staging'), tools);
    await gh.setState({
      auth: true,
      runList: [[], ghFixture('run-list-queued', { headSha: sha })], // created long ago: only its id identifies it
      runView: { [String(RUN_ID)]: [ghFixture('run-view-success')] },
      workflowRun: [{ stdout: `${RUN_URL}\n` }],
    });
    const { snap } = await runDeployJob(plan, { redeploy: true });
    expect(snap.status).toBe('succeeded');
    expect((snap.result as DeployResult).run?.id).toBe(RUN_ID);
  });

  it('a failed run is DEPLOY_RUN_FAILED, recorded as failed', async () => {
    const sha = await allowDispatch();
    const plan = await planDeploy(site, env('staging'), tools);
    await ghDispatchScript(sha, 'run-view-failure');
    const { snap } = await runDeployJob(plan, { redeploy: true });
    expect(snap.status).toBe('failed');
    expect(snap.error).toMatchObject({ code: 'DEPLOY_RUN_FAILED', details: { url: RUN_URL, conclusion: 'failure' } });
    const [entry] = await readSyncHistory(dataDir, site.id);
    expect(entry).toMatchObject({
      kind: 'deploy',
      status: 'failed',
      error: { code: 'DEPLOY_RUN_FAILED' },
      deploy: { mode: 'redeploy', sha, runId: RUN_ID, conclusion: 'failure' },
    });
  });

  it('no run appearing in time is DEPLOY_NO_RUN (older runs are never taken for it)', async () => {
    const sha = await allowDispatch();
    const plan = await planDeploy(site, env('staging'), tools);
    const old = ghFixture('run-list-queued', { headSha: sha, databaseId: OLD_RUN_ID, createdAt: soon() });
    await gh.setState({ auth: true, runList: [old] });
    const { snap } = await runDeployJob(plan, { redeploy: true, runAppearTimeoutMs: 60, pollIntervalMs: 10 });
    expect(snap.error).toMatchObject({ code: 'DEPLOY_NO_RUN', details: { pushedSha: sha, branch: 'main', mode: 'redeploy' } });
    expect(snap.error!.message).toMatch(/deploy\.yml was started on main, but no workflow_dispatch run appeared/);
    const [entry] = await readSyncHistory(dataDir, site.id);
    expect(entry).toMatchObject({ kind: 'deploy', status: 'failed', error: { code: 'DEPLOY_NO_RUN' }, deploy: { mode: 'redeploy', sha } });
    expect(entry!.deploy!.runId).toBeUndefined();
  });

  it('refused unless local == remote at deploy time, or when the plan says unavailable (nothing started, nothing recorded)', async () => {
    const sha = await allowDispatch();
    const plan = await planDeploy(site, env('staging'), tools);
    await ghDispatchScript(sha);

    await commitFile(theme, 'mine.php', 'x', 'My change');
    await expect(deploy(plan, createTestContext(), { ...tools, redeploy: true })).rejects.toMatchObject({
      code: 'DEPLOY_REDEPLOY_UNAVAILABLE',
      details: { reason: 'ahead' },
    });
    git(theme, 'reset', '-q', '--hard', 'HEAD~1');

    const other = cloneOther(repo, path.join(dir, 'other'));
    await commitFile(other, 'theirs.php', 'x', 'Teammate change');
    git(other, 'push', '-q', 'origin', 'main');
    await expect(deploy(plan, createTestContext(), { ...tools, redeploy: true })).rejects.toMatchObject({
      code: 'DEPLOY_REDEPLOY_UNAVAILABLE',
      details: { reason: 'behind' },
    });

    const unavailable = { ...plan, redeploy: { available: false as const, reason: 'no-dispatch' as const, message: 'no workflow_dispatch trigger' } };
    await expect(deploy(unavailable, createTestContext(), { ...tools, redeploy: true })).rejects.toMatchObject({
      code: 'DEPLOY_REDEPLOY_UNAVAILABLE',
      details: { reason: 'no-dispatch' },
    });
    const { redeploy: _omitted, ...legacy } = plan;
    await expect(deploy(legacy, createTestContext(), { ...tools, redeploy: true })).rejects.toMatchObject({ code: 'DEPLOY_REDEPLOY_UNAVAILABLE' });
    if (plan.redeploy?.available) {
      const tampered = { ...plan, redeploy: { ...plan.redeploy, workflow: '--help' } };
      await expect(deploy(tampered, createTestContext(), { ...tools, redeploy: true })).rejects.toMatchObject({ code: 'SYNC_BAD_REQUEST' });
    }

    expect(await workflowRuns()).toEqual([]);
    expect(await readSyncHistory(dataDir, site.id)).toEqual([]);
  });

  it('protected environments: the same typed confirmation, nothing started otherwise', async () => {
    const sha = await allowDispatch();
    const plan = await planDeploy(site, env('production'), tools);
    expect(plan).toMatchObject({ requiresConfirmation: true, confirmationPhrase: 'acmeprod', redeploy: { available: true } });
    await ghDispatchScript(sha);
    const prod = { site, env: env('production'), redeploy: true as const };
    await expect(deploy(plan, createTestContext(), { ...tools, ...prod })).rejects.toMatchObject({ code: 'SYNC_CONFIRMATION_REQUIRED' });
    await expect(deploy(plan, createTestContext(), { ...tools, ...prod, confirmation: 'acme' })).rejects.toMatchObject({ code: 'SYNC_CONFIRMATION_MISMATCH' });
    expect(await workflowRuns()).toEqual([]);
    const ok = await runDeployJob(plan, { ...prod, confirmation: 'acmeprod' });
    expect(ok.snap.status).toBe('succeeded');
    expect(await workflowRuns()).toHaveLength(1);
  });

  it('gh workflow run refused by GitHub: typed errors (no workflow_dispatch there, no access)', async () => {
    const sha = await allowDispatch();
    const plan = await planDeploy(site, env('staging'), tools);
    await ghDispatchScript(sha, 'run-view-success', [{ __exit: 1, stderr: "HTTP 422: Workflow does not have 'workflow_dispatch' trigger (https://api.github.com/repos/acme/acme-theme/actions/workflows/deploy.yml/dispatches)" }]);
    const noDispatch = await runDeployJob(plan, { redeploy: true });
    expect(noDispatch.snap.error).toMatchObject({ code: 'DEPLOY_REDEPLOY_UNAVAILABLE', details: { reason: 'no-dispatch' } });

    await ghDispatchScript(sha, 'run-view-success', [{ __exit: 1, stderr: 'HTTP 403: Resource not accessible by integration (https://api.github.com/repos/acme/acme-theme/actions/workflows/deploy.yml/dispatches)' }]);
    const noAccess = await runDeployJob(plan, { redeploy: true });
    expect(noAccess.snap.error).toMatchObject({ code: 'DEPLOY_GH_NO_ACCESS' });
    expect(noAccess.snap.error!.message).not.toMatch(/Resource not accessible|https:\/\/api/);
    // the dispatch was attempted: both are in the history, as failed
    expect((await readSyncHistory(dataDir, site.id)).map((e) => [e.status, e.error?.code])).toEqual([
      ['failed', 'DEPLOY_GH_NO_ACCESS'],
      ['failed', 'DEPLOY_REDEPLOY_UNAVAILABLE'],
    ]);
  });
});

describe('deploy history (push)', { timeout: 30_000 }, () => {
  async function ghPushScript(sha: string, final: 'run-view-success' | 'run-view-failure' = 'run-view-success'): Promise<void> {
    await gh.setState({
      auth: true,
      runList: [[], ghFixture('run-list-queued', { headSha: sha })],
      runView: { [String(RUN_ID)]: [ghFixture('run-view-in-progress'), ghFixture(final)] },
    });
  }

  it('a successful push deploy appends one entry: kind deploy, sha range, run', async () => {
    const before = originSha(repo)!;
    const sha = await commitFile(theme, 'style.css', '/* v2 */\n', 'Bump style');
    const plan = await planDeploy(site, env('staging'), tools);
    await ghPushScript(sha);
    const { snap } = await runDeployJob(plan, { site, env: env('staging') });
    expect(snap.status).toBe('succeeded');
    const entries = await readSyncHistory(dataDir, site.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: (snap.result as DeployResult).historyId,
      kind: 'deploy',
      direction: 'push',
      status: 'succeeded',
      envName: 'staging',
      backups: [],
      deploy: { method: 'git', mode: 'push', repo: 'acme/acme-theme', branch: 'main', fromSha: before, sha, runId: RUN_ID, runUrl: RUN_URL, conclusion: 'success' },
    });
    expect(Date.parse(entries[0]!.endedAt)).toBeGreaterThanOrEqual(Date.parse(entries[0]!.startedAt));
  });

  it('a failed or cancelled push deploy is recorded with its outcome', async () => {
    const sha = await commitFile(theme, 'style.css', '/* v2 */\n', 'Bump style');
    const plan = await planDeploy(site, env('staging'), tools);
    await ghPushScript(sha, 'run-view-failure');
    expect((await runDeployJob(plan)).snap.status).toBe('failed');
    const [failed] = await readSyncHistory(dataDir, site.id);
    expect(failed).toMatchObject({ status: 'failed', error: { code: 'DEPLOY_RUN_FAILED' }, deploy: { mode: 'push', sha, runId: RUN_ID, conclusion: 'failure' } });

    const next = await commitFile(theme, 'style.css', '/* v3 */\n', 'Bump again');
    const plan2 = await planDeploy(site, env('staging'), tools);
    await gh.setState({
      auth: true,
      runList: [ghFixture('run-list-queued', { headSha: next })],
      runView: { [String(RUN_ID)]: [ghFixture('run-view-in-progress')] },
    });
    const cancelled = await runDeployJob(plan2, {}, (e, job) => {
      if (e.type === 'progress') job.cancel('Stop');
    });
    expect(cancelled.snap.status).toBe('cancelled');
    const [latest] = await readSyncHistory(dataDir, site.id);
    expect(latest).toMatchObject({ status: 'cancelled', deploy: { mode: 'push', fromSha: sha, sha: next, runId: RUN_ID } });
    expect(latest!.deploy!.conclusion).toBeUndefined();
  });

  it('nothing to deploy (GitHub already has the commit) and refusals are not recorded', async () => {
    const plan = await planDeploy(site, env('staging'), tools);
    expect(plan.ahead).toBe(0);
    await ghPushScript(plan.localSha);
    const { snap } = await runDeployJob(plan);
    expect(snap.status).toBe('succeeded');
    expect((snap.result as DeployResult).historyId).toBeUndefined();

    await commitFile(theme, 'style.css', '/* v2 */\n', 'Bump style');
    const prodPlan = await planDeploy(site, env('production'), tools);
    await expect(deploy(prodPlan, createTestContext(), tools)).rejects.toMatchObject({ code: 'SYNC_CONFIRMATION_REQUIRED' });
    expect(await readSyncHistory(dataDir, site.id)).toEqual([]);
  });

  it('entries written before deploys were recorded (no kind) still parse, as syncs', async () => {
    const file = historyFile(dataDir, site.id);
    await mkdir(path.dirname(file), { recursive: true });
    const legacy = {
      id: 'sync_legacy00001',
      planId: 'plan_legacy00001',
      siteId: site.id,
      siteSlug: 'acme',
      envId: 'env-stg',
      envName: 'staging',
      direction: 'pull',
      status: 'succeeded',
      startedAt: '2026-12-01T10:00:00.000Z',
      endedAt: '2026-12-01T10:01:00.000Z',
      durationMs: 60_000,
      db: { mode: 'full', tables: 12 },
      backups: [],
      warnings: [],
    };
    await appendFile(file, JSON.stringify(legacy) + '\n');
    const sha = await commitFile(theme, 'style.css', '/* v2 */\n', 'Bump style');
    const plan = await planDeploy(site, env('staging'), tools);
    await ghPushScript(sha);
    expect((await runDeployJob(plan)).snap.status).toBe('succeeded');
    const [deployed, old] = await readSyncHistory(dataDir, site.id);
    expect(old).toEqual(legacy);
    expect(historyEntryKind(old!)).toBe('sync');
    expect(historyEntryKind(deployed!)).toBe('deploy');
  });
});

describe('listDeployRuns (read-only)', { timeout: 30_000 }, () => {
  it('maps the recent runs of the workflow on the branch, newest first', async () => {
    await gh.setState({ auth: true, runList: [ghFixture('run-list-history')] });
    const res = await listDeployRuns(site, env('staging'), tools);
    expect(res.error).toBeUndefined();
    expect(res.runs).toEqual([
      {
        id: 12345678950,
        workflow: 'Deploy to WP Engine',
        sha: '1111111111111111111111111111111111111111',
        title: 'Deploy to WP Engine',
        event: 'workflow_dispatch',
        status: 'in_progress',
        conclusion: null,
        startedAt: '2026-12-07T15:10:03Z',
        finishedAt: null,
        url: 'https://github.com/acme/acme-theme/actions/runs/12345678950',
      },
      {
        id: 12345678901,
        workflow: 'Deploy to WP Engine',
        sha: '1111111111111111111111111111111111111111',
        title: 'Bump style',
        event: 'push',
        status: 'completed',
        conclusion: 'success',
        startedAt: '2026-12-07T15:02:11Z', // gh's zero time: createdAt instead
        finishedAt: '2026-12-07T15:03:05Z',
        url: RUN_URL,
      },
      expect.objectContaining({ id: 12345670000, conclusion: 'failure', title: 'Fix header spacing', finishedAt: '2026-12-06T09:01:40Z' }),
    ]);
    const list = (await gh.calls()).find((c) => c[0] === 'run' && c[1] === 'list')!;
    expect(list).toEqual(expect.arrayContaining(['--repo=acme/acme-theme', '--branch=main', '--workflow=deploy.yml', '--limit=10']));
    expect(list.at(-1)).toBe('databaseId,workflowName,headSha,displayTitle,event,status,conclusion,createdAt,startedAt,updatedAt,url');

    const two = await listDeployRuns(site, env('named'), { ...tools, limit: 2 });
    expect(two.runs.map((r) => r.id)).toEqual([12345678950, 12345678901]);
    expect((await gh.calls()).at(-1)).toEqual(expect.arrayContaining(['--workflow=Deploy to WP Engine', '--limit=2']));
  });

  it('typed errors, never thrown: no git deploy, no workflow, gh unavailable', async () => {
    expect(await listDeployRuns(site, env('plain'), tools)).toEqual({ runs: [], error: { code: 'DEPLOY_NO_CODE_DEPLOY', message: expect.any(String) } });
    expect((await listDeployRuns(site, env('other'), tools)).error).toMatchObject({ code: 'DEPLOY_NO_WORKFLOW' });
    await gh.setState({ auth: false });
    expect((await listDeployRuns(site, env('staging'), tools)).error).toEqual({
      code: 'DEPLOY_GH_UNAVAILABLE',
      message: 'The GitHub CLI (gh) is not logged in to github.com: run gh auth login',
    });
    const missing = await listDeployRuns(site, env('staging'), { ...tools, processEnv: { ...process.env, ...GIT_TEST_ENV, PATH: '/usr/bin:/bin' } });
    expect(missing.error).toMatchObject({ code: 'DEPLOY_GH_UNAVAILABLE', message: expect.stringMatching(/gh\) is not installed/) });
  });

  it('typed errors from gh run list: unknown workflow, no access, unexpected output, anything else in one short line', async () => {
    const fails = async (stderr: string, repoView?: unknown) => {
      await gh.setState({ auth: true, runList: [{ __exit: 1, stderr }], ...(repoView ? { repoView } : {}) });
      return (await listDeployRuns(site, env('staging'), tools)).error;
    };
    expect(await fails('could not find any workflows named deploy.yml')).toEqual({ code: 'DEPLOY_NO_WORKFLOW', message: 'GitHub has no workflow "deploy.yml" in acme/acme-theme' });
    expect(await fails('could not find any workflows named deploy.yml', { __exit: 1, stderr: "GraphQL: Could not resolve to a Repository with the name 'acme/acme-theme'. (repository)" })).toMatchObject({
      code: 'DEPLOY_GH_NO_ACCESS',
    });
    const noAccess = await fails('HTTP 403: Resource not accessible by integration (https://api.github.com/repos/acme/acme-theme/actions/runs)');
    expect(noAccess).toMatchObject({ code: 'DEPLOY_GH_NO_ACCESS', message: expect.stringMatching(/cannot access acme\/acme-theme/) });
    expect(noAccess!.message).not.toMatch(/Resource not accessible|https:/);
    expect(await fails('error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com')).toMatchObject({
      code: 'DEPLOY_GH_UNAVAILABLE',
      message: 'GitHub could not be reached: check the network connection',
    });
    const other = await fails('something odd ghp_FAKEFAKEFAKEFAKE0000\nsecond line\nthird line');
    expect(other).toMatchObject({ code: 'DEPLOY_GH_UNAVAILABLE' });
    expect(other!.message).toBe('gh run list failed: something odd ***');

    await gh.setState({ auth: true, runList: ['not a run list'] });
    expect((await listDeployRuns(site, env('staging'), tools)).error).toMatchObject({ code: 'DEPLOY_GH_UNAVAILABLE', message: expect.stringMatching(/is gh up to date/) });
  });
});
