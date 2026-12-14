/*
 * Demo database export, import and snapshot (T147): simulated jobs with DDEV-like output and progress, about two
 * seconds each at demo speed. Never reads or writes a file (an export leaves no file: "Demo: nothing is real") and
 * never runs DDEV. Like DDEV, it refuses a site that isn't running (the service starts it first).
 *
 * Scenario (NAVETTE_DEMO_DB, read on each call; screenshot scenes and the e2e suite set it):
 *  - unset: everything works;
 *  - `import-fails`: the import stops on an SQL error once part of the file is in (the service restores the snapshot);
 *  - `restore-fails`: the import fails as above, and restoring the snapshot fails too.
 * T173: a failure before writing needs no scenario: the service checks the chosen file before the snapshot with either
 * backend (gone, not gzip: DB_FILE_INVALID, nothing touched), and T179 again after it, reading a .sql.gz through gunzip
 * (removed meanwhile, cut short or damaged: DB_FILE_INVALID, the snapshot kept, nothing restored).
 */
import { NavetteError } from '@navette/core';
import type { JobContext, Site } from '@navette/core';
import type { DatabaseBackend, RuntimeBackend } from '../backends.js';
import { int, rng } from './fixtures.js';
import { sleep } from './sleep.js';

export const DEMO_DB_ENV = 'NAVETTE_DEMO_DB';

/** A WordPress database's tables, in mysqldump's order. */
const TABLES = [
  'wp_commentmeta',
  'wp_comments',
  'wp_links',
  'wp_options',
  'wp_postmeta',
  'wp_posts',
  'wp_term_relationships',
  'wp_term_taxonomy',
  'wp_termmeta',
  'wp_terms',
  'wp_usermeta',
  'wp_users',
];

export interface DemoDatabaseOptions {
  runtime: Pick<RuntimeBackend, 'status'>;
  /** Delay multiplier (0 = instant, for tests). */
  speed?: number;
  /** Default: process.env (NAVETTE_DEMO_DB). */
  env?: NodeJS.ProcessEnv;
}

export class DemoDatabase implements DatabaseBackend {
  readonly simulated = true as const;
  private readonly speed: number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly opts: DemoDatabaseOptions) {
    this.speed = opts.speed ?? 1;
    this.env = opts.env ?? process.env;
  }

  async export(site: Site, file: string, ctx: JobContext, opts: { gzip: boolean }): Promise<void> {
    await this.requireRunning(site);
    const d = (ms: number) => sleep(ms * this.speed, ctx.signal);
    ctx.log('info', `$ ddev exec -s db mysqldump --single-transaction --routines --triggers db ${TABLES.length} tables${opts.gzip ? ' | gzip' : ''}`, { stream: 'stdout' });
    for (const [i, table] of TABLES.entries()) {
      ctx.progress(i + 1, TABLES.length, { unit: 'tables', message: `Exporting ${table}` });
      ctx.log('info', `-- Dumping data for table \`${table}\``, { stream: 'stdout' });
      await d(140);
    }
    ctx.log('info', '-- Dump completed', { stream: 'stdout' });
    ctx.info(`Demo backend: nothing was written to ${file}`);
  }

  async import(site: Site, file: string, ctx: JobContext): Promise<void> {
    await this.requireRunning(site);
    const d = (ms: number) => sleep(ms * this.speed, ctx.signal);
    const total = int(rng(`${site.id}:${file}`), 4_000_000, 40_000_000);
    const fails = this.scenario() === 'import-fails' || this.scenario() === 'restore-fails';
    ctx.log('info', `$ ddev import-db --database db --file ${file} --no-drop --no-progress`, { stream: 'stdout' });
    const steps = 6;
    for (let i = 1; i <= steps; i++) {
      await d(220);
      if (fails && i === 4) {
        ctx.log('warn', 'ERROR 1064 (42000) at line 4127: You have an error in your SQL syntax', { stream: 'stderr' });
        throw new NavetteError('DB_IMPORT_FAILED', 'ddev import-db exited with code 1: ERROR 1064 (42000) at line 4127: You have an error in your SQL syntax');
      }
      ctx.progress(Math.round((total * i) / steps), total, { unit: 'bytes', message: 'Importing the database' });
    }
    ctx.log('info', `Successfully imported database 'db' for ${site.slug}`, { stream: 'stdout' });
  }

  async snapshot(site: Site, name: string, ctx: JobContext): Promise<string> {
    await this.requireRunning(site);
    const d = (ms: number) => sleep(ms * this.speed, ctx.signal);
    ctx.log('info', `$ ddev snapshot --name ${name}`, { stream: 'stdout' });
    await d(400);
    ctx.log('info', `Creating database snapshot ${name}`, { stream: 'stdout' });
    await d(500);
    ctx.log('info', `Created database snapshot ${name}`, { stream: 'stdout' });
    return name;
  }

  async restore(site: Site, name: string, ctx: JobContext): Promise<void> {
    await this.requireRunning(site);
    const d = (ms: number) => sleep(ms * this.speed, ctx.signal);
    ctx.log('info', `$ ddev snapshot restore ${name}`, { stream: 'stdout' });
    await d(500);
    if (this.scenario() === 'restore-fails') {
      throw new NavetteError('EXEC_FAILED', `ddev snapshot restore exited with code 1: failed to restore snapshot ${name}`);
    }
    ctx.log('info', `Database snapshot ${name} was restored`, { stream: 'stdout' });
  }

  private scenario(): string | undefined {
    return this.env[DEMO_DB_ENV]?.trim() || undefined;
  }

  private async requireRunning(site: Site): Promise<void> {
    const status = await this.opts.runtime.status(site);
    if (status.state !== 'running') throw new NavetteError('SITE_NOT_RUNNING', `${site.slug} is not running: start it first`);
  }
}
