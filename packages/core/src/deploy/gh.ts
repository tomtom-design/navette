/*
 * GitHub Actions runs as the GitHub CLI reports them:
 *   gh run list --json databaseId,status,conclusion,url,workflowName,headSha,createdAt
 *   gh run list --json <GH_RUN_HISTORY_FIELDS>   (recent runs, listDeployRuns)
 *   gh run view <id> --json status,conclusion,jobs,url
 * gh prints `conclusion: ""` until a run/job/step completes: normalized to null here.
 * Output gh should never produce (an old gh without these JSON fields) is DEPLOY_GH_UNAVAILABLE.
 */
import { z } from 'zod';
import { NavetteError } from '../errors.js';

export const GH_RUN_LIST_FIELDS = 'databaseId,status,conclusion,url,workflowName,headSha,createdAt';
export const GH_RUN_VIEW_FIELDS = 'status,conclusion,jobs,url';

const conclusion = z
  .string()
  .nullish()
  .transform((c) => (c ? c : null));

export const GhRunSchema = z.object({
  databaseId: z.number().int(),
  status: z.string(),
  conclusion,
  url: z.string(),
  workflowName: z.string().default(''),
  headSha: z.string(),
  createdAt: z.string(),
});
export type GhRun = z.infer<typeof GhRunSchema>;

export const GhStepSchema = z.object({
  name: z.string(),
  status: z.string(),
  conclusion,
  number: z.number().int().optional(),
});
export type GhStep = z.infer<typeof GhStepSchema>;

export const GhJobSchema = z.object({
  databaseId: z.number().int().optional(),
  name: z.string(),
  status: z.string(),
  conclusion,
  url: z.string().optional(),
  steps: z.array(GhStepSchema).default([]),
});
export type GhJob = z.infer<typeof GhJobSchema>;

export const GhRunViewSchema = z.object({
  status: z.string(),
  conclusion,
  url: z.string(),
  jobs: z.array(GhJobSchema).default([]),
});
export type GhRunView = z.infer<typeof GhRunViewSchema>;

function parseJson<T>(stdout: string, schema: z.ZodType<T>, what: string): T {
  let data: unknown;
  try {
    data = JSON.parse(stdout.trim() || 'null');
  } catch (err) {
    throw new NavetteError('DEPLOY_GH_UNAVAILABLE', `Unexpected output from ${what} (not JSON): is gh up to date?`, { cause: err });
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new NavetteError('DEPLOY_GH_UNAVAILABLE', `Unexpected output from ${what} (${parsed.error.issues[0]?.message ?? 'invalid'}): is gh up to date?`, {
      cause: parsed.error,
    });
  }
  return parsed.data;
}

/** Runs of `gh run list --json ...`, newest first. */
export function parseGhRunList(stdout: string): GhRun[] {
  if (stdout.trim() === '') return []; // gh prints [] when there is no run; tolerate nothing at all too
  const runs = parseJson(stdout, z.array(GhRunSchema), 'gh run list');
  return [...runs].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.databaseId - a.databaseId);
}

export function parseGhRunView(stdout: string): GhRunView {
  return parseJson(stdout, GhRunViewSchema, 'gh run view');
}

/**
 * The run that deploys `sha`: the newest run of that commit, preferring a workflow that looks like a deploy
 * when several workflows ran (and no workflow filter was used).
 */
export function pickDeployRun(runs: readonly GhRun[], sha: string): GhRun | undefined {
  const mine = runs.filter((r) => r.headSha === sha);
  return mine.find((r) => /deploy|wp ?engine/i.test(r.workflowName)) ?? mine[0];
}

export interface DispatchedRunFilter {
  /** Earliest `createdAt` accepted (ms since epoch): the dispatch time minus the allowed clock skew. */
  since: number;
  /** Runs listed before the dispatch: never the one it started. */
  known: ReadonlySet<number>;
  /** Head of the branch when it was dispatched (preferred when several new runs appear). */
  sha: string;
  /** Run id printed by `gh workflow run`, when this gh prints one. */
  runId?: number;
}

/** The run a `gh workflow run` started: new since the dispatch (oldest first), preferring the dispatched head. */
export function pickDispatchedRun(runs: readonly GhRun[], filter: DispatchedRunFilter): GhRun | undefined {
  if (filter.runId !== undefined) return runs.find((r) => r.databaseId === filter.runId);
  const fresh = runs
    .filter((r) => !filter.known.has(r.databaseId) && Date.parse(r.createdAt) >= filter.since)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.databaseId - b.databaseId);
  return fresh.find((r) => r.headSha === filter.sha) ?? fresh[0];
}

// ---------------------------------------------------------------------------
// Recent runs of a workflow (listDeployRuns)
// ---------------------------------------------------------------------------

/** `gh run list --json` fields of the recent runs list. */
export const GH_RUN_HISTORY_FIELDS = 'databaseId,workflowName,headSha,displayTitle,event,status,conclusion,createdAt,startedAt,updatedAt,url';

const optionalTime = z
  .string()
  .nullish()
  .transform((t) => (t && !t.startsWith('0001-') ? t : undefined)); // gh prints the zero time for missing values

export const GhRunHistorySchema = z.object({
  databaseId: z.number().int(),
  workflowName: z.string().default(''),
  headSha: z.string(),
  displayTitle: z.string().default(''),
  event: z.string().default(''),
  status: z.string(),
  conclusion,
  createdAt: z.string(),
  startedAt: optionalTime,
  updatedAt: optionalTime,
  url: z.string(),
});
export type GhRunHistory = z.infer<typeof GhRunHistorySchema>;

/** Runs of `gh run list --json <GH_RUN_HISTORY_FIELDS>`, newest first. */
export function parseGhRunHistory(stdout: string): GhRunHistory[] {
  if (stdout.trim() === '') return [];
  const runs = parseJson(stdout, z.array(GhRunHistorySchema), 'gh run list');
  return [...runs].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.databaseId - a.databaseId);
}

// ---------------------------------------------------------------------------
// gh failures → short, typed problems (never raw gh output)
// ---------------------------------------------------------------------------

export type GhProblemCode = 'DEPLOY_GH_UNAVAILABLE' | 'DEPLOY_NO_WORKFLOW' | 'DEPLOY_GH_NO_ACCESS';

export interface GhProblem {
  code: GhProblemCode;
  message: string;
}

const TOKEN_RE = /\b(?:gh[opsur]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g;

function failureText(err: unknown): { text: string; firstLine: string } {
  const r = (err as { result?: { stdout?: string; stderr?: string } }).result;
  const stderr = (r?.stderr ?? '').trim();
  const message = err instanceof Error ? err.message : String(err);
  const text = `${stderr}\n${r?.stdout ?? ''}\n${message}`;
  const line = (stderr || message).split('\n').find((l) => l.trim() !== '') ?? '';
  const clean = line.replace(TOKEN_RE, '***').trim();
  return { text, firstLine: clean.length > 160 ? `${clean.slice(0, 157)}...` : clean };
}

/**
 * What went wrong with a gh call, for a person: not installed, not logged in, unreachable or too old
 * (DEPLOY_GH_UNAVAILABLE), a workflow GitHub does not know (DEPLOY_NO_WORKFLOW), a repository the gh account
 * cannot see (DEPLOY_GH_NO_ACCESS). gh output is never passed through, except one short line when unrecognized.
 */
export function classifyGhFailure(err: unknown, what: { command: string; repo: string; workflow?: string }): GhProblem {
  const code = (err as { code?: unknown }).code;
  const unavailable = (message: string): GhProblem => ({ code: 'DEPLOY_GH_UNAVAILABLE', message });
  if (code === 'DEPLOY_GH_UNAVAILABLE' && err instanceof Error) return unavailable(err.message); // unexpected output (parse)
  if (code === 'EXEC_SPAWN_FAILED') return unavailable('The GitHub CLI (gh) could not be started: install it (brew install gh), then run gh auth login');
  if (code === 'EXEC_TIMEOUT') return unavailable(`GitHub did not answer in time (${what.command}): try again`);
  const { text, firstLine } = failureText(err);
  if (/unknown json field/i.test(text)) return unavailable('This GitHub CLI (gh) is too old for Navette: update it (brew upgrade gh)');
  if (/gh auth login|not logged in|HTTP 401|bad credentials|authentication (?:required|failed)/i.test(text)) {
    return unavailable('The GitHub CLI (gh) is not logged in to github.com: run gh auth login');
  }
  if (/could not find any workflows? named|workflow .*not found/i.test(text)) {
    return { code: 'DEPLOY_NO_WORKFLOW', message: `GitHub has no workflow ${what.workflow ? `"${what.workflow}" ` : ''}in ${what.repo}` };
  }
  if (/HTTP 40[34]|could not resolve to a repository|resource not accessible|repository not found|must have admin rights/i.test(text)) {
    return { code: 'DEPLOY_GH_NO_ACCESS', message: `The gh account cannot access ${what.repo} on GitHub (or the repository does not exist)` };
  }
  if (/error connecting to|dial tcp|no such host|could not resolve host|network is unreachable|connection (?:refused|reset)|i\/o timeout|TLS handshake/i.test(text)) {
    return unavailable('GitHub could not be reached: check the network connection');
  }
  return unavailable(`${what.command} failed${firstLine ? `: ${firstLine}` : ''}`);
}

export interface RunSummary {
  completedJobs: number;
  totalJobs: number;
  /** One line, e.g. `deploy: in_progress (step 5/9: Deploy to WP Engine)`. */
  message: string;
  /** Jobs that completed without success (failure, cancelled, timed_out...). */
  failedJobs: string[];
}

const OK_CONCLUSIONS = new Set(['success', 'skipped', 'neutral']);

/** `in_progress (step 5/9: Deploy to WP Engine)` / `completed (success)` / `queued`. */
export function describeJob(job: GhJob): string {
  if (job.status === 'completed') return `completed (${job.conclusion ?? 'unknown'})`;
  const steps = job.steps;
  const current = steps.find((s) => s.status === 'in_progress') ?? steps.find((s) => s.status !== 'completed');
  if (!current || steps.length === 0) return job.status;
  const index = current.number ?? steps.indexOf(current) + 1;
  return `${job.status} (step ${index}/${steps.length}: ${current.name})`;
}

export function summarizeRun(view: GhRunView): RunSummary {
  const completed = view.jobs.filter((j) => j.status === 'completed');
  const failedJobs = completed.filter((j) => !OK_CONCLUSIONS.has(j.conclusion ?? '')).map((j) => j.name);
  let message: string;
  if (view.status === 'completed') {
    message = `run ${view.conclusion ?? 'completed'}`;
  } else {
    const active = view.jobs.filter((j) => j.status !== 'completed');
    message = active.length ? active.map((j) => `${j.name}: ${describeJob(j)}`).join(', ') : view.status;
  }
  return { completedJobs: completed.length, totalJobs: view.jobs.length, message, failedJobs };
}
