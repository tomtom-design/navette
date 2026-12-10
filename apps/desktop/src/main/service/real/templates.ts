/*
 * Real site templates (T76): core's TemplateStore (`<dataDir>/templates.json`, shared with the CLI), checkTemplate
 * and applyTemplate (CONTRACTS.md#site-templates) behind the TemplateBackend. Core clones with hooks and submodules
 * off, copies without ever overwriting, runs only the template's own commands (spawn, no shell) and activates last;
 * this adapter passes main's host command PATH as `extraPath` so a template's npm is found (nvm, Volta…).
 */
import { applyTemplate, checkTemplate, TemplateStore } from '@navette/core';
import type {
  ApplyTemplateOptions,
  CheckTemplateResult,
  JobContext,
  RuntimeProvider,
  Site,
  SiteTemplate,
  TemplateInputs,
  TemplateResult,
  TemplateToolOptions,
} from '@navette/core';
import type { TemplateBackend, TemplateStoreLike } from '../backends.js';

/** The core functions this adapter calls (fakes in tests). */
export interface CoreTemplateApi {
  checkTemplate(template: SiteTemplate, opts: TemplateToolOptions & { signal?: AbortSignal }): Promise<CheckTemplateResult>;
  applyTemplate(site: Site, template: SiteTemplate, inputs: TemplateInputs, ctx: JobContext, opts: ApplyTemplateOptions): Promise<TemplateResult>;
}

const CORE: CoreTemplateApi = { checkTemplate, applyTemplate };

/** A Check clones at most this long (the whole call is also bounded by main's own timeout). */
export const TEMPLATE_CHECK_CLONE_TIMEOUT_MS = 90_000;

export class CoreTemplateBackend implements TemplateBackend {
  readonly store: TemplateStoreLike;
  private readonly core: CoreTemplateApi;

  constructor(
    private readonly runtime: Pick<RuntimeProvider, 'localTarget'>,
    /** Navette data dir: templates.json and the site lock. */
    private readonly dataDir: string,
    core: Partial<CoreTemplateApi> = {},
    store?: TemplateStoreLike,
  ) {
    this.core = { ...CORE, ...core };
    this.store = store ?? new TemplateStore(dataDir);
  }

  check(template: SiteTemplate, opts: { extraPath: readonly string[]; signal?: AbortSignal }): Promise<CheckTemplateResult> {
    return this.core.checkTemplate(template, {
      extraPath: opts.extraPath,
      cloneTimeoutMs: TEMPLATE_CHECK_CLONE_TIMEOUT_MS,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  }

  apply(site: Site, template: SiteTemplate, inputs: TemplateInputs, ctx: JobContext, opts: { extraPath: readonly string[] }): Promise<TemplateResult> {
    return this.core.applyTemplate(site, template, inputs, ctx, { runtime: this.runtime, dataDir: this.dataDir, extraPath: opts.extraPath });
  }
}
