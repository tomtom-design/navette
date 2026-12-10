/*
 * Demo Delete Site (T72): DDEV-like output for the export and the removal, an export size kept in memory,
 * and a Trash that moves nothing. Never touches the disk, DDEV nor the registry: a "deleted" or "removed"
 * site is only hidden (the service's site list leaves it out) until the next launch or demo reset. T117: the
 * record of a delete that got past `ddev delete` is kept in memory too (reset with the rest).
 *
 * Scenario (NAVETTE_DEMO_DELETE, read on each Trash call; the e2e suite sets it):
 *  - unset / `ok`: the Trash works;
 *  - `trash-fails`: the Trash fails after the simulated project removal (DELETE_TRASH_FAILED), as on a volume
 *    without a Trash; the next delete resumes from the earlier export, or the sheet offers Remove from Navette.
 */
import path from 'node:path';
import { projectName } from '@navette/core';
import type { JobContext, Site } from '@navette/core';
import type { DeleteSiteBackend, ExportCheck } from '../backends.js';
import type { DdevProjectRef } from '../delete-guard.js';
import { MemoryDeleteProgressStore } from '../delete-progress.js';
import { sleep } from './sleep.js';

export const DEMO_DELETE_ENV = 'NAVETTE_DEMO_DELETE';

const DEMO_TABLES = ['wp_options', 'wp_posts', 'wp_postmeta', 'wp_users', 'wp_usermeta', 'wp_terms', 'wp_term_taxonomy', 'wp_comments'];

export class DemoDeleteSite implements DeleteSiteBackend {
  private readonly speed: number;
  private readonly hidden = new Set<string>();
  /** Simulated exports: file → bytes. */
  private readonly exports = new Map<string, number>();
  /** Folders whose simulated DDEV project was removed. */
  private readonly removed = new Set<string>();

  private readonly progress = new MemoryDeleteProgressStore();
  private readonly env: NodeJS.ProcessEnv;

  readonly simulated: NonNullable<DeleteSiteBackend['simulated']>;

  /** `env` default: process.env (NAVETTE_DEMO_DELETE). */
  constructor(private readonly opts: { listSites: () => Promise<Site[]>; speed?: number; env?: NodeJS.ProcessEnv }) {
    this.speed = opts.speed ?? 1;
    this.env = opts.env ?? process.env;
    this.simulated = {
      trash: async (folder, ctx) => {
        await this.delay(320, ctx);
        if (this.scenario() === 'trash-fails') throw new Error('the volume that holds it has no Trash');
        ctx.info(`demo: ${folder} stays where it is (nothing is moved to the Trash)`);
      },
      forget: (siteId) => {
        this.hidden.add(siteId);
      },
      isHidden: (siteId) => this.hidden.has(siteId),
      progress: this.progress,
    };
  }

  private scenario(): string {
    return this.env[DEMO_DELETE_ENV]?.trim().toLowerCase() ?? '';
  }

  private delay(ms: number, ctx: JobContext): Promise<void> {
    return sleep(ms * this.speed, ctx.signal);
  }

  realpath(p: string): Promise<string> {
    return Promise.resolve(path.resolve(p));
  }

  isSymlink(): Promise<boolean> {
    return Promise.resolve(false);
  }

  fileSize(p: string): Promise<number | undefined> {
    return Promise.resolve(this.exports.get(p));
  }

  isNavetteProject(): Promise<boolean> {
    return Promise.resolve(true);
  }

  async projects(): Promise<DdevProjectRef[]> {
    const sites = await this.opts.listSites();
    return sites
      .filter((s) => !this.hidden.has(s.id) && !this.removed.has(path.resolve(s.root)))
      .map((s) => ({ name: projectName(s.slug), approot: path.resolve(s.root), status: 'stopped' }));
  }

  describe(site: Site): Promise<DdevProjectRef | undefined> {
    const root = path.resolve(site.root);
    return Promise.resolve(this.removed.has(root) ? undefined : { name: projectName(site.slug), approot: root, status: 'running' });
  }

  async exportDatabase(site: Site, file: string, ctx: JobContext): Promise<void> {
    ctx.log('info', '$ ddev exec -s db mysqldump --single-transaction --routines --triggers db', { stream: 'system' });
    const tables = DEMO_TABLES;
    for (const [i, table] of tables.entries()) {
      ctx.progress(i + 1, tables.length, { unit: 'tables', message: table });
      await this.delay(140, ctx);
    }
    const bytes = 4_812_377 + (site.slug.length % 7) * 131_072;
    this.exports.set(file, bytes);
    ctx.info(`demo: nothing written (${path.basename(file)} would hold about ${Math.round(bytes / 1024 / 1024)} MB)`);
  }

  async remove(site: Site, ctx: JobContext): Promise<void> {
    const project = projectName(site.slug);
    for (const line of [
      `Container ddev-${project}-web  Removed`,
      `Container ddev-${project}-db  Removed`,
      `Volume ${project}-${site.runtime.database.type}  Removed`,
      `Project ${project} was deleted. Your code and configuration are unchanged.`,
    ]) {
      ctx.log('info', line, { stream: 'stdout' });
      await this.delay(260, ctx);
    }
    this.removed.add(path.resolve(site.root));
  }

  folderIdentity(p: string): Promise<string> {
    return Promise.resolve(`demo:${path.resolve(p)}`);
  }

  /** The simulated export: complete, the demo tables, about four times its compressed size. */
  inspectExport(file: string): Promise<ExportCheck> {
    const bytes = this.exports.get(file);
    if (bytes === undefined) return Promise.reject(new Error(`${file} does not exist`));
    return Promise.resolve({ complete: true, bytes: bytes * 4, tables: [...DEMO_TABLES] });
  }

  tablePrefix(): Promise<string | undefined> {
    return Promise.resolve('wp_');
  }

  /** Demo sites are never on disk: their setup state is the simulated one. */
  unreadableReason(): Promise<string | undefined> {
    return Promise.resolve(undefined);
  }

  reset(): void {
    this.hidden.clear();
    this.exports.clear();
    this.removed.clear();
    this.progress.reset();
  }
}
