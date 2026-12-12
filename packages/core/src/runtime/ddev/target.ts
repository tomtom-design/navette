import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { NavetteError } from '../../errors.js';
import type { JobContext } from '../../jobs/index.js';
import { wpSearchReplacePasses } from '../../sync/search-replace.js';
import type { SearchReplacePair } from '../../sync/search-replace.js';
import type { Site } from '../../types/index.js';
import type { ExecResult } from '../../util/exec.js';
import { translatedDumpFor } from '../../util/sql-collations.js';
import type { DbExportOptions, DbSnapshotInfo, LocalTarget } from '../types.js';
import type { DdevCli } from './cli.js';
import { CONTAINER_ROOT, relativeDocroot, TMP_DIR_REL } from './paths.js';
import { readProjectDbName } from './project.js';
import { DDEV_SNAPSHOTS_DIR_REL, listDdevSnapshots, parseDdevSnapshotFileName } from './snapshots.js';
import type { WebExec } from './web-exec.js';

const DB_USER = 'root';
const DB_PASS = 'root';

/** POSIX single-quoted shell word (for the container's `bash -c`; never run on the host). */
function shellWord(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export class DdevLocalTarget implements LocalTarget {
  readonly docroot: string;
  private readonly containerDocroot: string;

  constructor(
    readonly site: Site,
    private readonly cli: DdevCli,
    /** Faster path for read-only commands (`readOnly: true`); without it everything uses `ddev exec`. */
    private readonly web?: WebExec,
  ) {
    this.docroot = site.docroot;
    const rel = relativeDocroot(site.root, site.docroot);
    this.containerDocroot = rel === '.' ? CONTAINER_ROOT : `${CONTAINER_ROOT}/${rel}`;
  }

  /** Database WordPress uses (from the generated prepend / navette.json). */
  dbName(): Promise<string> {
    return readProjectDbName(this.site.root);
  }

  /**
   * Run a command in the web container with the docroot as cwd. `ddev exec --raw` does not forward
   * stdin (DDEV v1.25), so a command with `input` goes through the container's `bash -c` instead,
   * every argument single-quoted: argv is passed verbatim either way. `readOnly` (the caller's
   * explicit promise, never inferred) lets a command without input use `docker exec` (WebExec),
   * which falls back to `ddev exec` when the container can't be reached that way.
   */
  private async inWeb(
    argv: string[],
    ctx: JobContext | undefined,
    opts: { input?: string; timeoutMs?: number; env?: Record<string, string>; readOnly?: boolean } = {},
  ): Promise<ExecResult> {
    const envArgs = Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`);
    const inner = envArgs.length ? ['env', ...envArgs, ...argv] : argv;
    if (opts.readOnly === true && opts.input === undefined && this.web) {
      const fast = await this.web.run(this.site, this.containerDocroot, inner, {
        ...(ctx ? { log: ctx, signal: ctx.signal } : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      });
      if (fast) return fast;
    }
    const args =
      opts.input !== undefined
        ? ['exec', '-d', this.containerDocroot, inner.map(shellWord).join(' ')]
        : ['exec', '--raw', '-d', this.containerDocroot, '--', ...inner];
    return this.cli.ddev(args, {
      cwd: this.site.root,
      ...(ctx ? { log: ctx } : {}),
      ...(opts.input !== undefined ? { input: opts.input } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(ctx ? { signal: ctx.signal } : {}),
    });
  }

  /** `wp` with an optional database override (scratch DB). */
  private wpOn(
    dbName: string | undefined,
    args: string[],
    ctx?: JobContext,
    opts: { input?: string; timeoutMs?: number; readOnly?: boolean } = {},
  ) {
    return this.inWeb(['wp', ...args], ctx, { ...opts, ...(dbName ? { env: { NAVETTE_DB_NAME: dbName } } : {}) });
  }

  wp(args: string[], ctx?: JobContext, opts: { input?: string; timeoutMs?: number; readOnly?: boolean } = {}): Promise<ExecResult> {
    return this.wpOn(undefined, args, ctx, opts);
  }

  async homeUrl(ctx?: JobContext): Promise<string> {
    const r = await this.wpOn(undefined, ['option', 'get', 'home', '--skip-plugins', '--skip-themes'], ctx, { readOnly: true });
    const url = r.stdout.trim().split('\n').pop()?.trim() ?? '';
    if (!url) throw new NavetteError('RUNTIME_HOME_URL', 'wp option get home returned nothing');
    return url;
  }

  /** Table names (WP prefix) of `dbName`, minus `excludeTables`; `tables` wins when given. */
  private async tableList(dbName: string | undefined, opts: DbExportOptions, ctx: JobContext): Promise<string[]> {
    let tables = opts.tables;
    if (!tables || tables.length === 0) {
      const r = await this.wpOn(
        dbName,
        ['db', 'tables', '--all-tables-with-prefix', '--format=csv', '--skip-plugins', '--skip-themes'],
        ctx,
        { readOnly: true },
      );
      tables = r.stdout
        .trim()
        .split(/[\n,]/)
        .map((t) => t.trim())
        .filter(Boolean);
      if (tables.length === 0) throw new NavetteError('RUNTIME_NO_TABLES', 'no WordPress tables found in the local database');
    }
    const excluded = new Set(opts.excludeTables ?? []);
    return tables.filter((t) => !excluded.has(t));
  }

  /** mysqldump (in the db container, so versions match) streamed to `destFile` on the host. */
  private async dump(db: string, tables: string[], destFile: string, gzip: boolean, ctx: JobContext, extraArgs: string[] = []): Promise<void> {
    await mkdir(path.dirname(destFile), { recursive: true });
    const tmp = `${destFile}.partial-${randomBytes(4).toString('hex')}`;
    const file = createWriteStream(tmp);
    const sink = gzip ? createGzip() : file;
    if (gzip) (sink as ReturnType<typeof createGzip>).pipe(file);
    try {
      await this.cli.ddev(
        [
          'exec', '-s', 'db', '--raw', '--', 'env', `MYSQL_PWD=${DB_PASS}`, 'mysqldump', `-u${DB_USER}`,
          '--single-transaction', '--routines', '--triggers', '--default-character-set=utf8mb4', '--no-tablespaces',
          ...extraArgs, db, ...tables,
        ],
        { cwd: this.site.root, log: ctx, signal: ctx.signal, stdoutTo: sink, capture: false, stderrLevel: 'warn' },
      );
      await finished(file);
      await rename(tmp, destFile);
    } catch (err) {
      file.destroy();
      await rm(tmp, { force: true });
      throw err;
    }
  }

  async dbExport(destFile: string, ctx: JobContext, opts: DbExportOptions = {}): Promise<void> {
    const db = await this.dbName();
    const tables = await this.tableList(undefined, opts, ctx);
    await this.dump(db, tables, destFile, opts.gzip ?? false, ctx);
  }

  /**
   * Every table of the site's database (not only the WP prefix), routines and triggers included:
   * a full copy for recreating the database volume (runtime-edits). gzip when `destFile` ends in .gz.
   */
  async dbExportAll(destFile: string, ctx: JobContext): Promise<void> {
    await this.dump(await this.dbName(), [], destFile, destFile.endsWith('.gz'), ctx);
  }

  /**
   * Import a .sql / .sql.gz dump into the site's database: the tables in the dump replace the same
   * tables, other tables stay (--no-drop). Collations this site's server
   * (`site.runtime.database`) does not know, e.g. MySQL 8's utf8mb4_0900_* on MariaDB 10.11, are
   * rewritten on a copy next to the dump first, which is imported and then deleted.
   */
  async dbImport(srcFile: string, ctx: JobContext): Promise<void> {
    const db = await this.dbName();
    const translated = await translatedDumpFor(srcFile, this.site.runtime.database, ctx);
    try {
      await this.importInto(db, translated ?? srcFile, ctx);
    } finally {
      if (translated) await rm(translated, { force: true });
    }
  }

  private async importInto(db: string, srcFile: string, ctx: JobContext): Promise<void> {
    // import-db with --no-drop: the tables in the dump replace the same tables, other tables stay; it reads .sql / .sql.gz.
    await this.cli.ddev(['import-db', '--database', db, '--file', path.resolve(srcFile), '--no-drop', '--no-progress'], {
      cwd: this.site.root,
      log: ctx,
      signal: ctx.signal,
      timeoutMs: 60 * 60_000,
    });
  }

  async snapshot(name: string, ctx: JobContext): Promise<string> {
    await this.cli.ddev(['snapshot', '--name', name], { cwd: this.site.root, log: ctx, signal: ctx.signal, timeoutMs: 30 * 60_000 });
    return name;
  }

  async restoreSnapshot(name: string, ctx: JobContext): Promise<void> {
    await this.cli.ddev(['snapshot', 'restore', name], { cwd: this.site.root, log: ctx, signal: ctx.signal, timeoutMs: 30 * 60_000 });
  }

  /**
   * Reads `<root>/.ddev/db_snapshots` on the host: works on a stopped site, runs no `ddev` / container.
   * A site folder that is gone or unreachable (moved, unmounted volume) throws SITE_ROOT_MISSING rather
   * than reading as "no snapshots"; a present folder without `.ddev/db_snapshots` is an empty list.
   */
  async listSnapshots(_ctx?: JobContext): Promise<DbSnapshotInfo[]> {
    const root = this.site.root;
    const st = await stat(root).catch((err: unknown) => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      throw err;
    });
    if (!st?.isDirectory()) throw new NavetteError('SITE_ROOT_MISSING', `The site folder ${root} was not found`);
    return listDdevSnapshots(path.join(root, DDEV_SNAPSHOTS_DIR_REL));
  }

  /**
   * Removes on the host every entry of `<root>/.ddev/db_snapshots` that is snapshot `name`: a file whose
   * parsed snapshot name is `name` (any db type, version or compression) or an old-style folder named
   * exactly `name`. Runs no `ddev` / container. An absent folder or no match does nothing.
   */
  async removeSnapshot(name: string, _ctx?: JobContext): Promise<void> {
    const dir = path.join(this.site.root, DDEV_SNAPSHOTS_DIR_REL);
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return;
      throw err;
    }
    for (const e of entries) {
      const match = e.isFile() ? parseDdevSnapshotFileName(e.name)?.name === name : e.isDirectory() && e.name === name;
      if (match) await rm(path.join(dir, e.name), { recursive: true, force: true });
    }
  }

  async searchReplace(pairs: SearchReplacePair[], ctx: JobContext): Promise<void> {
    await this.replaceIn(undefined, pairs, ctx);
  }

  private async replaceIn(dbName: string | undefined, pairs: SearchReplacePair[], ctx: JobContext): Promise<void> {
    for (const pass of wpSearchReplacePasses(pairs)) {
      const r = await this.wpOn(
        dbName,
        [
          'search-replace', pass.search, pass.replace, ...(pass.regex ? ['--regex'] : []),
          '--all-tables-with-prefix', '--precise', '--skip-columns=guid', '--format=count', '--skip-plugins', '--skip-themes',
        ],
        ctx,
        { timeoutMs: 30 * 60_000 },
      );
      const count = r.stdout.trim().split('\n').pop()?.trim() ?? '?';
      ctx.info(`search-replace ${pass.label}: ${count} replacement(s)`);
    }
  }

  async exportWithReplacements(
    pairs: SearchReplacePair[],
    destFile: string,
    ctx: JobContext,
    opts: DbExportOptions = {},
  ): Promise<void> {
    const live = await this.dbName();
    const scratch = `navette_scratch_${randomBytes(5).toString('hex')}`;
    const tmpDir = path.join(this.site.root, TMP_DIR_REL);
    const tmpDump = path.join(tmpDir, `${scratch}.sql`);
    await mkdir(tmpDir, { recursive: true });
    try {
      const tables = await this.tableList(undefined, opts, ctx);
      ctx.info(`copying ${tables.length} table(s) to scratch database ${scratch}`);
      await this.dump(live, tables, tmpDump, false, ctx);
      await this.importInto(scratch, tmpDump, ctx);
      await rm(tmpDump, { force: true });
      // Every pass (regex marking, literal, marker cleanup) targets the scratch copy: an interrupted run
      // leaves the live DB untouched and the scratch DB is dropped below.
      await this.replaceIn(scratch, pairs, ctx);
      // REPLACE INTO rather than INSERT: while the destination imports this dump, its live WordPress can
      // re-create rows (e.g. theme-pattern transients) between CREATE TABLE and the data, and a plain
      // INSERT then aborts the import with a duplicate key, leaving the remote half-imported.
      await this.dump(scratch, tables, destFile, destFile.endsWith('.gz') || (opts.gzip ?? false), ctx, ['--replace']);
    } finally {
      await rm(tmpDump, { force: true }).catch(() => undefined);
      await this.dropDatabase(scratch, ctx).catch((err: unknown) => {
        ctx.warn(`could not drop scratch database ${scratch}: ${String(err)}`);
      });
    }
  }

  private async dropDatabase(db: string, ctx: JobContext): Promise<void> {
    if (!/^navette_scratch_[0-9a-f]+$/.test(db)) throw new NavetteError('RUNTIME_UNSAFE_DB', `refusing to drop ${db}`);
    await this.cli.ddev(
      ['exec', '-s', 'db', '--raw', '--', 'env', `MYSQL_PWD=${DB_PASS}`, 'mysql', `-u${DB_USER}`, '-e', `DROP DATABASE IF EXISTS \`${db}\``],
      { cwd: this.site.root, log: ctx },
    );
  }
}
