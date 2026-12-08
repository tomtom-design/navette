/*
 * Recent GitHub Actions runs of an environment's deploy workflow on its branch (read-only, via gh), whoever
 * started them: Navette, a `git push` from a terminal, a manual run on GitHub.
 *   gh run list --repo <repo> --branch <branch> --workflow <workflow> --limit <n> --json <GH_RUN_HISTORY_FIELDS>
 * Never throws for gh problems: they come back as `error` (typed code, short human message).
 */
import { isSafeGitBranchName } from '../types/index.js';
import type { Environment, Site } from '../types/index.js';
import { checkGh, deployTools, runGh } from './git.js';
import type { DeployToolOptions } from './git.js';
import { classifyGhFailure, GH_RUN_HISTORY_FIELDS, parseGhRunHistory } from './gh.js';
import type { GhProblemCode, GhRunHistory } from './gh.js';
import { findDeployCheckouts, findDeployWorkflows, WPE_DEPLOY_ACTION } from './paths.js';
import { normalizeGitHubRepo } from './repo.js';

export const DEPLOY_RUNS_DEFAULT_LIMIT = 10;
export const DEPLOY_RUNS_MAX_LIMIT = 100;

/** A GitHub Actions run of the deploy workflow. */
export interface DeployRun {
  id: number;
  /** Workflow name as GitHub reports it. */
  workflow: string;
  /** Head commit of the run. */
  sha: string;
  /** Run title (usually the commit subject, or the workflow name for manual runs). */
  title: string;
  /** What started it: push, workflow_dispatch, ... */
  event: string;
  status: string;
  conclusion: string | null;
  startedAt: string;
  /** When it completed (null while it runs). */
  finishedAt: string | null;
  url: string;
}

export type DeployRunsErrorCode = GhProblemCode | 'DEPLOY_NO_CODE_DEPLOY';

export interface DeployRunsResult {
  runs: DeployRun[];
  error?: { code: DeployRunsErrorCode; message: string };
}

export interface ListDeployRunsOptions extends DeployToolOptions {
  /** Most recent runs returned (default 10, at most 100). */
  limit?: number;
  signal?: AbortSignal;
}

const isAbort = (err: unknown): boolean => (err as { code?: unknown }).code === 'EXEC_ABORTED';

function toDeployRun(r: GhRunHistory): DeployRun {
  return {
    id: r.databaseId,
    workflow: r.workflowName,
    sha: r.headSha,
    title: r.displayTitle,
    event: r.event,
    status: r.status,
    conclusion: r.conclusion,
    startedAt: r.startedAt ?? r.createdAt,
    finishedAt: r.status === 'completed' ? (r.updatedAt ?? null) : null,
    url: r.url,
  };
}

/** The deploy workflow: as configured, else the checkout's workflow using the WP Engine action. */
async function deployWorkflow(site: Site, cd: NonNullable<Environment['codeDeploy']>, opts: ListDeployRunsOptions): Promise<string | undefined> {
  if (cd.workflow) return cd.workflow;
  try {
    for (const checkout of await findDeployCheckouts(site.docroot, cd, { ...deployTools(opts), ...(opts.signal ? { signal: opts.signal } : {}) })) {
      const found = await findDeployWorkflows(checkout.dir);
      if (found[0]) return found[0].file;
    }
  } catch (err) {
    if (isAbort(err)) throw err;
  }
  return undefined;
}

/** Recent runs of the environment's deploy workflow on its branch, newest first (read-only). */
export async function listDeployRuns(site: Site, env: Environment, opts: ListDeployRunsOptions = {}): Promise<DeployRunsResult> {
  const fail = (code: DeployRunsErrorCode, message: string): DeployRunsResult => ({ runs: [], error: { code, message } });
  const cd = env.codeDeploy;
  if (!cd) return fail('DEPLOY_NO_CODE_DEPLOY', `"${env.name}" is not deployed with git (no code deploy settings)`);
  const repo = normalizeGitHubRepo(cd.repo);
  if (!repo) return fail('DEPLOY_NO_CODE_DEPLOY', `"${cd.repo}" is not a GitHub repository (expected owner/name)`);
  if (!isSafeGitBranchName(cd.branch)) return fail('DEPLOY_NO_CODE_DEPLOY', `Invalid branch name "${cd.branch}"`);

  const workflow = await deployWorkflow(site, cd, opts);
  if (!workflow) {
    return fail('DEPLOY_NO_WORKFLOW', `No workflow set for the git deploy of "${env.name}", and no workflow using ${WPE_DEPLOY_ACTION} found in its checkout`);
  }
  const tools = deployTools(opts);
  const gh = await checkGh(tools, opts.signal);
  if (gh.problem !== undefined) return fail('DEPLOY_GH_UNAVAILABLE', gh.problem);

  const requested = opts.limit ?? DEPLOY_RUNS_DEFAULT_LIMIT;
  const limit = Number.isFinite(requested) ? Math.min(Math.max(Math.floor(requested), 1), DEPLOY_RUNS_MAX_LIMIT) : DEPLOY_RUNS_DEFAULT_LIMIT;
  const run = { ...(opts.signal ? { signal: opts.signal } : {}), timeoutMs: 30_000 };
  try {
    const res = await runGh(gh.bin, ['run', 'list', `--repo=${repo}`, `--branch=${cd.branch}`, `--workflow=${workflow}`, `--limit=${limit}`, '--json', GH_RUN_HISTORY_FIELDS], tools, run);
    return { runs: parseGhRunHistory(res.stdout).slice(0, limit).map(toDeployRun) };
  } catch (err) {
    if (isAbort(err)) throw err;
    const problem = classifyGhFailure(err, { command: 'gh run list', repo, workflow });
    // gh says "could not find any workflows named ..." for a repository it cannot see too (GitHub answers 404).
    if (problem.code === 'DEPLOY_NO_WORKFLOW') {
      try {
        await runGh(gh.bin, ['repo', 'view', repo, '--json', 'nameWithOwner'], tools, run);
      } catch (viewErr) {
        if (isAbort(viewErr)) throw viewErr;
        const view = classifyGhFailure(viewErr, { command: 'gh repo view', repo });
        if (view.code === 'DEPLOY_GH_NO_ACCESS') return fail(view.code, view.message);
      }
    }
    return fail(problem.code, problem.message);
  }
}
