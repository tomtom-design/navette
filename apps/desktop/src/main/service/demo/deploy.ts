/*
 * Demo git deploys: core's CodeDeployCandidate / DeployPlan / DeployResult with the same rules, step
 * titles, log lines and error codes as core's deploy (packages/core/src/deploy), simulated in memory.
 * Never runs git or gh, never reads a checkout and never touches the network.
 *
 * Scenario (NAVETTE_DEMO_DEPLOY, read on each call; screenshot scenes set it): unset/`ok` a clean
 * plan that deploys; `dirty` uncommitted changes (warning); `behind` origin has commits the local
 * branch lacks (blocker); `gh-missing` / `gh-logged-out` (blocker, and GitHub's runs can't be listed);
 * `run-fails` the GitHub Actions run fails in its deploy job (DEPLOY_RUN_FAILED); `no-run` no run
 * appears after the push (DEPLOY_NO_RUN); `up-to-date` nothing new, the workflow can be started again
 * (redeploy available); `up-to-date-no-dispatch` / `up-to-date-dirty` nothing new, no redeploy.
 *
 * Like core (T33), every deploy that started appends a history entry (kept in memory here), and the
 * runs listed for an environment are its Navette deploys' runs plus two pushes made from a terminal.
 */
import path from 'node:path';
import {
  assertConfirmed,
  CancelledError,
  confirmationPhrase,
  DeployPlanSchema,
  GH_PROBLEM_PREFIX,
  NavetteError,
  newId,
  normalizeGitHubRepo,
  requiresConfirmation,
  serializeError,
} from '@navette/core';
import type {
  CodeDeployCandidate,
  DeployMode,
  DeployPlan,
  DeployRedeploy,
  DeployResult,
  DeployRun,
  DeployRunsResult,
  Environment,
  JobContext,
  Site,
  SyncHistoryEntry,
} from '@navette/core';
import type { DeployBackend } from '../backends.js';
import { deploySteps } from '../../../shared/deploy.js';
import { int, pick, rng } from './fixtures.js';
import { sleep } from './sleep.js';

export const DEMO_DEPLOY_ENV = 'NAVETTE_DEMO_DEPLOY';

export const DEMO_DEPLOY_SCENARIOS = [
  'ok',
  'dirty',
  'behind',
  'gh-missing',
  'gh-logged-out',
  'run-fails',
  'no-run',
  'up-to-date',
  'up-to-date-no-dispatch',
  'up-to-date-dirty',
] as const;
export type DemoDeployScenario = (typeof DEMO_DEPLOY_SCENARIOS)[number];

export function demoDeployScenario(env: NodeJS.ProcessEnv = process.env): DemoDeployScenario {
  const v = env[DEMO_DEPLOY_ENV]?.trim().toLowerCase();
  return (DEMO_DEPLOY_SCENARIOS as readonly string[]).includes(v ?? '') ? (v as DemoDeployScenario) : 'ok';
}

export interface DemoDeployOptions {
  /** Delay multiplier (0 = instant, for tests). */
  speed?: number;
  /** Default: NAVETTE_DEMO_DEPLOY. */
  scenario?: () => DemoDeployScenario;
  now?: () => number;
}

/** The demo deploy workflow's name, as GitHub reports it. */
const WORKFLOW_NAME = 'Deploy to WP Engine';

/** Owner of the demo repositories (fictional). */
const DEMO_OWNER = 'example-studio';
/** Branch each WP Engine environment deploys from in the demo workflow (the usual mapping). */
const BRANCH_BY_ENV: Record<string, string> = { production: 'main', staging: 'staging', development: 'develop' };

const SUBJECTS = [
  'Hero: tighten the mobile spacing',
  'Cards: lazy-load the images',
  'Update fr_CA translations',
  'Footer: add the newsletter form',
  'Gallery: keyboard navigation',
  'Fix the menu z-index on Safari',
  'Testimonials: new slider timing',
  'Bump build tooling',
];

const short = (sha: string) => sha.slice(0, 7);

function sha(seed: string): string {
  const r = rng(seed);
  let s = '';
  while (s.length < 40) s += Math.floor(r() * 16).toString(16);
  return s;
}

/** A WP Engine environment and its install, by name. */
function wpeEnvNamed(site: Site, name: string): (Environment & { host: { type: 'wpengine'; install: string } }) | undefined {
  const env = site.environments.find((e) => e.name === name && e.host.type === 'wpengine' && !!e.host.install);
  return env as (Environment & { host: { type: 'wpengine'; install: string } }) | undefined;
}

export class DemoDeploy implements DeployBackend {
  private readonly speed: number;
  private readonly scenario: () => DemoDeployScenario;
  private readonly now: () => number;
  /** History entries of the demo's deploys, newest first (core appends them to the sync history file). */
  private readonly historyBySite = new Map<string, SyncHistoryEntry[]>();
  /** Redeploys started (each starts a new run of the same commit). */
  private redeploys = 0;

  constructor(opts: DemoDeployOptions = {}) {
    this.speed = opts.speed ?? 1;
    this.scenario = opts.scenario ?? (() => demoDeployScenario());
    this.now = opts.now ?? Date.now;
  }

  reset(): void {
    this.historyBySite.clear();
    this.redeploys = 0;
  }

  history(site: Site, limit: number): Promise<SyncHistoryEntry[]> {
    return Promise.resolve((this.historyBySite.get(site.id) ?? []).slice(0, limit));
  }

  /**
   * Runs of the environment's deploy workflow on its branch: those of Navette's deploys (GitHub lists
   * them too) and two pushes made from a terminal. gh missing or logged out: an error, never thrown.
   */
  async runs(site: Site, env: Environment, opts: { limit: number }): Promise<DeployRunsResult> {
    const scenario = this.scenario();
    await sleep(100 * this.speed);
    const cd = env.codeDeploy;
    if (!cd) return { runs: [], error: { code: 'DEPLOY_NO_CODE_DEPLOY', message: `${env.name} is not deployed with git` } };
    if (scenario === 'gh-missing') {
      return { runs: [], error: { code: 'DEPLOY_GH_UNAVAILABLE', message: `${GH_PROBLEM_PREFIX} is not installed: install it (brew install gh), then run gh auth login` } };
    }
    if (scenario === 'gh-logged-out') {
      return { runs: [], error: { code: 'DEPLOY_GH_UNAVAILABLE', message: `${GH_PROBLEM_PREFIX} is not logged in to github.com: run gh auth login` } };
    }
    const repo = normalizeGitHubRepo(cd.repo) ?? cd.repo;
    const ours: DeployRun[] = (this.historyBySite.get(site.id) ?? []).flatMap((h) => {
      const d = h.deploy;
      if (h.envId !== env.id || !d?.runId) return [];
      return [
        {
          id: d.runId,
          workflow: WORKFLOW_NAME,
          sha: d.sha,
          title: d.mode === 'redeploy' ? WORKFLOW_NAME : SUBJECTS[0]!,
          event: d.mode === 'redeploy' ? 'workflow_dispatch' : 'push',
          status: 'completed',
          conclusion: d.conclusion ?? (h.status === 'succeeded' ? 'success' : 'failure'),
          startedAt: h.startedAt,
          finishedAt: h.endedAt,
          url: d.runUrl ?? `https://github.com/${repo}/actions/runs/${d.runId}`,
        },
      ];
    });
    const r = rng(`${site.id}:${env.id}:outside`);
    const first = int(r, 3, 30);
    const outside: DeployRun[] = [first, first + int(r, 20, 60)].map((hoursAgo, i) => {
      const startedAt = this.now() - hoursAgo * 3_600_000;
      const id = 11_000_000_000 + int(r, 0, 999_999_999);
      return {
        id,
        workflow: WORKFLOW_NAME,
        sha: sha(`${site.id}:${env.id}:outside:${i}`),
        title: SUBJECTS[int(r, 0, SUBJECTS.length - 1)]!,
        event: 'push',
        status: 'completed',
        // One failed run outside Navette, on the unprotected environment.
        conclusion: i === 1 && !requiresConfirmation('push', env) ? 'failure' : 'success',
        startedAt: new Date(startedAt).toISOString(),
        finishedAt: new Date(startedAt + int(r, 70, 180) * 1000).toISOString(),
        url: `https://github.com/${repo}/actions/runs/${id}`,
      };
    });
    return { runs: [...ours, ...outside].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, opts.limit) };
  }

  /**
   * The site's theme (named after the slug) deploys with GitHub Actions from one branch per WP Engine
   * environment; a plugin checkout without an origin remote is found too (warning only), and a
   * preview workflow without a push trigger is skipped (scan-level warning).
   */
  detect(site: Site, opts: { onWarning: (warning: string) => void }): Promise<CodeDeployCandidate[]> {
    const theme = `wp-content/themes/${site.slug}`;
    const plugin = `wp-content/plugins/${site.slug}-blocks`;
    const repo = `${DEMO_OWNER}/${site.slug}-theme`;
    const out: CodeDeployCandidate[] = [];
    for (const [name, branch] of Object.entries(BRANCH_BY_ENV)) {
      const env = wpeEnvNamed(site, name);
      if (!env) continue;
      out.push({
        checkout: path.join(site.docroot, theme),
        workflow: '.github/workflows/deploy.yml',
        repo,
        branch,
        install: env.host.install,
        paths: [theme],
        envId: env.id,
        envName: env.name,
        codeDeploy: { method: 'git', repo, branch, paths: [theme], workflow: 'deploy.yml' },
        warnings: [],
      });
    }
    const prod = wpeEnvNamed(site, 'production');
    if (out.length === 0) return Promise.resolve(out);
    if (prod) {
      out.push({
        checkout: path.join(site.docroot, plugin),
        workflow: '.github/workflows/deploy.yml',
        repo: null,
        branch: 'main',
        install: prod.host.install,
        paths: [plugin],
        envId: prod.id,
        envName: prod.name,
        warnings: ['the checkout has no origin remote: it cannot be used for git deploy'],
      });
    }
    opts.onWarning(`${theme}/.github/workflows/preview.yml: does not run on branch pushes (manual or other triggers only): no branch to deploy from`);
    return Promise.resolve(out);
  }

  async plan(site: Site, env: Environment, ctx: JobContext): Promise<DeployPlan> {
    const d = (ms: number) => sleep(ms * this.speed, ctx.signal);
    const scenario = this.scenario();
    const cd = env.codeDeploy;
    if (!cd) throw new NavetteError('DEPLOY_NO_CHECKOUT', `Environment "${env.name}" is not deployed with git (no code deploy settings)`);
    const repo = normalizeGitHubRepo(cd.repo);
    if (!repo) throw new NavetteError('DEPLOY_NO_CHECKOUT', `"${cd.repo}" is not a GitHub repository (expected owner/name)`);
    const branch = cd.branch;
    const codePath = cd.paths?.[0] ?? `wp-content/themes/${site.slug}`;
    const checkout = path.join(site.docroot, codePath);
    const seed = `${site.id}:${env.id}:${branch}:${scenario}`;
    const r = rng(seed);

    ctx.log('info', `git fetch --no-tags origin +refs/heads/${branch}:refs/remotes/origin/${branch} (demo)`, { stream: 'system' });
    await d(350);
    ctx.log('info', `From github.com:${repo}`, { stream: 'stderr' });

    const upToDate = scenario.startsWith('up-to-date');
    const behind = scenario === 'behind' ? 2 : 0;
    const ahead = scenario === 'behind' || upToDate ? 0 : scenario === 'dirty' ? 2 : 3;
    const localSha = sha(`${seed}:local`);
    // Nothing new: GitHub's branch is the local head.
    const remoteSha = upToDate ? localSha : sha(`${seed}:remote`);
    const first = int(r, 0, SUBJECTS.length - 1);
    const commits = Array.from({ length: ahead }, (_, i) => ({ sha: i === 0 ? localSha : sha(`${seed}:c${i}`), subject: SUBJECTS[(first + i) % SUBJECTS.length]! }));
    const warnings: string[] = [];
    const blockers: string[] = [];
    const dirty = scenario === 'dirty' || scenario === 'up-to-date-dirty';
    const workflow = cd.workflow ?? 'deploy.yml';
    const redeploy: DeployRedeploy =
      behind > 0
        ? { available: false, reason: 'behind', message: `Redeploy needs local ${branch} to match GitHub: it is ${behind} commit(s) behind origin/${branch}.` }
        : ahead > 0
          ? { available: false, reason: 'ahead', message: `Redeploy is for a commit already on GitHub: ${branch} has ${ahead} new commit(s) to deploy.` }
          : dirty
            ? { available: false, reason: 'dirty', message: `Redeploy needs a clean checkout: ${codePath} has uncommitted changes.` }
            : scenario === 'up-to-date-no-dispatch'
              ? { available: false, reason: 'no-dispatch', message: `Redeploy needs a workflow_dispatch trigger: ${workflow} only runs when a commit is pushed.` }
              : { available: true, branch, sha: localSha, subject: SUBJECTS[first]!, workflow };
    if (dirty) warnings.push(`${codePath} has uncommitted changes: they are NOT deployed (only commits are)`);
    if (behind > 0) blockers.push(`Local ${branch} is ${behind} commit(s) behind origin/${branch}: pull first (Navette never force-pushes)`);

    ctx.log('info', 'gh auth status --active --hostname github.com (demo)', { stream: 'system' });
    await d(200);
    if (scenario === 'gh-missing') blockers.push(`${GH_PROBLEM_PREFIX} is not installed: install it (brew install gh), then run gh auth login`);
    if (scenario === 'gh-logged-out') blockers.push(`${GH_PROBLEM_PREFIX} is not logged in to github.com: run gh auth login`);

    const needsConfirm = requiresConfirmation('push', env);
    const plan: DeployPlan = {
      siteId: site.id,
      envId: env.id,
      repo,
      branch,
      checkout,
      localSha,
      remoteSha,
      ahead,
      behind,
      dirty,
      commits,
      workflow,
      warnings,
      blockers,
      requiresConfirmation: needsConfirm,
      redeploy,
    };
    if (needsConfirm) plan.confirmationPhrase = confirmationPhrase(site, env);
    return plan;
  }

  async deploy(
    planInput: DeployPlan,
    ctx: JobContext,
    opts: { confirmation?: string; redeploy?: true; site: Site; env: Environment },
  ): Promise<DeployResult & { demo: true }> {
    const scenario = this.scenario();
    // Same checks as core's deploy, in the same order.
    const parsed = DeployPlanSchema.safeParse(planInput);
    if (!parsed.success) throw new NavetteError('SYNC_BAD_REQUEST', 'Invalid deploy plan');
    const plan = parsed.data;
    const { site, env } = opts;
    if (site.id !== plan.siteId || env.id !== plan.envId) throw new NavetteError('SYNC_BAD_REQUEST', 'Deploy plan does not match this site/environment');
    const cd = env.codeDeploy;
    if (!cd || normalizeGitHubRepo(cd.repo)?.toLowerCase() !== plan.repo.toLowerCase() || cd.branch !== plan.branch) {
      throw new NavetteError('SYNC_BAD_REQUEST', `The git deploy settings of "${env.name}" changed since the plan: plan again`);
    }
    // Redeploy: only what the plan offered, while local == GitHub (core re-checks it with git). Same codes and order as core.
    let redeploySha: string | undefined;
    if (opts.redeploy) {
      const offer = plan.redeploy;
      if (!offer) throw new NavetteError('DEPLOY_REDEPLOY_UNAVAILABLE', 'This deploy plan does not say whether a redeploy is possible: plan again');
      if (!offer.available) throw new NavetteError('DEPLOY_REDEPLOY_UNAVAILABLE', `Redeploy unavailable: ${offer.message}`, { details: { reason: offer.reason } });
      if (offer.sha !== plan.localSha || offer.branch !== plan.branch || plan.remoteSha !== plan.localSha) {
        throw new NavetteError('SYNC_BAD_REQUEST', 'Invalid deploy plan: the redeploy does not match the planned branch and commit');
      }
      redeploySha = offer.sha;
    }
    if (plan.behind > 0) {
      throw new NavetteError('DEPLOY_NOT_FAST_FORWARD', `Deploy blocked: ${plan.blockers.join('; ') || `local ${plan.branch} is behind origin/${plan.branch}`}`, {
        details: { branch: plan.branch, behind: plan.behind },
      });
    }
    if (plan.blockers.length > 0) {
      const gh = plan.blockers.every((b) => b.startsWith(GH_PROBLEM_PREFIX));
      throw new NavetteError(gh ? 'DEPLOY_GH_UNAVAILABLE' : 'SYNC_BLOCKED', `Deploy blocked: ${plan.blockers.join('; ')}`);
    }
    assertConfirmed(
      { requiresConfirmation: plan.requiresConfirmation || requiresConfirmation('push', env), confirmationPhrase: confirmationPhrase(site, env), env: { name: env.name } },
      opts.confirmation,
    );

    const mode: DeployMode = redeploySha ? 'redeploy' : 'push';
    const deployedSha = redeploySha ?? plan.localSha;
    // A redeploy starts a new run of the same commit.
    const r = rng(mode === 'redeploy' ? `${deployedSha}:redeploy:${++this.redeploys}` : `${plan.localSha}:run`);
    const runId = 12_000_000_000 + int(r, 0, 999_999_999);
    const url = `https://github.com/${plan.repo}/actions/runs/${runId}`;
    const historyId = newId('deploy');
    const started = this.now();
    let runSeen = false;
    /** Something reached GitHub: a commit it did not have was pushed, or the workflow was started. */
    let reached = false;
    // Like core: one history entry per deploy that reached GitHub (none for "nothing to deploy" or a refusal).
    const record = (status: SyncHistoryEntry['status'], conclusion: string | null | undefined, err?: unknown) => {
      if (!reached || (mode === 'push' && plan.ahead === 0)) return;
      const ended = this.now();
      const e = err === undefined ? undefined : serializeError(err);
      const entry: SyncHistoryEntry = {
        id: historyId,
        planId: ctx.jobId,
        jobId: ctx.jobId,
        siteId: site.id,
        siteSlug: site.slug,
        envId: env.id,
        envName: env.name,
        direction: 'push',
        status,
        startedAt: new Date(started).toISOString(),
        endedAt: new Date(ended).toISOString(),
        durationMs: ended - started,
        backups: [],
        warnings: [],
        ...(e ? { error: { ...(e.code ? { code: e.code } : {}), message: e.message } } : {}),
        kind: 'deploy',
        deploy: {
          method: 'git',
          mode,
          repo: plan.repo,
          branch: plan.branch,
          fromSha: mode === 'redeploy' ? deployedSha : plan.remoteSha,
          sha: deployedSha,
          ...(runSeen ? { runId, runUrl: url } : {}),
          ...(conclusion !== undefined ? { conclusion } : {}),
        },
      };
      const list = this.historyBySite.get(site.id) ?? [];
      list.unshift(entry);
      this.historyBySite.set(site.id, list);
    };
    try {
      const run = await this.simulate({ plan, ctx, env, scenario, mode, deployedSha, runId, url, onReached: () => (reached = true), onRun: () => (runSeen = true) });
      record('succeeded', 'success');
      return { ...run, mode, historyId, demo: true };
    } catch (err) {
      const conclusion = (err as { code?: unknown }).code === 'DEPLOY_RUN_FAILED' ? 'failure' : runSeen ? null : undefined;
      record(err instanceof CancelledError || ctx.signal.aborted ? 'cancelled' : 'failed', conclusion, err);
      throw err;
    }
  }

  /** The job's steps: push (or start the workflow again), wait for the GitHub Actions run, follow it. */
  private async simulate(a: {
    plan: DeployPlan;
    ctx: JobContext;
    env: Environment;
    scenario: DemoDeployScenario;
    mode: DeployMode;
    deployedSha: string;
    runId: number;
    url: string;
    onReached: () => void;
    onRun: () => void;
  }): Promise<Omit<DeployResult, 'mode' | 'historyId'>> {
    const { plan, ctx, env, scenario, mode, deployedSha, runId, url } = a;
    const d = (ms: number) => sleep(ms * this.speed, ctx.signal);
    const [first, wait, follow] = deploySteps(plan.branch, mode);
    const r = rng(`${runId}:jobs`);
    const workflow = plan.workflow ?? 'deploy.yml';
    const workflowName = WORKFLOW_NAME;

    await ctx.step(first!.title, async () => {
      if (mode === 'redeploy') {
        ctx.log('info', `gh workflow run ${workflow} --ref ${plan.branch} -R ${plan.repo} (demo)`, { stream: 'system' });
        ctx.info(`Starting ${workflow} on ${plan.branch} again (${short(deployedSha)} is already on GitHub)`);
        await d(450);
        ctx.log('info', `✓ Created workflow_dispatch event for ${workflow} at ${plan.branch}`, { stream: 'stdout' });
        return;
      }
      ctx.log('info', `git push origin ${plan.localSha}:refs/heads/${plan.branch} (demo)`, { stream: 'system' });
      ctx.info(`Pushing ${short(plan.localSha)} to ${plan.repo} ${plan.branch} (${plan.ahead} new commit(s))`);
      await d(500);
      ctx.log('info', `To github.com:${plan.repo}.git`, { stream: 'stderr' });
      await d(250);
      const from = plan.remoteSha ? short(plan.remoteSha) : '0000000';
      ctx.log('info', `   ${from}..${short(plan.localSha)}  ${short(plan.localSha)} -> ${plan.branch}`, { stream: 'stderr' });
    });
    a.onReached();

    await ctx.step(wait!.title, async () => {
      // A redeploy's run: same workflow and branch, event workflow_dispatch, created after the start.
      const filter = mode === 'redeploy' ? '--event=workflow_dispatch' : `--commit=${plan.localSha}`;
      ctx.log('info', `gh run list --repo=${plan.repo} --branch=${plan.branch} ${filter} --workflow=${workflow} --limit=20 --json databaseId,status,conclusion,url,workflowName,headSha,createdAt`, {
        stream: 'system',
      });
      ctx.info('No run yet: waiting for GitHub Actions to start one');
      await d(mode === 'redeploy' ? 450 : 600);
      if (scenario === 'no-run') {
        await d(600);
        throw new NavetteError(
          'DEPLOY_NO_RUN',
          mode === 'redeploy'
            ? `${workflow} was started on ${plan.branch}, but no GitHub Actions run appeared within 120 s: check the workflow on GitHub`
            : `${short(plan.localSha)} was pushed to ${plan.branch}, but no GitHub Actions run of ${workflow} appeared within 120 s: check the workflow and its triggers on GitHub`,
          { details: { pushedSha: deployedSha, repo: plan.repo, branch: plan.branch } },
        );
      }
      a.onRun();
      ctx.info(`Run ${runId} (${workflowName}): queued ${url}`);
    });

    const fails = scenario === 'run-fails';
    const build = ['Set up job', 'Checkout', 'Set up Node.js', 'Install dependencies', 'Build assets', 'Complete job'];
    const deployJob = ['Set up job', 'Checkout', 'Download build', 'Deploy to WP Engine', 'Complete job'];
    type Tick = { run: string; jobs: Array<[string, string]> };
    const inStep = (steps: string[], i: number) => `in_progress (step ${i}/${steps.length}: ${steps[i - 1]!})`;
    const ticks: Tick[] = [
      { run: 'queued', jobs: [] },
      { run: 'in_progress', jobs: [['build', inStep(build, 2)], ['deploy', 'queued']] },
      { run: 'in_progress', jobs: [['build', inStep(build, 4)]] },
      { run: 'in_progress', jobs: [['build', inStep(build, 5)]] },
      { run: 'in_progress', jobs: [['build', 'completed (success)'], ['deploy', inStep(deployJob, 2)]] },
      { run: 'in_progress', jobs: [['deploy', inStep(deployJob, 4)]] },
      fails
        ? { run: 'completed (failure)', jobs: [['deploy', 'completed (failure)']] }
        : { run: 'completed (success)', jobs: [['deploy', 'completed (success)']] },
    ];

    const final = await ctx.step(follow!.title, async () => {
      ctx.log('info', `gh run view ${runId} --repo=${plan.repo} --json status,conclusion,jobs,url`, { stream: 'system' });
      const state = new Map<string, string>();
      let last = '';
      for (const tick of ticks) {
        if (tick.run !== last) {
          last = tick.run;
          ctx.info(`Run ${runId}: ${tick.run}`);
        }
        for (const [name, desc] of tick.jobs) {
          if (state.get(name) === desc) continue;
          state.set(name, desc);
          ctx.info(`Job ${name}: ${desc}`);
          if (name === 'deploy' && desc.includes('Deploy to WP Engine')) {
            ctx.log('info', `rsync to ${env.host.type === 'wpengine' ? `${env.host.install ?? 'install'}@${env.host.install ?? 'install'}.ssh.wpengine.net` : env.name}: ${pick(r, ['42', '57', '63'])} files (demo)`, { stream: 'stdout' });
          }
        }
        const jobs = [...state.values()];
        const completed = jobs.filter((j) => j.startsWith('completed')).length;
        const active = [...state.entries()].filter(([, v]) => !v.startsWith('completed')).map(([k, v]) => `${k}: ${v}`);
        ctx.progress(completed, jobs.length || undefined, { unit: 'jobs', message: tick.run.startsWith('completed') ? `run ${fails ? 'failure' : 'success'}` : active.join(', ') || tick.run });
        if (!tick.run.startsWith('completed')) await d(650);
      }
      return fails ? 'failure' : 'success';
    });

    if (final !== 'success') {
      ctx.error('Deploy to WP Engine: rsync exited with code 23 (some files could not be transferred) (demo)');
      throw new NavetteError('DEPLOY_RUN_FAILED', `The GitHub Actions run ended with "failure" (deploy): ${url}`, {
        details: { url, runId, conclusion: 'failure', failedJobs: ['deploy'], pushedSha: deployedSha },
      });
    }
    ctx.info(`${mode === 'redeploy' ? 'Redeployed' : 'Deployed'} ${short(deployedSha)} (${plan.branch}): ${url}`);
    return { pushedSha: deployedSha, run: { id: runId, url, status: 'completed', conclusion: 'success', workflow: workflowName } };
  }
}
