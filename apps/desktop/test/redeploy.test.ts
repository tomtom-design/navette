/*
 * T34: redeploy (workflow_dispatch on the commit already on GitHub), Navette deploys in the history and
 * GitHub Actions runs made outside Navette in Recent Syncs (CONTRACTS.md#git-deploy "Redeploy + history + runs").
 */
import { NavetteError } from '@navette/core';
import type { DeployOptions, DeployPlan, DeployRun, DeployRunsResult, Environment, JobContext, JobEvent, ListDeployRunsOptions, Site } from '@navette/core';
import { describe, expect, it, vi } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { DemoDeploy } from '../src/main/service/demo/deploy.js';
import type { DemoDeployScenario } from '../src/main/service/demo/deploy.js';
import { CoreDeployBackend } from '../src/main/service/real/deploy.js';
import { deployErrorHint, deployModeOf, deploySteps, deployStepStates, nothingNew, redeployLabel } from '../src/shared/deploy.js';
import type { DeployPlanView, SiteDeployRuns } from '../src/shared/deploy.js';
import { deployOutcome, recentSyncs, runOutcome } from '../src/shared/recent-syncs.js';
import type { ServiceEvent, SyncHistoryItem } from '../src/shared/types.js';
import { createTestService, siteInput, wpeEnv } from './helpers.js';
import type { Fixture, ServiceFixture } from './helpers.js';

const REPO = 'example-studio/acme-theme';
const THEME = 'wp-content/themes/acme';
const codeDeploy = (branch: string): Environment['codeDeploy'] => ({ method: 'git', repo: REPO, branch, paths: [THEME], workflow: 'deploy.yml' });

/** acme: protected production (main) and staging (staging) deployed with git, development without. */
function acme(fx: Fixture) {
  return siteInput(fx, 'acme', [
    wpeEnv('env_prod', 'production', 'acmeprod', { codeDeploy: codeDeploy('main') }),
    wpeEnv('env_stg', 'staging', 'acmestg', { codeDeploy: codeDeploy('staging') }),
    wpeEnv('env_dev', 'development', 'acmedev'),
  ]);
}

async function demo(current: DemoDeployScenario = 'up-to-date'): Promise<ServiceFixture & { scenario: { current: DemoDeployScenario }; events: ServiceEvent[] }> {
  const scenario = { current };
  const t = await createTestService({ sites: (fx) => [acme(fx)], deploy: () => new DemoDeploy({ speed: 0, scenario: () => scenario.current }) });
  const events: ServiceEvent[] = [];
  t.service.onEvent((e) => events.push(e));
  return { ...t, scenario, events };
}

const finished = (t: ServiceFixture, jobId: string) => t.service.hub.manager.get(jobId)!.done;
const stepTitles = (events: JobEvent[]) => events.flatMap((e) => (e.type === 'step-start' && !e.parentStepId ? [e.title] : []));
const codeOf = async (p: Promise<unknown>) => p.then(() => 'resolved', (err: unknown) => (err as { code?: string }).code);
/** Let `job.done.then(...)` callbacks run. */
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('demo plans: redeploy offered only when there is nothing new', () => {
  it('up to date: the commit already on GitHub, its subject and the workflow', async () => {
    const t = await demo('up-to-date');
    const plan = await t.service.deploy.plan('site_acme', 'env_prod');
    expect(plan).toMatchObject({ ahead: 0, behind: 0, dirty: false, commits: [], blockers: [], requiresConfirmation: true, confirmationPhrase: 'acmeprod' });
    expect(plan.remoteSha).toBe(plan.localSha);
    expect(nothingNew(plan)).toBe(true);
    expect(plan.redeploy).toEqual({ available: true, branch: 'main', sha: plan.localSha, subject: expect.any(String), workflow: 'deploy.yml' });
    if (!plan.redeploy?.available) throw new Error('redeploy expected');
    expect(redeployLabel(plan.redeploy)).toBe(`Redeploy main (${plan.localSha.slice(0, 7)})`);
  });

  it('says why not: no workflow_dispatch, uncommitted changes, new commits, behind', async () => {
    const t = await demo('up-to-date-no-dispatch');
    const reason = async (scenario: DemoDeployScenario) => {
      t.scenario.current = scenario;
      const plan = await t.service.deploy.plan('site_acme', 'env_stg');
      return { nothingNew: nothingNew(plan), redeploy: plan.redeploy };
    };
    expect(await reason('up-to-date-no-dispatch')).toEqual({
      nothingNew: true,
      redeploy: { available: false, reason: 'no-dispatch', message: expect.stringMatching(/workflow_dispatch/) },
    });
    expect(await reason('up-to-date-dirty')).toEqual({ nothingNew: true, redeploy: { available: false, reason: 'dirty', message: expect.stringMatching(/uncommitted/) } });
    expect(await reason('ok')).toEqual({ nothingNew: false, redeploy: { available: false, reason: 'ahead', message: expect.any(String) } });
    expect(await reason('behind')).toEqual({ nothingNew: false, redeploy: { available: false, reason: 'behind', message: expect.any(String) } });
  });
});

describe('redeploy runs as a deploy job', () => {
  it('protected: typed confirmation; then start the workflow, wait for its run, follow it; history + runs refresh', async () => {
    const t = await demo('up-to-date');
    const plan = await t.service.deploy.plan('site_acme', 'env_prod');
    expect(await codeOf(t.service.deploy.run(plan.id, { redeploy: true }))).toBe('CONFIRMATION_REQUIRED');
    const job = await t.service.deploy.run(plan.id, { redeploy: true, confirmation: 'acmeprod' });
    expect(job).toMatchObject({
      kind: 'site.deploy',
      title: 'Redeploy main to production · Acme',
      meta: { siteId: 'site_acme', envId: 'env_prod', action: 'deploy', mode: 'redeploy', branch: 'main', sha: plan.localSha },
    });
    expect(deployModeOf(job)).toBe('redeploy');
    const snap = await finished(t, job.id);
    expect(snap.status).toBe('succeeded');
    expect(snap.result).toMatchObject({ mode: 'redeploy', pushedSha: plan.localSha, historyId: expect.any(String), demo: true, run: { conclusion: 'success' } });
    expect(stepTitles(t.service.hub.events(job.id))).toEqual(['Start the workflow', 'Wait for the GitHub Actions run', 'Follow the deploy']);
    expect(deploySteps('main', 'redeploy').map((s) => s.id)).toEqual(['start', 'wait', 'follow']);
    await settle();
    expect(t.events).toContainEqual({ type: 'history-changed', siteId: 'site_acme' });

    // One history row: a redeploy of that commit with its run (not a push row: env cards ignore it).
    const history = await t.service.sync.history('site_acme');
    const runId = (snap.result as { run: { id: number } }).run.id;
    expect(history).toEqual([
      expect.objectContaining({
        id: (snap.result as { historyId: string }).historyId,
        kind: 'deploy',
        envId: 'env_prod',
        direction: 'push',
        status: 'succeeded',
        source: 'navette',
        deploy: { mode: 'redeploy', repo: REPO, branch: 'main', sha: plan.localSha, runId, conclusion: 'success' },
      }),
    ]);
    expect(history[0]).not.toHaveProperty('scope');
  });

  it('refused when the plan offers no redeploy (no job, the plan stays usable)', async () => {
    const t = await demo('up-to-date-no-dispatch');
    const before = t.service.hub.list().length;
    const plan = await t.service.deploy.plan('site_acme', 'env_stg');
    const err = await t.service.deploy.run(plan.id, { redeploy: true }).catch((e: unknown) => e as NavetteError);
    expect(err).toMatchObject({ code: 'DEPLOY_REDEPLOY_UNAVAILABLE', details: { reason: 'no-dispatch' } });
    expect(t.service.hub.list().filter((j) => j.kind === 'site.deploy')).toHaveLength(0);
    expect(t.service.hub.list().length).toBe(before + 1); // the plan job only

    t.scenario.current = 'ok';
    const ahead = await t.service.deploy.plan('site_acme', 'env_stg');
    expect(await codeOf(t.service.deploy.run(ahead.id, { redeploy: true }))).toBe('DEPLOY_REDEPLOY_UNAVAILABLE');
    // Still a plain deploy.
    const snap = await finished(t, (await t.service.deploy.run(ahead.id)).id);
    expect(snap.result).toMatchObject({ mode: 'push', pushedSha: ahead.localSha });
    const [entry] = await t.service.sync.history('site_acme');
    expect(entry).toMatchObject({ kind: 'deploy', deploy: { mode: 'push', sha: ahead.localSha } });
  });

  it('the demo engine refuses a redeploy the plan does not offer, like core (even if main were bypassed)', async () => {
    const backend = new DemoDeploy({ speed: 0, scenario: () => 'up-to-date-no-dispatch' });
    const t = await createTestService({ sites: (fx) => [acme(fx)], deploy: () => backend });
    const view = await t.service.deploy.plan('site_acme', 'env_stg');
    const site = await t.service.sites.get('site_acme');
    const env = site.environments.find((e) => e.id === 'env_stg')!;
    const ctx = { signal: new AbortController().signal, jobId: 'job_x' } as JobContext;
    const { id: _id, envName: _envName, demo: _demo, ...plan } = view;
    await expect(backend.deploy(plan, ctx, { site, env, redeploy: true })).rejects.toMatchObject({ code: 'DEPLOY_REDEPLOY_UNAVAILABLE', details: { reason: 'no-dispatch' } });
    const forged = { ...plan, redeploy: { available: true as const, branch: 'staging', sha: 'f'.repeat(40), subject: 'x', workflow: 'deploy.yml' } };
    await expect(backend.deploy(forged, ctx, { site, env, redeploy: true })).rejects.toMatchObject({ code: 'SYNC_BAD_REQUEST' });
  });

  it('redeploy failures mark the right step (the workflow started, then its run)', () => {
    expect(deployStepStates({ start: 'done', wait: 'active' }, 'DEPLOY_NO_RUN')).toEqual({ start: 'done', wait: 'failed' });
    expect(deployStepStates({ start: 'done', wait: 'done', follow: 'active' }, 'DEPLOY_RUN_FAILED')).toEqual({ start: 'done', wait: 'done', follow: 'failed' });
  });

  it('redeploy errors read as a redeploy', () => {
    expect(deployErrorHint('DEPLOY_NO_RUN', 'redeploy')).toMatch(/workflow start/);
    expect(deployErrorHint('DEPLOY_NO_RUN')).toMatch(/push succeeded/);
    expect(deployErrorHint('DEPLOY_REDEPLOY_UNAVAILABLE')).toMatch(/Check the deploy again/);
  });
});

describe('GitHub Actions runs (deploy.runs) and opening them', () => {
  it('lists runs per git-deployed environment, including Navette’s own; the merged view keeps history’s row', async () => {
    const t = await demo('up-to-date');
    const plan = await t.service.deploy.plan('site_acme', 'env_stg');
    const snap = await finished(t, (await t.service.deploy.run(plan.id, { redeploy: true })).id);
    const runId = (snap.result as { run: { id: number } }).run.id;

    const runs = await t.service.deploy.runs('site_acme');
    expect(runs.demo).toBe(true);
    expect(runs.envs.map((e) => e.envId)).toEqual(['env_prod', 'env_stg']); // development has no git deploy
    const stg = runs.envs.find((e) => e.envId === 'env_stg')!;
    expect(stg.runs.map((r) => r.id)).toContain(runId);
    expect(stg.runs.filter((r) => r.event === 'push')).toHaveLength(2);
    for (const r of stg.runs) expect(r.url).toBe(`https://github.com/${REPO}/actions/runs/${r.id}`);

    const view = recentSyncs(await t.service.sync.history('site_acme'), runs);
    expect(view.rows.filter((r) => r.kind === 'deploy')).toHaveLength(1);
    expect(view.rows.some((r) => r.kind === 'run' && r.run.id === runId)).toBe(false);
    expect(view.rows.filter((r) => r.kind === 'run')).toHaveLength(4);
    expect(view.runsUnavailable).toBeUndefined();

    // Open run: from history (its URL), or a run main listed, by id only.
    await t.service.shell.open({ kind: 'actionsRun', siteId: 'site_acme', envId: 'env_stg', runId });
    expect(t.shell.calls.at(-1)).toEqual(['openExternal', `https://github.com/${REPO}/actions/runs/${runId}`]);
    const outside = stg.runs.find((r) => r.id !== runId)!;
    await t.service.shell.open({ kind: 'actionsRun', siteId: 'site_acme', envId: 'env_stg', runId: outside.id });
    expect(t.shell.calls.at(-1)).toEqual(['openExternal', outside.url]);
    // Not a run of that environment, or never listed: refused.
    expect(await codeOf(t.service.shell.open({ kind: 'actionsRun', siteId: 'site_acme', envId: 'env_prod', runId: outside.id }))).toBe('SHELL_NO_RUN');
    expect(await codeOf(t.service.shell.open({ kind: 'actionsRun', siteId: 'site_acme', envId: 'env_stg', runId: 42 }))).toBe('SHELL_NO_RUN');
  });

  it('gh unavailable: an error per environment, never thrown; history rows still show with one discreet line', async () => {
    const t = await demo('up-to-date');
    const plan = await t.service.deploy.plan('site_acme', 'env_stg');
    await finished(t, (await t.service.deploy.run(plan.id, { redeploy: true })).id);
    t.scenario.current = 'gh-missing';
    const runs = await t.service.deploy.runs('site_acme');
    expect(runs.envs.every((e) => e.runs.length === 0 && e.error?.code === 'DEPLOY_GH_UNAVAILABLE')).toBe(true);
    const view = recentSyncs(await t.service.sync.history('site_acme'), runs);
    expect(view.rows.map((r) => r.kind)).toEqual(['deploy']);
    expect(view.runsUnavailable).toMatch(/^GitHub runs unavailable: The GitHub CLI \(gh\) is not installed/);
  });
});

describe('recent syncs view-model (merge by time, dedupe by run id)', () => {
  const at = (h: number) => new Date(Date.UTC(2026, 11, 8, h)).toISOString();
  const sync = (id: string, h: number, direction: 'pull' | 'push' = 'push'): SyncHistoryItem => ({ id, siteId: 's', envId: 'e1', envName: 'staging', direction, at: at(h), status: 'succeeded', source: 'navette' });
  const deployed = (id: string, h: number, runId?: number): SyncHistoryItem => ({
    ...sync(id, h),
    kind: 'deploy',
    deploy: { mode: 'push', repo: REPO, branch: 'staging', sha: 'a'.repeat(40), ...(runId ? { runId } : {}) },
  });
  const run = (id: number, h: number, extra: Partial<DeployRun> = {}): DeployRun => ({
    id,
    workflow: 'Deploy',
    sha: 'b'.repeat(40),
    title: 'Hero',
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    startedAt: at(h),
    finishedAt: at(h),
    url: `https://github.com/${REPO}/actions/runs/${id}`,
    ...extra,
  });
  const runsOf = (envs: SiteDeployRuns['envs']): SiteDeployRuns => ({ siteId: 's', envs });

  it('history wins, newest first, a run listed by two environments once, capped', () => {
    const runs = runsOf([
      { envId: 'e1', envName: 'staging', runs: [run(5, 10), run(6, 3), run(7, 12, { status: 'in_progress', conclusion: null, finishedAt: null })] },
      { envId: 'e2', envName: 'production', runs: [run(6, 3), run(8, 1)] },
    ]);
    const view = recentSyncs([sync('a', 11), deployed('b', 10, 5), sync('c', 2, 'pull')], runs);
    expect(view.rows.map((r) => r.key)).toEqual(['r:7', 'h:a', 'h:b', 'r:6', 'h:c', 'r:8']);
    expect(view.rows.find((r) => r.key === 'r:6')).toMatchObject({ envId: 'e1', envName: 'staging' });
    expect(recentSyncs([sync('a', 11)], runs, 2).rows.map((r) => r.key)).toEqual(['r:7', 'h:a']);
    // Without runs (not loaded, or no git deploy): history only, unchanged.
    expect(recentSyncs([sync('a', 11), deployed('b', 10, 5)], undefined).rows.map((r) => r.kind)).toEqual(['sync', 'deploy']);
    expect(recentSyncs(undefined, undefined).rows).toEqual([]);
  });

  it('one line for runs that could not be listed (not for an environment without git deploy)', () => {
    const quiet = runsOf([{ envId: 'e1', envName: 'staging', runs: [], error: { code: 'DEPLOY_NO_CODE_DEPLOY', message: 'nope' } }]);
    expect(recentSyncs([], quiet).runsUnavailable).toBeUndefined();
    const loud = runsOf([
      { envId: 'e1', envName: 'staging', runs: [], error: { code: 'DEPLOY_GH_NO_ACCESS', message: 'no access to the repository' } },
      { envId: 'e2', envName: 'production', runs: [run(9, 1)], error: { code: 'DEPLOY_GH_UNAVAILABLE', message: 'gh missing' } },
    ]);
    const view = recentSyncs([sync('a', 2)], loud);
    expect(view.runsUnavailable).toBe('GitHub runs unavailable: no access to the repository');
    expect(view.rows.map((r) => r.key)).toEqual(['h:a', 'r:9']);
  });

  it('outcome badges', () => {
    expect(runOutcome({ status: 'completed', conclusion: 'success' })).toBeNull();
    expect(runOutcome({ status: 'completed', conclusion: 'failure' })).toEqual({ label: 'Failed', tone: 'red' });
    expect(runOutcome({ status: 'completed', conclusion: 'timed_out' })).toEqual({ label: 'Timed out', tone: 'red' });
    expect(runOutcome({ status: 'completed', conclusion: 'cancelled' })).toEqual({ label: 'Cancelled', tone: 'neutral' });
    expect(runOutcome({ status: 'completed', conclusion: 'action_required' })).toEqual({ label: 'Action required', tone: 'neutral' });
    expect(runOutcome({ status: 'in_progress', conclusion: null })).toEqual({ label: 'Running', tone: 'accent' });
    expect(runOutcome({ status: 'queued', conclusion: null })).toEqual({ label: 'Queued', tone: 'accent' });
    expect(deployOutcome({ status: 'succeeded' })).toBeNull();
    expect(deployOutcome({ status: 'failed' })).toEqual({ label: 'Failed', tone: 'red' });
  });
});

describe('IPC validation of redeploy and runs', () => {
  it('a redeploy flag only; ids only for runs and opening them', async () => {
    const t = await demo('up-to-date');
    const invalid = async (method: Parameters<typeof dispatch>[1], args: unknown[]) => {
      const r = await dispatch(t.service, method, args);
      expect(r.ok, `${method} ${JSON.stringify(args)}`).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('INVALID_INPUT');
    };
    await invalid('deploy.run', ['dplan_1', { redeploy: false }]);
    await invalid('deploy.run', ['dplan_1', { redeploy: 'yes' }]);
    await invalid('deploy.run', ['dplan_1', { redeploy: true, sha: 'a'.repeat(40) }]);
    await invalid('deploy.run', ['dplan_1', { redeploy: true, branch: 'main' }]);
    await invalid('deploy.runs', ['../site']);
    await invalid('deploy.runs', ['site_acme', 'env_stg']);
    await invalid('shell.open', [{ kind: 'actionsRun', siteId: 'site_acme', envId: 'env_stg', runId: 1, url: 'https://github.com/a/b/actions/runs/1' }]);
    for (const runId of [0, -1, 1.5, '12', Number.MAX_SAFE_INTEGER + 2]) await invalid('shell.open', [{ kind: 'actionsRun', siteId: 'site_acme', envId: 'env_stg', runId }]);

    const plan = await dispatch(t.service, 'deploy.plan', ['site_acme', 'env_stg']);
    const run = await dispatch(t.service, 'deploy.run', [(plan as { value: DeployPlanView }).value.id, { redeploy: true }]);
    expect(run).toMatchObject({ ok: true, value: { kind: 'site.deploy', meta: { mode: 'redeploy' } } });
    expect(await dispatch(t.service, 'deploy.runs', ['site_acme'])).toMatchObject({ ok: true, value: { siteId: 'site_acme' } });
  });
});

describe('real deploy adapter (mocked core)', () => {
  it('passes the data dir (history), the redeploy flag and the runs limit to core', async () => {
    const plan = { siteId: 'site_acme', envId: 'env_stg' } as DeployPlan;
    const deploy = vi.fn((_plan: DeployPlan, _ctx: JobContext, _opts?: DeployOptions) => Promise.resolve({ pushedSha: 'a'.repeat(40), mode: 'redeploy' as const }));
    const result: DeployRunsResult = { runs: [], error: { code: 'DEPLOY_GH_UNAVAILABLE', message: 'gh missing' } };
    const listDeployRuns = vi.fn((_site: Site, _env: Environment, _opts?: ListDeployRunsOptions) => Promise.resolve(result));
    const backend = new CoreDeployBackend({ deploy, listDeployRuns }, { dataDir: '/tmp/navette-data' });
    const site = { id: 'site_acme' } as Site;
    const env = { id: 'env_stg' } as Environment;
    const ctx = { signal: new AbortController().signal } as JobContext;
    await backend.deploy(plan, ctx, { site, env, redeploy: true, confirmation: 'acmestg' });
    expect(deploy).toHaveBeenCalledWith(plan, ctx, { site, env, dataDir: '/tmp/navette-data', confirmation: 'acmestg', redeploy: true });
    await backend.deploy(plan, ctx, { site, env });
    expect(deploy).toHaveBeenLastCalledWith(plan, ctx, { site, env, dataDir: '/tmp/navette-data' });
    expect(await backend.runs(site, env, { limit: 10 })).toBe(result);
    expect(listDeployRuns).toHaveBeenCalledWith(site, env, { limit: 10 });
  });

  it('through the service: redeploy only of what core’s plan offered; runs checked per environment, failures contained', async () => {
    const sha = 'c'.repeat(40);
    const planDeploy = vi.fn(
      (s: Site, e: Environment): Promise<DeployPlan> =>
        Promise.resolve({
          siteId: s.id,
          envId: e.id,
          repo: REPO,
          branch: e.codeDeploy!.branch,
          checkout: `${s.docroot}/${THEME}`,
          localSha: sha,
          remoteSha: sha,
          ahead: 0,
          behind: 0,
          dirty: false,
          commits: [],
          warnings: [],
          blockers: [],
          requiresConfirmation: false,
          redeploy: { available: true, branch: e.codeDeploy!.branch, sha, subject: 'Hero', workflow: 'deploy.yml' },
        }),
    );
    const deploy = vi.fn((_plan: DeployPlan, _ctx: JobContext, _opts?: DeployOptions) => Promise.reject(new NavetteError('DEPLOY_RUN_FAILED', 'run failed')));
    const listDeployRuns = vi.fn((_site: Site, env: Environment): Promise<DeployRunsResult> => {
      if (env.id === 'env_prod') return Promise.reject(new Error('unexpected'));
      const run = (id: number, url: string): DeployRun => ({ id, workflow: 'Deploy', sha, title: 'Hero', event: 'push', status: 'completed', conclusion: 'success', startedAt: '2026-12-08T10:00:00Z', finishedAt: null, url });
      return Promise.resolve({ runs: [run(1, `https://github.com/${REPO}/actions/runs/1`), run(2, 'https://evil.example/x')] });
    });
    const t = await createTestService({
      sites: (fx) => [acme(fx)],
      deploy: () => new CoreDeployBackend({ planDeploy, deploy, listDeployRuns, detectCodeDeploy: () => Promise.resolve([]) }, { dataDir: '/tmp/x' }),
    });
    const plan = await t.service.deploy.plan('site_acme', 'env_stg');
    const snap = await finished(t, (await t.service.deploy.run(plan.id, { redeploy: true })).id);
    expect(snap.error?.code).toBe('DEPLOY_RUN_FAILED');
    expect(deploy.mock.calls[0]![2]).toMatchObject({ redeploy: true, dataDir: '/tmp/x', env: { id: 'env_stg' } });

    const runs = await t.service.deploy.runs('site_acme');
    expect(runs.envs.find((e) => e.envId === 'env_prod')).toEqual({ envId: 'env_prod', envName: 'production', runs: [], error: { code: 'DEPLOY_RUNS_FAILED', message: 'unexpected' } });
    // A URL that is not this repository's run page is replaced by the one main computes.
    expect(runs.envs.find((e) => e.envId === 'env_stg')!.runs.map((r) => r.url)).toEqual([`https://github.com/${REPO}/actions/runs/1`, `https://github.com/${REPO}/actions/runs/2`]);
  });
});
