import * as core from '@navette/core';
import { CodeDeploySchema, CodePathSchema, describeJob } from '@navette/core';
import type { CodeDeployCandidate, DeployOptions, DeployPlan, DetectCodeDeployOptions, Environment, JobContext, JobEvent, PlanDeployOptions, Site } from '@navette/core';
import { describe, expect, it, vi } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { DemoDeploy, demoDeployScenario } from '../src/main/service/demo/deploy.js';
import type { DemoDeployScenario } from '../src/main/service/demo/deploy.js';
import { CoreDeployBackend } from '../src/main/service/real/deploy.js';
import {
  candidatesFor,
  codeDeployOf,
  codeDeployProblem,
  codeLabel,
  codePathProblem,
  deployErrorHint,
  deployNoun,
  deployRunUrl,
  deploySteps,
  deployStepStates,
  draftOf,
  fixCommands,
  githubRunUrl,
  isGitHubRepo,
  isSafeBranchName,
  readActionsRun,
} from '../src/shared/deploy.js';
import type { DeployPlanView } from '../src/shared/deploy.js';
import { codeDeployedView, planWarnings } from '../src/shared/sync-view.js';
import { createTestService, siteInput, wpeEnv } from './helpers.js';
import type { Fixture, ServiceFixture } from './helpers.js';

const REPO = 'example-studio/acme-theme';
const THEME = 'wp-content/themes/acme';
const codeDeploy = (branch: string): Environment['codeDeploy'] => ({ method: 'git', repo: REPO, branch, paths: [THEME], workflow: 'deploy.yml' });

/** acme: protected production (main) and staging (staging) with code deploy, development without. */
function acme(fx: Fixture, extra: Partial<Site> = {}) {
  return {
    ...siteInput(fx, 'acme', [
      wpeEnv('env_prod', 'production', 'acmeprod', { codeDeploy: codeDeploy('main') }),
      wpeEnv('env_stg', 'staging', 'acmestg', { codeDeploy: codeDeploy('staging') }),
      wpeEnv('env_dev', 'development', 'acmedev'),
    ]),
    ...extra,
  };
}

/** Demo service whose deploy scenario the test picks. */
async function demo(scenario: { current: DemoDeployScenario } = { current: 'ok' }, extra?: (fx: Fixture) => Partial<Site>): Promise<ServiceFixture & { scenario: typeof scenario }> {
  const t = await createTestService({ sites: (fx) => [acme(fx, extra?.(fx))], deploy: () => new DemoDeploy({ speed: 0, scenario: () => scenario.current }) });
  return { ...t, scenario };
}

const finished = (t: ServiceFixture, jobId: string) => t.service.hub.manager.get(jobId)!.done;
const eventsOf = (t: ServiceFixture, jobId: string): JobEvent[] => t.service.hub.events(jobId);
const stepTitles = (events: JobEvent[]) => events.flatMap((e) => (e.type === 'step-start' && !e.parentStepId ? [e.title] : []));
/** How each deploy step ended, from the job's events (as the deploy sheet reads them). */
function stepEnds(events: JobEvent[], branch: string): Partial<Record<string, string>> {
  const ids = new Map<string, string>();
  const out: Partial<Record<string, string>> = {};
  for (const e of events) {
    const step = e.type === 'step-start' && !e.parentStepId ? deploySteps(branch).find((s) => s.title === e.title) : undefined;
    if (e.type === 'step-start' && step) ids.set(e.stepId, step.id);
    if (e.type === 'step-end' && ids.has(e.stepId)) out[ids.get(e.stepId)!] = e.status;
  }
  return out;
}
const codeOf = async (p: Promise<unknown>) => p.then(() => 'resolved', (err: unknown) => (err as { code?: string }).code);

describe('shared deploy helpers', () => {
  it('validate branches, repos and code paths exactly like core (the renderer cannot load core)', () => {
    for (const b of ['main', 'develop', 'feature/x', 'release-1.2', '-x', 'a..b', 'a b', 'x.lock', '@', 'a/.b', 'a//b', 'a@{1}', 'a:b', 'a~1', '', 'x/', '/x', 'x.']) {
      expect(isSafeBranchName(b), b).toBe(core.isSafeGitBranchName(b));
    }
    for (const r of ['example-studio/acme-theme', 'a/b', 'a/b/c', 'a', '../b', 'a/..', 'a b/c', 'a/b.git', 'https://github.com/a/b', 'git@github.com:a/b.git', '']) {
      // The editor asks for owner/name only; core also understands remote URLs (normalized to owner/name).
      const bare = !r.includes(':');
      expect(isGitHubRepo(r), r).toBe(bare && core.normalizeGitHubRepo(r) !== undefined);
    }
    for (const p of ['wp-content/themes/acme', '/abs', 'a/../b', '.', './', '', 'a\\b', 'wp-content/plugins/x/', './wp-content/x']) {
      expect(codePathProblem(p) === undefined, p).toBe(CodePathSchema.safeParse(p).success);
    }
  });

  it('turn a valid draft into settings core accepts, and report the first problem of an invalid one', () => {
    const draft = { repo: ` ${REPO} `, branch: 'staging', paths: `${THEME}\n\n./wp-content/plugins/acme-blocks/\n`, workflow: 'deploy.yml' };
    expect(codeDeployProblem(draft)).toBeUndefined();
    const cd = codeDeployOf(draft);
    expect(cd).toEqual({ method: 'git', repo: REPO, branch: 'staging', paths: [THEME, 'wp-content/plugins/acme-blocks'], workflow: 'deploy.yml' });
    expect(CodeDeploySchema.parse(cd)).toEqual(cd);
    expect(codeDeployOf({ ...draft, paths: '', workflow: ' ' })).toEqual({ method: 'git', repo: REPO, branch: 'staging' });
    expect(draftOf(cd)).toEqual({ repo: REPO, branch: 'staging', paths: `${THEME}\nwp-content/plugins/acme-blocks`, workflow: 'deploy.yml' });
    expect(codeDeployProblem({ ...draft, repo: 'https://github.com/a/b' })).toMatch(/owner\/name/);
    expect(codeDeployProblem({ ...draft, branch: '-x' })).toMatch(/branch/);
    expect(codeDeployProblem({ ...draft, paths: '../outside' })).toMatch(/\.\./);
    expect(codeDeployProblem({ ...draft, paths: '/abs' })).toMatch(/relative/);
  });

  it('name what a deploy sends', () => {
    expect(codeLabel([THEME])).toBe('Theme acme');
    expect(codeLabel(['wp-content/plugins/x', THEME])).toBe('Plugin x and 1 more');
    expect(deployNoun([THEME])).toBe('Theme');
    expect(deployNoun(['wp-content/plugins/x'])).toBe('Plugin');
    expect(deployNoun(undefined)).toBe('Code');
    expect(deployNoun([THEME, 'wp-content/plugins/x'])).toBe('Code');
  });

  it('read the GitHub Actions run from core’s log lines', () => {
    const steps = [
      { name: 'Set up job', status: 'completed', conclusion: 'success', number: 1 },
      { name: 'Deploy to WP Engine', status: 'in_progress', conclusion: null, number: 2 },
      { name: 'Complete job', status: 'queued', conclusion: null, number: 3 },
    ];
    const lines = [
      `Run 42 (Deploy to WP Engine): queued https://github.com/${REPO}/actions/runs/42`,
      'Run 42: in_progress',
      `Job build: ${describeJob({ name: 'build', status: 'completed', conclusion: 'success', steps: [] })}`,
      `Job deploy: ${describeJob({ name: 'deploy', status: 'in_progress', conclusion: null, steps })}`,
      `Job lint: ${describeJob({ name: 'lint', status: 'queued', conclusion: null, steps: [] })}`,
    ];
    const events = lines.map((message, i) => ({ type: 'log', jobId: 'j', seq: i + 1, ts: i, level: 'info', message }) as JobEvent);
    const run = readActionsRun(events);
    expect(run).toMatchObject({ runId: 42, url: `https://github.com/${REPO}/actions/runs/42`, workflow: 'Deploy to WP Engine', state: 'in_progress' });
    expect(run.jobs).toEqual([
      { name: 'build', status: 'completed', conclusion: 'success' },
      { name: 'deploy', status: 'in_progress', step: { index: 2, total: 3, name: 'Deploy to WP Engine' } },
      { name: 'lint', status: 'queued' },
    ]);
  });

  it('accept only https://github.com/<the repo>/actions/runs/<id> as a run URL', () => {
    const ok = `https://github.com/${REPO}/actions/runs/123`;
    expect(githubRunUrl(ok, REPO)).toBe(ok);
    expect(githubRunUrl(ok, REPO.toUpperCase())).toBe(ok);
    for (const bad of [
      `https://github.com/other/repo/actions/runs/123`,
      `http://github.com/${REPO}/actions/runs/123`,
      `https://github.com.evil.example/${REPO}/actions/runs/123`,
      `https://github.com/${REPO}/actions/runs/123/../../settings`,
      `https://user@github.com/${REPO}/actions/runs/123`,
      `https://github.com/${REPO}/actions/runs/abc`,
      `javascript:alert(1)`,
      42,
    ]) {
      expect(githubRunUrl(bad, REPO), String(bad)).toBeUndefined();
    }
    const fromError = { error: { name: 'NavetteError', code: 'DEPLOY_RUN_FAILED', message: 'failed', details: { url: ok } } };
    expect(deployRunUrl(fromError, [], REPO)).toBe(ok);
    expect(deployRunUrl({ result: { pushedSha: 'a', run: { url: 'https://evil.example/x' } } }, [], REPO)).toBeUndefined();
  });

  it('put a failed run on "Follow the deploy" and a missing run on "Wait for the run"', () => {
    const followed = { push: 'done', wait: 'done', follow: 'done' } as const;
    expect(deployStepStates(followed, 'DEPLOY_RUN_FAILED')).toEqual({ push: 'done', wait: 'done', follow: 'failed' });
    expect(deployStepStates({ push: 'done', wait: 'active' }, 'DEPLOY_NO_RUN')).toEqual({ push: 'done', wait: 'failed' });
    expect(deployStepStates({ push: 'failed' }, 'DEPLOY_NOT_FAST_FORWARD')).toEqual({ push: 'failed' });
    expect(deployStepStates(followed, undefined)).toBe(followed);
  });

  it('say what to do about deploy errors and name the commands to run', () => {
    expect(deployErrorHint('DEPLOY_NOT_FAST_FORWARD')).toMatch(/never force-pushes/);
    expect(deployErrorHint('DEPLOY_NO_RUN')).toMatch(/push succeeded/);
    expect(deployErrorHint('DEPLOY_RUN_FAILED')).toMatch(/Open the run on GitHub/);
    expect(fixCommands(`${core.GH_PROBLEM_PREFIX} is not installed: install it (brew install gh), then run gh auth login`)).toEqual(['brew install gh', 'gh auth login']);
  });
});

describe('demo git deploys', () => {
  it('detect the theme deploy per environment, a checkout without origin (warning only) and scan-level notes', async () => {
    const t = await demo();
    const d = await t.service.deploy.detect('site_acme');
    expect(d.demo).toBe(true);
    expect(d.warnings).toHaveLength(1);
    const staging = candidatesFor(d, { id: 'env_stg' });
    expect(staging[0]).toMatchObject({ branch: 'staging', envName: 'staging', repo: 'example-studio/acme-theme', paths: [THEME] });
    expect(CodeDeploySchema.parse(staging[0]!.codeDeploy)).toEqual(staging[0]!.codeDeploy);
    const prod = candidatesFor(d, { id: 'env_prod' });
    expect(prod.map((c) => [c.branch, !!c.codeDeploy])).toEqual([
      ['main', true],
      ['main', false],
    ]);
    expect(prod[1]).toMatchObject({ repo: null, warnings: [expect.stringMatching(/no origin remote/)] });
    // By install when the form has one (a new environment, or an install being edited).
    expect(candidatesFor(d, { install: 'ACMESTG' }).map((c) => c.envId)).toEqual(['env_stg']);
    expect(candidatesFor(d, { id: 'env_stg', install: 'other' })).toEqual([]);
  });

  it('plan: commits to deploy, the confirmation rule of a push, and the plan kept in main', async () => {
    const t = await demo();
    const plan = await t.service.deploy.plan('site_acme', 'env_prod');
    expect(plan).toMatchObject({ envName: 'production', repo: REPO, branch: 'main', ahead: 3, behind: 0, dirty: false, blockers: [], requiresConfirmation: true, confirmationPhrase: 'acmeprod', demo: true });
    expect(plan.commits).toHaveLength(3);
    expect(plan.commits[0]!.sha).toBe(plan.localSha);
    expect(plan.id).toMatch(/^dplan/);
    const stg = await t.service.deploy.plan('site_acme', 'env_stg');
    expect(stg.requiresConfirmation).toBe(false);
    expect(await codeOf(t.service.deploy.plan('site_acme', 'env_dev'))).toBe('DEPLOY_NOT_CONFIGURED');
    expect(await codeOf(t.service.deploy.plan('site_acme', 'env_nope'))).toBe('ENV_NOT_FOUND');
  });

  it('plan: behind (blocker), uncommitted changes (warning), gh missing or logged out (blockers with the fix)', async () => {
    const t = await demo();
    t.scenario.current = 'behind';
    const behind = await t.service.deploy.plan('site_acme', 'env_stg');
    expect(behind).toMatchObject({ ahead: 0, behind: 2 });
    expect(behind.blockers).toEqual([expect.stringMatching(/behind origin\/staging: pull first \(Navette never force-pushes\)/)]);
    t.scenario.current = 'dirty';
    const dirty = await t.service.deploy.plan('site_acme', 'env_stg');
    expect(dirty).toMatchObject({ dirty: true, blockers: [] });
    expect(dirty.warnings).toEqual([expect.stringMatching(/uncommitted changes: they are NOT deployed/)]);
    t.scenario.current = 'gh-missing';
    const gh = await t.service.deploy.plan('site_acme', 'env_stg');
    expect(gh.blockers[0]).toMatch(/^The GitHub CLI \(gh\) is not installed/);
    expect(fixCommands(gh.blockers[0]!)).toEqual(['brew install gh', 'gh auth login']);
    t.scenario.current = 'gh-logged-out';
    expect((await t.service.deploy.plan('site_acme', 'env_stg')).blockers[0]).toMatch(/not logged in/);

    // Blocked plans never start a job.
    const before = t.service.hub.list().length;
    expect(await codeOf(t.service.deploy.run(behind.id))).toBe('DEPLOY_NOT_FAST_FORWARD');
    expect(await codeOf(t.service.deploy.run(gh.id))).toBe('DEPLOY_GH_UNAVAILABLE');
    expect(t.service.hub.list()).toHaveLength(before);
  });

  it('run: a protected environment needs the typed phrase; the job pushes, waits and follows the run', async () => {
    const t = await demo();
    const plan = await t.service.deploy.plan('site_acme', 'env_prod');
    expect(await codeOf(t.service.deploy.run(plan.id))).toBe('CONFIRMATION_REQUIRED');
    expect(await codeOf(t.service.deploy.run(plan.id, { confirmation: 'acme' }))).toBe('CONFIRMATION_REQUIRED');
    const job = await t.service.deploy.run(plan.id, { confirmation: ' acmeprod ' });
    expect(job).toMatchObject({ kind: 'site.deploy', meta: { siteId: 'site_acme', envId: 'env_prod', action: 'deploy', repo: REPO, branch: 'main', sha: plan.localSha } });
    const snap = await finished(t, job.id);
    expect(snap.status).toBe('succeeded');
    expect(snap.result).toMatchObject({ pushedSha: plan.localSha, demo: true, run: { status: 'completed', conclusion: 'success' } });
    const events = eventsOf(t, job.id);
    expect(stepTitles(events)).toEqual(deploySteps('main').map((s) => s.title));
    const run = readActionsRun(events);
    expect(run.jobs.map((j) => [j.name, j.status, j.conclusion])).toEqual([
      ['build', 'completed', 'success'],
      ['deploy', 'completed', 'success'],
    ]);
    expect(deployRunUrl(snap, events, REPO)).toBe((snap.result as { run: { url: string } }).run.url);
    // Single use.
    expect(await codeOf(t.service.deploy.run(plan.id, { confirmation: 'acmeprod' }))).toBe('PLAN_NOT_FOUND');
  });

  it('run: a failed GitHub Actions run (push succeeded) and no run at all', async () => {
    const t = await demo({ current: 'run-fails' });
    const plan = await t.service.deploy.plan('site_acme', 'env_stg');
    const failed = await finished(t, (await t.service.deploy.run(plan.id)).id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatchObject({ code: 'DEPLOY_RUN_FAILED', details: { conclusion: 'failure', failedJobs: ['deploy'], pushedSha: plan.localSha } });
    expect(githubRunUrl(failed.error?.details?.url, REPO)).toBeDefined();
    expect(deployRunUrl(failed, eventsOf(t, failed.id), REPO)).toBe(failed.error?.details?.url);
    // Like core, the error comes once the run was followed to its end: the sheet shows that step failed.
    const ends = stepEnds(eventsOf(t, failed.id), 'staging');
    expect(ends).toEqual({ push: 'succeeded', wait: 'succeeded', follow: 'succeeded' });
    expect(deployStepStates(ends, failed.error?.code)).toEqual({ push: 'succeeded', wait: 'succeeded', follow: 'failed' });

    t.scenario.current = 'no-run';
    const plan2 = await t.service.deploy.plan('site_acme', 'env_stg');
    const noRun = await finished(t, (await t.service.deploy.run(plan2.id)).id);
    expect(noRun.error).toMatchObject({ code: 'DEPLOY_NO_RUN', details: { pushedSha: plan2.localSha } });
    expect(deployRunUrl(noRun, eventsOf(t, noRun.id), REPO)).toBeUndefined();
    expect(deployStepStates(stepEnds(eventsOf(t, noRun.id), 'staging'), noRun.error?.code)).toEqual({ push: 'succeeded', wait: 'failed' });
  });

  it('run: settings changed since the plan, or protection raised, are caught in main', async () => {
    const t = await demo();
    const plan = await t.service.deploy.plan('site_acme', 'env_stg');
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_stg', patch: { codeDeploy: codeDeploy('develop') } }] });
    expect(await codeOf(t.service.deploy.run(plan.id))).toBe('PLAN_EXPIRED');
    const fresh = await t.service.deploy.plan('site_acme', 'env_stg');
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_stg', patch: { protected: true } }] });
    expect(await codeOf(t.service.deploy.run(fresh.id))).toBe('CONFIRMATION_REQUIRED');
    // Removing the settings clears them (the environment sheet sends `codeDeploy: undefined`).
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_stg', patch: { codeDeploy: undefined } }] });
    expect((await t.service.sites.get('site_acme')).environments.find((e) => e.id === 'env_stg')?.codeDeploy).toBeUndefined();
  });

  it('expired plans are refused', async () => {
    const t = await demo();
    const plan = await t.service.deploy.plan('site_acme', 'env_stg');
    t.clock.now += 16 * 60_000;
    expect(await codeOf(t.service.deploy.run(plan.id))).toBe('PLAN_EXPIRED');
  });

  it('a Local import deploys from its copy only (set up first)', async () => {
    const t = await createTestService({
      sites: (fx) => [{ ...acme(fx), importedFrom: { tool: 'local', localSiteId: fx.local.acme, localDomain: 'acme.local' } }],
      setup: { site_acme: 'not-set-up' },
    });
    expect(await codeOf(t.service.deploy.plan('site_acme', 'env_stg'))).toBe('SITE_NOT_SET_UP');
    // Detection only reads: allowed.
    expect((await t.service.deploy.detect('site_acme')).candidates.length).toBeGreaterThan(0);
  });

  it('shell.open deployRun opens the run read from the job, nothing else', async () => {
    const t = await demo();
    const plan = await t.service.deploy.plan('site_acme', 'env_stg');
    const job = await t.service.deploy.run(plan.id);
    const snap = await finished(t, job.id);
    await t.service.shell.open({ kind: 'deployRun', siteId: 'site_acme', jobId: job.id });
    expect(t.shell.calls).toContainEqual(['openExternal', (snap.result as { run: { url: string } }).run.url]);
    expect(await codeOf(t.service.shell.open({ kind: 'deployRun', siteId: 'site_acme', jobId: 'job_nope' }))).toBe('SHELL_NO_RUN');
    // Another job kind (a runtime start) is never treated as a deploy.
    const start = await t.service.runtime.start('site_acme');
    await finished(t, start.id);
    expect(await codeOf(t.service.shell.open({ kind: 'deployRun', siteId: 'site_acme', jobId: start.id }))).toBe('SHELL_NO_RUN');
  });

  it('scenario from NAVETTE_DEMO_DEPLOY (unknown values fall back to ok)', () => {
    expect(demoDeployScenario({ NAVETTE_DEMO_DEPLOY: 'run-fails' })).toBe('run-fails');
    expect(demoDeployScenario({ NAVETTE_DEMO_DEPLOY: 'nope' })).toBe('ok');
    expect(demoDeployScenario({})).toBe('ok');
  });
});

describe('push and pull of a git-deployed environment', () => {
  it('push previews leave the theme out and say GitHub deploys it; pulls warn the git-managed copy is overwritten', async () => {
    const t = await createTestService({ sites: (fx) => [acme(fx)], running: ['site_acme'] });
    const push = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_stg', direction: 'push', files: { paths: ['wp-content'] } });
    expect(push.files?.codeDeployed).toEqual({ repo: REPO, branch: 'staging', paths: [THEME] });
    expect(push.files?.entries.some((e) => e.path.startsWith(`${THEME}/`))).toBe(false);
    expect(push.files?.filters.some((f) => f.type === 'exclude' && f.pattern.includes('themes/acme'))).toBe(true);
    expect(codeDeployedView(push)).toEqual({ title: 'Theme files are deployed by GitHub (excluded from this push)', repo: REPO, branch: 'staging', paths: [THEME] });
    // Core's own line about it is folded into that section.
    expect(push.warnings.some((w) => w.startsWith('Code deployed through git'))).toBe(true);
    expect(planWarnings(push).some((w) => w.message.startsWith('Code deployed through git'))).toBe(false);

    const pull = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_stg', direction: 'pull', files: { paths: ['wp-content/themes'] } });
    expect(codeDeployedView(pull)).toBeUndefined();
    expect(planWarnings(pull)).toContainEqual({ level: 'warn', message: expect.stringMatching(/^Git-managed code \(.*\) will be overwritten by the staging copy/) });

    // An environment without code deploy: nothing changes.
    const dev = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_dev', direction: 'push', files: { paths: ['wp-content'] } });
    expect(dev.files?.codeDeployed).toBeUndefined();
    expect(codeDeployedView(dev)).toBeUndefined();
  });
});

describe('IPC validation of deploy methods', () => {
  it('ids only: no repo, path or command from the renderer', async () => {
    const t = await demo();
    const invalid = async (method: Parameters<typeof dispatch>[1], args: unknown[]) => {
      const r = await dispatch(t.service, method, args);
      expect(r.ok, `${method} ${JSON.stringify(args)}`).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('INVALID_INPUT');
    };
    await invalid('deploy.detect', ['../site']);
    await invalid('deploy.plan', ['site_acme']);
    await invalid('deploy.plan', ['site_acme', 'env_stg', { repo: 'x/y' }]);
    await invalid('deploy.run', ['dplan_1', { confirmation: 'x', checkout: '/tmp' }]);
    await invalid('deploy.run', ['dplan_1', { confirmation: 'x'.repeat(201) }]);
    await invalid('shell.open', [{ kind: 'deployRun', siteId: 'site_acme', jobId: 'job_1', url: 'https://github.com/a/b/actions/runs/1' }]);
    const ok = await dispatch(t.service, 'deploy.plan', ['site_acme', 'env_stg']);
    expect(ok.ok).toBe(true);
    const run = await dispatch(t.service, 'deploy.run', [(ok as { value: DeployPlanView }).value.id]);
    expect(run).toMatchObject({ ok: true, value: { kind: 'site.deploy' } });
  });

  it('environment updates carry code deploy settings through core’s schema', async () => {
    const t = await demo();
    const bad = await dispatch(t.service, 'sites.update', ['site_acme', { updateEnvironments: [{ id: 'env_dev', patch: { codeDeploy: { method: 'git', repo: REPO, branch: '-x' } } }] }]);
    expect(bad.ok).toBe(false);
    const good = await dispatch(t.service, 'sites.update', ['site_acme', { updateEnvironments: [{ id: 'env_dev', patch: { codeDeploy: codeDeploy('develop') } }] }]);
    expect(good.ok).toBe(true);
    expect((await t.service.sites.get('site_acme')).environments.find((e) => e.id === 'env_dev')?.codeDeploy).toEqual(codeDeploy('develop'));
  });
});

describe('real deploy adapter', () => {
  it('calls core with the live site and environment, the job’s log and signal, and the confirmation', async () => {
    const candidates: CodeDeployCandidate[] = [];
    const plan = { siteId: 'site_acme', envId: 'env_stg' } as DeployPlan;
    const detectCodeDeploy = vi.fn((_site: Site, opts?: DetectCodeDeployOptions) => {
      opts?.onWarning?.('a.yml: not valid YAML: skipped');
      return Promise.resolve(candidates);
    });
    const planDeploy = vi.fn((_site: Site, _env: Environment, _opts?: PlanDeployOptions) => Promise.resolve(plan));
    const deploy = vi.fn((_plan: DeployPlan, _ctx: JobContext, _opts?: DeployOptions) => Promise.resolve({ pushedSha: 'a'.repeat(40) }));
    const backend = new CoreDeployBackend({ detectCodeDeploy, planDeploy, deploy });
    const site = { id: 'site_acme' } as Site;
    const env = { id: 'env_stg' } as Environment;
    const ctx = { signal: new AbortController().signal } as JobContext;

    const warnings: string[] = [];
    expect(await backend.detect(site, { onWarning: (w) => warnings.push(w) })).toBe(candidates);
    expect(warnings).toEqual(['a.yml: not valid YAML: skipped']);
    expect(await backend.plan(site, env, ctx)).toBe(plan);
    expect(planDeploy).toHaveBeenCalledWith(site, env, { log: ctx, signal: ctx.signal });
    await backend.deploy(plan, ctx, { site, env, confirmation: 'acmestg' });
    expect(deploy).toHaveBeenCalledWith(plan, ctx, { site, env, confirmation: 'acmestg' });
    await backend.deploy(plan, ctx, { site, env });
    expect(deploy).toHaveBeenLastCalledWith(plan, ctx, { site, env });
  });

  it('through the service: core gets the registry’s site and environment, and its errors reach the job', async () => {
    const real = { sha: 'b'.repeat(40) };
    const planDeploy = vi.fn((site: Site, env: Environment): Promise<DeployPlan> =>
      Promise.resolve({
        siteId: site.id,
        envId: env.id,
        repo: REPO,
        branch: env.codeDeploy!.branch,
        checkout: `${site.docroot}/${THEME}`,
        localSha: real.sha,
        remoteSha: null,
        ahead: 1,
        behind: 0,
        dirty: false,
        commits: [{ sha: real.sha, subject: 'Hero' }],
        warnings: [],
        blockers: [],
        // An engine can never lower protection: main applies core's rule.
        requiresConfirmation: false,
      }),
    );
    const deploy = vi.fn((_plan: DeployPlan, _ctx: JobContext, _opts?: DeployOptions) =>
      Promise.reject(new core.NavetteError('DEPLOY_NOT_FAST_FORWARD', 'GitHub refused the push')),
    );
    const t = await createTestService({ sites: (fx) => [acme(fx)], deploy: () => new CoreDeployBackend({ planDeploy, deploy, detectCodeDeploy: () => Promise.resolve([]) }) });
    const plan = await t.service.deploy.plan('site_acme', 'env_prod');
    expect(plan).toMatchObject({ requiresConfirmation: true, confirmationPhrase: 'acmeprod' });
    const snap = await finished(t, (await t.service.deploy.run(plan.id, { confirmation: 'acmeprod' })).id);
    expect(snap.error?.code).toBe('DEPLOY_NOT_FAST_FORWARD');
    const opts = deploy.mock.calls[0]![2]!;
    expect(opts.confirmation).toBe('acmeprod');
    expect(opts.site?.id).toBe('site_acme');
    expect(opts.env?.codeDeploy).toEqual(codeDeploy('main'));
  });
});
