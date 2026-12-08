/*
 * GitHub Actions runs as the GitHub CLI reports them:
 *   gh run list --json databaseId,status,conclusion,url,workflowName,headSha,createdAt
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
