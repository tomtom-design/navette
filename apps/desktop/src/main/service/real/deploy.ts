/*
 * Real git deploys: core's deploy API (CONTRACTS.md#git-deploy) behind the DeployBackend.
 *   detect  detectCodeDeploy: read-only scan of the docroot's git checkouts and their workflows;
 *   plan    planDeploy: local git state, `git fetch origin <branch>` (read-only for GitHub), gh status;
 *   deploy  deploy: `git push origin <sha>:refs/heads/<branch>` (fast-forward only, never forced),
 *           then follows the GitHub Actions run with gh. Core re-checks protection and settings
 *           against the live site / environment passed here, never only the plan's.
 * gh is looked up on PATH, then in Homebrew's folders (an app started from Finder has a short PATH).
 */
import { deploy, detectCodeDeploy, planDeploy } from '@navette/core';
import type { CodeDeployCandidate, DeployOptions, DeployPlan, DeployResult, DetectCodeDeployOptions, Environment, JobContext, PlanDeployOptions, Site } from '@navette/core';
import type { DeployBackend } from '../backends.js';

/** The core functions this adapter calls (fakes in tests). */
export interface CoreDeployApi {
  detectCodeDeploy(site: Site, opts?: DetectCodeDeployOptions): Promise<CodeDeployCandidate[]>;
  planDeploy(site: Site, env: Environment, opts?: PlanDeployOptions): Promise<DeployPlan>;
  deploy(plan: DeployPlan, ctx: JobContext, opts?: DeployOptions): Promise<DeployResult>;
}

const CORE: CoreDeployApi = { detectCodeDeploy, planDeploy, deploy };

export class CoreDeployBackend implements DeployBackend {
  private readonly core: CoreDeployApi;

  constructor(core: Partial<CoreDeployApi> = {}) {
    this.core = { ...CORE, ...core };
  }

  detect(site: Site, opts: { onWarning: (warning: string) => void }): Promise<CodeDeployCandidate[]> {
    return this.core.detectCodeDeploy(site, { onWarning: opts.onWarning });
  }

  plan(site: Site, env: Environment, ctx: JobContext): Promise<DeployPlan> {
    return this.core.planDeploy(site, env, { log: ctx, signal: ctx.signal });
  }

  deploy(plan: DeployPlan, ctx: JobContext, opts: { confirmation?: string; site: Site; env: Environment }): Promise<DeployResult> {
    return this.core.deploy(plan, ctx, {
      site: opts.site,
      env: opts.env,
      ...(opts.confirmation !== undefined ? { confirmation: opts.confirmation } : {}),
    });
  }
}
