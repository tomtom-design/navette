/*
 * Real new site: core's new-site API (CONTRACTS.md "new-site") behind the NewSiteBackend. Core
 * creates `<sitesRoot>/<folderName>/`, sets DDEV up, installs WordPress (blank) or pulls the
 * environment in full (clone), verifies, and only then adds the site to the registry; a failure or
 * a cancel removes what it created. The admin password reaches `wp core install` on stdin and is a
 * job secret: this adapter only passes it through.
 */
import { createSite, planNewSite, runtimeChoices } from '@navette/core';
import type {
  CreateSiteOptions,
  DdevRuntime,
  JobContext,
  NewSiteInput,
  NewSitePlan,
  NewSitePlanOptions,
  NewSiteResult,
  RuntimeChoices,
} from '@navette/core';
import type { NewSiteBackend, NewSitePlanInput, NewSiteRunInput } from '../backends.js';
import { transportOptions } from './sync.js';

/** The core functions this adapter calls (fakes in tests). */
export interface CoreNewSiteApi {
  runtimeChoices(runtime: DdevRuntime): Promise<RuntimeChoices>;
  planNewSite(input: NewSiteInput, opts: NewSitePlanOptions): Promise<NewSitePlan>;
  createSite(plan: NewSitePlan, input: NewSiteInput, ctx: JobContext, opts: CreateSiteOptions): Promise<NewSiteResult>;
}

const CORE: CoreNewSiteApi = { runtimeChoices, planNewSite, createSite };

export class CoreNewSiteBackend implements NewSiteBackend {
  private readonly core: CoreNewSiteApi;

  constructor(
    private readonly runtime: DdevRuntime,
    core: Partial<CoreNewSiteApi> = {},
    /** Pinned SFTP host keys (`<dataDir>/sftp_known_hosts.json`): a copy of an SFTP environment checks its key like a sync. */
    private readonly sftpKnownHostsFile?: string,
  ) {
    this.core = { ...CORE, ...core };
  }

  choices(): Promise<RuntimeChoices> {
    return this.core.runtimeChoices(this.runtime);
  }

  plan(input: NewSiteInput, opts: NewSitePlanInput): Promise<NewSitePlan> {
    return this.core.planNewSite(input, { runtime: this.runtime, registry: opts.registry, sitesRoot: opts.sitesRoot });
  }

  create(plan: NewSitePlan, input: NewSiteInput, ctx: JobContext, opts: NewSiteRunInput): Promise<NewSiteResult> {
    return this.core.createSite(plan, input, ctx, {
      runtime: this.runtime,
      registry: opts.registry,
      sitesRoot: opts.sitesRoot,
      // The clone's pull connects like a sync: Navette's own key for environments in `navette` identity mode, Navette's SFTP pins.
      ...transportOptions(opts.sshIdentity, this.sftpKnownHostsFile),
    });
  }
}
