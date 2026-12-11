/*
 * Database export, import and snapshot (T147) with the core calls the CLI makes (`navette db export|import|snapshot`,
 * packages/cli/src/commands/runtime.ts): the site's LocalTarget of the DDEV runtime. Nothing runs until a job calls it.
 */
import type { JobContext, LocalTarget, Site } from '@navette/core';
import type { DatabaseBackend } from '../backends.js';

export class CoreDatabaseBackend implements DatabaseBackend {
  constructor(private readonly runtime: { localTarget(site: Site): LocalTarget }) {}

  export(site: Site, file: string, ctx: JobContext, opts: { gzip: boolean }): Promise<void> {
    return this.runtime.localTarget(site).dbExport(file, ctx, { gzip: opts.gzip });
  }

  import(site: Site, file: string, ctx: JobContext): Promise<void> {
    return this.runtime.localTarget(site).dbImport(file, ctx);
  }

  snapshot(site: Site, name: string, ctx: JobContext): Promise<string> {
    return this.runtime.localTarget(site).snapshot(name, ctx);
  }

  restore(site: Site, name: string, ctx: JobContext): Promise<void> {
    return this.runtime.localTarget(site).restoreSnapshot(name, ctx);
  }
}
