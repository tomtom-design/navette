import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { NavetteError } from '../../errors.js';
import type { JobContext } from '../../jobs/index.js';
import { readWpConfig, resolveDbSettings } from '../../runtime/ddev/wpconfig.js';
import type { WpConfigInfo } from '../../runtime/ddev/wpconfig.js';
import type { Site } from '../../types/index.js';
import { exec } from '../../util/exec.js';
import type { ExecOptions, ExecResult } from '../../util/exec.js';
import { isNotFound } from '../../util/fs.js';
import { isPathInside } from '../../util/paths.js';
import { defaultLocalDataDir } from './paths.js';
import { readLocalSites } from './reader.js';

/*
 * Extract a Local site's database WITHOUT touching Local: nothing is written inside Local's data
 * dir or the site folder, and Local's own services are never started or stopped.
 *
 *   socket   Local's mysqld is running for the site: mysqldump over its unix socket.
 *   datadir  Copy the site's MySQL data dir to a scratch dir and run Local's bundled mysqld on
 *            the copy (--skip-networking, scratch socket), dump, shut down, delete the copy.
 *   dump     `<site>/app/sql/local.sql` (Local writes it when a site stops); may be stale.
 */

export type LocalDbMethod = 'socket' | 'datadir' | 'dump';
export type LocalDbSource = 'auto' | LocalDbMethod;

export interface ExtractLocalDbOptions {
  localDir?: string;
  method?: LocalDbSource;
  /** Local MySQL version (e.g. "8.0.35"); default: from Local's sites.json, else the site's runtime. */
  mysqlVersion?: string;
  /** Where scratch copies live (default: the OS temp dir). Must be outside Local and the site. */
  scratchRoot?: string;
  startTimeoutMs?: number;
  exec?: (cmd: string, args?: readonly string[], opts?: ExecOptions) => Promise<ExecResult>;
}

export interface ExtractLocalDbResult {
  method: LocalDbMethod;
  file: string;
  dbName: string;
  bytes: number;
  /** Human-readable description of what was read. */
  detail: string;
  warnings: string[];
}

export interface LocalMysqlPaths {
  binDir: string;
  version: string;
}

const darwinArch = (): string => (process.arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64');

/** Directory name `mysql-8.0.35+4` matches wanted `8.0.35` (exact/build suffix) or `8.0` (major.minor). */
export function matchesMysqlVersion(dirName: string, wanted: string): boolean {
  if (!dirName.startsWith('mysql-')) return false;
  const v = dirName.slice('mysql-'.length);
  if (v === wanted || v.startsWith(wanted + '+')) return true;
  return /^\d+\.\d+$/.test(wanted) && v.startsWith(wanted + '.');
}

const compareVersionDirs = (a: string, b: string): number => a.localeCompare(b, 'en', { numeric: true });

/** Locate Local's bundled MySQL binaries for a version (read-only). */
export async function findLocalMysql(localDir: string, wanted: string): Promise<LocalMysqlPaths> {
  const services = path.join(localDir, 'lightning-services');
  let names: string[];
  try {
    names = await readdir(services);
  } catch (err) {
    if (isNotFound(err)) throw new NavetteError('LOCAL_MYSQL_NOT_FOUND', `Local services dir not found: ${services}`);
    throw err;
  }
  const match = names.filter((n) => matchesMysqlVersion(n, wanted)).sort(compareVersionDirs).pop();
  if (!match) {
    throw new NavetteError('LOCAL_MYSQL_NOT_FOUND', `no Local MySQL ${wanted} in ${services} (have: ${names.filter((n) => n.startsWith('mysql-')).join(', ') || 'none'})`);
  }
  const binDir = path.join(services, match, 'bin', darwinArch(), 'bin');
  try {
    await stat(path.join(binDir, 'mysqld'));
  } catch {
    throw new NavetteError('LOCAL_MYSQL_NOT_FOUND', `mysqld not found in ${binDir}`);
  }
  return { binDir, version: match.slice('mysql-'.length) };
}

async function resolveMysqlVersion(site: Site, localDir: string, siteId: string, override?: string): Promise<string> {
  if (override) return override;
  try {
    const { sites } = await readLocalSites(localDir);
    const v = sites.find((s) => s.id === siteId)?.services?.mysql?.version;
    if (v) return v;
  } catch {
    // fall back to the runtime mapping
  }
  return site.runtime.database.version;
}

function localCredentials(info: WpConfigInfo): { user: string; password: string } {
  const lit = (n: string, d: string): string => {
    const c = info.constants[n];
    return c?.kind === 'literal' && c.value !== '' ? c.value : d;
  };
  return { user: lit('DB_USER', 'root'), password: lit('DB_PASSWORD', 'root') };
}

type RunFn = NonNullable<ExtractLocalDbOptions['exec']>;

/**
 * Local's ORIGINAL folder for a site: `importedFrom.localRoot` once adopt copied the site into the
 * sites root (`site.root` is then the copy), else `site.root`. The docroot maps along. The database
 * is always read from here, never from the copy.
 */
export function localSiteFolder(site: Site): { root: string; docroot: string } {
  const localRoot = site.importedFrom?.localRoot;
  if (!localRoot || path.resolve(localRoot) === path.resolve(site.root)) return { root: site.root, docroot: site.docroot };
  return { root: localRoot, docroot: path.join(localRoot, path.relative(site.root, site.docroot)) };
}

/** Where Local keeps a site's MySQL socket and data dir, and the SQL dump it writes on stop. */
function localDbPaths(localDir: string, siteId: string, siteRoot: string): { socket: string; dataDir: string; dumpFile: string } {
  const runDir = path.join(localDir, 'run', siteId, 'mysql');
  return {
    socket: path.join(runDir, 'mysqld.sock'),
    dataDir: path.join(runDir, 'data'),
    dumpFile: path.join(siteRoot, 'app', 'sql', 'local.sql'),
  };
}

/** `mysqladmin ping` on a socket: read-only, never starts anything. */
async function pingMysql(run: RunFn, mysqladmin: string, sock: string, creds: { user: string; password: string }): Promise<boolean> {
  try {
    await run(mysqladmin, ['--no-defaults', '-S', sock, `-u${creds.user}`, 'ping'], {
      env: { MYSQL_PWD: creds.password }, timeoutMs: 8000, capture: false, logCommand: false,
    });
    return true;
  } catch {
    return false;
  }
}

const isDir = (p: string): Promise<boolean> => stat(p).then((s) => s.isDirectory(), () => false);
const DAY_MS = 86_400_000;
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function extractLocalDb(
  site: Site,
  destFile: string,
  ctx: JobContext,
  opts: ExtractLocalDbOptions = {},
): Promise<ExtractLocalDbResult> {
  const run = opts.exec ?? exec;
  const localDir = opts.localDir ?? defaultLocalDataDir();
  const siteId = site.importedFrom?.localSiteId;
  if (!siteId) throw new NavetteError('LOCAL_DB_NO_SITE_ID', `site ${site.slug} was not imported from Local (no localSiteId)`);
  const dest = path.resolve(destFile);
  const local = localSiteFolder(site);
  if (isPathInside(dest, localDir) || isPathInside(dest, site.root) || isPathInside(dest, local.root)) {
    throw new NavetteError('LOCAL_DB_UNSAFE_DEST', `refusing to write the dump inside Local or the site folder: ${dest}`);
  }

  const info = await readWpConfig(local.docroot);
  const db = resolveDbSettings(info, 'local');
  const creds = localCredentials(info);
  const { socket, dataDir, dumpFile } = localDbPaths(localDir, siteId, local.root);
  const warnings = [...db.warnings];
  const method = opts.method ?? 'auto';
  const env = { MYSQL_PWD: creds.password };

  const version = await resolveMysqlVersion(site, localDir, siteId, opts.mysqlVersion);
  let bins: LocalMysqlPaths | undefined;
  const needBins = async (): Promise<LocalMysqlPaths> => (bins ??= await findLocalMysql(localDir, version));
  const bin = async (name: string): Promise<string> => path.join((await needBins()).binDir, name);

  const ping = async (sock: string): Promise<boolean> => {
    try {
      return await pingMysql(run, await bin('mysqladmin'), sock, creds);
    } catch {
      return false; // Local's MySQL binaries not found
    }
  };

  const dumpFrom = async (sock: string): Promise<number> => {
    await mkdir(path.dirname(dest), { recursive: true });
    const out = createWriteStream(dest);
    try {
      await run(
        await bin('mysqldump'),
        [
          '--no-defaults', '-S', sock, `-u${creds.user}`, '--single-transaction', '--routines', '--triggers',
          '--default-character-set=utf8mb4', '--no-tablespaces', db.dbName,
        ],
        { env, log: ctx, signal: ctx.signal, stdoutTo: out, capture: false, stderrLevel: 'warn', timeoutMs: 30 * 60_000 },
      );
      await finished(out);
    } catch (err) {
      out.destroy();
      await rm(dest, { force: true });
      throw err;
    }
    return (await stat(dest)).size;
  };

  const result = (m: LocalDbMethod, bytes: number, detail: string): ExtractLocalDbResult => ({
    method: m, file: dest, dbName: db.dbName, bytes, detail, warnings,
  });

  // 1. live socket
  if (method === 'socket' || method === 'auto') {
    if (await ping(socket)) {
      ctx.info(`Local's MySQL is running for this site: dumping over ${socket}`);
      return result('socket', await dumpFrom(socket), `live socket ${socket}`);
    }
    if (method === 'socket') throw new NavetteError('LOCAL_DB_SOCKET_DOWN', `Local's MySQL is not running for this site (no answer on ${socket}); start the site in Local or use another source`);
  }

  // 2. scratch mysqld on a copy of the data dir
  if (method === 'datadir' || method === 'auto') {
    const hasData = await isDir(dataDir);
    if (hasData) {
      try {
        const bytes = await viaDatadir();
        return result('datadir', bytes, `scratch mysqld on a copy of ${dataDir}`);
      } catch (err) {
        if (method === 'datadir') throw err;
        ctx.warn(`datadir method failed (${err instanceof Error ? err.message.split('\n')[0] : String(err)}); falling back to app/sql/local.sql`);
      }
    } else if (method === 'datadir') {
      throw new NavetteError('LOCAL_DB_NO_DATADIR', `no MySQL data dir for this site at ${dataDir}`);
    }
  }

  // 3. app/sql/local.sql
  let st;
  try {
    st = await stat(dumpFile);
  } catch (err) {
    if (isNotFound(err)) throw new NavetteError('LOCAL_DB_NO_SOURCE', `no usable database source for ${site.slug}: Local is stopped, no data dir copy worked and ${dumpFile} does not exist`);
    throw err;
  }
  await mkdir(path.dirname(dest), { recursive: true });
  await copyFile(dumpFile, dest);
  const ageDays = (Date.now() - st.mtimeMs) / DAY_MS;
  warnings.push(`using ${dumpFile} written ${isoDay(st.mtimeMs)}${ageDays > 1 ? ` (${Math.floor(ageDays)} days old: may miss recent changes)` : ''}`);
  return result('dump', st.size, `Local's SQL dump ${dumpFile}`);

  async function viaDatadir(): Promise<number> {
    const scratchRoot = path.resolve(opts.scratchRoot ?? tmpdir());
    if (isPathInside(scratchRoot, localDir) || isPathInside(scratchRoot, site.root) || isPathInside(scratchRoot, local.root)) {
      throw new NavetteError('LOCAL_DB_UNSAFE_SCRATCH', `scratch dir ${scratchRoot} must be outside Local and the site folder`);
    }
    const scratch = await mkdtemp(path.join(scratchRoot, 'nvt-'));
    const sock = path.join(scratch, 'm.sock');
    const copy = path.join(scratch, 'data');
    const server = new AbortController();
    let exited: Error | 'ok' | undefined;
    let serverDone: Promise<void> = Promise.resolve();
    try {
      ctx.info(`copying Local's MySQL data dir (read-only) to ${scratch}`);
      await cp(dataDir, copy, {
        recursive: true,
        filter: (src) => !/\.(sock|sock\.lock|pid)$/.test(src),
      });
      ctx.throwIfCancelled();
      const mysqld = await bin('mysqld');
      ctx.info(`starting a scratch mysqld ${(await needBins()).version} on the copy (no networking)`);
      serverDone = run(
        mysqld,
        [
          '--no-defaults', `--datadir=${copy}`, `--socket=${sock}`, '--skip-networking', '--mysqlx=0',
          '--performance_schema=off', '--innodb_buffer_pool_size=64M', `--pid-file=${path.join(scratch, 'm.pid')}`,
          `--log-error=${path.join(scratch, 'err.log')}`,
        ],
        { log: ctx, signal: server.signal, capture: false, logCommand: false, killGraceMs: 10_000 },
      ).then(
        () => void (exited = 'ok'),
        (err: unknown) => void (exited = err instanceof Error ? err : new Error(String(err))),
      );

      const deadline = Date.now() + (opts.startTimeoutMs ?? 120_000);
      for (;;) {
        ctx.throwIfCancelled();
        if (exited) {
          const log = await readFile(path.join(scratch, 'err.log'), 'utf8').catch(() => '');
          throw new NavetteError('LOCAL_DB_MYSQLD_FAILED', `scratch mysqld exited early: ${log.trim().split('\n').slice(-5).join(' | ')}`);
        }
        if (await ping(sock)) break;
        if (Date.now() > deadline) throw new NavetteError('LOCAL_DB_MYSQLD_TIMEOUT', 'scratch mysqld did not become ready in time');
        await sleep(500);
      }
      const bytes = await dumpFrom(sock);
      await run(await bin('mysqladmin'), ['--no-defaults', '-S', sock, `-u${creds.user}`, 'shutdown'], {
        env, log: ctx, timeoutMs: 60_000, capture: false,
      });
      await Promise.race([serverDone, sleep(30_000)]);
      return bytes;
    } finally {
      if (!exited) server.abort();
      await Promise.race([serverDone, sleep(15_000)]);
      await rm(scratch, { recursive: true, force: true });
    }
  }
}

/** Order in which `extractLocalDb` tries the sources for `method: 'auto'`. */
export const LOCAL_DB_METHODS: readonly LocalDbMethod[] = ['socket', 'datadir', 'dump'];

export interface LocalDbSourceProbe {
  method: LocalDbMethod;
  /** Usable right now (datadir can still fail when its scratch mysqld does not start). */
  available: boolean;
  /** What would be read, or why it is unavailable. */
  detail: string;
  warning?: string;
}

export interface ProbeLocalDbOptions {
  localDir?: string;
  /** Requested source (default 'auto'): decides `method`. */
  method?: LocalDbSource;
  /** Local MySQL version, as for `extractLocalDb`. */
  mysqlVersion?: string;
  exec?: ExtractLocalDbOptions['exec'];
}

export interface ProbeLocalDbResult {
  /** socket, datadir, dump (auto's order). */
  sources: LocalDbSourceProbe[];
  /** What `extractLocalDb` would use for the requested source right now; null = nothing usable. */
  method: LocalDbMethod | null;
  dbName: string;
  /** wp-config.php problems (same as the extraction's). */
  warnings: string[];
}

/** The method `extractLocalDb` picks for `source`, given probed sources; null when none is usable. */
export function resolveLocalDbMethod(source: LocalDbSource, sources: readonly LocalDbSourceProbe[]): LocalDbMethod | null {
  const ok = (m: LocalDbMethod): boolean => sources.some((s) => s.method === m && s.available);
  if (source !== 'auto') return ok(source) ? source : null;
  return LOCAL_DB_METHODS.find(ok) ?? null;
}

/**
 * READ-ONLY look at the sources `extractLocalDb` can use. Never starts a mysqld (Local's or a
 * scratch one) and writes nothing: socket = `mysqladmin ping` on Local's socket; datadir = the data
 * dir exists and Local's bundled mysqld is found; dump = `app/sql/local.sql` exists (with its age).
 */
export async function probeLocalDbSources(site: Site, opts: ProbeLocalDbOptions = {}): Promise<ProbeLocalDbResult> {
  const run = opts.exec ?? exec;
  const localDir = opts.localDir ?? defaultLocalDataDir();
  const local = localSiteFolder(site);
  const info = await readWpConfig(local.docroot);
  const db = resolveDbSettings(info, 'local');
  const siteId = site.importedFrom?.localSiteId;
  if (!siteId) {
    const detail = `site ${site.slug} was not imported from Local (no localSiteId)`;
    const sources = LOCAL_DB_METHODS.map((method) => ({ method, available: false, detail }));
    return { sources, method: null, dbName: db.dbName, warnings: db.warnings };
  }
  const { socket, dataDir, dumpFile } = localDbPaths(localDir, siteId, local.root);
  const version = await resolveMysqlVersion(site, localDir, siteId, opts.mysqlVersion);
  const bins = await findLocalMysql(localDir, version).then(
    (b) => ({ ok: true as const, b }),
    (err: unknown) => ({ ok: false as const, why: err instanceof Error ? err.message : String(err) }),
  );

  let live: LocalDbSourceProbe;
  if (!(await stat(socket).then(() => true, () => false))) {
    live = { method: 'socket', available: false, detail: `Local's MySQL is not running for this site (no socket at ${socket})` };
  } else if (!bins.ok) {
    live = { method: 'socket', available: false, detail: bins.why };
  } else if (await pingMysql(run, path.join(bins.b.binDir, 'mysqladmin'), socket, localCredentials(info))) {
    live = { method: 'socket', available: true, detail: `Local's MySQL is running: live dump over ${socket}` };
  } else {
    live = { method: 'socket', available: false, detail: `Local's MySQL is not running for this site (no answer on ${socket})` };
  }

  let datadir: LocalDbSourceProbe;
  if (!(await isDir(dataDir))) {
    datadir = { method: 'datadir', available: false, detail: `no MySQL data dir for this site at ${dataDir}` };
  } else if (!bins.ok) {
    datadir = { method: 'datadir', available: false, detail: bins.why };
  } else {
    datadir = { method: 'datadir', available: true, detail: `copy of ${dataDir} served by a scratch mysqld ${bins.b.version}` };
    if (live.available) datadir.warning = "Local's MySQL is running for this site: a copy of its live data dir may be inconsistent (socket is safer)";
  }

  let dump: LocalDbSourceProbe;
  const st = await stat(dumpFile).catch(() => undefined);
  if (!st?.isFile()) {
    dump = { method: 'dump', available: false, detail: `${dumpFile} does not exist` };
  } else {
    const ageDays = (Date.now() - st.mtimeMs) / DAY_MS;
    dump = { method: 'dump', available: true, detail: `Local's SQL dump ${dumpFile} written ${isoDay(st.mtimeMs)}` };
    // same threshold as the extraction's own warning
    if (ageDays > 1) dump.warning = `${dumpFile} is ${Math.floor(ageDays)} day(s) old: it may miss recent changes`;
  }

  const sources = [live, datadir, dump];
  return { sources, method: resolveLocalDbMethod(opts.method ?? 'auto', sources), dbName: db.dbName, warnings: db.warnings };
}
