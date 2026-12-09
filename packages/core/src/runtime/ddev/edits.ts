/*
 * Runtime edits on a set-up site (contract: shared/CONTRACTS.md#runtime-edits): PHP version
 * (+ web server), database type/version, local hostname. Each is a read-only plan, then a job
 * (kind `site.runtime`, per-site exclusive key) that snapshots the database FIRST, applies the
 * change, verifies it and only then updates the registry. A failure leaves the snapshot name in
 * `error.details.snapshot`; `revertRuntimeChange` puts the config back and restores it.
 *
 * DDEV findings (v1.25.6) this relies on:
 * - A DB volume is pinned to its type/version: DDEV refuses to start on a volume of another one.
 *   `ddev utility migrate-database <type:version>` exports, deletes the project with a snapshot,
 *   rewrites .ddev/config.yaml itself (Navette's header is lost), starts and imports, but ONLY the
 *   `db` database. Navette sites usually keep WordPress's own database name (Local: `local`), so
 *   it is used only when that name is `db` and the server type stays the same (MySQL <-> MariaDB
 *   needs Navette's import, which translates collations); otherwise Navette exports every table
 *   of the site's database, removes the volume (`ddev stop --remove-data`), reconfigures, starts
 *   and imports.
 * - Snapshots only restore into the same DB type/version (hence the revert order).
 * - Hostnames outside ddev.site need a hosts-file line. DDEV's helper `ddev-hostname <name> <ip>`
 *   (next to the ddev binary) re-runs itself through sudo, which has no TTY in the app; and it does
 *   nothing when DDEV_NONINTERACTIVE=true. Navette runs it as root itself through the macOS admin
 *   dialog (osascript), BEFORE `ddev start`, which then finds the entry and never elevates.
 */
import { randomBytes } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { NavetteError } from '../../errors.js';
import type { Job, JobContext, JobManager } from '../../jobs/index.js';
import { defaultDataDir } from '../../registry/paths.js';
import type { SiteRegistry } from '../../registry/registry.js';
import { siteJobKey, withSiteLock } from '../../sync/history.js';
import { buildSearchReplacePairs } from '../../sync/search-replace.js';
import type { SearchReplacePair } from '../../sync/search-replace.js';
import { RuntimeChangeSchema, RuntimeSchema } from '../../types/index.js';
import type { Runtime, RuntimeChange, Site } from '../../types/index.js';
import { exec, ExecError } from '../../util/exec.js';
import { atomicWriteFile } from '../../util/fs.js';
import { isPathInside } from '../../util/paths.js';
import { collationSwitchNote } from '../../util/sql-collations.js';
import type { RuntimeSiteStatus } from '../types.js';
import type { ExecFn } from './cli.js';
import { ddevEnv, parseDdevVersion } from './health.js';
import { checkLocalHostname, isDdevSiteHostname } from './hostname.js';
import { parseList } from './parse.js';
import { TMP_DIR_REL } from './paths.js';
import { GENERATED_MARKER, generateConfigYaml, readProjectDbName } from './project.js';
import { siteSetupState } from './runtime.js';
import type { DdevRuntime } from './runtime.js';
import { readWpConfig, resolveDbSettings } from './wpconfig.js';

export type Webserver = Runtime['webserver'];
export type DatabaseType = Runtime['database']['type'];

// ---------------------------------------------------------------------------
// What this DDEV supports
// ---------------------------------------------------------------------------

export interface RuntimeChoices {
  php: string[];
  webservers: Webserver[];
  databases: { type: DatabaseType; versions: string[] }[];
}

interface DdevVersionTable {
  php: string[];
  /** Baked into DDEV's web image; other versions are added when the image is built at start. */
  phpPreinstalled: string[];
  mysql: { amd64: string[]; arm64: string[] };
  mariadb: { amd64: string[]; arm64: string[] };
}

/**
 * Per DDEV release line, from DDEV's pkg/nodeps (`php_values.go`, `mysql_values*.go`,
 * `mariadb_values*.go`). Apple silicon has fewer old database images.
 */
export const DDEV_RUNTIME_TABLES: Record<string, DdevVersionTable> = {
  '1.25': {
    php: ['5.6', '7.0', '7.1', '7.2', '7.3', '7.4', '8.0', '8.1', '8.2', '8.3', '8.4', '8.5', '8.6'],
    phpPreinstalled: ['8.2', '8.3', '8.4', '8.5', '8.6'],
    mysql: { amd64: ['5.5', '5.6', '5.7', '8.0', '8.4', '9.7'], arm64: ['5.7', '8.0', '8.4', '9.7'] },
    mariadb: {
      amd64: ['5.5', '10.0', '10.1', '10.2', '10.3', '10.4', '10.5', '10.6', '10.7', '10.8', '10.11', '11.4', '11.8', '12.3'],
      arm64: ['10.1', '10.2', '10.3', '10.4', '10.5', '10.6', '10.7', '10.8', '10.11', '11.4', '11.8', '12.3'],
    },
  },
};
const LATEST_TABLE = '1.25';

function tableFor(ddevVersion: string | undefined): { key: string; table: DdevVersionTable } {
  const m = /(\d+)\.(\d+)/.exec(ddevVersion ?? '');
  const key = m ? `${m[1]}.${m[2]}` : LATEST_TABLE;
  const table = DDEV_RUNTIME_TABLES[key];
  return table ? { key, table } : { key: LATEST_TABLE, table: DDEV_RUNTIME_TABLES[LATEST_TABLE]! };
}

/** Choices for a DDEV version (`v1.25.6`); unknown versions get the newest known table. */
export function runtimeChoicesFor(ddevVersion: string | undefined, arch: string = process.arch): RuntimeChoices {
  const { table } = tableFor(ddevVersion);
  const a = arch === 'arm64' ? 'arm64' : 'amd64';
  return {
    php: [...table.php],
    webservers: ['nginx-fpm', 'apache-fpm'],
    databases: [
      { type: 'mysql', versions: [...table.mysql[a]] },
      { type: 'mariadb', versions: [...table.mariadb[a]] },
    ],
  };
}

async function installedDdevVersion(runtime: DdevRuntime): Promise<string | undefined> {
  try {
    const { ddev } = await runtime.cli.bins();
    const r = await runtime.cli.run(ddev, ['--version'], { env: ddevEnv(), timeoutMs: 20_000, logCommand: false });
    return parseDdevVersion(r.stdout);
  } catch {
    return undefined;
  }
}

/** PHP versions, web servers and database versions the installed DDEV supports (static table). */
export async function runtimeChoices(runtime: DdevRuntime): Promise<RuntimeChoices> {
  return runtimeChoicesFor(await installedDdevVersion(runtime));
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

export type RuntimeStepId =
  | 'snapshot'
  | 'hosts'
  | 'export'
  | 'remove-volume'
  | 'migrate'
  | 'configure'
  | 'start'
  | 'restart'
  | 'import'
  | 'rewrite'
  | 'verify';

/** Stable titles: the job's `step-start.title` is exactly one of these (details go to log lines). */
export const RUNTIME_STEPS: Record<RuntimeStepId, string> = {
  snapshot: 'Snapshot the database',
  hosts: 'Add the hostname to /etc/hosts (administrator password)',
  export: 'Export the database',
  'remove-volume': 'Remove the old database volume',
  migrate: 'Migrate the database (ddev utility migrate-database)',
  configure: 'Write the DDEV configuration',
  start: 'Start the site',
  restart: 'Restart the site',
  import: 'Import the database',
  rewrite: 'Rewrite the local URL in the database',
  verify: 'Verify the site',
};

export type RuntimeRevertStepId = 'remove-volume' | 'configure' | 'start' | 'restart' | 'restore';

export const RUNTIME_REVERT_STEPS: Record<RuntimeRevertStepId, string> = {
  'remove-volume': 'Remove the database volume',
  configure: 'Write the previous DDEV configuration',
  start: 'Start the site',
  restart: 'Restart the site',
  restore: 'Restore the snapshot',
};

export type DatabaseChangeMethod = 'migrate-database' | 'export-import';

function changeSteps(kind: RuntimeChange['kind'], method: DatabaseChangeMethod | undefined, requiresAdmin: boolean): RuntimeStepId[] {
  switch (kind) {
    case 'php':
      return ['snapshot', 'configure', 'restart', 'verify'];
    case 'database':
      return method === 'migrate-database'
        ? ['snapshot', 'migrate', 'configure', 'verify']
        : ['snapshot', 'export', 'remove-volume', 'configure', 'start', 'import', 'verify'];
    case 'localUrl':
      return ['snapshot', ...(requiresAdmin ? (['hosts'] as const) : []), 'configure', 'restart', 'rewrite', 'verify'];
  }
}

/** Steps of `revertRuntimeChange` for this plan, in run order. */
export function revertSteps(plan: Pick<RuntimeChangePlan, 'change'>): { id: RuntimeRevertStepId; title: string }[] {
  const ids: RuntimeRevertStepId[] =
    plan.change.kind === 'database' ? ['remove-volume', 'configure', 'start', 'restore'] : ['configure', 'restart', 'restore'];
  return ids.map((id) => ({ id, title: RUNTIME_REVERT_STEPS[id] }));
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

export interface RuntimeEndpoint {
  php: string;
  webserver: Webserver;
  database: { type: DatabaseType; version: string };
  localUrl: string;
}

export interface RuntimeChangePlan {
  siteId: string;
  /** The site as planned: apply and revert work on it (and put it back in the registry on revert). */
  site: Site;
  change: RuntimeChange;
  from: RuntimeEndpoint;
  to: RuntimeEndpoint;
  /** Database changes only. */
  method?: DatabaseChangeMethod;
  /** The hostname is outside *.ddev.site and not in /etc/hosts yet: the macOS admin dialog opens. */
  requiresAdmin: boolean;
  /** Local URL changes: old → new on the live database (host-boundary pairs, router port kept). */
  searchReplace?: SearchReplacePair[];
  /** Stable titles (= job step-start titles), in run order. */
  steps: { id: RuntimeStepId; title: string }[];
  warnings: string[];
  blockers: string[];
}

export interface RuntimePlanOptions {
  runtime: DdevRuntime;
}

const dbLabel = (type: string): string => (type === 'mysql' ? 'MySQL' : type === 'mariadb' ? 'MariaDB' : type);

/** Numeric `major.minor` comparison (`10.11` > `10.6`). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

function endpointOf(site: Site): RuntimeEndpoint {
  return {
    php: site.runtime.php,
    webserver: site.runtime.webserver,
    database: { ...site.runtime.database },
    localUrl: site.localUrl,
  };
}

const originOf = (url: string): string => {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return url;
  }
};

/** `https://<hostname>` on the router's https port (no port when 443). */
async function localUrlFor(runtime: DdevRuntime, site: Site, hostname: string): Promise<string> {
  const port = new URL(await runtime.expectedUrl(site)).port;
  return `https://${hostname}${port && port !== '443' ? `:${port}` : ''}`;
}

/** Search-replace pairs for a local URL change (http/https, `//`, JSON-escaped, URL-encoded; host boundary). */
export function localUrlChangeReplacements(fromUrl: string, toUrl: string): SearchReplacePair[] {
  return buildSearchReplacePairs({ home: originOf(fromUrl) }, { home: originOf(toUrl) });
}

// ---------------------------------------------------------------------------
// Hosts file (admin elevation)
// ---------------------------------------------------------------------------

export const OSASCRIPT = '/usr/bin/osascript';
export const HOSTS_IP = '127.0.0.1';
/** Absolute path, no spaces, quotes or shell metacharacters: it goes into a root shell command. */
const SAFE_PATH_RE = /^\/[A-Za-z0-9._/-]+$/;

/** DDEV's hosts-file helper (`ddev-hostname`), installed next to the ddev binary. */
export function hostsHelperPath(ddevBinary: string): string {
  const helper = path.join(path.dirname(ddevBinary), 'ddev-hostname');
  if (!SAFE_PATH_RE.test(helper)) {
    throw new NavetteError('RUNTIME_CHANGE_FAILED', `DDEV's hosts-file helper is not at a usable path: ${helper}`);
  }
  return helper;
}

/**
 * osascript argv that runs `ddev-hostname <hostname> 127.0.0.1` as root through the macOS
 * administrator dialog. Only the helper path (fixed, checked) and the strictly validated hostname
 * appear in the command; anything else is refused, never escaped. `DDEV_NONINTERACTIVE=false`: the
 * helper silently does nothing when that variable is true.
 */
export function adminHostsArgv(helper: string, hostname: string): string[] {
  const check = checkLocalHostname(hostname);
  if (!check.ok || check.hostname !== hostname) {
    throw new NavetteError('RUNTIME_HOSTNAME_INVALID', check.ok ? `hostname must be lowercase: ${hostname}` : check.reason);
  }
  if (!SAFE_PATH_RE.test(helper)) throw new NavetteError('RUNTIME_CHANGE_FAILED', `refusing hosts helper path ${helper}`);
  const command = `DDEV_NONINTERACTIVE=false ${helper} ${hostname} ${HOSTS_IP}`;
  const prompt = `Navette needs an administrator password to add ${hostname} to /etc/hosts.`;
  return ['-e', `do shell script "${command}" with prompt "${prompt}" with administrator privileges`];
}

/** `ddev-hostname --check <hostname> 127.0.0.1` (read-only): exit 0 = present, 1 = absent. */
async function hostsEntryPresent(run: ExecFn, helper: string, hostname: string): Promise<boolean> {
  const r = await run(helper, ['--check', hostname, HOSTS_IP], {
    env: { DDEV_NONINTERACTIVE: 'true' },
    okExitCodes: [0, 1],
    timeoutMs: 15_000,
    logCommand: false,
  });
  return r.exitCode === 0;
}

function isUserCancelled(err: unknown): boolean {
  const stderr = err instanceof ExecError ? (err.result?.stderr ?? '') : '';
  return /\(-128\)/.test(`${stderr}\n${err instanceof Error ? err.message : String(err)}`);
}

/**
 * The one place that opens the admin dialog. Refuses to run the real osascript from a test run
 * (vitest), so no test can ever open it: tests inject a fake runner.
 */
export async function elevateHostsEntry(run: ExecFn, helper: string, hostname: string, ctx: JobContext): Promise<void> {
  if (run === exec && process.env.VITEST) {
    throw new NavetteError('RUNTIME_ADMIN_IN_TEST', 'refusing to open the macOS administrator dialog from a test run');
  }
  const argv = adminHostsArgv(helper, hostname);
  try {
    await run(OSASCRIPT, argv, { log: ctx, signal: ctx.signal, timeoutMs: 10 * 60_000 });
  } catch (err) {
    if (isUserCancelled(err)) {
      throw new NavetteError(
        'RUNTIME_ADMIN_CANCELLED',
        `The administrator dialog was dismissed: ${hostname} was not added to /etc/hosts and the site was not changed`,
        { cause: err },
      );
    }
    throw err;
  }
}

async function addHostsEntry(runtime: DdevRuntime, hostname: string, ctx: JobContext): Promise<void> {
  const helper = hostsHelperPath((await runtime.cli.bins()).ddev);
  if (await hostsEntryPresent(runtime.cli.run, helper, hostname)) {
    ctx.info(`${hostname} is already in /etc/hosts`);
    return;
  }
  ctx.info(`asking for an administrator password to add ${hostname} -> ${HOSTS_IP} to /etc/hosts`);
  await elevateHostsEntry(runtime.cli.run, helper, hostname, ctx);
  if (!(await hostsEntryPresent(runtime.cli.run, helper, hostname))) {
    throw new NavetteError('RUNTIME_CHANGE_FAILED', `${hostname} is still not in /etc/hosts after DDEV's helper ran`);
  }
  ctx.info(`added ${hostname} -> ${HOSTS_IP} to /etc/hosts`);
}

// ---------------------------------------------------------------------------
// planRuntimeChange
// ---------------------------------------------------------------------------

/**
 * Read-only plan of a runtime change: from/to, method, admin prompt, search-replace pairs, steps,
 * warnings and blockers (not set up, unsupported version, downgrade, nothing to change, invalid or
 * `.local` hostname, hostname of another DDEV project). Starts nothing, writes nothing.
 */
export async function planRuntimeChange(site: Site, change: RuntimeChange, opts: RuntimePlanOptions): Promise<RuntimeChangePlan> {
  const parsed = RuntimeChangeSchema.safeParse(change);
  if (!parsed.success) {
    throw new NavetteError('RUNTIME_CHANGE_BLOCKED', `invalid runtime change: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
  }
  change = parsed.data;
  const { runtime } = opts;
  const warnings: string[] = [];
  const blockers: string[] = [];
  const from = endpointOf(site);
  let to: RuntimeEndpoint = { ...from, database: { ...from.database } };
  let method: DatabaseChangeMethod | undefined;
  let requiresAdmin = false;
  let searchReplace: SearchReplacePair[] | undefined;

  const setup = await siteSetupState(site);
  if (setup !== 'set-up') {
    blockers.push(`${site.slug} is not set up in DDEV yet (${setup}): set it up first`);
  }
  const ddevVersion = await installedDdevVersion(runtime);
  const { key } = tableFor(ddevVersion);
  const choices = runtimeChoicesFor(ddevVersion);
  const ddevLabel = `DDEV ${ddevVersion ?? `${key} (version unknown)`}`;

  switch (change.kind) {
    case 'php': {
      const webserver = change.webserver ?? from.webserver;
      to = { ...to, php: change.php, webserver };
      if (!choices.php.includes(change.php)) {
        blockers.push(`PHP ${change.php} is not available in ${ddevLabel}: choose one of ${choices.php.join(', ')}`);
      } else if (!tableFor(ddevVersion).table.phpPreinstalled.includes(change.php)) {
        warnings.push(`PHP ${change.php} is not preinstalled in DDEV's web image: the restart adds it (slower the first time, needs internet)`);
      }
      if (change.php === from.php && webserver === from.webserver) {
        blockers.push(`${site.slug} already runs PHP ${from.php} on ${from.webserver}: nothing to change`);
      } else if (webserver !== from.webserver) {
        warnings.push(`the web server changes from ${from.webserver} to ${webserver} (${webserver === 'apache-fpm' ? '.htaccess rules apply' : '.htaccess rules no longer apply'})`);
      }
      break;
    }
    case 'database': {
      to = { ...to, database: { type: change.type, version: change.version } };
      const versions = choices.databases.find((d) => d.type === change.type)?.versions ?? [];
      const cur = from.database;
      if (!versions.includes(change.version)) {
        blockers.push(`${dbLabel(change.type)} ${change.version} is not available in ${ddevLabel} on this Mac: choose one of ${versions.join(', ')}`);
      }
      if (change.type === cur.type && change.version === cur.version) {
        blockers.push(`${site.slug} already uses ${dbLabel(cur.type)} ${cur.version}: nothing to change`);
      } else if (change.type === cur.type && compareVersions(change.version, cur.version) < 0) {
        blockers.push(
          `downgrading ${dbLabel(cur.type)} ${cur.version} to ${change.version} is refused: a database written by a newer server may not load into an older one`,
        );
      } else if (change.type !== cur.type) {
        // The import translates the collations the new server does not know (util/sql-collations).
        const note = collationSwitchNote(cur, { type: change.type, version: change.version });
        warnings.push(
          `switching from ${dbLabel(cur.type)} to ${dbLabel(change.type)}${note ? `: ${note}` : ''} (the snapshot keeps the current data)`,
        );
      }
      // migrate-database only carries `db`: use it only when both the generated prepend
      // (navette.json) and wp-config.php point WordPress there. It imports with DDEV's own
      // import-db, so a switch between MySQL and MariaDB goes through dbImport instead
      // (collation translation).
      const dbName = await readProjectDbName(site.root);
      const wpDbName = await readWpConfig(site.docroot)
        .then((info) => resolveDbSettings(info).dbName)
        .catch(() => undefined);
      const crossType = change.type !== cur.type;
      method = dbName === 'db' && wpDbName === 'db' && !crossType ? 'migrate-database' : 'export-import';
      const why = crossType
        ? `Navette imports it itself to translate collations between ${dbLabel(cur.type)} and ${dbLabel(change.type)}`
        : `DDEV's migrate-database only carries a database named "db"`;
      warnings.push(
        method === 'migrate-database'
          ? "DDEV's migrate-database exports the database, recreates its volume and imports it (DDEV keeps a snapshot of its own too)"
          : `the "${dbName}" database is exported in full, its volume removed and recreated for ${dbLabel(change.type)} ${change.version}, then imported (${why})`,
      );
      break;
    }
    case 'localUrl': {
      const check = checkLocalHostname(change.hostname);
      if (!check.ok) {
        blockers.push(check.reason);
        break;
      }
      const hostname = check.hostname;
      const url = await localUrlFor(runtime, site, hostname);
      to = { ...to, localUrl: url };
      if (originOf(url) === originOf(from.localUrl)) {
        blockers.push(`${site.slug} already uses ${url}: nothing to change`);
        break;
      }
      blockers.push(...(await hostnameCollisions(runtime, site, hostname)));
      searchReplace = localUrlChangeReplacements(from.localUrl, url);
      if (!isDdevSiteHostname(hostname)) {
        let present = false;
        try {
          present = await hostsEntryPresent(runtime.cli.run, hostsHelperPath((await runtime.cli.bins()).ddev), hostname);
        } catch {
          warnings.push("could not check /etc/hosts with DDEV's ddev-hostname helper");
        }
        requiresAdmin = !present;
        warnings.push(
          present
            ? `${hostname} is already in /etc/hosts: no administrator password needed`
            : `${hostname} is not under ddev.site: Navette adds it to /etc/hosts, which asks for your macOS administrator password`,
        );
      }
      const oldHost = new URL(from.localUrl).hostname;
      if (!isDdevSiteHostname(oldHost)) warnings.push(`the previous hostname ${oldHost} stays in /etc/hosts (harmless)`);
      warnings.push('post GUIDs keep the old URL (WordPress convention); every other occurrence is rewritten');
      break;
    }
  }

  return {
    siteId: site.id,
    site,
    change,
    from,
    to,
    ...(method ? { method } : {}),
    requiresAdmin,
    ...(searchReplace ? { searchReplace } : {}),
    steps: changeSteps(change.kind, method, requiresAdmin).map((id) => ({ id, title: RUNTIME_STEPS[id] })),
    warnings,
    blockers,
  };
}

/** Another DDEV project already answers on `<name>.ddev.site` (best effort: no DDEV = no check). */
async function hostnameCollisions(runtime: DdevRuntime, site: Site, hostname: string): Promise<string[]> {
  try {
    const r = await runtime.cli.ddev(['list', '-j'], { cwd: site.root, timeoutMs: 60_000, logCommand: false });
    const mine = path.resolve(site.root);
    return parseList(r.stdout)
      .filter((p) => `${p.name}.ddev.site` === hostname && path.resolve(p.approot) !== mine)
      .map((p) => `${hostname} is the address of the DDEV project "${p.name}" (${p.approot})`);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// applyRuntimeChange / revertRuntimeChange
// ---------------------------------------------------------------------------

export const RUNTIME_JOB_KIND = 'site.runtime';

export interface RuntimeChangeOptions {
  runtime: DdevRuntime;
  registry: Pick<SiteRegistry, 'updateSite'> & Partial<Pick<SiteRegistry, 'dataDir'>>;
  /** Navette data dir holding the per-site lock. Default: the registry's, else `defaultDataDir()`. */
  dataDir?: string;
  /** How long the home page check retries (default 60 s); a bad answer is a warning, not a failure. */
  verifyTimeoutMs?: number;
}

export interface RuntimeChangeResult {
  site: Site;
  /** DDEV snapshot taken before the change (`ddev snapshot restore <name>`). */
  snapshot: string;
  url: string;
}

const SNAPSHOT_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** Run `fn` under the site's cross-process lock (op `runtime`): SYNC_SITE_BUSY while another operation holds it. */
async function withRuntimeLock<T>(
  plan: RuntimeChangePlan,
  ctx: JobContext,
  opts: Pick<RuntimeChangeOptions, 'registry' | 'dataDir'>,
  info: Record<string, unknown>,
  fn: () => Promise<T>,
): Promise<T> {
  const dataDir = opts.dataDir ?? opts.registry.dataDir ?? defaultDataDir();
  return await withSiteLock(dataDir, plan.site.id, { op: 'runtime', jobId: ctx.jobId, ...info }, fn);
}

function snapshotName(kind: RuntimeChange['kind'], now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `navette-${kind === 'localUrl' ? 'url' : kind}-${stamp}-${randomBytes(2).toString('hex')}`;
}

const errText = (err: unknown): string => (err instanceof Error ? (err.message.split('\n')[0] ?? '') : String(err));

function siteWith(site: Site, e: RuntimeEndpoint): Site {
  const runtime = RuntimeSchema.parse({
    provider: site.runtime.provider,
    php: e.php,
    webserver: e.webserver,
    database: { type: e.database.type, version: e.database.version },
  });
  return { ...site, runtime, localUrl: e.localUrl };
}

function sameEndpoint(a: RuntimeEndpoint, b: RuntimeEndpoint): boolean {
  return (
    a.php === b.php &&
    a.webserver === b.webserver &&
    a.database.type === b.database.type &&
    a.database.version === b.database.version &&
    originOf(a.localUrl) === originOf(b.localUrl)
  );
}

async function expectRunning(p: Promise<RuntimeSiteStatus>): Promise<RuntimeSiteStatus> {
  const st = await p;
  if (st.state !== 'running') throw new NavetteError('RUNTIME_START_FAILED', `DDEV did not report the site running (state: ${st.state})`);
  return st;
}

/**
 * Write Navette's config.yaml for `site`. `ddev utility migrate-database` rewrites config.yaml
 * itself (without Navette's header); that rewrite is replaced here rather than backed up as a
 * foreign config.
 */
async function writeConfig(runtime: DdevRuntime, site: Site, ctx: JobContext): Promise<void> {
  const file = path.join(site.root, '.ddev', 'config.yaml');
  const text = await readFile(file, 'utf8').catch(() => undefined);
  if (text !== undefined && !text.includes(GENERATED_MARKER)) {
    await atomicWriteFile(file, generateConfigYaml(site), { mode: 0o644, dirMode: 0o755 });
    ctx.info('.ddev/config.yaml had been rewritten by DDEV: Navette\'s version is back');
  }
  await runtime.ensureProject(site, ctx);
}

async function httpStatus(run: ExecFn, url: string, ctx: JobContext): Promise<number> {
  const u = new URL(url);
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  // --resolve: works offline and for hosts-file names alike; -k: the mkcert CA may be untrusted.
  const r = await run(
    'curl',
    ['-sk', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '30', '--resolve', `${u.hostname}:${port}:127.0.0.1`, u.href],
    { log: ctx, logCommand: false, okExitCodes: [0, 7, 28, 35, 52, 56] },
  );
  return Number(r.stdout.trim()) || 0;
}

/** Home page answer (2xx/3xx), retried until `timeoutMs`; a bad answer is only a warning. */
async function checkHomePage(run: ExecFn, url: string, ctx: JobContext, timeoutMs: number): Promise<void> {
  const home = `${originOf(url)}/`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    ctx.throwIfCancelled();
    const code = await httpStatus(run, home, ctx);
    if (code >= 200 && code < 400) {
      ctx.info(`${home} answered ${code}`);
      return;
    }
    if (Date.now() >= deadline) {
      ctx.warn(`${home} answered ${code || 'nothing'}: check the site (the snapshot can restore the database)`);
      return;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

async function verifyChange(
  plan: RuntimeChangePlan,
  site: Site,
  runtime: DdevRuntime,
  ctx: JobContext,
  timeoutMs: number,
): Promise<RuntimeSiteStatus> {
  const st = await runtime.status(site);
  if (st.state !== 'running') throw new NavetteError('RUNTIME_VERIFY_FAILED', `the site is ${st.state} after the change`);
  const to = plan.to;
  const problems: string[] = [];
  const raw = (st.raw ?? {}) as { webserver_type?: unknown };
  switch (plan.change.kind) {
    case 'php':
      if (st.phpVersion && st.phpVersion !== to.php) problems.push(`DDEV reports PHP ${st.phpVersion}, expected ${to.php}`);
      if (typeof raw.webserver_type === 'string' && raw.webserver_type !== to.webserver) {
        problems.push(`DDEV reports ${raw.webserver_type}, expected ${to.webserver}`);
      }
      break;
    case 'database':
      if (st.database && (st.database.type !== to.database.type || st.database.version !== to.database.version)) {
        problems.push(`DDEV reports ${dbLabel(st.database.type)} ${st.database.version}, expected ${dbLabel(to.database.type)} ${to.database.version}`);
      }
      break;
    case 'localUrl': {
      if (st.url !== originOf(to.localUrl)) problems.push(`DDEV does not serve ${to.localUrl} (it serves ${st.url ?? 'nothing'})`);
      const home = await runtime.localTarget(site).homeUrl(ctx).catch(() => undefined);
      if (home !== undefined && originOf(home) !== originOf(to.localUrl)) {
        ctx.warn(`WordPress's home option is ${home} (WP_HOME in wp-config.php?): the site may redirect there`);
      }
      break;
    }
  }
  if (problems.length) throw new NavetteError('RUNTIME_VERIFY_FAILED', problems.join('; '));
  ctx.info(`DDEV reports ${st.state}: PHP ${st.phpVersion ?? '?'}, ${st.database ? `${dbLabel(st.database.type)} ${st.database.version}` : 'database ?'}, ${st.url ?? 'no URL'}`);
  await checkHomePage(runtime.cli.run, to.localUrl, ctx, timeoutMs);
  return st;
}

/**
 * Apply a planned runtime change as a job (kind `site.runtime`, `exclusiveKey: siteJobKey(site.id)`;
 * see enqueueRuntimeChange). The plan is recomputed first (a plan that came over IPC is never
 * trusted); blockers ⇒ RUNTIME_CHANGE_BLOCKED, an invalid hostname ⇒ RUNTIME_HOSTNAME_INVALID.
 * Steps are titled with RUNTIME_STEPS; the snapshot always comes first. The registry is updated
 * once the change is verified. Errors after the snapshot: RUNTIME_CHANGE_FAILED (or
 * RUNTIME_ADMIN_CANCELLED) with `details.snapshot` (+ `details.dump` for a kept export).
 * Runs under the site's cross-process lock (op `runtime`): SYNC_SITE_BUSY while a sync, adopt or
 * another runtime edit holds it.
 */
export async function applyRuntimeChange(plan: RuntimeChangePlan, ctx: JobContext, opts: RuntimeChangeOptions): Promise<RuntimeChangeResult> {
  return await withRuntimeLock(plan, ctx, opts, { change: plan.change.kind }, () => applyChange(plan, ctx, opts));
}

async function applyChange(plan: RuntimeChangePlan, ctx: JobContext, opts: RuntimeChangeOptions): Promise<RuntimeChangeResult> {
  const { runtime } = opts;
  if (plan.change.kind === 'localUrl') {
    const check = checkLocalHostname(plan.change.hostname);
    if (!check.ok) throw new NavetteError('RUNTIME_HOSTNAME_INVALID', check.reason);
  }
  const fresh = await planRuntimeChange(plan.site, plan.change, { runtime });
  if (fresh.blockers.length) {
    throw new NavetteError('RUNTIME_CHANGE_BLOCKED', `runtime change refused: ${fresh.blockers.join('; ')}`, {
      details: { blockers: fresh.blockers },
    });
  }
  const site = fresh.site;
  const change = fresh.change;
  const next = siteWith(site, fresh.to);
  const target = runtime.localTarget(site);
  const ids = fresh.steps.map((s) => s.id);
  const step = <T>(id: RuntimeStepId, fn: () => Promise<T>): Promise<T> => {
    ctx.progress(ids.indexOf(id), ids.length, { unit: 'step', message: RUNTIME_STEPS[id] });
    return ctx.step(RUNTIME_STEPS[id], fn);
  };

  const snapshot = snapshotName(change.kind);
  let dbHome: string | undefined;
  try {
    await step('snapshot', async () => {
      const st = await runtime.status(site);
      if (st.state !== 'running') {
        ctx.info(`${site.slug} is ${st.state}: starting it to take the snapshot`);
        await expectRunning(runtime.start(site, ctx));
      }
      await target.snapshot(snapshot, ctx);
      ctx.info(`snapshot "${snapshot}" saved in .ddev/db_snapshots (revert restores it)`);
      if (change.kind === 'localUrl') dbHome = await target.homeUrl(ctx).catch(() => undefined);
    });
  } catch (err) {
    throw new NavetteError('RUNTIME_CHANGE_FAILED', `could not snapshot the database, nothing was changed: ${errText(err)}`, { cause: err });
  }

  let dump: string | undefined;
  let status: RuntimeSiteStatus;
  try {
    switch (change.kind) {
      case 'php':
        await step('configure', () => runtime.ensureProject(next, ctx));
        await step('restart', () => expectRunning(runtime.restart(next, ctx)));
        break;
      case 'database':
        if (fresh.method === 'migrate-database') {
          await step('migrate', () =>
            runtime.cli.ddev(['utility', 'migrate-database', `${change.type}:${change.version}`], {
              cwd: site.root,
              log: ctx,
              signal: ctx.signal,
              timeoutMs: 60 * 60_000,
            }),
          );
          await step('configure', () => writeConfig(runtime, next, ctx));
        } else {
          const file = path.join(site.root, TMP_DIR_REL, `${snapshot}.sql.gz`);
          await step('export', async () => {
            await target.dbExportAll(file, ctx);
            dump = file;
            ctx.info(`database exported to ${path.relative(site.root, file)}`);
          });
          await step('remove-volume', () =>
            runtime.cli.ddev(['stop', '--remove-data', '--omit-snapshot'], { cwd: site.root, log: ctx, signal: ctx.signal, timeoutMs: 10 * 60_000 }),
          );
          await step('configure', () => runtime.ensureProject(next, ctx));
          await step('start', () => expectRunning(runtime.start(next, ctx)));
          // Through the new server's target: the dump's collations are translated for it.
          await step('import', () => runtime.localTarget(next).dbImport(file, ctx));
        }
        break;
      case 'localUrl': {
        const hostname = new URL(next.localUrl).hostname;
        if (fresh.requiresAdmin) await step('hosts', () => addHostsEntry(runtime, hostname, ctx));
        await step('configure', () => runtime.ensureProject(next, ctx));
        await step('restart', () => expectRunning(runtime.restart(next, ctx)));
        await step('rewrite', async () => {
          const pairs = [...(fresh.searchReplace ?? [])];
          if (dbHome && originOf(dbHome) !== originOf(fresh.from.localUrl) && originOf(dbHome) !== originOf(next.localUrl)) {
            ctx.warn(`the database's home URL is ${dbHome}, not ${fresh.from.localUrl}: rewriting it too`);
            pairs.push(...localUrlChangeReplacements(dbHome, next.localUrl));
          }
          ctx.info(`rewriting ${originOf(fresh.from.localUrl)} to ${originOf(next.localUrl)}`);
          await target.searchReplace(pairs, ctx);
        });
        break;
      }
    }
    status = await step('verify', () => verifyChange(fresh, next, runtime, ctx, opts.verifyTimeoutMs ?? 60_000));
  } catch (err) {
    const details = { snapshot, ...(dump ? { dump } : {}) };
    if (err instanceof NavetteError && err.code === 'RUNTIME_ADMIN_CANCELLED') {
      throw new NavetteError(err.code, err.message, { cause: err, details });
    }
    throw new NavetteError(
      'RUNTIME_CHANGE_FAILED',
      `${describeRuntimeChange(fresh)} failed: ${errText(err)}. The database snapshot "${snapshot}" was taken first: revert to restore it.`,
      { cause: err, details },
    );
  }

  const updated = await opts.registry.updateSite(
    site.id,
    change.kind === 'localUrl' ? { localUrl: next.localUrl } : { runtime: next.runtime },
  );
  if (dump && isPathInside(dump, site.root)) await rm(dump, { force: true });
  ctx.info(`registry: ${site.slug} updated (${describeRuntimeChange(fresh)})`);
  return { site: updated, snapshot, url: status.url ?? originOf(next.localUrl) };
}

/**
 * Undo a runtime change with its pre-change snapshot (job kind `site.runtime`, same key): config
 * back to `plan.from` (for a database change the new volume is removed first: snapshots only
 * restore into the same type/version), (re)start, restore the snapshot, registry back to `plan.from`.
 * A hosts-file entry added for the new hostname stays (harmless). Same cross-process lock as apply.
 */
export async function revertRuntimeChange(
  plan: RuntimeChangePlan,
  snapshot: string,
  ctx: JobContext,
  opts: Pick<RuntimeChangeOptions, 'runtime' | 'registry' | 'dataDir'>,
): Promise<{ site: Site }> {
  return await withRuntimeLock(plan, ctx, opts, { change: plan.change.kind, revert: true }, () => revertChange(plan, snapshot, ctx, opts));
}

async function revertChange(
  plan: RuntimeChangePlan,
  snapshot: string,
  ctx: JobContext,
  opts: Pick<RuntimeChangeOptions, 'runtime' | 'registry'>,
): Promise<{ site: Site }> {
  const { runtime } = opts;
  if (!SNAPSHOT_RE.test(snapshot)) throw new NavetteError('RUNTIME_CHANGE_BLOCKED', `invalid snapshot name "${snapshot}"`);
  if (sameEndpoint(plan.from, plan.to)) throw new NavetteError('RUNTIME_CHANGE_BLOCKED', 'this plan changes nothing: nothing to revert');
  const setup = await siteSetupState(plan.site);
  if (setup !== 'set-up') throw new NavetteError('RUNTIME_CHANGE_BLOCKED', `${plan.site.slug} is not set up in DDEV (${setup})`);
  const original = siteWith(plan.site, plan.from);
  const ids = revertSteps(plan).map((s) => s.id);
  const step = <T>(id: RuntimeRevertStepId, fn: () => Promise<T>): Promise<T> => {
    ctx.progress(ids.indexOf(id), ids.length, { unit: 'step', message: RUNTIME_REVERT_STEPS[id] });
    return ctx.step(RUNTIME_REVERT_STEPS[id], fn);
  };
  try {
    if (plan.change.kind === 'database') {
      await step('remove-volume', () =>
        runtime.cli.ddev(['stop', '--remove-data', '--omit-snapshot'], { cwd: original.root, log: ctx, signal: ctx.signal, timeoutMs: 10 * 60_000 }),
      );
      await step('configure', () => writeConfig(runtime, original, ctx));
      await step('start', () => expectRunning(runtime.start(original, ctx)));
    } else {
      await step('configure', () => writeConfig(runtime, original, ctx));
      await step('restart', () => expectRunning(runtime.restart(original, ctx)));
    }
    await step('restore', () => runtime.localTarget(original).restoreSnapshot(snapshot, ctx));
  } catch (err) {
    throw new NavetteError('RUNTIME_CHANGE_FAILED', `reverting ${describeRuntimeChange(plan)} failed: ${errText(err)}`, {
      cause: err,
      details: { snapshot },
    });
  }
  const site = await opts.registry.updateSite(original.id, { runtime: original.runtime, localUrl: original.localUrl });
  ctx.info(`registry: ${site.slug} back to ${describeEndpoint(plan.from, plan.change.kind)}`);
  return { site };
}

function describeEndpoint(e: RuntimeEndpoint, kind: RuntimeChange['kind']): string {
  switch (kind) {
    case 'php':
      return `PHP ${e.php} (${e.webserver})`;
    case 'database':
      return `${dbLabel(e.database.type)} ${e.database.version}`;
    case 'localUrl':
      return originOf(e.localUrl);
  }
}

/** "PHP 8.2 (nginx-fpm) → PHP 8.3 (nginx-fpm)", "MySQL 8.0 → MySQL 8.4", "https://a → https://b". */
export function describeRuntimeChange(plan: Pick<RuntimeChangePlan, 'change' | 'from' | 'to'>): string {
  return `${describeEndpoint(plan.from, plan.change.kind)} → ${describeEndpoint(plan.to, plan.change.kind)}`;
}

/** Queue applyRuntimeChange on a JobManager (kind `site.runtime`, per-site exclusive key). */
export function enqueueRuntimeChange(jobs: JobManager, plan: RuntimeChangePlan, opts: RuntimeChangeOptions): Job<RuntimeChangeResult> {
  return jobs.enqueue(RUNTIME_JOB_KIND, (ctx) => applyRuntimeChange(plan, ctx, opts), {
    title: `${plan.site.name}: ${describeRuntimeChange(plan)}`,
    exclusiveKey: siteJobKey(plan.siteId),
    meta: { siteId: plan.siteId, change: plan.change },
  });
}

/** Queue revertRuntimeChange on a JobManager (kind `site.runtime`, per-site exclusive key). */
export function enqueueRuntimeRevert(
  jobs: JobManager,
  plan: RuntimeChangePlan,
  snapshot: string,
  opts: Pick<RuntimeChangeOptions, 'runtime' | 'registry' | 'dataDir'>,
): Job<{ site: Site }> {
  return jobs.enqueue(RUNTIME_JOB_KIND, (ctx) => revertRuntimeChange(plan, snapshot, ctx, opts), {
    title: `${plan.site.name}: revert ${describeRuntimeChange(plan)}`,
    exclusiveKey: siteJobKey(plan.siteId),
    meta: { siteId: plan.siteId, change: plan.change, snapshot, revert: true },
  });
}
