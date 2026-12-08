/*
 * Git deploy of an environment with `codeDeploy` (WP Engine GitHub Action, wpengine/github-action-wpe-site-deploy):
 *   planDeploy  read-only: local checkout state, `git fetch origin <branch>`, gh availability, confirmation rule;
 *   deploy      a job (kind `site.deploy`, per-site exclusive key):
 *                 1. "Push <branch> to GitHub"         git push origin <sha>:refs/heads/<branch> (fast-forward only, never forced)
 *                 2. "Wait for the GitHub Actions run"  gh run list --branch --commit --json ...
 *                 3. "Follow the deploy"                gh run view --json status,conclusion,jobs (progress per job)
 * Cancelling stops the polling; a running push is never cut silently (it may finish, or is interrupted loudly).
 */
import { z } from 'zod';
import { NavetteError } from '../errors.js';
import { CancelledError } from '../jobs/job.js';
import type { Job, JobContext, LogSink } from '../jobs/job.js';
import type { JobManager } from '../jobs/manager.js';
import { assertConfirmed, confirmationPhrase, requiresConfirmation, siteJobKey } from '../sync/history.js';
import { isSafeGitBranchName } from '../types/index.js';
import type { Environment, Site } from '../types/index.js';
import type { ExecResult } from '../util/exec.js';
import { checkGh, GH_PROBLEM_PREFIX, runGh, runGit } from './git.js';
import type { DeployToolOptions } from './git.js';
import { describeJob, GH_RUN_LIST_FIELDS, GH_RUN_VIEW_FIELDS, parseGhRunList, parseGhRunView, pickDeployRun, summarizeRun } from './gh.js';
import type { GhRun, GhRunView } from './gh.js';
import { findDeployCheckouts, findDeployWorkflows, WPE_DEPLOY_ACTION } from './paths.js';
import { normalizeGitHubRepo, sameGitHubRepo } from './repo.js';

export const DEPLOY_JOB_KIND = 'site.deploy';
/** Max commits listed in a plan (`ahead` stays exact). */
export const DEPLOY_MAX_COMMITS = 50;
export const DEPLOY_POLL_INTERVAL_MS = 5_000;
export const DEPLOY_RUN_APPEAR_TIMEOUT_MS = 120_000;
export const DEPLOY_PUSH_TIMEOUT_MS = 600_000;
export const DEPLOY_PUSH_CANCEL_GRACE_MS = 60_000;
/** Consecutive failed `gh run view` polls tolerated (network blips) before following fails. */
const MAX_POLL_FAILURES = 5;

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface DeployCommit {
  sha: string;
  subject: string;
}

export interface DeployPlan {
  siteId: string;
  envId: string;
  /** GitHub repository, `owner/name`. */
  repo: string;
  branch: string;
  /** Local repo path (working tree the push is made from). */
  checkout: string;
  localSha: string;
  /** origin/<branch> after fetch; null when the branch does not exist on GitHub (yet). */
  remoteSha: string | null;
  ahead: number;
  behind: number;
  /** Uncommitted changes in the checkout (not deployed). */
  dirty: boolean;
  /** What will be deployed, newest first (capped at DEPLOY_MAX_COMMITS). */
  commits: DeployCommit[];
  workflow?: string;
  warnings: string[];
  /** E.g. behind > 0 (no force push ever), gh not installed / not logged in. */
  blockers: string[];
  requiresConfirmation: boolean;
  /** Same rule as sync pushes: WP Engine install name, else the site slug. */
  confirmationPhrase?: string;
}

/** Validates a plan coming back from a caller (IPC) before anything is pushed. */
export const DeployPlanSchema = z.object({
  siteId: z.string().min(1),
  envId: z.string().min(1),
  repo: z.string().refine((r) => normalizeGitHubRepo(r) === r, 'repo must be owner/name'),
  branch: z.string().refine(isSafeGitBranchName, 'invalid branch name'),
  checkout: z.string().refine((p) => p.startsWith('/'), 'checkout must be an absolute path'),
  localSha: z.string().regex(SHA_RE, 'localSha must be a full commit id'),
  remoteSha: z.string().regex(SHA_RE, 'remoteSha must be a full commit id').nullable(),
  ahead: z.number().int().min(0),
  behind: z.number().int().min(0),
  dirty: z.boolean(),
  commits: z.array(z.object({ sha: z.string(), subject: z.string() })),
  workflow: z.string().min(1).optional(),
  warnings: z.array(z.string()),
  blockers: z.array(z.string()),
  requiresConfirmation: z.boolean(),
  confirmationPhrase: z.string().optional(),
});

export interface DeployRun {
  id: number;
  url: string;
  status: string;
  conclusion: string | null;
  /** Workflow name as GitHub reports it. */
  workflow: string;
}

export interface DeployResult {
  pushedSha: string;
  run?: DeployRun;
}

export interface PlanDeployOptions extends DeployToolOptions {
  /** Run `git fetch origin <branch>` first (default true; read-only for the remote). */
  fetch?: boolean;
  maxCommits?: number;
  log?: LogSink;
  signal?: AbortSignal;
}

export interface DeployOptions extends DeployToolOptions {
  /** Typed confirmation phrase (protected environments). */
  confirmation?: string;
  /** Live site / environment: when given, protection and settings are re-checked against them (never trust a plan to lower them). */
  site?: Site;
  env?: Environment;
  pollIntervalMs?: number;
  /** How long the run may take to appear after the push (then DEPLOY_NO_RUN). */
  runAppearTimeoutMs?: number;
  pushTimeoutMs?: number;
  /** After a cancel, how long a running push may still finish before it is interrupted (and reported). */
  pushCancelGraceMs?: number;
}

const short = (sha: string): string => sha.slice(0, 7);

function toolsOf(opts: DeployToolOptions): DeployToolOptions {
  const t: DeployToolOptions = {};
  if (opts.processEnv) t.processEnv = opts.processEnv;
  if (opts.git) t.git = opts.git;
  if (opts.gh) t.gh = opts.gh;
  if (opts.fallbackDirs) t.fallbackDirs = opts.fallbackDirs;
  return t;
}

function errorCode(err: unknown): unknown {
  return (err as { code?: unknown }).code;
}

function firstLine(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split('\n')[0] ?? '';
}

function execOutput(err: unknown): string {
  const r = (err as { result?: ExecResult }).result;
  return `${r?.stderr ?? ''}\n${r?.stdout ?? ''}\n${err instanceof Error ? err.message : ''}`;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new CancelledError();
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError(signal));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

/** Read-only deploy plan: nothing is pushed (only `git fetch origin <branch>`, which is skippable). */
export async function planDeploy(site: Site, env: Environment, opts: PlanDeployOptions = {}): Promise<DeployPlan> {
  const cd = env.codeDeploy;
  if (!cd) throw new NavetteError('DEPLOY_NO_CHECKOUT', `Environment "${env.name}" is not deployed with git (no code deploy settings)`);
  const repo = normalizeGitHubRepo(cd.repo);
  if (!repo) throw new NavetteError('DEPLOY_NO_CHECKOUT', `"${cd.repo}" is not a GitHub repository (expected owner/name)`);
  const branch = cd.branch;
  if (!isSafeGitBranchName(branch)) throw new NavetteError('SYNC_BAD_REQUEST', `Invalid branch name "${branch}"`);
  const tools = toolsOf(opts);
  const run = { ...(opts.log ? { log: opts.log } : {}), ...(opts.signal ? { signal: opts.signal } : {}) };

  const checkouts = await findDeployCheckouts(site.docroot, cd, { ...tools, ...run });
  const checkout = checkouts[0];
  if (!checkout) {
    const where = cd.paths?.length ? cd.paths.join(', ') : 'the docroot, wp-content/themes/*, wp-content/plugins/*';
    throw new NavetteError('DEPLOY_NO_CHECKOUT', `No git checkout of ${repo} found under ${site.docroot} (looked at ${where})`, {
      details: { repo, docroot: site.docroot },
    });
  }
  const warnings: string[] = [];
  const blockers: string[] = [];
  if (checkouts.length > 1) {
    warnings.push(`Several checkouts of ${repo} found (${checkouts.map((c) => c.path).join(', ')}): deploying from ${checkout.path}`);
  }
  const git = (args: readonly string[], timeoutMs?: number): Promise<ExecResult> =>
    runGit(checkout.dir, args, tools, { ...run, ...(timeoutMs ? { timeoutMs } : {}) });
  const revParse = async (ref: string): Promise<string | undefined> => {
    try {
      return (await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).stdout.trim() || undefined;
    } catch (err) {
      if (errorCode(err) === 'EXEC_ABORTED') throw err;
      return undefined;
    }
  };

  let current: string | undefined;
  try {
    current = (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim() || undefined;
  } catch (err) {
    if (errorCode(err) === 'EXEC_ABORTED') throw err;
    current = undefined; // detached HEAD
  }
  const onWhat = current ? `branch ${current}` : 'a detached HEAD';
  let localSha = await revParse(`refs/heads/${branch}`);
  if (localSha) {
    if (current !== branch) warnings.push(`The checkout is on ${onWhat}: the local ${branch} branch (${short(localSha)}) is deployed`);
  } else {
    localSha = await revParse('HEAD');
    if (!localSha) throw new NavetteError('DEPLOY_NO_CHECKOUT', `The checkout ${checkout.dir} has no commits yet`);
    warnings.push(`There is no local ${branch} branch: the checked-out ${onWhat} (${short(localSha)}) is deployed to ${branch}`);
  }

  let remoteMissing = false;
  let fetched = false;
  if (opts.fetch !== false) {
    try {
      // `+` lets the LOCAL remote-tracking ref follow the remote, as a plain `git fetch` does. Nothing is pushed.
      await git(['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], 120_000);
      fetched = true;
    } catch (err) {
      if (errorCode(err) === 'EXEC_ABORTED') throw err;
      if (/couldn't find remote ref/i.test(execOutput(err))) remoteMissing = true;
      else warnings.push(`Could not fetch origin (${firstLine(err)}): using the last known origin/${branch}`);
    }
  }
  const remoteSha = remoteMissing ? null : ((await revParse(`refs/remotes/origin/${branch}`)) ?? null);

  let ahead: number;
  let behind = 0;
  if (remoteSha) {
    const [b, a] = (await git(['rev-list', '--left-right', '--count', `${remoteSha}...${localSha}`])).stdout.trim().split(/\s+/);
    behind = Number(b) || 0;
    ahead = Number(a) || 0;
  } else {
    ahead = Number((await git(['rev-list', '--count', localSha, '--not', '--remotes=origin'])).stdout.trim()) || 0;
    warnings.push(
      remoteMissing || fetched
        ? `${branch} does not exist on GitHub yet: the push creates it`
        : `origin/${branch} is unknown (not fetched): the push creates it if it does not exist`,
    );
  }
  const range = remoteSha ? [`${remoteSha}..${localSha}`] : [localSha, '--not', '--remotes=origin'];
  const max = opts.maxCommits ?? DEPLOY_MAX_COMMITS;
  const commits: DeployCommit[] = (await git(['log', `--max-count=${max}`, '--format=%H%x1f%s', ...range])).stdout
    .split('\n')
    .filter((l) => l.includes('\x1f'))
    .map((l) => {
      const [sha = '', subject = ''] = l.split('\x1f');
      return { sha, subject };
    });

  const dirty = (await git(['status', '--porcelain'])).stdout.trim() !== '';
  if (dirty) warnings.push(`${checkout.path === '.' ? 'The site repo' : checkout.path} has uncommitted changes: they are NOT deployed (only commits are)`);

  if (behind > 0) {
    blockers.push(
      ahead > 0
        ? `Local ${branch} and origin/${branch} have diverged (${ahead} ahead, ${behind} behind): merge or rebase first (Navette never force-pushes)`
        : `Local ${branch} is ${behind} commit(s) behind origin/${branch}: pull first (Navette never force-pushes)`,
    );
  } else if (remoteSha && ahead === 0) {
    warnings.push(`origin/${branch} is already at ${short(localSha)}: nothing new to push (the deploy follows the run of this commit)`);
  }

  let workflow = cd.workflow;
  if (!workflow) {
    const found = await findDeployWorkflows(checkout.dir);
    workflow = found[0]?.file;
    if (found.length > 1) warnings.push(`Several workflows use ${WPE_DEPLOY_ACTION} (${found.map((w) => w.file).join(', ')}): following ${workflow ?? ''}`);
    if (found.length === 0) {
      warnings.push(`No workflow using ${WPE_DEPLOY_ACTION} found in the checkout's .github/workflows: the run of any workflow for this commit is followed`);
    }
  }

  const gh = await checkGh(tools, opts.signal);
  if (gh.problem) blockers.push(gh.problem);

  const needsConfirm = requiresConfirmation('push', env);
  const plan: DeployPlan = {
    siteId: site.id,
    envId: env.id,
    repo,
    branch,
    checkout: checkout.dir,
    localSha,
    remoteSha,
    ahead,
    behind,
    dirty,
    commits,
    warnings,
    blockers,
    requiresConfirmation: needsConfirm,
  };
  if (workflow) plan.workflow = workflow;
  if (needsConfirm) plan.confirmationPhrase = confirmationPhrase(site, env);
  return plan;
}

// ---------------------------------------------------------------------------
// Deploy
// ---------------------------------------------------------------------------

/** Push the planned commit, then follow the GitHub Actions run it triggers. Run as a job (see enqueueDeploy). */
export async function deploy(planInput: DeployPlan, ctx: JobContext, opts: DeployOptions = {}): Promise<DeployResult> {
  const parsed = DeployPlanSchema.safeParse(planInput);
  if (!parsed.success) {
    throw new NavetteError('SYNC_BAD_REQUEST', `Invalid deploy plan: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  const plan = parsed.data;
  const { site, env } = opts;
  if ((site && site.id !== plan.siteId) || (env && env.id !== plan.envId)) {
    throw new NavetteError('SYNC_BAD_REQUEST', 'Deploy plan does not match this site/environment');
  }
  if (env) {
    const cd = env.codeDeploy;
    if (!cd || normalizeGitHubRepo(cd.repo)?.toLowerCase() !== plan.repo.toLowerCase() || cd.branch !== plan.branch) {
      throw new NavetteError('SYNC_BAD_REQUEST', `The git deploy settings of "${env.name}" changed since the plan: plan again`);
    }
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
  // Same rule as sync: recomputed from the live environment when given (a plan can never lower protection).
  const mustConfirm = plan.requiresConfirmation || (env ? requiresConfirmation('push', env) : false);
  const phrase = site && env ? confirmationPhrase(site, env) : plan.confirmationPhrase;
  assertConfirmed({ requiresConfirmation: mustConfirm, confirmationPhrase: phrase, env: { name: env?.name ?? plan.envId } }, opts.confirmation);

  const tools = toolsOf(opts);
  const sha = plan.localSha;
  let ghBin = '';
  await ctx.step(`Push ${plan.branch} to GitHub`, async () => {
    const gh = await checkGh(tools, ctx.signal);
    if (gh.problem !== undefined) throw new NavetteError('DEPLOY_GH_UNAVAILABLE', gh.problem);
    ghBin = gh.bin;
    // The plan may come back through IPC: push only from a checkout whose origin is still the planned repo.
    const origin = await runGit(plan.checkout, ['config', '--get', 'remote.origin.url'], tools, { signal: ctx.signal, timeoutMs: 30_000 }).then(
      (r) => r.stdout.trim(),
      (err: unknown) => {
        if (errorCode(err) === 'EXEC_ABORTED') throw err;
        return '';
      },
    );
    if (!sameGitHubRepo(origin, plan.repo)) {
      throw new NavetteError('DEPLOY_NO_CHECKOUT', `${plan.checkout} is not a checkout of ${plan.repo} (origin: ${origin || 'none'}): plan again`);
    }
    ctx.info(`Pushing ${short(sha)} to ${plan.repo} ${plan.branch} (${plan.ahead} new commit(s))`);
    await pushFastForward(plan, ctx, tools, opts);
  });
  ctx.throwIfCancelled();

  let run: GhRun | undefined;
  try {
    run = await ctx.step('Wait for the GitHub Actions run', () => waitForRun(plan, ghBin, ctx, tools, opts));
    const found = run;
    const final = await ctx.step('Follow the deploy', () => followRun(plan, found, ghBin, ctx, tools, opts));
    const url = final.url || found.url;
    const result: DeployResult = {
      pushedSha: sha,
      run: { id: found.databaseId, url, status: final.status, conclusion: final.conclusion, workflow: found.workflowName },
    };
    if (final.conclusion !== 'success') {
      const { failedJobs } = summarizeRun(final);
      throw new NavetteError(
        'DEPLOY_RUN_FAILED',
        `The GitHub Actions run ended with "${final.conclusion ?? 'unknown'}"${failedJobs.length ? ` (${failedJobs.join(', ')})` : ''}: ${url}`,
        { details: { url, runId: found.databaseId, conclusion: final.conclusion, failedJobs, pushedSha: sha } },
      );
    }
    ctx.info(`Deployed ${short(sha)} (${plan.branch}): ${url}`);
    return result;
  } catch (err) {
    if (ctx.signal.aborted) {
      ctx.warn(
        `Stopped following the deploy: ${short(sha)} is on ${plan.branch} and the GitHub Actions run continues on GitHub${run ? ` (${run.url})` : ''}`,
      );
    }
    throw err;
  }
}

/** `git push origin <sha>:refs/heads/<branch>`: fast-forward only (never forced), never cut silently by a cancel. */
async function pushFastForward(plan: DeployPlan, ctx: JobContext, tools: DeployToolOptions, opts: DeployOptions): Promise<void> {
  const controller = new AbortController();
  const grace = opts.pushCancelGraceMs ?? DEPLOY_PUSH_CANCEL_GRACE_MS;
  let graceTimer: NodeJS.Timeout | undefined;
  const onCancel = (): void => {
    ctx.warn(`Cancel requested during the push: letting it finish (up to ${Math.round(grace / 1000)} s)`);
    graceTimer = setTimeout(() => {
      ctx.error('The push is still running after the cancel: interrupting it');
      controller.abort();
    }, grace);
  };
  ctx.signal.addEventListener('abort', onCancel, { once: true });
  try {
    await runGit(plan.checkout, ['push', 'origin', `${plan.localSha}:refs/heads/${plan.branch}`], tools, {
      log: ctx,
      signal: controller.signal,
      timeoutMs: opts.pushTimeoutMs ?? DEPLOY_PUSH_TIMEOUT_MS,
      stdoutLevel: 'info',
      stderrLevel: 'info',
      killProcessGroup: true,
    });
  } catch (err) {
    const code = errorCode(err);
    const check = `it may or may not have reached GitHub: check origin/${plan.branch} before deploying again`;
    if (code === 'EXEC_ABORTED') throw new CancelledError(`The push was interrupted after a cancel: ${check}`);
    if (code === 'EXEC_TIMEOUT') throw new NavetteError('EXEC_TIMEOUT', `The push timed out: ${check}`, { cause: err });
    if (/\[rejected\]|non-fast-forward|\(fetch first\)/i.test(execOutput(err))) {
      throw new NavetteError(
        'DEPLOY_NOT_FAST_FORWARD',
        `GitHub refused the push of ${short(plan.localSha)} to ${plan.branch}: not a fast-forward (origin/${plan.branch} has commits this deploy does not contain). Pull and merge first: Navette never force-pushes`,
        { cause: err, details: { branch: plan.branch, sha: plan.localSha } },
      );
    }
    throw err;
  } finally {
    ctx.signal.removeEventListener('abort', onCancel);
    if (graceTimer) clearTimeout(graceTimer);
  }
  if (ctx.signal.aborted) {
    ctx.warn(`The push finished after the cancel: ${short(plan.localSha)} is on ${plan.branch} and GitHub Actions deploys it; only following the run is cancelled`);
  }
}

async function waitForRun(plan: DeployPlan, gh: string, ctx: JobContext, tools: DeployToolOptions, opts: DeployOptions): Promise<GhRun> {
  const args = [
    'run',
    'list',
    `--repo=${plan.repo}`,
    `--branch=${plan.branch}`,
    `--commit=${plan.localSha}`,
    ...(plan.workflow ? [`--workflow=${plan.workflow}`] : []),
    '--limit=20',
    '--json',
    GH_RUN_LIST_FIELDS,
  ];
  const timeout = opts.runAppearTimeoutMs ?? DEPLOY_RUN_APPEAR_TIMEOUT_MS;
  const deadline = Date.now() + timeout;
  let lastError: unknown;
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await runGh(gh, args, tools, { log: ctx, signal: ctx.signal, logCommand: attempt === 0 });
      const run = pickDeployRun(parseGhRunList(res.stdout), plan.localSha);
      if (run) {
        ctx.info(`Run ${run.databaseId} (${run.workflowName || 'workflow'}): ${run.status} ${run.url}`);
        return run;
      }
      if (attempt === 0) ctx.info('No run yet: waiting for GitHub Actions to start one');
    } catch (err) {
      if (ctx.signal.aborted || errorCode(err) === 'EXEC_ABORTED') throw err;
      lastError = err;
      ctx.warn(`gh run list failed: ${firstLine(err)}`);
    }
    if (Date.now() >= deadline) {
      throw new NavetteError(
        'DEPLOY_NO_RUN',
        `${short(plan.localSha)} was pushed to ${plan.branch}, but no GitHub Actions run${plan.workflow ? ` of ${plan.workflow}` : ''} appeared within ${Math.round(timeout / 1000)} s: check the workflow and its triggers on GitHub`,
        { details: { pushedSha: plan.localSha, repo: plan.repo, branch: plan.branch, ...(lastError ? { lastError: firstLine(lastError) } : {}) } },
      );
    }
    await sleep(opts.pollIntervalMs ?? DEPLOY_POLL_INTERVAL_MS, ctx.signal);
  }
}

async function followRun(plan: DeployPlan, run: GhRun, gh: string, ctx: JobContext, tools: DeployToolOptions, opts: DeployOptions): Promise<GhRunView> {
  const args = ['run', 'view', String(run.databaseId), `--repo=${plan.repo}`, '--json', GH_RUN_VIEW_FIELDS];
  const seen = new Map<string, string>();
  let runState = '';
  let failures = 0;
  for (let attempt = 0; ; attempt++) {
    let view: GhRunView | undefined;
    try {
      view = parseGhRunView((await runGh(gh, args, tools, { log: ctx, signal: ctx.signal, logCommand: attempt === 0 })).stdout);
      failures = 0;
    } catch (err) {
      if (ctx.signal.aborted || errorCode(err) === 'EXEC_ABORTED') throw err;
      if (++failures >= MAX_POLL_FAILURES) throw err;
      ctx.warn(`gh run view failed (${failures}/${MAX_POLL_FAILURES}): ${firstLine(err)}`);
    }
    if (view) {
      const state = view.status === 'completed' ? `completed (${view.conclusion ?? 'unknown'})` : view.status;
      if (state !== runState) {
        runState = state;
        ctx.info(`Run ${run.databaseId}: ${state}`);
      }
      for (const job of view.jobs) {
        const key = String(job.databaseId ?? job.name);
        const desc = describeJob(job);
        if (seen.get(key) !== desc) {
          seen.set(key, desc);
          ctx.info(`Job ${job.name}: ${desc}`);
        }
      }
      const summary = summarizeRun(view);
      ctx.progress(summary.completedJobs, summary.totalJobs > 0 ? summary.totalJobs : undefined, { unit: 'jobs', message: summary.message });
      if (view.status === 'completed') return view;
    }
    await sleep(opts.pollIntervalMs ?? DEPLOY_POLL_INTERVAL_MS, ctx.signal);
  }
}

/** Queue a deploy on a JobManager (kind `site.deploy`, same exclusive key as every other operation on the site). */
export function enqueueDeploy(jobs: JobManager, plan: DeployPlan, opts: DeployOptions = {}): Job<DeployResult> {
  return jobs.enqueue(DEPLOY_JOB_KIND, (ctx) => deploy(plan, ctx, opts), {
    title: `Deploy ${plan.branch} to ${opts.env?.name ?? plan.envId}`,
    exclusiveKey: siteJobKey(plan.siteId),
    meta: { siteId: plan.siteId, envId: plan.envId, repo: plan.repo, branch: plan.branch, sha: plan.localSha },
  });
}
