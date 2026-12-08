/*
 * Real "Set Up in Navette": core's adopt API (CONTRACTS.md#adopt v2) behind the SetupBackend.
 * Core copies the Local site into `<sitesRoot>/<folderName>`, sets DDEV up on the copy and updates
 * the registry (root, docroot, localUrl, importedFrom) itself: this adapter only passes options.
 */
import { adoptLocalSite, planAdoptLocalSite, siteSetupState } from '@navette/core';
import type { AdoptOptions, AdoptPlan, AdoptPlanOptions, AdoptResult, DdevRuntime, JobContext, Site, SiteSetupState } from '@navette/core';
import type { SetupBackend, SetupPlanInput, SetupRunInput } from '../backends.js';

/** The core functions this adapter calls (fakes in tests). */
export interface CoreAdoptApi {
  siteSetupState(site: Site): Promise<SiteSetupState>;
  planAdoptLocalSite(site: Site, opts: AdoptPlanOptions): Promise<AdoptPlan>;
  adoptLocalSite(site: Site, ctx: JobContext, opts: AdoptOptions): Promise<AdoptResult>;
}

const CORE: CoreAdoptApi = { siteSetupState, planAdoptLocalSite, adoptLocalSite };

export class CoreSetupBackend implements SetupBackend {
  private readonly core: CoreAdoptApi;

  constructor(
    private readonly runtime: DdevRuntime,
    core: Partial<CoreAdoptApi> = {},
  ) {
    this.core = { ...CORE, ...core };
  }

  state(site: Site): Promise<SiteSetupState> {
    return this.core.siteSetupState(site);
  }

  plan(site: Site, input: SetupPlanInput): Promise<AdoptPlan> {
    return this.core.planAdoptLocalSite(site, this.planOptions(input));
  }

  adopt(site: Site, ctx: JobContext, input: SetupRunInput): Promise<AdoptResult> {
    return this.core.adoptLocalSite(site, ctx, {
      ...this.planOptions(input),
      registry: input.registry,
      ...(input.reimport ? { reimport: true } : {}),
    });
  }

  private planOptions(input: SetupPlanInput): AdoptPlanOptions {
    return {
      runtime: this.runtime,
      sitesRoot: input.sitesRoot,
      ...(input.localDir ? { localDir: input.localDir } : {}),
      ...(input.folderName ? { folderName: input.folderName } : {}),
      ...(input.dbSource ? { dbSource: input.dbSource } : {}),
    };
  }
}
