/*
 * Git deploy (theme via the WP Engine GitHub Action, CONTRACTS.md#git-deploy): what crosses IPC, and
 * pure display / validation helpers shared by main and the renderer (type-only core imports: the
 * renderer cannot load core, so the few rules it needs are mirrored here and tested against core).
 */
import type { CodeDeploy, CodeDeployCandidate, DeployMode, DeployPlan, DeployResult, DeployRun, JobEvent, SerializedError } from '@navette/core';

export type {
  CodeDeploy,
  CodeDeployCandidate,
  DeployHistoryInfo,
  DeployMode,
  DeployPlan,
  DeployRedeploy,
  DeployResult,
  DeployResultRun,
  DeployRun,
  DeployRunsResult,
  RedeployUnavailableReason,
} from '@navette/core';

/** `deploy.runs`: core's listDeployRuns for each environment deployed with git (fetched on demand, never polled). */
export interface SiteDeployRuns {
  siteId: string;
  envs: Array<{ envId: string; envName: string; runs: DeployRun[]; error?: { code: string; message: string } }>;
  demo?: boolean;
}

/** Core's job kind of a deploy (DEPLOY_JOB_KIND). */
export const DEPLOY_JOB_KIND = 'site.deploy';
/** Main's background job that builds a deploy plan (git fetch, gh auth status). */
export const DEPLOY_PLAN_JOB_KIND = 'deploy.plan';

/** `deploy.detect`: GitHub Action deploys found in the site's git checkouts (read-only). */
export interface CodeDeployDetection {
  siteId: string;
  candidates: CodeDeployCandidate[];
  /** Problems that yielded no candidate (unparseable YAML, no push trigger, docroot missing…). */
  warnings: string[];
  demo?: boolean;
}

/** Core's plan plus the id main keeps it under (the renderer sends back the id only). */
export interface DeployPlanView extends DeployPlan {
  id: string;
  envName: string;
  demo?: boolean;
}

export interface DeployRunOptions {
  /** Typed confirmation phrase (protected environments). */
  confirmation?: string;
  /** Start the deploy workflow again on the commit already on GitHub (main checks plan.redeploy.available; no sha or branch from here). */
  redeploy?: true;
}

export type DeployResultView = DeployResult & { demo?: boolean };

// ---------------------------------------------------------------------------
// Job steps and live GitHub Actions status (from the job's events)
// ---------------------------------------------------------------------------

export type DeployStepId = 'push' | 'start' | 'wait' | 'follow';

/** Core's deploy steps, in order (their `step-start` titles). A redeploy starts the workflow instead of pushing. */
export function deploySteps(branch: string, mode: DeployMode = 'push'): Array<{ id: DeployStepId; title: string }> {
  return [
    mode === 'redeploy' ? { id: 'start', title: 'Start the workflow' } : { id: 'push', title: `Push ${branch} to GitHub` },
    { id: 'wait', title: 'Wait for the GitHub Actions run' },
    { id: 'follow', title: 'Follow the deploy' },
  ];
}

/** The mode of a deploy job (main puts it in the job's meta; a result says it too). */
export function deployModeOf(job: { meta?: Record<string, unknown>; result?: unknown } | undefined): DeployMode {
  return job?.meta?.mode === 'redeploy' || (job?.result as DeployResult | undefined)?.mode === 'redeploy' ? 'redeploy' : 'push';
}

/** "Redeploy main (3f2a9c1)": the redeploy button of a plan with nothing new. */
export function redeployLabel(r: { branch: string; sha: string }): string {
  return `Redeploy ${r.branch} (${r.sha.slice(0, 7)})`;
}

/** Nothing to push: the local branch is exactly what GitHub has (a redeploy, if available, is the only action). */
export function nothingNew(plan: Pick<DeployPlan, 'ahead' | 'behind' | 'localSha' | 'remoteSha'>): boolean {
  return plan.ahead === 0 && plan.behind === 0 && plan.remoteSha === plan.localSha;
}

/**
 * Step states of a deploy job, with its error put on the step it belongs to. Core throws
 * DEPLOY_RUN_FAILED once "Follow the deploy" has ended (that step followed the run to its end and
 * reports success), so the step is marked failed here; DEPLOY_NO_RUN belongs to "Wait for the GitHub
 * Actions run".
 */
export function deployStepStates<S extends string>(states: Partial<Record<string, S>>, errorCode: string | undefined): Partial<Record<string, S | 'failed'>> {
  const step = errorCode === 'DEPLOY_RUN_FAILED' ? 'follow' : errorCode === 'DEPLOY_NO_RUN' ? 'wait' : undefined;
  return step ? { ...states, [step]: 'failed' } : states;
}

/** One GitHub Actions job as core reports it ("Job deploy: in_progress (step 5/9: Deploy to WP Engine)"). */
export interface ActionsJob {
  name: string;
  status: string;
  conclusion?: string;
  step?: { index: number; total: number; name: string };
}

export interface ActionsRunView {
  runId?: number;
  /** https://github.com/<owner>/<name>/actions/runs/<id>, when one was logged. */
  url?: string;
  /** Workflow name as GitHub reports it. */
  workflow?: string;
  /** `queued`, `in_progress`, `completed (success)`… */
  state?: string;
  jobs: ActionsJob[];
}

const RUN_URL_RE = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/\d+/;
const RUN_FOUND_RE = /^Run (\d+) \((.*)\): (\S+) (https:\/\/\S+)$/;
const RUN_STATE_RE = /^Run (\d+): (.+)$/;
const JOB_RE = /^Job (.+): ((?:queued|in_progress|waiting|pending|requested|completed)(?: \(.*\))?)$/;
const JOB_STEP_RE = /^(\w+) \(step (\d+)\/(\d+): (.*)\)$/;
const JOB_DONE_RE = /^completed \((.*)\)$/;

/** Parse core's "Job <name>: <describeJob>" text. */
export function parseActionsJob(name: string, desc: string): ActionsJob {
  const done = JOB_DONE_RE.exec(desc);
  if (done) return { name, status: 'completed', conclusion: done[1]! };
  const step = JOB_STEP_RE.exec(desc);
  if (step) return { name, status: step[1]!, step: { index: Number(step[2]), total: Number(step[3]), name: step[4]! } };
  return { name, status: desc };
}

/** The GitHub Actions run of a deploy job and its jobs' latest states, read from the job's log lines. */
export function readActionsRun(events: readonly JobEvent[] | undefined): ActionsRunView {
  const out: ActionsRunView = { jobs: [] };
  if (!events) return out;
  const jobs = new Map<string, ActionsJob>();
  for (const e of events) {
    if (e.type !== 'log' || e.level === 'debug') continue;
    const msg = e.message;
    const found = RUN_FOUND_RE.exec(msg);
    if (found) {
      out.runId = Number(found[1]);
      if (found[2]) out.workflow = found[2];
      out.state = found[3]!;
      const url = RUN_URL_RE.exec(found[4]!)?.[0];
      if (url) out.url = url;
      continue;
    }
    const job = JOB_RE.exec(msg);
    if (job) {
      jobs.set(job[1]!, parseActionsJob(job[1]!, job[2]!));
      continue;
    }
    const state = RUN_STATE_RE.exec(msg);
    if (state) {
      out.runId ??= Number(state[1]);
      out.state = state[2]!;
    }
  }
  out.jobs = [...jobs.values()];
  return out;
}

/**
 * `https://github.com/<repo>/actions/runs/<id>` when `url` is exactly that (any case for the repo),
 * else undefined. Main opens nothing else for a deploy.
 */
export function githubRunUrl(url: unknown, repo: string): string | undefined {
  if (typeof url !== 'string') return undefined;
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/runs\/(\d{1,20})$/.exec(url.trim());
  if (!m || m[1]!.toLowerCase() !== repo.toLowerCase()) return undefined;
  return `https://github.com/${m[1]!}/actions/runs/${m[2]!}`;
}

/** The run URL of a deploy job: its result, else its error details (DEPLOY_RUN_FAILED), else its log. */
export function deployRunUrl(job: { result?: unknown; error?: SerializedError } | undefined, events: readonly JobEvent[] | undefined, repo: string): string | undefined {
  const fromResult = (job?.result as Partial<DeployResult> | undefined)?.run?.url;
  return githubRunUrl(fromResult, repo) ?? githubRunUrl(job?.error?.details?.url, repo) ?? githubRunUrl(readActionsRun(events).url, repo);
}

/** True when the push of a failed deploy reached GitHub (core's DEPLOY_NO_RUN / DEPLOY_RUN_FAILED). */
export function pushSucceeded(error: SerializedError | undefined): boolean {
  return error?.code === 'DEPLOY_NO_RUN' || error?.code === 'DEPLOY_RUN_FAILED';
}

/** What to do about a deploy error, by code (a redeploy pushes nothing: its own wording). */
export function deployErrorHint(code: string | undefined, mode: DeployMode = 'push'): string | undefined {
  if (mode === 'redeploy') {
    switch (code) {
      case 'DEPLOY_NO_RUN':
        return 'GitHub accepted the workflow start, but no run appeared in time. Check the workflow on GitHub.';
      case 'DEPLOY_RUN_FAILED':
        return 'The GitHub Actions run failed. Open the run on GitHub to see why.';
    }
  }
  switch (code) {
    case 'DEPLOY_REDEPLOY_UNAVAILABLE':
      return 'GitHub’s branch or the workflow changed since the check, so Navette can’t start it again. Check the deploy again.';
    case 'DEPLOY_NOT_FAST_FORWARD':
      return 'GitHub has commits this deploy doesn’t contain. Pull and merge them first: Navette never force-pushes.';
    case 'DEPLOY_NO_CHECKOUT':
      return 'Navette can’t find the git checkout of this repository under the site’s docroot. Check the code paths in the environment.';
    case 'DEPLOY_GH_UNAVAILABLE':
      return 'Navette follows the deploy with the GitHub CLI: install it and log in, then try again.';
    case 'DEPLOY_NO_RUN':
      return 'The push succeeded, but no GitHub Actions run started in time. Check the workflow and its triggers on GitHub.';
    case 'DEPLOY_RUN_FAILED':
      return 'The push succeeded, but the GitHub Actions run failed. Open the run on GitHub to see why.';
    case 'CONFIRMATION_REQUIRED':
    case 'SYNC_CONFIRMATION_REQUIRED':
    case 'SYNC_CONFIRMATION_MISMATCH':
      return 'Type the confirmation phrase exactly as shown.';
    case 'PLAN_EXPIRED':
    case 'PLAN_NOT_FOUND':
      return 'Check the deploy again.';
    case 'SITE_NOT_SET_UP':
      return 'Set the site up in Navette first.';
    default:
      return undefined;
  }
}

/** Commands a blocker or error names (`brew install gh`, `gh auth login`), to show as copyable code. */
export function fixCommands(text: string): string[] {
  return [...new Set(text.match(/\b(?:brew install gh|gh auth login)\b/g) ?? [])];
}

// ---------------------------------------------------------------------------
// Code paths and candidates
// ---------------------------------------------------------------------------

/** "Theme atelier-nord", "Plugin acme-blocks", "Code in wp-content/mu-plugins/x". */
export function codePathLabel(p: string): string {
  const theme = /^wp-content\/themes\/([^/]+)$/.exec(p);
  if (theme) return `Theme ${theme[1]!}`;
  const plugin = /^wp-content\/plugins\/([^/]+)$/.exec(p);
  if (plugin) return `Plugin ${plugin[1]!}`;
  return `Code in ${p}`;
}

/** What a candidate (or saved settings) deploys, in words: "Theme atelier-nord", "Theme a and 2 more". */
export function codeLabel(paths: readonly string[] | undefined): string {
  if (!paths?.length) return 'Code';
  const first = codePathLabel(paths[0]!);
  return paths.length > 1 ? `${first} and ${paths.length - 1} more` : first;
}

/** "Theme", "Plugin" or "Code": what a deploy sends, for button labels ("Deploy Theme"). */
export function deployNoun(paths: readonly string[] | undefined): 'Theme' | 'Plugin' | 'Code' {
  const kinds = new Set((paths ?? []).map((p) => codePathLabel(p).split(' ')[0]));
  if (kinds.size === 1 && kinds.has('Theme')) return 'Theme';
  if (kinds.size === 1 && kinds.has('Plugin')) return 'Plugin';
  return 'Code';
}

/**
 * The candidates for an environment, saveable ones first: by WP Engine install when the form has one
 * (it may differ from the saved one), else by the environment core matched them to.
 */
export function candidatesFor(detection: CodeDeployDetection | undefined, env: { id?: string; install?: string }): CodeDeployCandidate[] {
  const install = env.install?.trim().toLowerCase();
  const mine = (detection?.candidates ?? []).filter((c) => (install ? c.install?.toLowerCase() === install : !!env.id && c.envId === env.id));
  return [...mine.filter((c) => c.codeDeploy), ...mine.filter((c) => !c.codeDeploy)];
}

/** Same settings (repo case-insensitive; absent paths / workflow equal to empty). */
export function sameCodeDeploy(a: CodeDeploy | undefined, b: CodeDeploy | undefined): boolean {
  if (!a || !b) return a === b;
  return (
    a.repo.toLowerCase() === b.repo.toLowerCase() &&
    a.branch === b.branch &&
    (a.workflow ?? '') === (b.workflow ?? '') &&
    (a.paths ?? []).join('\n') === (b.paths ?? []).join('\n')
  );
}

// Mirrors of core's rules (types/site.ts, deploy/repo.ts), checked against core in test/deploy.test.ts.

const REPO_PART_RE = /^[A-Za-z0-9_.-]+$/;

/** `owner/name` (the form the editor asks for). */
export function isGitHubRepo(s: string): boolean {
  const parts = s.split('/');
  return parts.length === 2 && parts.every((p) => REPO_PART_RE.test(p) && p !== '.' && p !== '..');
}

/** core's isSafeGitBranchName. */
export function isSafeBranchName(b: string): boolean {
  return (
    b.length > 0 &&
    b.length <= 255 &&
    b !== '@' &&
    !b.startsWith('-') &&
    !b.startsWith('/') &&
    !b.endsWith('/') &&
    !b.endsWith('.') &&
    !b.endsWith('.lock') &&
    !b.includes('..') &&
    !b.includes('//') &&
    !b.includes('@{') &&
    !b.split('/').some((part) => part.startsWith('.')) &&
    // eslint-disable-next-line no-control-regex
    !/[\x00-\x20\x7f~^:?*[\\]/.test(b)
  );
}

/** core's CodePathSchema: a docroot-relative path (no leading `/`, no `..`, not the docroot itself). */
export function codePathProblem(p: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  if (p.length === 0 || p.length > 500 || /[\x00-\x1f\x7f\\]/.test(p)) return `“${p}” is not a plain relative path`;
  if (p.startsWith('/')) return `“${p}” must be relative to the docroot (no leading /)`;
  if (p.split('/').includes('..')) return `“${p}” must not contain ..`;
  if (['', '.'].includes(p.replace(/^(\.\/)+/, '').replace(/\/+$/, ''))) return 'A code path must name a folder under the docroot';
  return undefined;
}

export interface CodeDeployDraft {
  repo: string;
  branch: string;
  /** One docroot-relative path per line (empty: detected from the git checkouts). */
  paths: string;
  workflow: string;
}

export function draftOf(cd: CodeDeploy | undefined): CodeDeployDraft {
  return { repo: cd?.repo ?? '', branch: cd?.branch ?? '', paths: (cd?.paths ?? []).join('\n'), workflow: cd?.workflow ?? '' };
}

export function draftPaths(draft: CodeDeployDraft): string[] {
  return draft.paths
    .split('\n')
    .map((l) => l.trim().replace(/^\.\//, '').replace(/\/+$/, ''))
    .filter(Boolean);
}

/** First problem of a code-deploy draft (core validates again in main). */
export function codeDeployProblem(draft: CodeDeployDraft): string | undefined {
  if (!isGitHubRepo(draft.repo.trim())) return 'The repository is owner/name, as on GitHub (e.g. example-studio/atelier-nord-theme).';
  if (!isSafeBranchName(draft.branch.trim())) return 'Enter the branch GitHub Actions deploys (e.g. main).';
  for (const p of draftPaths(draft)) {
    const problem = codePathProblem(p);
    if (problem) return problem;
  }
  const w = draft.workflow.trim();
  // eslint-disable-next-line no-control-regex
  if (w.length > 200 || /[\x00-\x1f\x7f]/.test(w)) return 'Invalid workflow name.';
  return undefined;
}

/** The settings to save from a valid draft. */
export function codeDeployOf(draft: CodeDeployDraft): CodeDeploy {
  const paths = draftPaths(draft);
  const workflow = draft.workflow.trim();
  return { method: 'git', repo: draft.repo.trim(), branch: draft.branch.trim(), ...(paths.length ? { paths } : {}), ...(workflow ? { workflow } : {}) };
}
