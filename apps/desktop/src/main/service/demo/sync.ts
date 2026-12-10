import {
  bridgeSiteCheck,
  buildFilterRules,
  buildSearchReplacePairs,
  CancelledError,
  codePathSelected,
  confirmationPhrase,
  defaultDataDir,
  ftpEndpointLabel,
  HttpUrlSchema,
  isEnvironmentProtected,
  isPathInside,
  NavetteError,
  newId,
  normalizeSelectedPaths,
  PLAIN_FTP_WARNING,
  PLAN_MAX_ENTRIES,
  planWpeApi,
  requiresConfirmation,
  serializeError,
  sftpEndpointLabel,
  SYNC_PLAN_VERSION,
  toDbPlan,
  WPE_PURGE_CACHE_TYPES,
} from '@navette/core';
import type {
  BridgeSiteCheck,
  DbTableInfo,
  Environment,
  FileChange,
  FilePlan,
  JobContext,
  RuntimeSiteStatus,
  Site,
  SiteRegistry,
  SyncDirection,
  SyncEndpointInfo,
  SshIdentitySettings,
  SyncHistoryEntry,
  SyncPlan,
  SyncResult,
} from '@navette/core';
import type { SyncBackend, SyncPlanInput } from '../backends.js';
import { demoFileChanges, demoTables, int, rng } from './fixtures.js';
import type { DemoTable } from './fixtures.js';
import { sleep } from './sleep.js';

/**
 * NAVETTE_DEMO_SYNC_HOME (read on each preview): the home URL the WordPress on an SFTP / FTP server reports,
 * which core's site check compares with the environment's public URL (CONTRACTS.md#sync-public-url-alias):
 *  - `www`: the public URL's host with `www.` (the same site: "This site answers at https://www.…" and "Use");
 *    a public URL already on www. matches;
 *  - `other-site`: the WordPress at the root is another environment's (`staging.` + the host, or the host
 *    without `staging.`): a blocker with a database step, a warning for files only.
 * Unset: the environment's Site URL, else its public URL (as before).
 */
export const DEMO_SYNC_HOME_ENV = 'NAVETTE_DEMO_SYNC_HOME';

/**
 * NAVETTE_DEMO_SYNC (read on each preview and run): core's sync safety outcomes (engine T62, shown by T81), with
 * fictional names and core's wording:
 *  - `name-collision`: the file comparison refuses names this Mac's disk stores as one file (SYNC_NAME_COLLISION,
 *    details `{ paths: string[][] }`), before anything is changed;
 *  - `backup-failed`: the run stops in "Back up destination" on a file it cannot read (SYNC_BACKUP_FAILED, details
 *    `{ path }`), before anything is written;
 *  - `skipped`: the run skips changes that were not what the preview showed (core's "Skipped …" result and
 *    history warnings): files that changed after the preview, and one previewed update that changed since;
 *  - `listed-empty`: a pull with Delete extraneous files finds a remote folder listed empty, so its local files
 *    would be deleted (core's preview warning).
 * Unset (or another value): none of these.
 */
export const DEMO_SYNC_SCENARIO_ENV = 'NAVETTE_DEMO_SYNC';

export type DemoSyncScenario = 'name-collision' | 'backup-failed' | 'skipped' | 'listed-empty';

const DEMO_SYNC_SCENARIOS: readonly DemoSyncScenario[] = ['name-collision', 'backup-failed', 'skipped', 'listed-empty'];

/** The scenario NAVETTE_DEMO_SYNC picks; undefined when unset or unknown. */
export function demoSyncScenario(env: NodeJS.ProcessEnv): DemoSyncScenario | undefined {
  const v = env[DEMO_SYNC_SCENARIO_ENV]?.trim();
  return DEMO_SYNC_SCENARIOS.find((s) => s === v);
}

export interface DemoSyncOptions {
  /** Delay multiplier (0 = instant, for tests). */
  speed?: number;
  now?: () => number;
  /**
   * Runtime state of the local site (the demo runtime's). When given, a preview of a site that is
   * not running fails like core's engine does (SYNC_LOCAL_UNAVAILABLE). Omitted: always reachable.
   */
  localStatus?: (site: Site) => Promise<RuntimeSiteStatus>;
  /**
   * Core's SSH identity preflight (`navette` mode), simulated: when given, connecting fails like the
   * real transport does (SSH_IDENTITY_MISSING / SSH_AGENT_UNAVAILABLE). Omitted: always connects.
   */
  sshPreflight?: (env: Environment, settings: SshIdentitySettings | undefined) => Promise<void>;
  /**
   * The SFTP host key check (DemoSftp's pins): when given, a changed key fails the connection like core
   * (SFTP_HOSTKEY_MISMATCH). Omitted: always connects.
   */
  sftpPreflight?: (env: Environment) => Promise<void>;
  /**
   * The FTP checks (DemoFtp: plain FTP refused when protected, certificates against its pins): when given,
   * an untrusted or changed certificate fails the connection like core (FTP_TLS_UNTRUSTED /
   * FTP_TLS_PIN_MISMATCH). Omitted: always connects.
   */
  ftpPreflight?: (env: Environment) => Promise<void>;
  /**
   * Home of the user whose real Navette data dir (core's default, never NAVETTE_DATA_DIR) the demo never
   * writes: its fictional URL is stored only in a scratch registry. Default: this user's home (tests: a temp one).
   */
  home?: string;
  /** Process env read on each preview (NAVETTE_DEMO_SYNC_HOME). Default: process.env. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Fake sync engine: returns core's SyncPlan / SyncResult / SyncHistoryEntry (built with core's own
 * filter, search-replace and DB-plan helpers) and streams rsync / WP-CLI-like output.
 * Never connects anywhere and writes no file of its own; history is kept in memory. Like core (T56), a
 * successful run stores its (fictional) remote home as the URL of an environment without one, in the
 * registry the service hands in, so the card can show "Read from the server". Never in the user's
 * real data dir (a demo launch on it must not put a fictional URL on a real environment).
 */
export class DemoSync implements SyncBackend {
  private readonly speed: number;
  private readonly now: () => number;
  private readonly localStatus: DemoSyncOptions['localStatus'];
  private readonly sshPreflight: DemoSyncOptions['sshPreflight'];
  private readonly sftpPreflight: DemoSyncOptions['sftpPreflight'];
  private readonly ftpPreflight: DemoSyncOptions['ftpPreflight'];
  private readonly historyBySite = new Map<string, SyncHistoryEntry[]>();
  /** The registry each preview was built with (SyncPlanInput.registry), until it runs or is discarded. */
  private readonly registries = new Map<string, SiteRegistry>();
  /** The user's real Navette data dir: the demo stores no URL there. */
  private readonly realDataDir: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(opts: DemoSyncOptions = {}) {
    this.speed = opts.speed ?? 1;
    this.now = opts.now ?? Date.now;
    this.localStatus = opts.localStatus;
    this.sshPreflight = opts.sshPreflight;
    this.sftpPreflight = opts.sftpPreflight;
    this.ftpPreflight = opts.ftpPreflight;
    this.realDataDir = defaultDataDir({}, opts.home);
    this.env = opts.env ?? process.env;
  }

  async tables(input: { site: Site; env: Environment; direction: SyncDirection; sshIdentity?: SshIdentitySettings }): Promise<DbTableInfo[]> {
    await this.sshPreflight?.(input.env, input.sshIdentity);
    await this.sftpPreflight?.(input.env);
    await this.ftpPreflight?.(input.env);
    return demoTables(input.site.id, `${input.env.id}:${input.direction}`).map(({ name, bytes }) => ({ name, bytes }));
  }

  history(site: Site, limit: number): Promise<SyncHistoryEntry[]> {
    return Promise.resolve((this.historyBySite.get(site.id) ?? []).slice(0, limit));
  }

  async plan(input: SyncPlanInput, ctx: JobContext): Promise<SyncPlan> {
    const { request, site, env } = input;
    const d = (ms: number) => sleep(ms * this.speed, ctx.signal);
    const direction = request.direction;
    const label = hostLabel(env);
    const seed = `${site.id}:${env.id}:${direction}`;
    const warnings: string[] = [];

    const remote = await ctx.step(`Connect to ${env.name}`, async () => {
      await this.sshPreflight?.(env, input.sshIdentity);
      await this.sftpPreflight?.(env);
      await this.ftpPreflight?.(env);
      const bridged = env.host.type === 'sftp' || env.host.type === 'ftp';
      ctx.log('info', bridged ? `connect ${label} (demo)` : `ssh -o BatchMode=yes ${label} (demo)`, { stream: 'system' });
      // Core's FtpTransport warns once per job on a plain FTP host.
      if (env.host.type === 'ftp' && env.host.security === 'plain') ctx.warn(PLAIN_FTP_WARNING);
      await d(350);
      ctx.log('info', 'WordPress 6.9.1 · PHP 8.2.29 · wp-cli 2.12.0', { stream: 'stdout' });
      return remoteEndpoint(env, demoServerHome(env, this.env[DEMO_SYNC_HOME_ENV]?.trim()) ?? input.remoteUrlHint);
    });
    const local = await ctx.step('Read local site', async () => {
      await d(150);
      // Same place, code and wording as core's probeLocal (wp-cli in a stopped DDEV project fails).
      const state = this.localStatus ? (await this.localStatus(site)).state : 'running';
      if (state !== 'running') {
        ctx.log('error', `ddev exec wp option get home: project ${site.slug} is not running (${state})`, { stream: 'stderr' });
        throw new NavetteError('SYNC_LOCAL_UNAVAILABLE', `Cannot reach the local site's WordPress (is it running?): project ${site.slug} is ${state}`);
      }
      return localEndpoint(site);
    });

    // SFTP / FTP, as core's engine: the DB bridge must reach the public URL's site. Its www alias is the same site
    // (INFO line); a genuine mismatch blocks a plan with a database step and is a warning for files only.
    const blockers: string[] = [];
    let detectedPublicUrl: SyncPlan['detectedPublicUrl'];
    const siteCheck = bridgeSiteCheckOf(env, remote.url);
    if (siteCheck?.relation === 'www-alias') {
      ctx.info(siteCheck.message);
      detectedPublicUrl = { url: siteCheck.detectedUrl, relation: 'www-alias' };
    } else if (siteCheck?.relation === 'mismatch') {
      (request.db ? blockers : warnings).push(siteCheck.message);
      if (siteCheck.detectedUrl !== undefined) detectedPublicUrl = { url: siteCheck.detectedUrl, relation: 'mismatch' };
    }
    // Core's note when the Site URL is not the remote home (only NAVETTE_DEMO_SYNC_HOME makes them differ here).
    if (env.url && env.url.replace(/\/+$/, '') !== remote.url) {
      warnings.push(`Configured URL ${env.url} differs from the remote home URL ${remote.url}; using ${remote.url}`);
    }

    let files: FilePlan | undefined;
    if (request.files) {
      const req = request.files;
      const scenario = demoSyncScenario(this.env);
      files = await ctx.step('Compare files (dry run)', async () => {
        await d(600);
        const paths = normalizeSelectedPaths(req.paths);
        // Core refuses before any write when names on the server would be one file here (T62).
        if (scenario === 'name-collision') throw demoNameCollision(site, label, paths);
        // git-deployed envs, as core's sync/code-deploy.ts: pushes exclude the code paths, pulls warn.
        const code = demoCodeDeploy(site, env, direction, paths);
        if (code) warnings.push(...code.warnings);
        const exclude = code?.exclude ?? [];
        const filters = buildFilterRules({ direction, ignoreFiles: [], paths, codePaths: exclude });
        const demo = demoFileChanges(site, { seed, scope: paths, direction, delete: req.delete === true });
        const scanned = demo.scanned;
        const changes = demo.changes.filter((c) => !exclude.some((p) => c.path === p || c.path.startsWith(`${p}/`)));
        // A remote folder listed empty: every local file under it would be deleted (core warns in the preview).
        const listedEmpty = scenario === 'listed-empty' && direction === 'pull' && req.delete === true ? demoListedEmpty(paths) : undefined;
        if (listedEmpty) {
          changes.push(...listedEmpty.deletes);
          warnings.push(`Remote folder ${listedEmpty.folder} was listed empty: ${listedEmpty.deletes.length} local file(s) under it will be DELETED`);
        }
        const counts = { add: 0, update: 0, delete: 0, dirsAdded: 0, dirsDeleted: 0 };
        const bytesByAction = { add: 0, update: 0 };
        for (const c of changes) {
          counts[c.action]++;
          if (c.action !== 'delete') bytesByAction[c.action] += c.bytes;
        }
        const bytes = bytesByAction.add + bytesByAction.update;
        ctx.info(`${scanned.toLocaleString('en-US')} files compared: ${counts.add} new, ${counts.update} changed, ${counts.delete} to delete`);
        const order = { delete: 0, update: 1, add: 2 } as const;
        const sorted = [...changes].sort((a, b) => order[a.action] - order[b.action] || a.path.localeCompare(b.path));
        return {
          paths,
          delete: req.delete === true,
          filters,
          ignoreFiles: [],
          counts,
          bytes,
          bytesByAction,
          entries: sorted.slice(0, PLAN_MAX_ENTRIES),
          truncated: sorted.length > PLAN_MAX_ENTRIES,
          ...(code ? { codeDeployed: code.codeDeployed } : {}),
        };
      });
      if (files.counts.delete > 0) warnings.push(`${files.counts.delete} file(s) will be DELETED on ${direction === 'pull' ? 'the local site' : env.name}`);
    }

    let db: SyncPlan['db'];
    if (request.db) {
      const reqDb = request.db;
      db = await ctx.step('Inspect database', async () => {
        await d(450);
        const tables = demoTables(site.id, `${env.id}:${direction}`).map(({ name, bytes }) => ({ name, bytes }));
        const [from, to] = direction === 'pull' ? [remote, local] : [local, remote];
        const pairs = buildSearchReplacePairs(
          { home: from.url, siteUrl: from.siteUrl, absPath: from.absPath },
          { home: to.url, siteUrl: to.siteUrl, absPath: to.absPath },
        );
        const plan = toDbPlan(reqDb, tables, pairs, warnings);
        ctx.info(`${plan.tables.filter((t) => t.included).length} tables, ${(plan.includedBytes / 1_048_576).toFixed(1)} MB`);
        return plan;
      });
      if (direction === 'push' && isEnvironmentProtected(env)) warnings.push(`The ${env.name} database will be REPLACED (a backup is downloaded first)`);
    }

    // Core's rule (T92/T102, CONTRACTS.md#sync-empty-plan): no file change (directory-only adds/deletes count)
    // and no database step, nothing for execute to do. In the demo: a files-only preview of a scope without
    // demo changes (a custom path such as wp-content/mu-plugins), or of Themes to an environment whose theme
    // GitHub deploys.
    const c = files?.counts;
    const filesEmpty = !c || c.add + c.update + c.delete + c.dirsAdded + c.dirsDeleted === 0;
    const planEmpty = filesEmpty && !db;
    if (planEmpty) warnings.push(`Nothing to ${direction === 'pull' ? 'pull' : 'push'}: ${env.name} already matches`);

    const needsConfirm = requiresConfirmation(direction, env);
    const plan: SyncPlan = {
      version: SYNC_PLAN_VERSION,
      id: newId('plan'),
      createdAt: new Date(this.now()).toISOString(),
      request,
      direction,
      site: { id: site.id, slug: site.slug, name: site.name },
      env: { id: env.id, name: env.name, hostType: env.host.type, protected: isEnvironmentProtected(env), label },
      local: { ...local, docroot: site.docroot },
      remote: { ...remote, root: remoteRoot(env), wpVersion: '6.9.1' },
      source: direction === 'pull' ? { side: 'remote', url: remote.url } : { side: 'local', url: local.url },
      destination: direction === 'pull' ? { side: 'local', url: local.url } : { side: 'remote', url: remote.url },
      transport: { kind: env.host.type === 'sftp' || env.host.type === 'ftp' ? env.host.type : 'ssh', label },
      warnings,
      blockers,
      requiresConfirmation: needsConfirm,
      planEmpty,
    };
    if (needsConfirm) plan.confirmationPhrase = confirmationPhrase(site, env);
    if (detectedPublicUrl) plan.detectedPublicUrl = detectedPublicUrl;
    const wpeApi = planWpeApi(direction, env, input.wpeApi?.client);
    if (wpeApi) plan.wpeApi = wpeApi;
    if (files) plan.files = files;
    if (db) plan.db = db;
    if (input.registry) this.registries.set(plan.id, input.registry);
    return plan;
  }

  discard(planId: string): Promise<void> {
    this.registries.delete(planId);
    return Promise.resolve();
  }

  async execute(plan: SyncPlan, ctx: JobContext): Promise<SyncResult & { demo: true }> {
    const registry = this.registries.get(plan.id);
    this.registries.delete(plan.id);
    // Like core: refused before any step, backup or flush, and no history entry.
    if (plan.planEmpty) {
      throw new NavetteError('SYNC_NOTHING_TO_DO', `Nothing to ${plan.direction === 'pull' ? 'pull' : 'push'}: the destination already matches`);
    }
    const started = this.now();
    const historyId = newId('sync');
    const record = (status: SyncHistoryEntry['status'], extra: Partial<SyncHistoryEntry> = {}) => {
      const ended = this.now();
      const entry: SyncHistoryEntry = {
        id: historyId,
        planId: plan.id,
        jobId: ctx.jobId,
        siteId: plan.site.id,
        siteSlug: plan.site.slug,
        envId: plan.env.id,
        envName: plan.env.name,
        direction: plan.direction,
        status,
        startedAt: new Date(started).toISOString(),
        endedAt: new Date(ended).toISOString(),
        durationMs: ended - started,
        ...(plan.files ? { files: { paths: plan.files.paths, delete: plan.files.delete, counts: plan.files.counts, bytes: plan.files.bytes } } : {}),
        ...(plan.db ? { db: { mode: plan.db.mode, tables: plan.db.tables.filter((t) => t.included).length } } : {}),
        backups: [],
        warnings: [],
        ...extra,
      };
      const list = this.historyBySite.get(plan.site.id) ?? [];
      list.unshift(entry);
      this.historyBySite.set(plan.site.id, list);
    };
    try {
      const result = await this.run(plan, ctx, started, historyId);
      // Same check as screenshot mode's assertScreenshotDataDir: the real registry is skipped silently.
      const scratch = registry && !isPathInside(registry.dataDir, this.realDataDir) ? registry : undefined;
      const stored = await storeEnvUrl(plan, scratch, ctx, result.warnings);
      if (stored) result.storedEnvUrl = stored;
      record('succeeded', { backups: result.backups, warnings: result.warnings });
      return result;
    } catch (err) {
      const e = serializeError(err);
      record(err instanceof CancelledError ? 'cancelled' : 'failed', { error: { ...(e.code ? { code: e.code } : {}), message: e.message } });
      throw err;
    }
  }

  private async run(plan: SyncPlan, ctx: JobContext, started: number, historyId: string): Promise<SyncResult & { demo: true }> {
    const d = (ms: number) => sleep(ms * this.speed, ctx.signal);
    const r = rng(`${plan.id}:run`);
    const pull = plan.direction === 'pull';
    const env = plan.env;
    const stamp = new Date(this.now()).toISOString().replace(/[-:]/g, '').slice(0, 15);
    const backups: SyncResult['backups'] = [];
    const listed = plan.files ? plan.files.entries.filter((e) => e.kind !== 'dir') : [];

    await ctx.step('Preflight', async () => {
      ctx.log('info', `ssh -o BatchMode=yes ${env.label} 'wp option get home'`, { stream: 'system' });
      await d(500);
      ctx.log('info', plan.remote.url, { stream: 'stdout' });
      ctx.info(`${pull ? 'Pulling' : 'Pushing'} ${pull ? 'from' : 'to'} ${env.name} (${env.label})`);
    });

    if (plan.files) {
      await ctx.step('Refresh file list', () => d(400));
    }

    const scenario = demoSyncScenario(this.env);
    await ctx.step('Back up destination', async () => {
      // Core stops here, before anything is written, when a file it would overwrite cannot be backed up (T62).
      if (scenario === 'backup-failed' && plan.files) {
        await d(400);
        throw demoBackupFailed(plan, listed);
      }
      const touched = listed.filter((c) => c.action !== 'add').length;
      if (pull) {
        if (plan.db) {
          const name = `navette-${stamp}-pre-pull`;
          ctx.log('info', `ddev snapshot --name ${name}`, { stream: 'system' });
          await d(900);
          ctx.log('info', `Created database snapshot ${name} (3.4 MB, zstd)`, { stream: 'stdout' });
          backups.push({ kind: 'local-db-snapshot', name, description: 'Local database before the pull' });
        }
        if (touched) backups.push({ kind: 'local-files', description: `${touched} local file(s) that the pull overwrites or deletes` });
      } else {
        if (plan.db) {
          const file = `backups/${plan.site.slug}/${stamp}-${env.name}-pre-push.sql.gz`;
          ctx.log('info', `wp db export - --single-transaction | gzip  (on ${env.label})`, { stream: 'system' });
          for (let i = 1; i <= 4; i++) {
            await d(380);
            ctx.progress(i * 25, 100, { unit: '%', message: 'Downloading backup' });
          }
          ctx.log('info', `Saved ${file} (${(int(r, 8, 40) / 2).toFixed(1)} MB)`, { stream: 'stdout' });
          backups.push({ kind: 'remote-db', path: file, description: `${env.name} database before the push` });
        }
        if (touched) backups.push({ kind: 'remote-files', description: `${touched} remote file(s) that the push overwrites or deletes` });
      }
    });

    // Core's step after Navette's own backup: a WP Engine backup point through the API (simulated).
    const install = env.hostType === 'wpengine' ? env.label.split('@')[0] : undefined;
    if (!pull && install && plan.wpeApi?.backupPoint) {
      const backup = await ctx.step('WP Engine backup point', async () => {
        ctx.info(`Requesting a WP Engine backup point of ${install}`);
        await d(500);
        const id = `${int(r, 10_000_000, 99_999_999)}`;
        for (const status of ['requested', 'in_progress', 'completed']) {
          ctx.info(`WP Engine backup point ${id} on ${install}: ${status}`);
          await d(status === 'completed' ? 100 : 1100);
        }
        ctx.info(`WP Engine backup point ${id} of ${install} completed`);
        return { kind: 'wpe-backup-point' as const, name: id, description: `WP Engine backup point of ${install} before the push` };
      });
      backups.push(backup);
    }

    /** Core's "Skipped …" warnings of the transfer (NAVETTE_DEMO_SYNC=skipped), and the previewed update it left out. */
    const skipped = scenario === 'skipped' && plan.files ? demoSkipped(plan, listed) : undefined;
    if (plan.files) {
      const files = plan.files;
      const moving = listed.filter((c) => c.action !== 'delete' && c.path !== skipped?.changed?.path);
      await ctx.step('Transfer files', async () => {
        const src = pull ? `${env.label}:${plan.remote.root}/` : `${plan.local.docroot}/`;
        ctx.log('info', `rsync -az --itemize-changes ${files.delete ? '--delete ' : ''}${src} …`, { stream: 'system' });
        await d(300);
        let sent = 0;
        for (const c of moving) {
          ctx.log('info', `${itemize(c)} ${c.path}`, { stream: 'stdout' });
          sent += c.bytes;
          ctx.progress(sent, files.bytes, { unit: 'bytes' });
          await d(Math.min(260, 30 + c.bytes / 40_000));
        }
        for (const c of listed.filter((x) => x.action === 'delete')) {
          ctx.log('warn', `*deleting   ${c.path}`, { stream: 'stdout' });
          await d(40);
        }
        ctx.log('info', `sent ${fmtBytes(pull ? 48_213 : sent)}  received ${fmtBytes(pull ? sent : 51_877)}`, { stream: 'stdout' });
        // Core logs each skipped change, then one warning per reason for the result and the history.
        for (const line of skipped?.log ?? []) ctx.warn(line);
      });
    }

    if (plan.db) {
      const db = plan.db;
      const tables = db.tables.filter((t) => t.included);
      const rows = new Map(demoTables(plan.site.id, `${env.id}:${plan.direction}`).map((t: DemoTable) => [t.name, t.rows]));
      await ctx.step('Database', async () => {
        if (pull) {
          ctx.log('info', `wp db export - --tables=${tables.map((t) => t.name).slice(0, 4).join(',')},… | gzip`, { stream: 'system' });
          for (const [i, t] of tables.entries()) {
            ctx.log('debug', `Exporting ${t.name} (${(rows.get(t.name) ?? 0).toLocaleString('en-US')} rows)`, { stream: 'stdout' });
            ctx.progress(i + 1, tables.length, { unit: 'tables' });
            await d(90);
          }
          await d(800);
          ctx.log('info', `Imported ${tables.length} tables (${fmtBytes(db.includedBytes)})`, { stream: 'stdout' });
          await this.searchReplace(db.searchReplace, ctx, d, r);
        } else {
          await this.searchReplace(db.searchReplace, ctx, d, r);
          for (let i = 1; i <= 5; i++) {
            await d(420);
            ctx.progress(i * 20, 100, { unit: '%', message: 'Uploading and importing' });
          }
          ctx.log('info', "Success: Imported from 'STDIN'.", { stream: 'stdout' });
        }
      });
    }

    if (!pull) {
      await ctx.step('Flush caches', async () => {
        await d(400);
        ctx.log('info', 'Success: The cache was flushed.', { stream: 'stdout' });
        if (env.hostType === 'wpengine') ctx.log('info', 'Success: WP Engine page cache purged.', { stream: 'stdout' });
      });
    }
    if (!pull && install && plan.wpeApi?.purgeCache) {
      await ctx.step('Purge WP Engine cache', async () => {
        for (const type of WPE_PURGE_CACHE_TYPES) {
          await d(300);
          ctx.info(`Purged the WP Engine ${type} cache of ${install}`);
        }
      });
    }

    const checks = await ctx.step('Verify', async () => {
      await d(300);
      const url = pull ? plan.local.url : plan.remote.url;
      ctx.log('info', `GET ${url}/ → 200`, { stream: 'stdout' });
      return [{ name: 'Home page responds', ok: true, detail: `${url}/ returned 200` }];
    });

    ctx.info('Demo backend: nothing was copied/changed');

    const ended = this.now();
    const result: SyncResult & { demo: true } = {
      planId: plan.id,
      siteId: plan.site.id,
      envId: plan.env.id,
      direction: plan.direction,
      startedAt: new Date(started).toISOString(),
      endedAt: new Date(ended).toISOString(),
      durationMs: ended - started,
      backups,
      verification: { ok: true, checks },
      warnings: skipped?.warnings ?? [],
      historyId,
      demo: true,
    };
    if (plan.files) {
      const counts = { ...plan.files.counts };
      if (skipped?.changed) counts.update = Math.max(0, counts.update - 1);
      result.files = { counts, bytes: plan.files.bytes - (skipped?.changed?.bytes ?? 0) };
    }
    if (plan.db) result.db = { tables: plan.db.tables.filter((t) => t.included).length, searchReplacePairs: plan.db.searchReplace.length };
    return result;
  }

  private async searchReplace(
    pairs: Array<{ from: string; to: string }>,
    ctx: JobContext,
    d: (ms: number) => Promise<void>,
    r: () => number,
  ): Promise<void> {
    for (const p of pairs) {
      ctx.log('info', `wp search-replace '${p.from}' '${p.to}' --all-tables --skip-columns=guid --precise`, { stream: 'system' });
      await d(350);
      const n = p.from.startsWith('https://') ? int(r, 400, 2_400) : int(r, 0, 40);
      ctx.log('info', `Success: Made ${n.toLocaleString('en-US')} replacements.`, { stream: 'stdout' });
    }
  }
}

const inSelection = (p: string, selected: readonly string[]) => selected.length === 0 || selected.some((s) => p === s || p.startsWith(`${s}/`));

/** Fictional files under the selected paths (the first one's folder when none of `candidates` is). */
function demoPathsIn(selected: readonly string[], candidates: readonly string[], fallback: readonly string[]): string[] {
  const inside = candidates.filter((p) => inSelection(p, selected));
  return inside.length ? inside : fallback.map((name) => `${selected[0] ?? 'wp-content'}/${name}`);
}

/** NAVETTE_DEMO_SYNC=name-collision: core's SYNC_NAME_COLLISION (local-names.ts assertNoNameCollisions), fictional names. */
export function demoNameCollision(site: Site, label: string, selected: readonly string[]): NavetteError {
  const theme = `wp-content/themes/${site.slug}`;
  const pairs = [
    ['wp-content/uploads/2025/03/Logo.png', 'wp-content/uploads/2025/03/logo.png'],
    ['wp-content/uploads/2025/03/Team-Photo.JPG', 'wp-content/uploads/2025/03/team-photo.jpg'],
    [`${theme}/Fonts`, `${theme}/fonts`],
  ];
  const inside = pairs.filter((g) => inSelection(g[0]!, selected));
  const paths = inside.length ? inside : [[`${selected[0] ?? 'wp-content'}/README.md`, `${selected[0] ?? 'wp-content'}/readme.md`]];
  const listed = paths.map((g) => g.join(' / ')).join('; ');
  return new NavetteError(
    'SYNC_NAME_COLLISION',
    `${label} has ${paths.length} set(s) of names that differ only by upper/lower case or accent encoding, which the local disk stores as one file: ${listed}. Nothing was changed: rename or exclude them, then preview again`,
    { details: { paths } },
  );
}

/** NAVETTE_DEMO_SYNC=backup-failed: core's SYNC_BACKUP_FAILED on the first file the sync would overwrite or delete. */
export function demoBackupFailed(plan: SyncPlan, listed: readonly FileChange[]): NavetteError {
  const file = listed.find((c) => c.action !== 'add')?.path ?? demoPathsIn(plan.files?.paths ?? [], ['wp-content/uploads/2025/03/brochure.pdf'], ['brochure.pdf'])[0]!;
  const message =
    plan.direction === 'pull'
      ? `Could not back up ${file} (tar exited with code 1): stopped before changing anything`
      : `Could not back up ${file} from ${plan.env.label} (Permission denied): stopped before changing anything`;
  return new NavetteError('SYNC_BACKUP_FAILED', message, { details: { path: file } });
}

/**
 * NAVETTE_DEMO_SYNC=skipped: what core's engine reports (skippedWarnings, sync/engine.ts) when files changed after
 * the preview: three changes not in it (fictional files) and the first previewed update, changed since.
 */
export function demoSkipped(plan: SyncPlan, listed: readonly FileChange[]): { warnings: string[]; log: string[]; changed?: FileChange } {
  const selected = plan.files?.paths ?? [];
  const unplanned = demoPathsIn(
    selected,
    ['wp-content/uploads/2025/12/poster-draft.png', 'wp-content/uploads/2025/12/poster-final.png', 'wp-content/uploads/2025/12/menu-hiver.pdf'],
    ['notes-draft.txt', 'poster-final.png', 'menu-hiver.pdf'],
  );
  const changed = listed.find((c) => c.action === 'update');
  const log = [
    ...unplanned.map((p) => `Skipped adding ${p}: not in the preview`),
    ...(changed ? [`Skipped updating ${changed.path}: it changed since the preview`] : []),
  ];
  const warnings = [
    ...(changed ? [`Skipped 1 previewed change(s) that changed since the preview (preview again to include them): updating ${changed.path}`] : []),
    `Skipped ${unplanned.length} change(s) not in the preview (the files changed since; preview again to include them): ${unplanned.map((p) => `adding ${p}`).join(', ')}`,
  ];
  return { warnings, log, ...(changed ? { changed } : {}) };
}

/** NAVETTE_DEMO_SYNC=listed-empty: a remote uploads folder listed empty, and the local files under it a pull would delete. */
export function demoListedEmpty(selected: readonly string[]): { folder: string; deletes: FileChange[] } {
  const folder = demoPathsIn(selected, ['wp-content/uploads/2024'], ['2024'])[0]!;
  const deletes: FileChange[] = [];
  for (let month = 1; month <= 12; month++) {
    for (const name of ['event', 'team', 'menu', 'poster']) {
      deletes.push({ path: `${folder}/${String(month).padStart(2, '0')}/${name}-${month}.jpg`, action: 'delete', kind: 'file', bytes: 0 });
    }
  }
  return { folder, deletes };
}

/**
 * Core's planCodeDeployFiles for the demo: the code paths are the environment's, else the demo
 * theme checkout (wp-content/themes/<slug>), whatever is on disk. Same warnings as core.
 */
export function demoCodeDeploy(
  site: Site,
  env: Environment,
  direction: SyncDirection,
  selected: readonly string[],
): { codeDeployed: NonNullable<FilePlan['codeDeployed']>; exclude: string[]; warnings: string[] } | undefined {
  const cd = env.codeDeploy;
  if (!cd) return undefined;
  const paths = cd.paths?.length ? [...cd.paths] : [`wp-content/themes/${site.slug}`];
  const where = `${cd.repo}@${cd.branch}`;
  const touched = paths.filter((p) => codePathSelected(p, selected));
  const list = touched.join(', ');
  const codeDeployed = { repo: cd.repo, branch: cd.branch, paths };
  if (direction === 'push') {
    return { codeDeployed, exclude: paths, warnings: touched.length ? [`Code deployed through git (${where}) is excluded from this push: ${list} (deploy it with git)`] : [] };
  }
  const warnings = touched.length ? [`Git-managed code (${where}) will be overwritten by the ${env.name} copy: ${list} (commit or stash local changes first)`] : [];
  return { codeDeployed, exclude: [], warnings };
}

export function hostLabel(env: Environment): string {
  switch (env.host.type) {
    case 'wpengine':
      return env.host.install ? `${env.host.install}@${env.host.install}.ssh.wpengine.net` : 'WP Engine (install not set)';
    case 'ssh':
      return `${env.host.user}@${env.host.host}${env.host.port && env.host.port !== 22 ? `:${env.host.port}` : ''}`;
    case 'sftp':
      return `sftp://${env.host.user}@${env.host.host}${env.host.port && env.host.port !== 22 ? `:${env.host.port}` : ''}`;
    case 'ftp':
      return ftpEndpointLabel(env.host);
  }
}

/** Core's site check of the DB bridge (SFTP, FTP): the remote home vs the public URL (same wording as core). */
function bridgeSiteCheckOf(env: Environment, remoteHome: string): BridgeSiteCheck | undefined {
  if (env.host.type === 'sftp') return bridgeSiteCheck(sftpEndpointLabel(env.host), env.host.publicUrl, remoteHome);
  if (env.host.type === 'ftp') return bridgeSiteCheck(ftpEndpointLabel(env.host), env.host.publicUrl, remoteHome);
  return undefined;
}

/** The home URL an SFTP / FTP server's WordPress reports under NAVETTE_DEMO_SYNC_HOME (DEMO_SYNC_HOME_ENV); undefined otherwise. */
export function demoServerHome(env: Environment, mode: string | undefined): string | undefined {
  if ((mode !== 'www' && mode !== 'other-site') || (env.host.type !== 'sftp' && env.host.type !== 'ftp')) return undefined;
  const u = new URL(env.host.publicUrl);
  const bare = u.hostname.replace(/^www\./, '');
  if (mode === 'www') u.hostname = `www.${bare}`;
  else u.hostname = bare.startsWith('staging.') ? bare.slice('staging.'.length) : `staging.${bare}`;
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

/**
 * Core's rule after a successful sync (T56, SyncSession.storeEnvUrl), on the demo's remote home: stored
 * only when the environment has no `url` in the registry at write time (checked under its lock), with
 * `urlSource: 'sync'`; a failed write adds a warning and never fails the sync.
 */
async function storeEnvUrl(plan: SyncPlan, registry: SiteRegistry | undefined, ctx: JobContext, warnings: string[]): Promise<string | undefined> {
  if (!registry) return undefined;
  try {
    const url = plan.remote.url.trim().replace(/\/+$/, '');
    if (!HttpUrlSchema.safeParse(url).success) throw new Error('the remote home is not an http(s) URL');
    if (!(await registry.setEnvironmentUrlIfUnset(plan.site.id, plan.env.id, url))) return undefined;
    ctx.info(`Stored ${url} as the URL of ${plan.env.name}`);
    return url;
  } catch (err) {
    warnings.push(`Could not store the remote home URL on ${plan.env.name}: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

function remoteRoot(env: Environment): string {
  if (env.host.type === 'wpengine') return `/sites/${env.host.install ?? 'unknown'}`;
  return env.host.root;
}

function remoteEndpoint(env: Environment, hint?: string): SyncEndpointInfo {
  let url = hint ?? env.url;
  if (!url && env.host.type === 'wpengine' && env.host.install) url = `https://${env.host.install}.wpenginepowered.com`;
  if (!url && (env.host.type === 'sftp' || env.host.type === 'ftp')) url = env.host.publicUrl;
  if (!url && env.host.type === 'ssh') url = `https://${env.host.host}`;
  const home = (url ?? 'https://example.invalid').replace(/\/+$/, '');
  return { url: home, siteUrl: home, absPath: `${remoteRoot(env)}/`, tablePrefix: 'wp_', multisite: false };
}

function localEndpoint(site: Site): SyncEndpointInfo {
  const home = site.localUrl.replace(/\/+$/, '');
  return { url: home, siteUrl: home, absPath: '/var/www/html/', tablePrefix: 'wp_', multisite: false };
}

function itemize(c: FileChange): string {
  return c.action === 'add' ? '>f+++++++++' : '>f.st......';
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}
