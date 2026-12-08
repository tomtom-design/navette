/*
 * Demo git deploys: core's CodeDeployCandidate / DeployPlan / DeployResult with the same rules, step
 * titles, log lines and error codes as core's deploy (packages/core/src/deploy), simulated in memory.
 * Never runs git or gh, never reads a checkout and never touches the network.
 *
 * Scenario (NAVETTE_DEMO_DEPLOY, read on each call; screenshot scenes set it): unset/`ok` a clean
 * plan that deploys; `dirty` uncommitted changes (warning); `behind` origin has commits the local
 * branch lacks (blocker); `gh-missing` / `gh-logged-out` (blocker); `run-fails` the GitHub Actions run
 * fails in its deploy job (DEPLOY_RUN_FAILED); `no-run` no run appears after the push (DEPLOY_NO_RUN).
 */
import path from 'node:path';
import { assertConfirmed, confirmationPhrase, DeployPlanSchema, GH_PROBLEM_PREFIX, NavetteError, normalizeGitHubRepo, requiresConfirmation } from '@navette/core';
import type { CodeDeployCandidate, DeployPlan, DeployResult, Environment, JobContext, Site } from '@navette/core';
import type { DeployBackend } from '../backends.js';
import { deploySteps } from '../../../shared/deploy.js';
import { int, pick, rng } from './fixtures.js';
import { sleep } from './sleep.js';

export const DEMO_DEPLOY_ENV = 'NAVETTE_DEMO_DEPLOY';

export const DEMO_DEPLOY_SCENARIOS = ['ok', 'dirty', 'behind', 'gh-missing', 'gh-logged-out', 'run-fails', 'no-run'] as const;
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
}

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

  constructor(opts: DemoDeployOptions = {}) {
    this.speed = opts.speed ?? 1;
    this.scenario = opts.scenario ?? (() => demoDeployScenario());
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

    const behind = scenario === 'behind' ? 2 : 0;
    const ahead = scenario === 'behind' ? 0 : scenario === 'dirty' ? 2 : 3;
    const localSha = sha(`${seed}:local`);
    const remoteSha = sha(`${seed}:remote`);
    const first = int(r, 0, SUBJECTS.length - 1);
    const commits = Array.from({ length: ahead }, (_, i) => ({ sha: i === 0 ? localSha : sha(`${seed}:c${i}`), subject: SUBJECTS[(first + i) % SUBJECTS.length]! }));
    const warnings: string[] = [];
    const blockers: string[] = [];
    const dirty = scenario === 'dirty';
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
      workflow: cd.workflow ?? 'deploy.yml',
      warnings,
      blockers,
      requiresConfirmation: needsConfirm,
    };
    if (needsConfirm) plan.confirmationPhrase = confirmationPhrase(site, env);
    return plan;
  }

  async deploy(planInput: DeployPlan, ctx: JobContext, opts: { confirmation?: string; site: Site; env: Environment }): Promise<DeployResult & { demo: true }> {
    const scenario = this.scenario();
    const d = (ms: number) => sleep(ms * this.speed, ctx.signal);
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

    const [push, wait, follow] = deploySteps(plan.branch);
    const r = rng(`${plan.localSha}:run`);
    const runId = 12_000_000_000 + int(r, 0, 999_999_999);
    const url = `https://github.com/${plan.repo}/actions/runs/${runId}`;
    const workflowName = 'Deploy to WP Engine';

    await ctx.step(push!.title, async () => {
      ctx.log('info', `git push origin ${plan.localSha}:refs/heads/${plan.branch} (demo)`, { stream: 'system' });
      ctx.info(`Pushing ${short(plan.localSha)} to ${plan.repo} ${plan.branch} (${plan.ahead} new commit(s))`);
      await d(500);
      ctx.log('info', `To github.com:${plan.repo}.git`, { stream: 'stderr' });
      await d(250);
      const from = plan.remoteSha ? short(plan.remoteSha) : '0000000';
      ctx.log('info', `   ${from}..${short(plan.localSha)}  ${short(plan.localSha)} -> ${plan.branch}`, { stream: 'stderr' });
    });

    await ctx.step(wait!.title, async () => {
      ctx.log('info', `gh run list --repo=${plan.repo} --branch=${plan.branch} --commit=${plan.localSha} --workflow=${plan.workflow ?? 'deploy.yml'} --limit=20 --json databaseId,status,conclusion,url,workflowName,headSha,createdAt`, {
        stream: 'system',
      });
      ctx.info('No run yet: waiting for GitHub Actions to start one');
      await d(600);
      if (scenario === 'no-run') {
        await d(600);
        throw new NavetteError(
          'DEPLOY_NO_RUN',
          `${short(plan.localSha)} was pushed to ${plan.branch}, but no GitHub Actions run of ${plan.workflow ?? 'deploy.yml'} appeared within 120 s: check the workflow and its triggers on GitHub`,
          { details: { pushedSha: plan.localSha, repo: plan.repo, branch: plan.branch } },
        );
      }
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
        details: { url, runId, conclusion: 'failure', failedJobs: ['deploy'], pushedSha: plan.localSha },
      });
    }
    ctx.info(`Deployed ${short(plan.localSha)} (${plan.branch}): ${url}`);
    return { pushedSha: plan.localSha, run: { id: runId, url, status: 'completed', conclusion: 'success', workflow: workflowName }, demo: true };
  }
}
