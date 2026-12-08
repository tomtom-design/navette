/*
 * Git deploy of an environment with `codeDeploy` (WP Engine GitHub Action, wpengine/github-action-wpe-site-deploy):
 *   planDeploy  read-only: local checkout state, `git fetch origin <branch>`, gh availability, confirmation rule,
 *               whether a redeploy (`workflow_dispatch`) is possible;
 *   deploy      a job (kind `site.deploy`, per-site exclusive key):
 *                 1. "Push <branch> to GitHub"         git push origin <sha>:refs/heads/<branch> (fast-forward only, never forced)
 *                    or, redeploy: "Start the workflow"  gh workflow run <workflow> --ref <branch> (local == remote re-checked first)
 *                 2. "Wait for the GitHub Actions run"  gh run list --branch --commit --json ...  (redeploy: --event workflow_dispatch,
 *                                                       a run created after the dispatch)
 *                 3. "Follow the deploy"                gh run view --json status,conclusion,jobs (progress per job)
 *               Each deploy that pushed something or started the workflow appends one sync-history entry (kind `deploy`).
 * Cancelling stops the polling; a running push is never cut silently (it may finish, or is interrupted loudly).
 */
import { z } from 'zod';
import { NavetteError, serializeError } from '../errors.js';
import { CancelledError } from '../jobs/job.js';
import type { Job, JobContext, LogSink } from '../jobs/job.js';
import type { JobManager } from '../jobs/manager.js';
import { defaultDataDir } from '../registry/paths.js';
import { appendSyncHistory, assertConfirmed, confirmationPhrase, requiresConfirmation, siteJobKey } from '../sync/history.js';
import type { SyncHistoryEntry } from '../sync/types.js';
import { isSafeGitBranchName } from '../types/index.js';
import type { Environment, Site } from '../types/index.js';
import type { ExecResult } from '../util/exec.js';
import { newId } from '../util/ids.js';
import { findWorkflowFile, workflowDispatch } from './dispatch.js';
import type { WorkflowFile } from './dispatch.js';
import { checkGh, deployTools, GH_PROBLEM_PREFIX, runGh, runGit } from './git.js';
import type { DeployToolOptions } from './git.js';
import {
  classifyGhFailure,
  describeJob,
  GH_RUN_LIST_FIELDS,
  GH_RUN_VIEW_FIELDS,
  parseGhRunList,
  parseGhRunView,
  pickDeployRun,
  pickDispatchedRun,
  summarizeRun,
} from './gh.js';
import type { DispatchedRunFilter, GhRun, GhRunView } from './gh.js';
import { findDeployCheckouts, findDeployWorkflows, WPE_DEPLOY_ACTION } from './paths.js';
import { normalizeGitHubRepo, sameGitHubRepo } from './repo.js';

export const DEPLOY_JOB_KIND = 'site.deploy';
/** Max commits listed in a plan (`ahead` stays exact). */
export const DEPLOY_MAX_COMMITS = 50;
export const DEPLOY_POLL_INTERVAL_MS = 5_000;
export const DEPLOY_RUN_APPEAR_TIMEOUT_MS = 120_000;
export const DEPLOY_PUSH_TIMEOUT_MS = 600_000;
export const DEPLOY_PUSH_CANCEL_GRACE_MS = 60_000;
/** Clock difference tolerated between this Mac and GitHub when matching the run a redeploy started. */
export const DEPLOY_DISPATCH_CLOCK_SKEW_MS = 30_000;
/** Consecutive failed `gh run view` polls tolerated (network blips) before following fails. */
const MAX_POLL_FAILURES = 5;

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** A workflow file name under `.github/workflows/` (passed to `gh workflow run`: never an option). */
const WORKFLOW_FILE_RE = /^[^-/\s][^/\n]*\.ya?ml$/i;

export interface DeployCommit {
  sha: string;
  subject: string;
}

export type RedeployUnavailableReason = 'no-workflow' | 'no-dispatch' | 'ahead' | 'behind' | 'diverged' | 'dirty' | 'no-remote';

/**
 * Whether the deployed workflow can be started again on the branch as it is on GitHub (`gh workflow run`):
 * only when local == remote (0 ahead, 0 behind), the checkout is clean, and the workflow file declares
 * `on.workflow_dispatch`. When several reasons apply, the workflow ones come first (no-workflow, no-dispatch:
 * a redeploy will not become possible by pushing), then no-remote, diverged, behind, ahead, dirty.
 */
export type DeployRedeploy =
  | { available: true; branch: string; sha: string; subject: string; workflow: string }
  | { available: false; reason: RedeployUnavailableReason; message: string };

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
  /**
   * Redeploy option (`deploy(plan, ctx, { redeploy: true })`). Always set by planDeploy; optional in the type only
   * so plans built elsewhere (demo backends, older callers) still type-check: absent = unavailable.
   */
  redeploy?: DeployRedeploy;
}

export const DeployRedeploySchema = z.discriminatedUnion('available', [
  z.object({
    available: z.literal(true),
    branch: z.string().refine(isSafeGitBranchName, 'invalid branch name'),
    sha: z.string().regex(SHA_RE, 'redeploy.sha must be a full commit id'),
    subject: z.string(),
    workflow: z.string().regex(WORKFLOW_FILE_RE, 'redeploy.workflow must be a workflow file name'),
  }),
  z.object({
    available: z.literal(false),
    reason: z.enum(['no-workflow', 'no-dispatch', 'ahead', 'behind', 'diverged', 'dirty', 'no-remote']),
    message: z.string(),
  }),
]);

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
  redeploy: DeployRedeploySchema.optional(),
});

/** The GitHub Actions run a deploy followed. */
export interface DeployResultRun {
  id: number;
  url: string;
  status: string;
  conclusion: string | null;
  /** Workflow name as GitHub reports it. */
  workflow: string;
}

export type DeployMode = 'push' | 'redeploy';

export interface DeployResult {
  /** The deployed sha (redeploy: the head already on GitHub). */
  pushedSha: string;
  run?: DeployResultRun;
  /** Always set by deploy; optional in the type only so results built elsewhere (demo backends) still type-check. */
  mode?: DeployMode;
  /** Sync-history entry of this deploy (absent for "nothing to deploy", or when the history could not be written). */
  historyId?: string;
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
  /** Start the workflow again on the branch as it is on GitHub (`gh workflow run`) instead of pushing: needs plan.redeploy.available. */
  redeploy?: true;
  /** Navette data dir: the deploy is appended to `<dataDir>/history/<siteId>.jsonl` (default: defaultDataDir()). */
  dataDir?: string;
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
const toolsOf = deployTools;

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
  let workflowFile: WorkflowFile | undefined;
  if (workflow) {
    workflowFile = await findWorkflowFile(checkout.dir, workflow);
  } else {
    const found = await findDeployWorkflows(checkout.dir);
    workflowFile = found[0];
    workflow = workflowFile?.file;
    if (found.length > 1) warnings.push(`Several workflows use ${WPE_DEPLOY_ACTION} (${found.map((w) => w.file).join(', ')}): following ${workflow ?? ''}`);
    if (found.length === 0) {
      warnings.push(`No workflow using ${WPE_DEPLOY_ACTION} found in the checkout's .github/workflows: the run of any workflow for this commit is followed`);
    }
  }
  const redeploy = await redeployOption({
    branch,
    localSha,
    remoteSha,
    ahead,
    behind,
    dirty,
    selector: cd.workflow,
    workflowFile,
    workflowsDir: checkout.path === '.' ? '.github/workflows' : `${checkout.path}/.github/workflows`,
    subject: async () => (await git(['log', '-1', '--format=%s', localSha])).stdout.trim(),
  });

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
  plan.redeploy = redeploy;
  return plan;
}

interface RedeployInputs {
  branch: string;
  localSha: string;
  remoteSha: string | null;
  ahead: number;
  behind: number;
  dirty: boolean;
  /** `codeDeploy.workflow` as configured (file or name), when set. */
  selector: string | undefined;
  workflowFile: WorkflowFile | undefined;
  /** For messages, e.g. `wp-content/themes/acme/.github/workflows`. */
  workflowsDir: string;
  subject: () => Promise<string>;
}

/** See DeployRedeploy (reasons in that order). */
async function redeployOption(i: RedeployInputs): Promise<DeployRedeploy> {
  const no = (reason: RedeployUnavailableReason, message: string): DeployRedeploy => ({ available: false, reason, message });
  const wf = i.workflowFile;
  if (!wf) {
    return i.selector
      ? no('no-workflow', `The workflow "${i.selector}" is not in ${i.workflowsDir}: a redeploy needs its file`)
      : no('no-workflow', `No workflow using ${WPE_DEPLOY_ACTION} in ${i.workflowsDir}: set the workflow of the git deploy to redeploy`);
  }
  if (!WORKFLOW_FILE_RE.test(wf.file)) return no('no-workflow', `The workflow file name "${wf.file}" cannot be started by Navette`);
  const dispatch = workflowDispatch(wf.text);
  if (!dispatch.ok) {
    if (dispatch.why === 'invalid') return no('no-workflow', `${wf.file} is ${dispatch.detail}`);
    if (dispatch.why === 'required-inputs') return no('no-dispatch', `${wf.file}: ${dispatch.detail}: give them defaults to redeploy`);
    return no('no-dispatch', `${wf.file} cannot be started by hand (no workflow_dispatch trigger): add "workflow_dispatch:" under "on:" to redeploy`);
  }
  if (i.remoteSha === null) return no('no-remote', `${i.branch} is not on GitHub yet: deploy pushes it`);
  if (i.ahead > 0 && i.behind > 0) return no('diverged', `Local ${i.branch} and origin/${i.branch} have diverged: merge or rebase, then deploy`);
  if (i.behind > 0) return no('behind', `Local ${i.branch} is ${i.behind} commit(s) behind origin/${i.branch}: pull first`);
  if (i.ahead > 0) return no('ahead', `Local ${i.branch} has ${i.ahead} commit(s) that are not on GitHub: deploy pushes them`);
  if (i.dirty) return no('dirty', 'The checkout has uncommitted changes: commit and deploy them, or discard them, to redeploy');
  return { available: true, branch: i.branch, sha: i.localSha, subject: await i.subject(), workflow: wf.file };
}

// ---------------------------------------------------------------------------
// Deploy
// ---------------------------------------------------------------------------

/**
 * Push the planned commit (or, with `redeploy`, start the workflow again on the branch as it is on GitHub),
 * then follow the GitHub Actions run. Run as a job (see enqueueDeploy).
 */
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
  const mode: DeployMode = opts.redeploy === true ? 'redeploy' : 'push';
  let redeploy: AvailableRedeploy | undefined;
  if (mode === 'redeploy') {
    const r = plan.redeploy;
    if (!r) throw new NavetteError('DEPLOY_REDEPLOY_UNAVAILABLE', 'This deploy plan does not say whether a redeploy is possible: plan again');
    if (!r.available) throw new NavetteError('DEPLOY_REDEPLOY_UNAVAILABLE', `Redeploy unavailable: ${r.message}`, { details: { reason: r.reason } });
    if (r.sha !== plan.localSha || r.branch !== plan.branch || plan.remoteSha !== plan.localSha) {
      throw new NavetteError('SYNC_BAD_REQUEST', 'Invalid deploy plan: the redeploy does not match the planned branch and commit');
    }
    redeploy = r;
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
  const started = new Date();
  // `record` is set once something was pushed (a commit GitHub did not have) or the workflow was started:
  // only then does the deploy go in the history (never for "nothing to deploy" or a refusal).
  const state: DeployState = { record: false, warnings: [] };
  let result: DeployResult;
  try {
    result = await runDeploySteps(plan, ctx, opts, tools, mode, redeploy, state);
  } catch (err) {
    if (state.record) await recordDeploy(plan, ctx, opts, { mode, started, failure: err, ...state });
    throw err;
  }
  if (state.record) {
    const historyId = await recordDeploy(plan, ctx, opts, { mode, started, failure: undefined, ...state });
    if (historyId) result.historyId = historyId;
  }
  return result;
}

type AvailableRedeploy = Extract<DeployRedeploy, { available: true }>;

interface DeployState {
  record: boolean;
  run?: GhRun;
  final?: GhRunView;
  /** Warnings that arose while deploying (kept in the history entry). */
  warnings: string[];
}

async function runDeploySteps(
  plan: DeployPlan,
  ctx: JobContext,
  opts: DeployOptions,
  tools: DeployToolOptions,
  mode: DeployMode,
  redeploy: AvailableRedeploy | undefined,
  state: DeployState,
): Promise<DeployResult> {
  const sha = plan.localSha;
  let ghBin = '';
  let dispatched: { filter: DispatchedRunFilter; workflow: string } | undefined;
  if (redeploy) {
    const start = await ctx.step('Start the workflow', () =>
      startWorkflow(plan, redeploy, ctx, tools, () => {
        state.record = true;
      }),
    );
    ghBin = start.gh;
    dispatched = { filter: start.filter, workflow: redeploy.workflow };
  } else {
    await ctx.step(`Push ${plan.branch} to GitHub`, async () => {
      ghBin = await ghForDeploy(plan, ctx, tools);
      ctx.info(`Pushing ${short(sha)} to ${plan.repo} ${plan.branch} (${plan.ahead} new commit(s))`);
      // A commit GitHub already has: nothing to deploy, only its run is followed (no history entry).
      state.record = plan.remoteSha !== sha;
      await pushFastForward(plan, ctx, tools, opts);
    });
  }
  ctx.throwIfCancelled();

  try {
    const found = await ctx.step('Wait for the GitHub Actions run', () => waitForRun(plan, ghBin, ctx, tools, opts, dispatched));
    state.run = found;
    if (found.headSha !== sha) {
      const w = `Run ${found.databaseId} deploys ${short(found.headSha)}, not ${short(sha)}: ${plan.branch} moved on GitHub meanwhile`;
      ctx.warn(w);
      state.warnings.push(w);
    }
    const final = await ctx.step('Follow the deploy', () => followRun(plan, found, ghBin, ctx, tools, opts));
    state.final = final;
    const url = final.url || found.url;
    if (final.conclusion !== 'success') {
      const { failedJobs } = summarizeRun(final);
      throw new NavetteError(
        'DEPLOY_RUN_FAILED',
        `The GitHub Actions run ended with "${final.conclusion ?? 'unknown'}"${failedJobs.length ? ` (${failedJobs.join(', ')})` : ''}: ${url}`,
        { details: { url, runId: found.databaseId, conclusion: final.conclusion, failedJobs, pushedSha: sha } },
      );
    }
    ctx.info(`${mode === 'redeploy' ? 'Redeployed' : 'Deployed'} ${short(sha)} (${plan.branch}): ${url}`);
    return {
      pushedSha: sha,
      run: { id: found.databaseId, url, status: final.status, conclusion: final.conclusion, workflow: found.workflowName },
      mode,
    };
  } catch (err) {
    if (ctx.signal.aborted) {
      const where = state.run ? ` (${state.run.url})` : '';
      ctx.warn(
        mode === 'redeploy'
          ? `Stopped following the redeploy: the GitHub Actions run of ${short(sha)} continues on GitHub${where}`
          : `Stopped following the deploy: ${short(sha)} is on ${plan.branch} and the GitHub Actions run continues on GitHub${where}`,
      );
    }
    throw err;
  }
}

/** gh, ready to use, and a checkout whose origin is still the planned repo (the plan may come back through IPC). */
async function ghForDeploy(plan: DeployPlan, ctx: JobContext, tools: DeployToolOptions): Promise<string> {
  const gh = await checkGh(tools, ctx.signal);
  if (gh.problem !== undefined) throw new NavetteError('DEPLOY_GH_UNAVAILABLE', gh.problem);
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
  return gh.bin;
}

/** `git rev-parse` of a ref in the checkout (undefined when it does not exist). */
async function revParseIn(plan: DeployPlan, ref: string, ctx: JobContext, tools: DeployToolOptions): Promise<string | undefined> {
  try {
    return (await runGit(plan.checkout, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], tools, { signal: ctx.signal, timeoutMs: 30_000 })).stdout.trim() || undefined;
  } catch (err) {
    if (errorCode(err) === 'EXEC_ABORTED') throw err;
    return undefined;
  }
}

/**
 * Redeploy step 1: re-check that the local branch and GitHub's are still the planned commit, note the runs that
 * already exist, then `gh workflow run <workflow> --ref <branch>`. Returns how to recognize the run it started.
 */
async function startWorkflow(
  plan: DeployPlan,
  redeploy: AvailableRedeploy,
  ctx: JobContext,
  tools: DeployToolOptions,
  markStarted: () => void,
): Promise<{ gh: string; filter: DispatchedRunFilter }> {
  const gh = await ghForDeploy(plan, ctx, tools);
  const sha = plan.localSha;
  const branch = plan.branch;
  const refused = (reason: RedeployUnavailableReason, message: string): NavetteError =>
    new NavetteError('DEPLOY_REDEPLOY_UNAVAILABLE', `Redeploy refused: ${message}`, { details: { reason } });

  // GitHub runs the workflow on the branch as it is there: it must still be the planned (and local) commit.
  let remoteMissing = false;
  try {
    await runGit(plan.checkout, ['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], tools, {
      log: ctx,
      signal: ctx.signal,
      timeoutMs: 120_000,
    });
  } catch (err) {
    if (errorCode(err) === 'EXEC_ABORTED') throw err;
    if (!/couldn't find remote ref/i.test(execOutput(err))) {
      const code = errorCode(err);
      throw new NavetteError(typeof code === 'string' ? code : 'EXEC_NONZERO', `Could not check origin/${branch} before the redeploy: ${firstLine(err)}`, { cause: err });
    }
    remoteMissing = true;
  }
  const remoteNow = remoteMissing ? undefined : await revParseIn(plan, `refs/remotes/origin/${branch}`, ctx, tools);
  const localNow = (await revParseIn(plan, `refs/heads/${branch}`, ctx, tools)) ?? (await revParseIn(plan, 'HEAD', ctx, tools));
  if (!remoteNow) throw refused('no-remote', `${branch} is not on GitHub anymore`);
  if (remoteNow !== sha || localNow !== sha) {
    if (localNow && localNow !== remoteNow) {
      const counts = await runGit(plan.checkout, ['rev-list', '--left-right', '--count', `${remoteNow}...${localNow}`], tools, { signal: ctx.signal, timeoutMs: 30_000 });
      const [behind = 0, ahead = 0] = counts.stdout.trim().split(/\s+/).map((n) => Number(n) || 0);
      const reason: RedeployUnavailableReason = ahead > 0 && behind > 0 ? 'diverged' : behind > 0 ? 'behind' : 'ahead';
      throw refused(reason, `local ${branch} (${short(localNow)}) and origin/${branch} (${short(remoteNow)}) are no longer the same commit: plan again`);
    }
    throw refused('behind', `${branch} moved to ${short(remoteNow)} since the plan (${short(sha)}): plan again`);
  }

  // Runs that already exist are never taken for the one this dispatch starts.
  const known = new Set<number>();
  try {
    const listed = await runGh(gh, dispatchRunListArgs(plan, redeploy.workflow), tools, { log: ctx, signal: ctx.signal });
    for (const r of parseGhRunList(listed.stdout)) known.add(r.databaseId);
  } catch (err) {
    if (ctx.signal.aborted || errorCode(err) === 'EXEC_ABORTED') throw err;
    ctx.warn(`gh run list failed: ${firstLine(err)} (the new run is recognized by its start time only)`);
  }

  const since = Date.now() - DEPLOY_DISPATCH_CLOCK_SKEW_MS;
  ctx.info(`Starting ${redeploy.workflow} on ${plan.repo} ${branch} (${short(sha)} ${redeploy.subject})`);
  markStarted();
  let out: ExecResult;
  try {
    out = await runGh(gh, ['workflow', 'run', redeploy.workflow, `--ref=${branch}`, `--repo=${plan.repo}`], tools, { log: ctx, signal: ctx.signal });
  } catch (err) {
    if (ctx.signal.aborted || errorCode(err) === 'EXEC_ABORTED') throw err;
    if (/workflow_dispatch/i.test(execOutput(err))) {
      throw new NavetteError('DEPLOY_REDEPLOY_UNAVAILABLE', `GitHub refused to start ${redeploy.workflow}: it has no workflow_dispatch trigger on GitHub`, {
        cause: err,
        details: { reason: 'no-dispatch' },
      });
    }
    const problem = classifyGhFailure(err, { command: 'gh workflow run', repo: plan.repo, workflow: redeploy.workflow });
    throw new NavetteError(problem.code, `Could not start ${redeploy.workflow}: ${problem.message}`, { cause: err });
  }
  // Recent gh versions print the URL of the run they started: then it is that one.
  const printed = /\/actions\/runs\/(\d+)/.exec(`${out.stdout}\n${out.stderr}`);
  return { gh, filter: { since, known, sha, ...(printed ? { runId: Number(printed[1]) } : {}) } };
}

function dispatchRunListArgs(plan: DeployPlan, workflow: string): string[] {
  return ['run', 'list', `--repo=${plan.repo}`, `--branch=${plan.branch}`, `--workflow=${workflow}`, '--event=workflow_dispatch', '--limit=20', '--json', GH_RUN_LIST_FIELDS];
}

/** Appends the deploy to the sync history (never fails the deploy). Returns the entry id when written. */
async function recordDeploy(
  plan: DeployPlan,
  ctx: JobContext,
  opts: DeployOptions,
  r: { mode: DeployMode; started: Date; failure: unknown; run?: GhRun; final?: GhRunView; warnings: string[] },
): Promise<string | undefined> {
  const historyId = newId('deploy');
  const ended = new Date();
  const deployInfo: NonNullable<SyncHistoryEntry['deploy']> = {
    method: 'git',
    mode: r.mode,
    repo: plan.repo,
    branch: plan.branch,
    fromSha: r.mode === 'redeploy' ? null : plan.remoteSha,
    sha: plan.localSha,
  };
  if (r.run) {
    deployInfo.runId = r.run.databaseId;
    deployInfo.runUrl = r.final?.url || r.run.url;
    if (r.final) deployInfo.conclusion = r.final.conclusion;
  }
  const entry: SyncHistoryEntry = {
    id: historyId,
    planId: historyId, // a deploy plan has no id of its own
    jobId: ctx.jobId,
    siteId: plan.siteId,
    siteSlug: opts.site?.slug ?? plan.siteId,
    envId: plan.envId,
    envName: opts.env?.name ?? plan.envId,
    direction: 'push',
    kind: 'deploy',
    status: r.failure === undefined ? 'succeeded' : ctx.signal.aborted ? 'cancelled' : 'failed',
    startedAt: r.started.toISOString(),
    endedAt: ended.toISOString(),
    durationMs: ended.getTime() - r.started.getTime(),
    backups: [],
    warnings: [...(r.mode === 'push' ? plan.warnings : []), ...r.warnings],
    deploy: deployInfo,
  };
  if (r.failure !== undefined) {
    const e = serializeError(r.failure);
    entry.error = { message: e.message, ...(e.code ? { code: e.code } : {}) };
  }
  try {
    await appendSyncHistory(opts.dataDir ?? defaultDataDir(), entry);
    return historyId;
  } catch (err) {
    ctx.warn(`Could not write the deploy to the sync history: ${firstLine(err)}`);
    return undefined;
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

/** The run of the pushed commit, or (redeploy, `dispatched`) the workflow_dispatch run started after the dispatch. */
async function waitForRun(
  plan: DeployPlan,
  gh: string,
  ctx: JobContext,
  tools: DeployToolOptions,
  opts: DeployOptions,
  dispatched?: { filter: DispatchedRunFilter; workflow: string },
): Promise<GhRun> {
  const args = dispatched
    ? dispatchRunListArgs(plan, dispatched.workflow)
    : [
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
      const runs = parseGhRunList(res.stdout);
      const run = dispatched ? pickDispatchedRun(runs, dispatched.filter) : pickDeployRun(runs, plan.localSha);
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
      const details = { pushedSha: plan.localSha, repo: plan.repo, branch: plan.branch, ...(lastError ? { lastError: firstLine(lastError) } : {}) };
      const within = `within ${Math.round(timeout / 1000)} s`;
      throw dispatched
        ? new NavetteError(
            'DEPLOY_NO_RUN',
            `${dispatched.workflow} was started on ${plan.branch}, but no workflow_dispatch run appeared ${within}: check GitHub Actions`,
            { details: { ...details, mode: 'redeploy' } },
          )
        : new NavetteError(
            'DEPLOY_NO_RUN',
            `${short(plan.localSha)} was pushed to ${plan.branch}, but no GitHub Actions run${plan.workflow ? ` of ${plan.workflow}` : ''} appeared ${within}: check the workflow and its triggers on GitHub`,
            { details },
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
  const mode: DeployMode = opts.redeploy === true ? 'redeploy' : 'push';
  return jobs.enqueue(DEPLOY_JOB_KIND, (ctx) => deploy(plan, ctx, opts), {
    title: `${mode === 'redeploy' ? 'Redeploy' : 'Deploy'} ${plan.branch} to ${opts.env?.name ?? plan.envId}`,
    exclusiveKey: siteJobKey(plan.siteId),
    meta: { siteId: plan.siteId, envId: plan.envId, repo: plan.repo, branch: plan.branch, sha: plan.localSha, mode },
  });
}
