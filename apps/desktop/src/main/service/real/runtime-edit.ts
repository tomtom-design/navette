/*
 * Real runtime edits: core's runtime-edits API (CONTRACTS.md#runtime-edits) behind the
 * RuntimeEditBackend. Core snapshots the database first, rewrites the DDEV config, restarts,
 * verifies and updates the registry itself; on failure the snapshot name is in
 * `error.details.snapshot`. The macOS administrator dialog (hostnames outside ddev.site) is opened
 * by core through osascript: no password ever reaches this process' callers.
 */
import { applyRuntimeChange, planRuntimeChange, revertRuntimeChange, runtimeChoices } from '@navette/core';
import type {
  DdevRuntime,
  JobContext,
  RuntimeChange,
  RuntimeChangeOptions,
  RuntimeChangePlan,
  RuntimeChangeResult,
  RuntimeChoices,
  RuntimePlanOptions,
  Site,
} from '@navette/core';
import type { RuntimeEditBackend, RuntimeEditInput } from '../backends.js';

/** The core functions this adapter calls (fakes in tests). */
export interface CoreRuntimeEditApi {
  runtimeChoices(runtime: DdevRuntime): Promise<RuntimeChoices>;
  planRuntimeChange(site: Site, change: RuntimeChange, opts: RuntimePlanOptions): Promise<RuntimeChangePlan>;
  applyRuntimeChange(plan: RuntimeChangePlan, ctx: JobContext, opts: RuntimeChangeOptions): Promise<RuntimeChangeResult>;
  revertRuntimeChange(
    plan: RuntimeChangePlan,
    snapshot: string,
    ctx: JobContext,
    opts: Pick<RuntimeChangeOptions, 'runtime' | 'registry'>,
  ): Promise<{ site: Site }>;
}

const CORE: CoreRuntimeEditApi = { runtimeChoices, planRuntimeChange, applyRuntimeChange, revertRuntimeChange };

export class CoreRuntimeEditBackend implements RuntimeEditBackend {
  private readonly core: CoreRuntimeEditApi;

  constructor(
    private readonly runtime: DdevRuntime,
    core: Partial<CoreRuntimeEditApi> = {},
  ) {
    this.core = { ...CORE, ...core };
  }

  choices(_site: Site): Promise<RuntimeChoices> {
    return this.core.runtimeChoices(this.runtime);
  }

  plan(site: Site, change: RuntimeChange): Promise<RuntimeChangePlan> {
    return this.core.planRuntimeChange(site, change, { runtime: this.runtime });
  }

  apply(plan: RuntimeChangePlan, ctx: JobContext, input: RuntimeEditInput): Promise<RuntimeChangeResult> {
    return this.core.applyRuntimeChange(plan, ctx, { runtime: this.runtime, registry: input.registry });
  }

  revert(plan: RuntimeChangePlan, snapshot: string, ctx: JobContext, input: RuntimeEditInput): Promise<{ site: Site }> {
    return this.core.revertRuntimeChange(plan, snapshot, ctx, { runtime: this.runtime, registry: input.registry });
  }
}
