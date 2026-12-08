import path from 'node:path';
import type { Command } from 'commander';
import { DEPLOY_JOB_KIND, DEPLOY_RUNS_DEFAULT_LIMIT, DEPLOY_RUNS_MAX_LIMIT, deploy, detectCodeDeploy, Job, listDeployRuns, planDeploy, WPE_DEPLOY_ACTION } from '@navette/core';
import type {
  CodeDeployCandidate,
  DeployOptions,
  DeployPlan,
  DeployResult,
  DeployRun,
  DeployToolOptions,
  Environment,
  JobContext,
  Site,
} from '@navette/core';
import { registryFrom, verboseFrom } from '../context.js';
import { table } from '../format.js';
import type { CliIO } from '../io.js';
import { printJobEvent } from '../job-runner.js';
import { findEnv, ttyPrompt } from './sync.js';

/** Overridable dependencies (tests: fake gh + isolated git environment, fast polling, prompt). */
export const deployCliDeps: {
  options?: DeployToolOptions & Pick<DeployOptions, 'pollIntervalMs' | 'runAppearTimeoutMs'>;
  /** Ask a question on the terminal; undefined when not interactive. */
  prompt?: (question: string) => Promise<string>;
} = {};

interface DeployCliOptions {
  dryRun?: boolean;
  yes?: boolean;
  yesPhrase?: string;
  redeploy?: boolean;
}

const COMMITS_PRINT_LIMIT = 20;

export function registerDeployCommands(program: Command, io: CliIO): void {
  const deployCmd = program
    .command('deploy <slug> <env>')
    .description('Deploy code to a git-deployed environment: push its branch to GitHub (fast-forward only) and follow the GitHub Actions run')
    .option('--dry-run', 'show the plan and push nothing')
    .option('-y, --yes', 'do not ask before deploying (protected environments still need --yes-phrase)')
    .option('--yes-phrase <phrase>', 'confirmation phrase for protected environments (WP Engine install name / site slug)')
    .option('--redeploy', 'nothing new to push: start the deploy workflow again on the branch as it is on GitHub (workflow_dispatch)')
    .action(async (slug: string, envName: string, opts: DeployCliOptions, cmd: Command) => {
      await runDeployCommand(slug, envName, opts, cmd, io);
    });

  deployCmd
    .command('detect <slug>')
    .description(`List GitHub Action deploys (${WPE_DEPLOY_ACTION}) found in the site's git checkouts: docroot, themes, plugins (read-only)`)
    .option('--json', 'print JSON: { candidates, warnings }')
    .action(async (slug: string, opts: { json?: boolean }, cmd: Command) => {
      const site = await registryFrom(cmd, io).requireSite(slug);
      const warnings: string[] = [];
      const candidates = await detectCodeDeploy(site, { ...(deployCliDeps.options ?? {}), onWarning: (w) => warnings.push(w) });
      if (opts.json) {
        io.out(JSON.stringify({ candidates, warnings }, null, 2));
        return;
      }
      io.out(formatDetectedDeploys(candidates, warnings, site));
    });

  deployCmd
    .command('runs <slug> <env>')
    .description("Recent GitHub Actions runs of the environment's deploy workflow on its branch, whoever started them (read-only)")
    .option('--json', 'print JSON: { runs, error? }')
    .option('--limit <n>', `number of runs (default ${DEPLOY_RUNS_DEFAULT_LIMIT}, at most ${DEPLOY_RUNS_MAX_LIMIT})`)
    .action(async (slug: string, envName: string, opts: { json?: boolean; limit?: string }, cmd: Command) => {
      const site = await registryFrom(cmd, io).requireSite(slug);
      const env = findEnv(site, envName);
      let limit: number | undefined;
      if (opts.limit !== undefined) {
        limit = Number(opts.limit);
        if (!/^\d+$/.test(opts.limit) || limit < 1 || limit > DEPLOY_RUNS_MAX_LIMIT) throw new Error(`--limit must be a number from 1 to ${DEPLOY_RUNS_MAX_LIMIT}`);
      }
      const res = await listDeployRuns(site, env, { ...(deployCliDeps.options ?? {}), ...(limit !== undefined ? { limit } : {}) });
      if (opts.json) io.out(JSON.stringify(res, null, 2));
      else if (!res.error) io.out(formatDeployRuns(res.runs, site, env));
      if (res.error) throw new Error(`${res.error.message} (${res.error.code})`);
    });
}

/** Recent runs as a table (newest first). */
export function formatDeployRuns(runs: readonly DeployRun[], site: Pick<Site, 'slug'>, env: Pick<Environment, 'name' | 'codeDeploy'>): string {
  const where = env.codeDeploy ? ` (${env.codeDeploy.repo}@${env.codeDeploy.branch})` : '';
  if (runs.length === 0) return `No GitHub Actions run of the deploy workflow yet for ${site.slug} ${env.name}${where}.`;
  const rows = runs.map((r) => [
    String(r.id),
    r.startedAt.replace('T', ' ').replace(/(\.\d+)?Z$/, ' UTC'),
    r.event,
    r.status === 'completed' ? (r.conclusion ?? 'completed') : r.status,
    short(r.sha),
    r.title,
    r.url,
  ]);
  return [`Deploy runs of ${site.slug} ${env.name}${where}, newest first`, '', table(['RUN', 'STARTED', 'EVENT', 'RESULT', 'SHA', 'TITLE', 'URL'], rows)].join('\n');
}

/** Detected deploys as a table, then the warnings (`[n]` refers to row n). */
export function formatDetectedDeploys(candidates: readonly CodeDeployCandidate[], warnings: readonly string[], site: Pick<Site, 'slug' | 'docroot'>): string {
  const lines: string[] = [];
  if (candidates.length === 0) {
    lines.push(`No GitHub Action deploy (${WPE_DEPLOY_ACTION}) found in ${site.slug}: docroot, wp-content/themes/*, wp-content/plugins/*.`);
  } else {
    lines.push(`GitHub Action deploys in ${site.slug} (read-only scan)`, '');
    const rows = candidates.map((c, i) => {
      const rel = path.relative(site.docroot, c.checkout).split(path.sep).join('/');
      const workflow = rel === '' ? c.workflow : rel.startsWith('..') ? path.join(c.checkout, c.workflow) : `${rel}/${c.workflow}`;
      return [String(i + 1), c.branch, c.install ?? '?', c.envName ?? '-', c.repo ?? '-', c.paths.join(', ') || '-', workflow];
    });
    lines.push(table(['#', 'BRANCH', 'INSTALL', 'ENVIRONMENT', 'REPO', 'PATHS', 'WORKFLOW'], rows));
  }
  // a workflow-level warning is on each of its rows: print it once, with every row it concerns
  const rowsOf = new Map<string, number[]>();
  candidates.forEach((c, i) => {
    for (const w of c.warnings) rowsOf.set(w, [...(rowsOf.get(w) ?? []), i + 1]);
  });
  const notes = [...rowsOf].map(([w, rows]) => `  [${rows.join(', ')}] ${w}`);
  for (const w of warnings) notes.push(`  ! ${w}`);
  if (notes.length) lines.push('', 'Warnings:', ...notes);
  return lines.join('\n');
}

async function runDeployCommand(slug: string, envName: string, opts: DeployCliOptions, cmd: Command, io: CliIO): Promise<void> {
  const registry = registryFrom(cmd, io);
  const site = await registry.requireSite(slug);
  const env = findEnv(site, envName);
  const prompt = deployCliDeps.prompt ?? (process.stdin.isTTY && process.stderr.isTTY ? ttyPrompt : undefined);
  const options = deployCliDeps.options ?? {};
  const verbose = verboseFrom(cmd);

  const redeploy = opts.redeploy === true;
  io.err(`==> Plan ${redeploy ? 'redeploy' : 'deploy'} of ${site.slug} to ${env.name}`);
  const plan = await planDeploy(site, env, options);
  io.out('\n' + formatDeployPlan(plan, site, env));
  if (opts.dryRun) {
    io.out(redeploy ? '\nDry run: nothing started.' : '\nDry run: nothing pushed.');
    return;
  }
  if (plan.blockers.length > 0) throw new Error(`deploy blocked: ${plan.blockers.join('; ')}`);
  if (redeploy && !plan.redeploy?.available) {
    throw new Error(`redeploy unavailable: ${plan.redeploy && !plan.redeploy.available ? plan.redeploy.message : 'plan again'}`);
  }

  let confirmation = opts.yesPhrase;
  if (plan.requiresConfirmation && confirmation === undefined) {
    if (!prompt) throw new Error(`"${env.name}" is protected: pass --yes-phrase ${plan.confirmationPhrase ?? ''}`);
    confirmation = await prompt(`\n${env.name} is protected. Type "${plan.confirmationPhrase ?? ''}" to ${redeploy ? 'redeploy' : 'deploy'}: `);
  } else if (!plan.requiresConfirmation && !opts.yes && opts.yesPhrase === undefined) {
    if (!prompt) throw new Error(`not interactive: pass --yes to ${redeploy ? 'redeploy' : 'deploy'}`);
    const question = redeploy
      ? `\nStart ${plan.redeploy?.available ? plan.redeploy.workflow : 'the workflow'} on ${plan.branch} again and redeploy to ${env.name}? [y/N] `
      : `\nPush ${plan.branch} to GitHub and deploy to ${env.name}? [y/N] `;
    const ok = (await prompt(question)).trim().toLowerCase();
    if (ok !== 'y' && ok !== 'yes') {
      io.out('Nothing done.');
      return;
    }
  }

  const deployOpts: DeployOptions = {
    ...options,
    site,
    env,
    dataDir: registry.dataDir,
    ...(redeploy ? { redeploy: true as const } : {}),
    ...(confirmation !== undefined ? { confirmation } : {}),
  };
  const title = `${redeploy ? 'Redeploy' : 'Deploy'} ${plan.branch} to ${env.name}`;
  const result = await runDeployJob(io, title, (ctx) => deploy(plan, ctx, deployOpts), verbose);
  io.out(formatDeployResult(result, plan));
}

/** Run the deploy as a Job: logs to stderr (raw job output, e.g. gh JSON, only with --verbose), Ctrl-C cancels (a running push is let finish). */
async function runDeployJob(io: CliIO, title: string, task: (ctx: JobContext) => Promise<DeployResult>, verbose: boolean): Promise<DeployResult> {
  const job = new Job<DeployResult>({ kind: DEPLOY_JOB_KIND, title });
  const errIO: CliIO = { ...io, out: (t) => io.err(t) };
  job.subscribe((e) => {
    if (e.type === 'progress') return;
    printJobEvent(e, errIO, verbose);
  });
  const onSigint = (): void => job.cancel('Interrupted');
  process.once('SIGINT', onSigint);
  try {
    const snap = await job.run(task);
    if (snap.status === 'succeeded') return job.result as DeployResult;
    const err = new Error(snap.status === 'cancelled' ? `cancelled: ${snap.error?.message ?? ''}` : (snap.error?.message ?? `job ${snap.status}`));
    err.name = snap.error?.name ?? 'Error';
    throw err;
  } finally {
    process.off('SIGINT', onSigint);
  }
}

const short = (sha: string | null): string => (sha ? sha.slice(0, 7) : '-');

export function formatDeployPlan(plan: DeployPlan, site: Pick<Site, 'slug'>, env: Pick<Environment, 'name'>): string {
  const lines: string[] = [];
  lines.push(`Deploy local → ${env.name}  (${site.slug}, ${plan.repo}@${plan.branch})`);
  lines.push(`  from      ${plan.checkout}  (${short(plan.localSha)}${plan.dirty ? ', uncommitted changes not included' : ''})`);
  lines.push(`  to        GitHub ${plan.repo} ${plan.branch}  (${plan.remoteSha ? `now at ${short(plan.remoteSha)}` : 'new branch'})`);
  lines.push(`  workflow  ${plan.workflow ?? '(any workflow run for the commit)'}`);
  if (plan.redeploy) {
    lines.push(
      plan.redeploy.available
        ? `  redeploy  available: ${plan.redeploy.workflow} on ${plan.redeploy.branch} at ${short(plan.redeploy.sha)} (workflow_dispatch)`
        : `  redeploy  unavailable (${plan.redeploy.reason}): ${plan.redeploy.message}`,
    );
  }
  if (plan.requiresConfirmation) lines.push(`  ${env.name} is PROTECTED`);

  lines.push('', `Commits (${plan.ahead} to push${plan.behind ? `, ${plan.behind} BEHIND origin/${plan.branch}` : ''})`);
  for (const c of plan.commits.slice(0, COMMITS_PRINT_LIMIT)) lines.push(`  ${short(c.sha)} ${c.subject}`);
  if (plan.ahead > Math.min(plan.commits.length, COMMITS_PRINT_LIMIT)) lines.push(`  ... and ${plan.ahead - Math.min(plan.commits.length, COMMITS_PRINT_LIMIT)} more`);
  if (plan.ahead === 0) lines.push(`  (nothing new: the run of this commit is followed${plan.redeploy?.available ? '; --redeploy starts the workflow again' : ''})`);

  if (plan.warnings.length) {
    lines.push('', 'Warnings:');
    for (const w of plan.warnings) lines.push(`  ! ${w}`);
  }
  if (plan.blockers.length) {
    lines.push('', 'Blocked:');
    for (const b of plan.blockers) lines.push(`  x ${b}`);
  }
  if (plan.requiresConfirmation) lines.push('', `Confirmation required: type "${plan.confirmationPhrase ?? ''}"`);
  return lines.join('\n');
}

export function formatDeployResult(result: DeployResult, plan: Pick<DeployPlan, 'branch'>): string {
  const run = result.run;
  const verb = result.mode === 'redeploy' ? 'Redeployed' : 'Deployed';
  const lines = ['', `${verb} ${short(result.pushedSha)} to ${plan.branch}${run ? `: run ${run.id} (${run.workflow}) ${run.conclusion ?? run.status}` : ''}`];
  if (run) lines.push(`  ${run.url}`);
  return lines.join('\n');
}
