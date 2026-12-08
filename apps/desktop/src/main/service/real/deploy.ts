/*
 * Real git deploys: core's deploy API (CONTRACTS.md#git-deploy) behind the DeployBackend.
 *   detect  detectCodeDeploy: read-only scan of the docroot's git checkouts and their workflows;
 *   plan    planDeploy: local git state, `git fetch origin <branch>` (read-only for GitHub), gh status,
 *           and whether a redeploy (workflow_dispatch on the commit already on GitHub) is possible;
 *   deploy  deploy: `git push origin <sha>:refs/heads/<branch>` (fast-forward only, never forced), or
 *           with `redeploy` `gh workflow run <workflow> --ref <branch>`, then follows the GitHub Actions
 *           run with gh and appends the deploy to the sync history of Navette's data dir. Core re-checks
 *           protection and settings against the live site / environment passed here, never only the plan's;
 *   runs    listDeployRuns: read-only `gh run list` of the environment's deploy workflow (gh problems
 *           come back as `error`, never thrown).
 * gh is looked up on PATH, then in Homebrew's folders (an app started from Finder has a short PATH).
 */
import { deploy, detectCodeDeploy, listDeployRuns, planDeploy } from '@navette/core';
import type {
  CodeDeployCandidate,
  DeployOptions,
  DeployPlan,
  DeployResult,
  DeployRunsResult,
  DetectCodeDeployOptions,
  Environment,
  JobContext,
  ListDeployRunsOptions,
  PlanDeployOptions,
  Site,
} from '@navette/core';
import type { DeployBackend } from '../backends.js';

/** The core functions this adapter calls (fakes in tests). */
export interface CoreDeployApi {
  detectCodeDeploy(site: Site, opts?: DetectCodeDeployOptions): Promise<CodeDeployCandidate[]>;
  planDeploy(site: Site, env: Environment, opts?: PlanDeployOptions): Promise<DeployPlan>;
  deploy(plan: DeployPlan, ctx: JobContext, opts?: DeployOptions): Promise<DeployResult>;
  listDeployRuns(site: Site, env: Environment, opts?: ListDeployRunsOptions): Promise<DeployRunsResult>;
}

const CORE: CoreDeployApi = { detectCodeDeploy, planDeploy, deploy, listDeployRuns };

export interface CoreDeployBackendOptions {
  /** Navette data dir: core appends each deploy to `<dataDir>/history/<siteId>.jsonl` (the sync history the UI reads). */
  dataDir?: string;
}

export class CoreDeployBackend implements DeployBackend {
  private readonly core: CoreDeployApi;

  constructor(
    core: Partial<CoreDeployApi> = {},
    private readonly opts: CoreDeployBackendOptions = {},
  ) {
    this.core = { ...CORE, ...core };
  }

  detect(site: Site, opts: { onWarning: (warning: string) => void }): Promise<CodeDeployCandidate[]> {
    return this.core.detectCodeDeploy(site, { onWarning: opts.onWarning });
  }

  plan(site: Site, env: Environment, ctx: JobContext): Promise<DeployPlan> {
    return this.core.planDeploy(site, env, { log: ctx, signal: ctx.signal });
  }

  deploy(plan: DeployPlan, ctx: JobContext, opts: { confirmation?: string; redeploy?: true; site: Site; env: Environment }): Promise<DeployResult> {
    return this.core.deploy(plan, ctx, {
      site: opts.site,
      env: opts.env,
      ...(this.opts.dataDir ? { dataDir: this.opts.dataDir } : {}),
      ...(opts.confirmation !== undefined ? { confirmation: opts.confirmation } : {}),
      ...(opts.redeploy ? { redeploy: true as const } : {}),
    });
  }

  runs(site: Site, env: Environment, opts: { limit: number }): Promise<DeployRunsResult> {
    return this.core.listDeployRuns(site, env, { limit: opts.limit });
  }
}
