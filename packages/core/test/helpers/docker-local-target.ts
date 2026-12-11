import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { exec, SiteSchema, wpSearchReplacePasses } from '../../src/index.js';
import type { DbExportOptions, DbSnapshotInfo, ExecResult, JobContext, LocalTarget, SearchReplacePair, Site } from '../../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
/**
 * test/remotes of this checkout. NAVETTE_REMOTES_DIR points at another one: a git worktree has no
 * connection.json/.keys/.local-site of its own and must drive the remotes the main checkout started.
 */
const remotesDir = process.env.NAVETTE_REMOTES_DIR ? resolve(process.env.NAVETTE_REMOTES_DIR) : resolve(here, '../../../../test/remotes');

/** Absolute host path of the compose file that defines `local-wp` / `local-db`. */
export const composeFile = join(remotesDir, 'docker-compose.yml');
/** Absolute host path of the bind-mounted WordPress docroot of `local-wp`. */
export const localDocroot = join(remotesDir, '.local-site');
export const LOCAL_URL = 'http://localhost:8083';

/**
 * A local stand-in = a compose file defining `local-wp` + `local-db`, its bind-mounted docroot and URL.
 * The default is test/remotes' `local-wp`; suites that must not share it bring their own compose project.
 */
export interface LocalStandIn {
  composeFile: string;
  docroot: string;
  url: string;
}
export const DEFAULT_STAND_IN: LocalStandIn = { composeFile, docroot: localDocroot, url: LOCAL_URL };

const CONTAINER_DOCROOT = '/var/www/html';
const WP_USER = 'www-data';
const DB_ROOT_PW = 'root';
const COMPOSE_TIMEOUT = 180_000;

type Pair = SearchReplacePair;

interface ComposeOpts {
  standIn?: LocalStandIn;
  user?: string;
  env?: Record<string, string>;
  ctx?: JobContext;
  input?: string;
  stdoutTo?: Writable;
  timeoutMs?: number;
  capture?: boolean;
}

function compose(args: string[], opts: ComposeOpts = {}): Promise<ExecResult> {
  return exec('docker', ['compose', '-f', (opts.standIn ?? DEFAULT_STAND_IN).composeFile, ...args], {
    ...(opts.ctx ? { log: opts.ctx, signal: opts.ctx.signal } : {}),
    ...(opts.input !== undefined ? { input: opts.input } : {}),
    ...(opts.stdoutTo ? { stdoutTo: opts.stdoutTo } : {}),
    timeoutMs: opts.timeoutMs ?? COMPOSE_TIMEOUT,
    ...(opts.capture === false ? { capture: false } : {}),
  });
}

function composeExec(service: 'local-wp' | 'local-db', cmd: string[], opts: ComposeOpts = {}): Promise<ExecResult> {
  const flags = ['exec', '-T'];
  if (opts.user) flags.push('-u', opts.user);
  for (const [k, v] of Object.entries(opts.env ?? {})) flags.push('-e', `${k}=${v}`);
  return compose([...flags, service, ...cmd], opts);
}

/** MariaDB root client inside local-db (`sql` fed on stdin). */
function dbRoot(sql: string, ctx?: JobContext, standIn?: LocalStandIn): Promise<ExecResult> {
  return composeExec('local-db', ['mariadb', '-uroot', `-p${DB_ROOT_PW}`], { input: sql, ...(ctx ? { ctx } : {}), ...(standIn ? { standIn } : {}) });
}

/** Write to `dest`, gzipping when asked; returns the stream to hand to exec as `stdoutTo` and a done promise. */
function fileSink(dest: string, gzip: boolean | undefined): { stream: Writable; done: Promise<void> } {
  const file = createWriteStream(dest);
  if (!gzip) {
    return {
      stream: file,
      done: new Promise<void>((res, rej) => {
        file.once('close', res);
        file.once('error', rej);
      }),
    };
  }
  const gz = createGzip();
  return { stream: gz, done: pipeline(gz, file) };
}

export class DockerLocalTarget implements LocalTarget {
  readonly site: Site;
  readonly docroot: string;

  constructor(
    site?: Site,
    readonly standIn: LocalStandIn = DEFAULT_STAND_IN,
  ) {
    this.site = site ?? localSiteFixture(standIn);
    this.docroot = standIn.docroot;
  }

  private runWp(
    args: string[],
    o: { ctx?: JobContext; env?: Record<string, string>; input?: string; stdoutTo?: ComposeOpts['stdoutTo']; timeoutMs?: number } = {},
  ): Promise<ExecResult> {
    return composeExec('local-wp', ['wp', `--path=${CONTAINER_DOCROOT}`, ...args], { user: WP_USER, standIn: this.standIn, ...o });
  }

  wp(args: string[], ctx?: JobContext, opts?: { input?: string; timeoutMs?: number }): Promise<ExecResult> {
    return this.runWp(args, {
      ...(ctx ? { ctx } : {}),
      ...(opts?.input !== undefined ? { input: opts.input } : {}),
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    });
  }

  async homeUrl(ctx?: JobContext): Promise<string> {
    return (await this.runWp(['option', 'get', 'home'], ctx ? { ctx } : {})).stdout.trim();
  }

  private exportArgs(opts: DbExportOptions | undefined): string[] {
    const args = ['db', 'export', '-'];
    if (opts?.tables?.length) args.push(`--tables=${opts.tables.join(',')}`);
    if (opts?.excludeTables?.length) args.push(`--exclude_tables=${opts.excludeTables.join(',')}`);
    return args;
  }

  private async exportTo(
    dest: string,
    ctx: JobContext,
    opts?: DbExportOptions,
    env?: Record<string, string>,
    extraArgs: string[] = [],
  ): Promise<void> {
    const sink = fileSink(dest, opts?.gzip);
    const run = this.runWp([...this.exportArgs(opts), ...extraArgs], { ctx, stdoutTo: sink.stream, ...(env ? { env } : {}) });
    try {
      await run;
    } catch (err) {
      sink.stream.destroy();
      await sink.done.catch(() => undefined);
      throw err;
    }
    await sink.done;
  }

  dbExport(destFile: string, ctx: JobContext, opts?: DbExportOptions): Promise<void> {
    return this.exportTo(destFile, ctx, opts);
  }

  async dbImport(srcFile: string, ctx: JobContext): Promise<void> {
    const id = randomBytes(6).toString('hex');
    const gz = srcFile.endsWith('.gz');
    let hostFile = srcFile;
    let tmpHost: string | undefined;
    if (gz) {
      tmpHost = join(tmpdir(), `navette-import-${id}.sql`);
      await pipeline(createReadStream(srcFile), createGunzip(), createWriteStream(tmpHost));
      hostFile = tmpHost;
    }
    const remote = `/tmp/navette-import-${id}.sql`;
    try {
      await compose(['cp', hostFile, `local-wp:${remote}`], { ctx, standIn: this.standIn });
      await this.runWp(['db', 'import', remote], { ctx });
    } finally {
      await composeExec('local-wp', ['rm', '-f', remote], { user: 'root', standIn: this.standIn }).catch(() => undefined);
      if (tmpHost) await rm(tmpHost, { force: true });
    }
  }

  private snapshotPath(name: string): string {
    return join(tmpdir(), 'navette-local-snapshots', `${name.replace(/[^A-Za-z0-9._-]/g, '_')}.sql`);
  }

  async snapshot(name: string, ctx: JobContext): Promise<string> {
    const file = this.snapshotPath(name);
    await mkdir(dirname(file), { recursive: true });
    await this.exportTo(file, ctx);
    return name;
  }

  async restoreSnapshot(name: string, ctx: JobContext): Promise<void> {
    const file = this.snapshotPath(name);
    // Full reset is right here: the snapshot is the complete DB.
    await dbRoot('DROP DATABASE IF EXISTS wordpress; CREATE DATABASE wordpress;', ctx, this.standIn);
    await this.dbImport(file, ctx);
  }

  /** The snapshot files in the shared host folder (names as written, i.e. already file-safe). */
  async listSnapshots(): Promise<DbSnapshotInfo[]> {
    const dir = dirname(this.snapshotPath('x'));
    const names = await readdir(dir).catch(() => [] as string[]);
    const out: DbSnapshotInfo[] = [];
    for (const f of names.filter((n) => n.endsWith('.sql'))) {
      const st = await stat(join(dir, f)).catch(() => undefined);
      if (st) out.push({ name: f.slice(0, -'.sql'.length), at: st.mtime.toISOString(), sizeBytes: st.size });
    }
    return out.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''));
  }

  /** The snapshot's file in the shared host folder; none is not an error. */
  async removeSnapshot(name: string): Promise<void> {
    await rm(this.snapshotPath(name), { force: true });
  }

  async searchReplace(pairs: Pair[], ctx: JobContext, env?: Record<string, string>): Promise<void> {
    for (const p of wpSearchReplacePasses(pairs)) {
      const args = ['search-replace', p.search, p.replace, ...(p.regex ? ['--regex'] : []), '--all-tables-with-prefix'];
      await this.runWp(args, { ctx, ...(env ? { env } : {}) });
    }
  }

  async exportWithReplacements(pairs: Pair[], destFile: string, ctx: JobContext, opts?: DbExportOptions): Promise<void> {
    const scratch = `navette_scratch_${randomBytes(5).toString('hex')}`;
    const env = { NAVETTE_DB_NAME: scratch };
    try {
      await dbRoot(`CREATE DATABASE \`${scratch}\`; GRANT ALL ON \`${scratch}\`.* TO 'wordpress'@'%';`, ctx, this.standIn);
      // Shell runs INSIDE the db container only (to pipe dump -> scratch).
      await composeExec(
        'local-db',
        ['sh', '-c', `mariadb-dump -uroot -p${DB_ROOT_PW} wordpress | mariadb -uroot -p${DB_ROOT_PW} "$0"`, scratch],
        { ctx, standIn: this.standIn },
      );
      // Every pass runs on the scratch copy only (env), never on `wordpress`.
      await this.searchReplace(pairs, ctx, env);
      // REPLACE INTO, like DdevLocalTarget: a live remote can re-create rows (transients) during the import.
      await this.exportTo(destFile, ctx, opts, env, ['--replace']);
    } finally {
      await dbRoot(`DROP DATABASE IF EXISTS \`${scratch}\`;`, undefined, this.standIn).catch(() => undefined);
    }
  }
}

export function localSiteFixture(standIn: LocalStandIn = DEFAULT_STAND_IN): Site {
  return SiteSchema.parse({
    id: 'e2e-local',
    slug: 'e2e-local',
    name: 'E2E Local',
    root: dirname(standIn.docroot),
    docroot: standIn.docroot,
    localUrl: standIn.url,
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mariadb', version: '11.4' }, webserver: 'apache-fpm' },
    environments: [],
  });
}

/** Bring local-wp up, wipe docroot + DB, install a fresh WordPress with one post "Local Only Post". */
export async function resetLocalSite(standIn: LocalStandIn = DEFAULT_STAND_IN): Promise<DockerLocalTarget> {
  await compose(['up', '-d', '--wait', 'local-wp'], { standIn });
  await mkdir(standIn.docroot, { recursive: true });
  for (const entry of await readdir(standIn.docroot)) await rm(join(standIn.docroot, entry), { recursive: true, force: true });
  await dbRoot(
    'DROP DATABASE IF EXISTS wordpress; CREATE DATABASE wordpress;' +
      " GRANT ALL ON wordpress.* TO 'wordpress'@'%';",
    undefined,
    standIn,
  );
  await composeExec('local-wp', ['cp', '-a', '/usr/src/wordpress/.', `${CONTAINER_DOCROOT}/`], { user: WP_USER, standIn });
  const target = new DockerLocalTarget(undefined, standIn);
  const wp = (args: string[], input?: string): Promise<ExecResult> =>
    target.wp(args, undefined, input !== undefined ? { input } : undefined);
  await wp(['config', 'create', '--dbname=wordpress', '--dbuser=wordpress', '--dbpass=wordpress', '--dbhost=local-db', '--skip-check']);
  // Lets exportWithReplacements point wp-cli at a scratch DB through an env var.
  await wp(['config', 'set', 'DB_NAME', "getenv('NAVETTE_DB_NAME') ?: 'wordpress'", '--raw']);
  await wp(['config', 'set', 'FS_METHOD', 'direct']);
  await wp(['config', 'set', 'DISABLE_WP_CRON', 'true', '--raw']);
  await wp([
    'core', 'install', `--url=${standIn.url}`, '--title=Navette Local', '--admin_user=admin',
    '--admin_password=navette-admin', '--admin_email=admin@example.test', '--skip-email',
  ]);
  await wp(['rewrite', 'structure', '/%postname%/', '--hard']);
  await wp(['post', 'delete', '1', '2', '--force']).catch(() => undefined);
  await wp(['post', 'create', '--post_status=publish', '--post_title=Local Only Post', '--post_content=Only on the local site.']);
  return target;
}
