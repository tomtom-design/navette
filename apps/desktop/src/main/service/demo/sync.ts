import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  backupBaseName,
  backupsDir,
  bridgeEndpointKey,
  bridgeSiteCheck,
  buildFilterRules,
  buildSearchReplacePairs,
  CancelledError,
  codePathSelected,
  confirmationPhrase,
  defaultDataDir,
  fileTimestamp,
  ftpEndpointLabel,
  gitignoreLineToRule,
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
  SYNC_STEP_TIMEOUTS_MS,
  syncStepTimeoutError,
  toDbPlan,
  WPE_PURGE_CACHE_TYPES,
} from '@navette/core';
import type {
  BridgeSiteCheck,
  CollisionFolder,
  DbTableInfo,
  Environment,
  FileChange,
  FilePlan,
  JobContext,
  NameCollisionGroup,
  RuntimeSiteStatus,
  Site,
  SiteRegistry,
  SkippedFileChange,
  SyncBackup,
  SyncDirection,
  SyncEndpointInfo,
  SshIdentitySettings,
  SyncHistoryEntry,
  SyncPlan,
  SyncResult,
} from '@navette/core';
import { ignorePathProblem, NAVETTE_IGNORE_FILE } from '../../../shared/ignore-list.js';
import type { IgnoreEntryView } from '../../../shared/ignore-list.js';
import { redactedBridgePath } from '../../../shared/sync-view.js';
import type { SyncBackend, SyncPlanInput } from '../backends.js';
import { demoFileChanges, demoTables, int, rng } from './fixtures.js';
import { plainFtpWarnings } from './ftp.js';
import type { DemoTable } from './fixtures.js';
import { sleep } from './sleep.js';

/**
 * NAVETTE_DEMO_SYNC_HOME (read on each preview): the home URL the WordPress on an SFTP / FTP server reports,
 * which core's site check compares with the environment's public URL (CONTRACTS.md#sync-public-url-alias):
 *  - `www`: the public URL's host with `www.` (the same site: "This site answers at https://www.…" and "Use");
 *    a public URL already on www. matches;
 *  - `other-site`: the WordPress at the root is another environment's (`staging.` + the host, or the host
 *    without `staging.`): a blocker with a database step, a warning for files only, except a push to a protected
 *    environment and (engine T116) a push that deletes, on any environment (siteMismatchNote).
 * Unset: the environment's Site URL, else its public URL (as before).
 */
export const DEMO_SYNC_HOME_ENV = 'NAVETTE_DEMO_SYNC_HOME';

/**
 * NAVETTE_DEMO_SYNC (read on each preview and run): core's sync safety outcomes (engine T62, shown by T81), with
 * fictional names and core's wording:
 *  - `name-collision`: the file comparison finds names this Mac's disk stores as one file (engine T122, shown by
 *    T123): a refusal (SYNC_NAME_COLLISION, details `{ paths, groups, folders, resolvable }`, core's wording) before
 *    anything is changed, unless a pull asks `files.collisions: 'keep-newest'`: then each group keeps its newest file,
 *    the others are left out (plan `files.nameCollisions` and `files.skipped`, "Left out …" warnings; the run's
 *    `skipped`, reason `name-collision`). Fictional uploads (Logo.png / logo.png, a Gravity Forms folder's CV.pdf /
 *    cv.pdf, whose files have the same time so CV.pdf is kept as the first by name with core's tie warning (T127),
 *    and a name whose accent is encoded two ways) are files; a Themes-only preview finds a folder pair
 *    (Fonts / fonts) that keep-newest can't resolve, and a push always refuses. Each group carries core's `kind`, and
 *    `folders` come from groups of files only, never a top-level folder (engine T126). Groups under a path of the
 *    site's ignore list (the demo keeps it in memory: ignoreList / ignoreAdd / ignoreRemove) are not found; on an
 *    SFTP/FTP pull, a group's other spellings of an ignored name are left out too, one WARN each (engine T126);
 *  - `backup-failed`: the run stops in "Back up destination" on a file it cannot read (SYNC_BACKUP_FAILED, details
 *    `{ path }`), before anything is written;
 *  - `skipped`: the run skips changes that were not what the preview showed (core's "Skipped …" result and
 *    history warnings): files that changed after the preview, and one previewed update that changed since;
 *  - `listed-empty`: a pull with Delete extraneous files finds a remote folder listed empty, so its local files
 *    would be deleted (core's preview warning);
 *  - `step-timeout` (T109): the preview hangs past a step's own timeout (SYNC_STEP_TIMEOUT, core's message and
 *    details): the DB bridge's answer on an SFTP/FTP server when the preview has a database step, else the file
 *    listing; the WordPress probe of a database-only preview over SSH;
 *  - `wpe-backup-timeout` (T109): a push to WP Engine never sees its backup point finish (SYNC_STEP_TIMEOUT, step
 *    `wpe-backup-point`), before anything is written;
 *  - `bridge-leftovers` (T109): each SFTP/FTP environment's server has two DB bridges an earlier run could not
 *    delete (core's pendingBridgeLeftovers), until a preview connects to it and deletes them (core's log lines);
 *  - `plan-stale` (T109): the run's preflight finds the server's home URL changed since the preview
 *    (SYNC_PLAN_STALE, core's wording), before anything is written: Activity offers a new preview;
 *  - `import-interrupted` (T118, engine T116): a push with a database step over SSH (WP Engine, SSH hosts) loses
 *    its ssh link once the remote `wp db import` started: core's heartbeat lines ("Still importing the database
 *    on the remote (1 min)…"), its warning, then DB_IMPORT_FAILED (`details: { importStarted: true, backup }`,
 *    the message naming the database backup taken before the push).
 *  - `slow-plan` (T125): the preview waits on the server for DEMO_SLOW_PLAN_MS once connected, whatever the demo
 *    speed, until its job is cancelled (closing the Pull/Push sheet or Back while it is built stops it in main).
 * Unset (or another value): none of these.
 */
export const DEMO_SYNC_SCENARIO_ENV = 'NAVETTE_DEMO_SYNC';

/** NAVETTE_DEMO_SYNC=slow-plan: how long the preview waits once connected (a cancel ends it at once). */
export const DEMO_SLOW_PLAN_MS = 60_000;

export type DemoSyncScenario =
  | 'name-collision'
  | 'backup-failed'
  | 'skipped'
  | 'listed-empty'
  | 'step-timeout'
  | 'wpe-backup-timeout'
  | 'bridge-leftovers'
  | 'plan-stale'
  | 'import-interrupted'
  | 'slow-plan';

const DEMO_SYNC_SCENARIOS: readonly DemoSyncScenario[] = [
  'name-collision',
  'backup-failed',
  'skipped',
  'listed-empty',
  'step-timeout',
  'wpe-backup-timeout',
  'bridge-leftovers',
  'plan-stale',
  'import-interrupted',
  'slow-plan',
];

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
  /**
   * T141: Navette's data dir. Given, each site's history starts with two past syncs whose backups cover every kind
   * (one deleted since), and a run's file backups get core's paths in `<dataDir>/backups/<site>`, with stand-in files
   * (a line of text, never a copy of anything). Omitted (tests), or the user's real data dir (T168: never written,
   * and no invented syncs among the user's own): no past syncs, and a run's backups keep the demo's short paths.
   */
  dataDir?: string;
}

/**
 * Fake sync engine: returns core's SyncPlan / SyncResult / SyncHistoryEntry (built with core's own
 * filter, search-replace and DB-plan helpers) and streams rsync / WP-CLI-like output.
 * Never connects anywhere and writes no file of its own; history is kept in memory. Like core (engine T120), a
 * plain-FTP environment's plan, result and history entry (failed ones too) carry `securityWarnings`, and each plan
 * and sync job logs PLAIN_FTP_WARNING once (WARN). Like core (T56), a
 * successful run stores its (fictional) remote home as the URL of an environment without one, in the
 * registry the service hands in, so the card can show "Read from the server". Never in the user's
 * real data dir (a demo launch on it must not put a fictional URL on a real environment).
 * T141: with a scratch data dir, each site's history starts with past syncs (demoPastSyncs) and a run's file backups
 * are stand-in files in `<dataDir>/backups/<site>`, so Reveal in Finder has something to show. T168: on the real data
 * dir, neither (as without a data dir).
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
  /** Servers (bridgeEndpointKey) whose leftover DB bridges a preview deleted (NAVETTE_DEMO_SYNC=bridge-leftovers), until reset. */
  private readonly cleanedBridges = new Set<string>();
  /** T123: each site's `.navette-ignore` lines, in memory (never a file), until reset. */
  private readonly ignored = new Map<string, string[]>();
  /** T141: Navette's data dir (backups' paths; undefined on the real one, T168), and whether stand-ins may be written there. */
  private readonly dataDir: string | undefined;
  private readonly writesBackups: boolean;
  /** T141: each site's past syncs, seeded once on first use. */
  private readonly seeded = new Map<string, Promise<void>>();

  constructor(opts: DemoSyncOptions = {}) {
    this.speed = opts.speed ?? 1;
    this.now = opts.now ?? Date.now;
    this.localStatus = opts.localStatus;
    this.sshPreflight = opts.sshPreflight;
    this.sftpPreflight = opts.sftpPreflight;
    this.ftpPreflight = opts.ftpPreflight;
    this.realDataDir = defaultDataDir({}, opts.home);
    this.env = opts.env ?? process.env;
    // Same check as storeEnvUrl's: nothing is ever written into the user's real data dir. T168: on it, the demo keeps no
    // data dir at all, as before T141 (no invented past syncs among the user's own, short demo paths, nothing Missing).
    this.writesBackups = opts.dataDir !== undefined && !isPathInside(opts.dataDir, this.realDataDir);
    this.dataDir = this.writesBackups ? opts.dataDir : undefined;
  }

  async tables(input: { site: Site; env: Environment; direction: SyncDirection; sshIdentity?: SshIdentitySettings }): Promise<DbTableInfo[]> {
    await this.sshPreflight?.(input.env, input.sshIdentity);
    await this.sftpPreflight?.(input.env);
    await this.ftpPreflight?.(input.env);
    return demoTables(input.site.id, `${input.env.id}:${input.direction}`).map(({ name, bytes }) => ({ name, bytes }));
  }

  async history(site: Site, limit: number): Promise<SyncHistoryEntry[]> {
    await this.seed(site);
    return (this.historyBySite.get(site.id) ?? []).slice(0, limit);
  }

  /** T141: the site's past syncs (demoPastSyncs), once, after anything already recorded (they are older). */
  private seed(site: Site): Promise<void> {
    const dataDir = this.dataDir;
    if (dataDir === undefined) return Promise.resolve();
    let done = this.seeded.get(site.id);
    if (!done) {
      done = (async () => {
        const past = demoPastSyncs(site, backupsDir(dataDir, site.slug), this.now());
        for (const s of past.standIns) await this.writeStandIn(s.path, s.folder);
        this.historyBySite.set(site.id, [...(this.historyBySite.get(site.id) ?? []), ...past.entries]);
      })();
      this.seeded.set(site.id, done);
    }
    return done;
  }

  /** T141: a backup's stand-in (a line of text, gzipped for a .gz; a folder holds a README), only in a scratch data dir. */
  private async writeStandIn(target: string, folder: boolean): Promise<void> {
    if (!this.writesBackups) return;
    const text = 'Navette demo: a stand-in for a backup. Nothing was copied; nothing here is real.\n';
    try {
      await mkdir(folder ? target : path.dirname(target), { recursive: true, mode: 0o700 });
      if (folder) await writeFile(path.join(target, 'README.txt'), text, { mode: 0o600 });
      else await writeFile(target, target.endsWith('.gz') ? gzipSync(text) : text, { mode: 0o600 });
    } catch {
      // A stand-in that cannot be written shows as missing.
    }
  }

  /**
   * Core's pendingBridgeLeftovers, simulated (NAVETTE_DEMO_SYNC=bridge-leftovers): two fictional bridges on each
   * SFTP/FTP server until a preview connects to it. Never reads a file.
   */
  bridgeLeftovers(env: Environment): Promise<Array<{ path: string; recordedAt: string }>> {
    const key = demoBridgeKey(env);
    if (!key || demoSyncScenario(this.env) !== 'bridge-leftovers' || this.cleanedBridges.has(key)) return Promise.resolve([]);
    return Promise.resolve(demoLeftoverBridges(env, this.now()));
  }

  /** Screenshot mode's reset before each theme pass: the leftover bridges are back, the ignore lists empty. */
  reset(): void {
    this.cleanedBridges.clear();
    this.ignored.clear();
  }

  /** T123: the site's ignore list, as core's readNavetteIgnore lists it (the demo's lines have no comment). */
  ignoreList(site: Site): Promise<{ exists: boolean; entries: IgnoreEntryView[] }> {
    const lines = this.ignored.get(site.id);
    return Promise.resolve({ exists: lines !== undefined, entries: (lines ?? []).map((text, i) => ({ line: i + 1, text, ...pathOf(text) })) });
  }

  /** T123: core's addNavetteIgnorePath, in memory: the anchored line `/<relPath>`, de-duplicated (a folder is covered by its bare path). */
  ignoreAdd(site: Site, relPath: string): Promise<{ added: boolean; line: string }> {
    assertIgnorePath(relPath);
    const line = `/${relPath}`;
    const lines = this.ignored.get(site.id) ?? [];
    const bare = relPath.replace(/\/$/, '');
    if (lines.some((l) => anchoredPath(l) === relPath || (relPath.endsWith('/') && anchoredPath(l) === bare))) return Promise.resolve({ added: false, line });
    this.ignored.set(site.id, [...lines, line]);
    return Promise.resolve({ added: true, line });
  }

  /** T123: core's removeNavetteIgnorePath, in memory: the lines whose rule is that path, with or without the folder slash. */
  ignoreRemove(site: Site, relPath: string): Promise<{ removed: boolean }> {
    assertIgnorePath(relPath);
    const bare = relPath.replace(/\/$/, '');
    const lines = this.ignored.get(site.id);
    const kept = (lines ?? []).filter((l) => anchoredPath(l) !== bare && anchoredPath(l) !== `${bare}/`);
    if (!lines || kept.length === lines.length) return Promise.resolve({ removed: false });
    this.ignored.set(site.id, kept);
    return Promise.resolve({ removed: true });
  }

  async plan(input: SyncPlanInput, ctx: JobContext): Promise<SyncPlan> {
    const { request, site, env } = input;
    const d = (ms: number) => sleep(ms * this.speed, ctx.signal);
    const direction = request.direction;
    const label = hostLabel(env);
    // Core's transport label (the endpoint of its log lines and of SYNC_STEP_TIMEOUT).
    const endpoint = endpointLabel(env);
    const bridgedHost = env.host.type === 'sftp' || env.host.type === 'ftp';
    const seed = `${site.id}:${env.id}:${direction}`;
    const warnings: string[] = [];
    const scenario = demoSyncScenario(this.env);

    const remote = await ctx.step(`Connect to ${env.name}`, async () => {
      await this.sshPreflight?.(env, input.sshIdentity);
      await this.sftpPreflight?.(env);
      await this.ftpPreflight?.(env);
      const bridged = env.host.type === 'sftp' || env.host.type === 'ftp';
      if (bridged) ctx.info(`Connecting to ${endpoint}`);
      ctx.log('info', bridged ? `connect ${label} (demo)` : `ssh -o BatchMode=yes ${label} (demo)`, { stream: 'system' });
      // Core warns once per plan job on a plain FTP host (engine T120: also on a session already connected).
      if (env.host.type === 'ftp' && env.host.security === 'plain') ctx.warn(PLAIN_FTP_WARNING);
      await d(350);
      // Core deletes the bridges an earlier run left on this server at any successful connection (T108 item 6).
      const key = demoBridgeKey(env);
      if (key && scenario === 'bridge-leftovers' && !this.cleanedBridges.has(key)) {
        for (const b of demoLeftoverBridges(env, this.now())) ctx.warn(`Deleted a DB bridge left behind by an earlier run on ${endpoint} (${redactedBridgePath(b.path)})`);
        this.cleanedBridges.add(key);
      }
      ctx.log('info', 'WordPress 6.9.1 · PHP 8.2.29 · wp-cli 2.12.0', { stream: 'stdout' });
      // T125: a slow server, so that a test can close the sheet while the preview is built (the job's signal ends it).
      if (scenario === 'slow-plan') {
        ctx.info(`Waiting for ${endpoint} (demo: slow server)`);
        await sleep(DEMO_SLOW_PLAN_MS, ctx.signal);
      }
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
    // (INFO line); a genuine mismatch blocks a plan with a database step, a files-only push that deletes (any
    // environment, engine T116) and a files-only push to a protected environment; any other files-only plan warns.
    const blockers: string[] = [];
    let detectedPublicUrl: SyncPlan['detectedPublicUrl'];
    const siteCheck = bridgeSiteCheckOf(env, remote.url);
    if (siteCheck?.relation === 'www-alias') {
      ctx.info(siteCheck.message);
      detectedPublicUrl = { url: siteCheck.detectedUrl, relation: 'www-alias' };
    } else if (siteCheck?.relation === 'mismatch') {
      const note = siteMismatchNote(siteCheck, direction, { withDb: request.db !== undefined, deletes: request.files?.delete === true }, env);
      (note.blocks ? blockers : warnings).push(note.message);
      if (siteCheck.detectedUrl !== undefined) detectedPublicUrl = { url: siteCheck.detectedUrl, relation: 'mismatch' };
    }
    // Core's note when the Site URL is not the remote home (only NAVETTE_DEMO_SYNC_HOME makes them differ here).
    if (env.url && env.url.replace(/\/+$/, '') !== remote.url) {
      warnings.push(`Configured URL ${env.url} differs from the remote home URL ${remote.url}; using ${remote.url}`);
    }

    let files: FilePlan | undefined;
    if (request.files) {
      const req = request.files;
      files = await ctx.step('Compare files (dry run)', async () => {
        if (bridgedHost) ctx.info(`Listing files on ${endpoint}`);
        await d(600);
        // T109: the listing (SFTP/FTP) or rsync's dry run (SSH) hangs past its timeout (files only over SFTP/FTP).
        if (scenario === 'step-timeout' && (!bridgedHost || !request.db)) throw demoStepTimeout('list', endpoint);
        const paths = normalizeSelectedPaths(req.paths);
        // The site's ignore list (T123, in memory): its rules in the filters, its paths left out of the comparison.
        const ignoreLines = this.ignored.get(site.id) ?? [];
        const ignoredPaths = ignoreLines.flatMap((l) => anchoredPath(l) ?? []);
        const isIgnored = (p: string, dir = false) =>
          ignoredPaths.some((ip) => (ip.endsWith('/') ? p.startsWith(ip) || (dir && `${p}/` === ip) : p === ip || p.startsWith(`${ip}/`)));
        // An SFTP/FTP pull leaves out the other spellings of an ignored name, one WARN each (engine T126).
        if (scenario === 'name-collision' && bridgedHost && direction === 'pull') {
          for (const o of demoExcludedSpellings(demoCollisionCandidates(site, paths), isIgnored)) ctx.warn(excludedSpellingWarning(o.shown, o.excluded));
        }
        // Core refuses before any write when names on the server would be one file here (T62), unless a pull keeps
        // the newest of each (engine T122).
        const collisions = scenario === 'name-collision' ? demoCollisions(site, paths, isIgnored) : undefined;
        if (collisions) {
          const resolvable = direction === 'pull' && collisions.every((g) => g.kind === 'file');
          if (!resolvable || req.collisions !== 'keep-newest') throw demoNameCollision(label, collisions, resolvable);
        }
        // git-deployed envs, as core's sync/code-deploy.ts: pushes exclude the code paths, pulls warn.
        const code = demoCodeDeploy(site, env, direction, paths);
        if (code) warnings.push(...code.warnings);
        const exclude = code?.exclude ?? [];
        const ignoreFiles = ignoreLines.length ? [{ name: NAVETTE_IGNORE_FILE, text: `${ignoreLines.join('\n')}\n` }] : [];
        const filters = buildFilterRules({ direction, ignoreFiles, paths, codePaths: exclude });
        const demo = demoFileChanges(site, { seed, scope: paths, direction, delete: req.delete === true });
        const scanned = demo.scanned;
        const changes = demo.changes.filter((c) => !isIgnored(c.path) && !exclude.some((p) => c.path === p || c.path.startsWith(`${p}/`)));
        // keep-newest: the kept files are compared as any other; the others are left out (core's "Left out …" warnings).
        const resolved = collisions ? keepNewestOf(collisions) : undefined;
        if (resolved) {
          for (const c of resolved.kept) if (!changes.some((x) => x.path === c.path)) changes.push(c);
          // Core's line, word for word (engine.ts leftOutWarnings): a tie says the kept file comes first by name; the first
          // 50, then "…and N more" (T129: demo parity).
          const which = (p: string) => (resolved.sameTime.has(p) ? 'which has the same time and comes first by name' : 'which is newer');
          warnings.push(...resolved.skipped.slice(0, DEMO_LEFT_OUT_LINES).map((x) => `Left out ${x.path}: same name as ${x.kept ?? 'another file'} on this Mac, ${which(x.path)}`));
          if (resolved.skipped.length > DEMO_LEFT_OUT_LINES) warnings.push(`…and ${resolved.skipped.length - DEMO_LEFT_OUT_LINES} more`);
        }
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
        if (bridgedHost) ctx.info(`Listed ${scanned.toLocaleString('en-US')} entries on ${endpoint}`);
        ctx.info(`${scanned.toLocaleString('en-US')} files compared: ${counts.add} new, ${counts.update} changed, ${counts.delete} to delete`);
        const order = { delete: 0, update: 1, add: 2 } as const;
        const sorted = [...changes].sort((a, b) => order[a.action] - order[b.action] || a.path.localeCompare(b.path));
        return {
          paths,
          delete: req.delete === true,
          filters,
          ignoreFiles: ignoreFiles.map((f) => f.name),
          counts,
          bytes,
          bytesByAction,
          entries: sorted.slice(0, PLAN_MAX_ENTRIES),
          truncated: sorted.length > PLAN_MAX_ENTRIES,
          ...(code ? { codeDeployed: code.codeDeployed } : {}),
          ...(resolved ? { nameCollisions: { groups: resolved.groups, folders: demoCollisionFolders(resolved.groups) }, skipped: resolved.skipped } : {}),
        };
      });
      if (files.counts.delete > 0) warnings.push(`${files.counts.delete} file(s) will be DELETED on ${direction === 'pull' ? 'the local site' : env.name}`);
    }

    let db: SyncPlan['db'];
    if (request.db) {
      const reqDb = request.db;
      db = await ctx.step('Inspect database', async () => {
        // SFTP/FTP: the plan reads the tables through the temporary DB bridge (core's plan log lines, T108).
        if (bridgedHost) {
          ctx.info(`Uploading the DB bridge to ${endpoint}`);
          await d(250);
          ctx.info(`DB bridge uploaded (${demoBridgeName(env, 'plan').slice(0, 4)}…, expires ${new Date(this.now() + 900_000).toISOString()})`);
          ctx.info('Calling the DB bridge: tables');
        }
        await d(450);
        if (scenario === 'step-timeout') {
          // T109: the bridge's answer (SFTP/FTP), or WP-CLI's (SSH), never comes; core removes the bridge on a new connection.
          if (bridgedHost) {
            ctx.info('Removing the DB bridge over a new connection');
            await d(200);
            ctx.info('DB bridge removed');
          }
          throw demoStepTimeout(bridgedHost ? 'call-bridge' : 'probe', endpoint);
        }
        if (bridgedHost) ctx.info('DB bridge removed');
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
    // Engine T120: push and pull, any environment; not repeated in `warnings`.
    const { securityWarnings } = plainFtpWarnings(env.host);
    if (securityWarnings) plan.securityWarnings = securityWarnings;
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
    // Engine T120: one WARN per sync job over plain FTP; the plan's securityWarnings go on the result and the history.
    const securityWarnings = plan.securityWarnings;
    if (securityWarnings) ctx.warn(PLAIN_FTP_WARNING);
    const registry = this.registries.get(plan.id);
    this.registries.delete(plan.id);
    // Like core: refused before any step, backup or flush, and no history entry.
    if (plan.planEmpty) {
      throw new NavetteError('SYNC_NOTHING_TO_DO', `Nothing to ${plan.direction === 'pull' ? 'pull' : 'push'}: the destination already matches`);
    }
    const started = this.now();
    const historyId = newId('sync');
    /** Like core: what the run backed up, recorded on its history entry even when it fails afterwards. */
    const backups: SyncBackup[] = [];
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
        ...(securityWarnings ? { securityWarnings } : {}),
        ...extra,
      };
      const list = this.historyBySite.get(plan.site.id) ?? [];
      list.unshift(entry);
      this.historyBySite.set(plan.site.id, list);
    };
    try {
      const result = await this.run(plan, ctx, started, historyId, backups);
      // Same check as screenshot mode's assertScreenshotDataDir: the real registry is skipped silently.
      const scratch = registry && !isPathInside(registry.dataDir, this.realDataDir) ? registry : undefined;
      const stored = await storeEnvUrl(plan, scratch, ctx, result.warnings);
      if (stored) result.storedEnvUrl = stored;
      if (securityWarnings) result.securityWarnings = securityWarnings;
      record('succeeded', { backups: result.backups, warnings: result.warnings, ...(result.skipped ? { skipped: result.skipped } : {}) });
      return result;
    } catch (err) {
      const e = serializeError(err);
      record(err instanceof CancelledError ? 'cancelled' : 'failed', { backups, error: { ...(e.code ? { code: e.code } : {}), message: e.message } });
      throw err;
    }
  }

  private async run(plan: SyncPlan, ctx: JobContext, started: number, historyId: string, backups: SyncBackup[]): Promise<SyncResult & { demo: true }> {
    const d = (ms: number) => sleep(ms * this.speed, ctx.signal);
    const r = rng(`${plan.id}:run`);
    const pull = plan.direction === 'pull';
    const env = plan.env;
    const stamp = new Date(this.now()).toISOString().replace(/[-:]/g, '').slice(0, 15);
    /** T141: core's backup folder and names with a data dir (stand-ins written there); else the demo's short path. */
    const dir = this.dataDir !== undefined ? backupsDir(this.dataDir, plan.site.slug) : undefined;
    /** A backup's path in log lines and messages: relative to the data dir (`backups/<site>/…`), never a scratch path. */
    const shown = (p: string | undefined) => (p !== undefined && this.dataDir !== undefined && path.isAbsolute(p) ? path.relative(this.dataDir, p) : p);
    const listed = plan.files ? plan.files.entries.filter((e) => e.kind !== 'dir') : [];

    await ctx.step('Preflight', async () => {
      ctx.log('info', `ssh -o BatchMode=yes ${env.label} 'wp option get home'`, { stream: 'system' });
      await d(500);
      if (demoSyncScenario(this.env) === 'plan-stale') {
        // Core's preflight (T109 demo): the server answers with another home since the preview.
        const home = demoChangedHome(plan.remote.url);
        ctx.log('info', home, { stream: 'stdout' });
        throw new NavetteError('SYNC_PLAN_STALE', `Remote home URL changed since the plan (${plan.remote.url} → ${home}): plan again`);
      }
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
      const at = new Date(this.now());
      if (pull) {
        if (plan.db) {
          const name = `navette-${stamp}-pre-pull`;
          ctx.log('info', `ddev snapshot --name ${name}`, { stream: 'system' });
          await d(900);
          ctx.log('info', `Created database snapshot ${name} (3.4 MB, zstd)`, { stream: 'stdout' });
          backups.push({ kind: 'local-db-snapshot', name, description: 'Local database before the pull' });
        }
        if (touched) {
          const file = dir !== undefined ? path.join(dir, `${backupBaseName(at, env.name, 'pre-pull')}-files.tar.gz`) : undefined;
          if (file !== undefined) await this.writeStandIn(file, false);
          backups.push({ kind: 'local-files', ...(file !== undefined ? { path: file } : {}), description: `${touched} local file(s) that the pull overwrites or deletes` });
        }
      } else {
        if (plan.db) {
          const file = dir !== undefined ? path.join(dir, `${backupBaseName(at, env.name, 'pre-push')}.sql.gz`) : `backups/${plan.site.slug}/${stamp}-${env.name}-pre-push.sql.gz`;
          ctx.log('info', `wp db export - --single-transaction | gzip  (on ${env.label})`, { stream: 'system' });
          for (let i = 1; i <= 4; i++) {
            await d(380);
            ctx.progress(i * 25, 100, { unit: '%', message: 'Downloading backup' });
          }
          ctx.log('info', `Saved ${shown(file)} (${(int(r, 8, 40) / 2).toFixed(1)} MB)`, { stream: 'stdout' });
          if (dir !== undefined) await this.writeStandIn(file, false);
          backups.push({ kind: 'remote-db', path: file, description: `${env.name} database before the push` });
        }
        if (touched) {
          const folder = dir !== undefined ? path.join(dir, `${backupBaseName(at, env.name, 'pre-push')}-files`) : undefined;
          if (folder !== undefined) await this.writeStandIn(folder, true);
          backups.push({ kind: 'remote-files', ...(folder !== undefined ? { path: folder } : {}), description: `${touched} remote file(s) that the push overwrites or deletes` });
        }
      }
    });

    // Core's step after Navette's own backup: a WP Engine backup point through the API (simulated).
    const install = env.hostType === 'wpengine' ? env.label.split('@')[0] : undefined;
    if (!pull && install && plan.wpeApi?.backupPoint) {
      const backup = await ctx.step('WP Engine backup point', async () => {
        ctx.info(`Requesting a WP Engine backup point of ${install}`);
        await d(500);
        const id = `${int(r, 10_000_000, 99_999_999)}`;
        // T109 (engine T111): a backup point that never finishes is the `wpe-backup-point` step's timeout, before anything is written.
        const statuses = scenario === 'wpe-backup-timeout' ? ['requested', 'in_progress'] : ['requested', 'in_progress', 'completed'];
        for (const status of statuses) {
          ctx.info(`WP Engine backup point ${id} on ${install}: ${status}`);
          await d(status === 'completed' ? 100 : 1100);
        }
        if (scenario === 'wpe-backup-timeout') throw syncStepTimeoutError('wpe-backup-point', SYNC_STEP_TIMEOUTS_MS['wpe-backup-point'], install);
        ctx.info(`WP Engine backup point ${id} of ${install} completed`);
        return { kind: 'wpe-backup-point' as const, name: id, description: `WP Engine backup point of ${install} before the push` };
      });
      backups.push(backup);
    }

    /** Core's "Skipped …" warnings of the transfer (NAVETTE_DEMO_SYNC=skipped), and the previewed update it left out. */
    const skipped = scenario === 'skipped' && plan.files ? demoSkipped(plan, listed) : undefined;
    /** A keep-newest pull's left-out files (T123, engine T122): logged, then in the result and the history. */
    const leftOut = (plan.files?.skipped ?? []).filter((s) => s.reason === 'name-collision');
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
        // Left-out names are logged only: their warnings are the plan's.
        for (const s of leftOut) ctx.warn(`Left out ${s.path}: same name as ${s.kept ?? 'another file'} on this Mac, which is kept`);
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
          // T118 (engine T116): over SSH, the link drops once the remote `wp db import` started (core's heartbeats,
          // warning and error, the backup taken before the push named).
          const interrupted = scenario === 'import-interrupted' && plan.transport.kind === 'ssh';
          for (let i = 1; i <= (interrupted ? 2 : 5); i++) {
            await d(420);
            ctx.progress(i * 20, 100, { unit: '%', message: 'Uploading and importing' });
          }
          if (interrupted) {
            const label = `${plan.transport.label}:${plan.remote.root}`;
            for (const minutes of [1, 2]) {
              await d(400);
              ctx.info(`Still importing the database on the remote (${minutes} min)…`);
            }
            await d(300);
            ctx.warn(`The import may still be running on ${label}: check the site before syncing again`);
            throw demoImportInterrupted(label, shown(backups.find((b) => b.kind === 'remote-db')?.path));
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
    // Core's structured list (T110), from which its "Skipped …" warnings above are built; the left-out names first.
    const all = [...leftOut, ...(skipped?.skipped ?? [])];
    if (all.length) result.skipped = all;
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

/** A group of the name-collision scenario: its names (UTF-8 byte order), the newest, and what each would have been. */
export interface DemoCollision {
  paths: string[];
  kind: 'file' | 'dir';
  /** The newest member (kept by keep-newest); with `sameTime`, the first in UTF-8 byte order, as core. */
  newest: string;
  /** T127: its files have the same time (a server restored from a backup): core keeps the first by name. */
  sameTime?: true;
  /** What a member would have been here: an update when this Mac has the name, else an add. */
  action: 'add' | 'update';
  bytes: number;
}

const utf8Order = (a: string, b: string) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
const parentDir = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/** The Gravity Forms uploads folder of the scenario (fictional form id and hash). */
const DEMO_GF = 'wp-content/uploads/gravity_forms/1-5f2c9a/2025/03';

/**
 * NAVETTE_DEMO_SYNC=name-collision (T123, engine T122): the fictional names under the selected paths that are one file
 * on this Mac, by group, whatever the site's ignore list. Uploads hold files only (keep-newest resolves them); a
 * Themes-only selection finds the theme's Fonts / fonts folders.
 */
export function demoCollisionCandidates(site: Site, selected: readonly string[]): DemoCollision[] {
  const theme = `wp-content/themes/${site.slug}`;
  const nfd = 'Lettre-pre\u0301sentation.pdf';
  const nfc = 'Lettre-pr\u00e9sentation.pdf';
  const all: DemoCollision[] = [
    { paths: ['wp-content/uploads/2025/03/Logo.png', 'wp-content/uploads/2025/03/logo.png'], kind: 'file', newest: 'wp-content/uploads/2025/03/logo.png', action: 'update', bytes: 52_904 },
    // Same time on the server (T127): CV.pdf is kept as the first by name, not as the newest.
    { paths: [`${DEMO_GF}/CV.pdf`, `${DEMO_GF}/cv.pdf`], kind: 'file', newest: `${DEMO_GF}/CV.pdf`, sameTime: true, action: 'add', bytes: 184_320 },
    { paths: [`${DEMO_GF}/${nfd}`, `${DEMO_GF}/${nfc}`], kind: 'file', newest: `${DEMO_GF}/${nfc}`, action: 'add', bytes: 96_256 },
  ];
  const themesOnly = selected.length > 0 && selected.every((p) => p === 'wp-content/themes' || p.startsWith('wp-content/themes/'));
  if (themesOnly) all.push({ paths: [`${theme}/Fonts`, `${theme}/fonts`], kind: 'dir', newest: `${theme}/fonts`, action: 'update', bytes: 0 });
  let found = all.filter((g) => inSelection(g.paths[0]!, selected) && (g.kind === 'file' || themesOnly));
  if (found.length === 0) {
    const base = selected[0] ?? 'wp-content';
    found = [{ paths: [`${base}/README.md`, `${base}/readme.md`], kind: 'file', newest: `${base}/readme.md`, action: 'update', bytes: 2_048 }];
  }
  return found.map((g) => ({ ...g, paths: [...g.paths].sort(utf8Order) })).sort((a, b) => utf8Order(a.paths[0]!, b.paths[0]!));
}

/**
 * The groups of demoCollisionCandidates that the site's ignore list leaves whole (`ignored(path, isFolder)`): a group
 * with an ignored name is not one any more (over SFTP/FTP its other spellings are left out too: demoExcludedSpellings);
 * undefined when none is left.
 */
export function demoCollisions(site: Site, selected: readonly string[], ignored: (p: string, dir: boolean) => boolean = () => false): DemoCollision[] | undefined {
  const groups = demoCollisionCandidates(site, selected).filter((g) => !g.paths.some((p) => ignored(p, g.kind === 'dir')));
  return groups.length ? groups : undefined;
}

/**
 * Core's excludedSpellings (engine T126) over the demo's groups: on an SFTP/FTP pull, each name of a group that is the
 * same name on this Mac as an ignored one is left out too, shown with a trailing `/` for a folder, with the ignored
 * name it folds to (the first in UTF-8 byte order); sorted by path.
 */
export function demoExcludedSpellings(groups: readonly DemoCollision[], ignored: (p: string, dir: boolean) => boolean): Array<{ path: string; shown: string; excluded: string }> {
  const out: Array<{ path: string; shown: string; excluded: string }> = [];
  for (const g of groups) {
    const shown = (p: string) => (g.kind === 'dir' ? `${p}/` : p);
    const dir = g.kind === 'dir';
    const excluded = g.paths.filter((p) => ignored(p, dir)).sort(utf8Order)[0];
    if (excluded === undefined) continue;
    for (const p of g.paths) if (!ignored(p, dir)) out.push({ path: p, shown: shown(p), excluded: shown(excluded) });
  }
  return out.sort((a, b) => utf8Order(a.path, b.path));
}

/** Core's WARN for each such name (bridged-transport.ts, engine T126), word for word. */
export function excludedSpellingWarning(shown: string, excluded: string): string {
  return `${shown} is the same name on this Mac as the excluded ${excluded}: left out`;
}

/**
 * Core's collisionFolders (engine T126): every folder holding a group of files (`kind: 'files'`; its parent and each
 * ancestor), never the docroot nor a top-level folder such as wp-content, path-sorted, the shallowest 200 kept. Groups
 * holding a folder add none: the sheet offers that folder itself.
 */
export function demoCollisionFolders(groups: ReadonlyArray<Pick<NameCollisionGroup, 'paths' | 'kind'>>): CollisionFolder[] {
  const counts = new Map<string, number>();
  for (const g of groups) {
    if (g.kind !== 'files') continue;
    for (let q = parentDir(g.paths[0] ?? ''); q.includes('/'); q = parentDir(q)) counts.set(q, (counts.get(q) ?? 0) + 1);
  }
  const depth = (p: string) => p.split('/').length;
  return [...counts]
    .map(([path, n]) => ({ path, groups: n }))
    .sort((a, b) => depth(a.path) - depth(b.path) || utf8Order(a.path, b.path))
    .slice(0, 200)
    .sort((a, b) => utf8Order(a.path, b.path));
}

/** Core's `kind` of a demo group (local-names.ts collisionKind): the demo's groups are all files or all folders. */
const kindOf = (c: DemoCollision): 'files' | 'folders' => (c.kind === 'file' ? 'files' : 'folders');

/** Core's "Left out …" lines per plan (engine.ts LEFT_OUT_WARNINGS), then one "…and N more". */
const DEMO_LEFT_OUT_LINES = 50;

/**
 * keep-newest: each group keeps its newest file; the others are left out (reason `name-collision`, with the kept one).
 * `sameTime`: the left-out paths of a tie (core's plan warning says it kept the first by name); its group carries
 * `tie` (engine T128, T129: demo parity).
 */
function keepNewestOf(groups: readonly DemoCollision[]): { groups: NameCollisionGroup[]; kept: FileChange[]; skipped: SkippedFileChange[]; sameTime: Set<string> } {
  return {
    groups: groups.map((g) => ({ paths: g.paths, kind: 'files' as const, kept: g.newest, ...(g.sameTime ? { tie: true as const } : {}) })),
    kept: groups.map((g) => ({ path: g.newest, action: g.action, kind: 'file', bytes: g.bytes })),
    skipped: groups.flatMap((g) => g.paths.filter((p) => p !== g.newest).map((path): SkippedFileChange => ({ path, action: g.action, kind: 'file', reason: 'name-collision', kept: g.newest }))),
    sameTime: new Set(groups.flatMap((g) => (g.sameTime ? g.paths.filter((p) => p !== g.newest) : []))),
  };
}

/**
 * NAVETTE_DEMO_SYNC=name-collision: core's SYNC_NAME_COLLISION (local-names.ts nameCollisionError), its wording and
 * details, each group with its `kind` (engine T126) and the folders of the groups of files.
 */
export function demoNameCollision(label: string, collisions: readonly DemoCollision[], resolvable: boolean): NavetteError {
  const groups = collisions.map((c) => c.paths);
  const kinded = collisions.map((c) => ({ paths: c.paths, kind: kindOf(c) }));
  const shown = 10;
  const listed = groups
    .slice(0, shown)
    .map((g) => g.join(' / '))
    .join('; ');
  const fix = resolvable ? 'Keep the newest of each, or exclude the folder, then preview again' : 'Exclude the folder (or rename them on the server), then preview again';
  return new NavetteError(
    'SYNC_NAME_COLLISION',
    `${label} has ${groups.length} set(s) of names that differ only by case or accent: ${listed}${groups.length > shown ? '; ...' : ''}. Each set is one file on this Mac, so nothing changed on either side. ${fix}`,
    { details: { paths: groups, groups: kinded, folders: demoCollisionFolders(kinded), resolvable } },
  );
}

/** The docroot path an ignore line excludes as an anchored literal (core's rule: no wildcard), if it is one. */
function anchoredPath(text: string): string | undefined {
  const rule = gitignoreLineToRule(text);
  if (rule?.type !== 'exclude' || !rule.pattern.startsWith('/') || /[*?[\\]/.test(rule.pattern)) return undefined;
  return rule.pattern.slice(1);
}

const pathOf = (text: string): { path?: string } => {
  const p = anchoredPath(text);
  return p !== undefined ? { path: p } : {};
};

/** Core's IGNORE_PATH_INVALID, with the app's plain words. */
function assertIgnorePath(relPath: string): void {
  const problem = ignorePathProblem(relPath);
  if (problem) throw new NavetteError('IGNORE_PATH_INVALID', `"${relPath}" is not a path for ${NAVETTE_IGNORE_FILE}: ${problem}`, { details: { path: relPath } });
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
 * NAVETTE_DEMO_SYNC=skipped: what core's engine reports when files changed after the preview: three changes not in
 * it (fictional files) and the first previewed update, changed since. Its structured list (`skipped`, T110) and the
 * "Skipped …" warnings built from it (skippedWarnings, sync/engine.ts).
 */
export function demoSkipped(plan: SyncPlan, listed: readonly FileChange[]): { warnings: string[]; log: string[]; skipped: SkippedFileChange[]; changed?: FileChange } {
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
  const skipped: SkippedFileChange[] = [
    ...(changed ? [{ path: changed.path, action: 'update' as const, kind: changed.kind, reason: 'changed' as const }] : []),
    ...unplanned.map((path) => ({ path, action: 'add' as const, kind: 'file' as const, reason: 'unplanned' as const })),
  ];
  return { warnings, log, skipped, ...(changed ? { changed } : {}) };
}

/** Core's transport label of an environment: the endpoint of its log lines and of SYNC_STEP_TIMEOUT (`sftp://user@host/root`…). */
export function endpointLabel(env: Environment): string {
  if (env.host.type === 'sftp') return sftpEndpointLabel(env.host);
  if (env.host.type === 'ftp') return ftpEndpointLabel(env.host);
  return hostLabel(env);
}

/** NAVETTE_DEMO_SYNC=step-timeout: core's SYNC_STEP_TIMEOUT of `step` with its default timeout (message and details). */
export function demoStepTimeout(step: 'list' | 'call-bridge' | 'probe', endpoint: string): NavetteError {
  return syncStepTimeoutError(step, SYNC_STEP_TIMEOUTS_MS[step], endpoint);
}

/**
 * NAVETTE_DEMO_SYNC=import-interrupted: core's DB_IMPORT_FAILED of a remote import whose ssh link dropped once it
 * started (SshTransport.importInterrupted, exit code 255), with the database backup the engine appends (withDbBackup).
 * `label`: core's SSH transport label (`user@host:root`).
 */
export function demoImportInterrupted(label: string, backup: string | undefined): NavetteError {
  const partial = `The database on ${label} may be partially imported`;
  const message = `The ssh connection to ${label} ended during the database import (ssh exit code 255: client_loop: send disconnect: Broken pipe). ${partial} (the import may also still be running): check the site before syncing again`;
  return new NavetteError('DB_IMPORT_FAILED', backup ? `${message}. Its database from before the push is backed up in ${backup}` : message, {
    details: { importStarted: true, ...(backup ? { backup } : {}) },
  });
}

/**
 * Core's text appended to a site mismatch's files-push text when the push deletes (engine T116,
 * sync/engine.ts MISMATCH_DELETES_REFUSED: not exported by core; test/sync-t116-followups.test.ts guards the copy).
 */
export const MISMATCH_DELETES_REFUSED = 'A push that deletes files is refused there, on any environment: fix the environment settings, or push without deleting';

/**
 * Core's siteMismatchNote (sync/engine.ts, not exported): where a genuine mismatch of the DB bridge's site check goes.
 * A blocker for a plan with a database step, for a files-only push that deletes (any environment, T116) and for a
 * files-only push to a protected environment; a files-worded warning for any other files-only plan.
 */
export function siteMismatchNote(
  check: Extract<BridgeSiteCheck, { relation: 'mismatch' }>,
  direction: SyncDirection,
  plan: { withDb: boolean; deletes: boolean },
  env: Environment,
): { blocks: boolean; message: string } {
  if (plan.withDb) return { blocks: true, message: check.message };
  if (direction === 'push' && plan.deletes) return { blocks: true, message: `${check.filesPushMessage}. ${MISMATCH_DELETES_REFUSED}` };
  if (direction === 'push') return { blocks: isEnvironmentProtected(env), message: check.filesPushMessage };
  return { blocks: false, message: check.filesPullMessage };
}

/** `plan-stale`: the home the server answers with at run time, the preview's on its www alias (or without it). */
export function demoChangedHome(home: string): string {
  try {
    const u = new URL(home);
    u.hostname = u.hostname.startsWith('www.') ? u.hostname.slice(4) : `www.${u.hostname}`;
    return u.href.replace(/\/+$/, '');
  } catch {
    return `${home}-moved`;
  }
}

/** The key of an SFTP/FTP server in core's bridge record (host + port + user + root); undefined for SSH hosts. */
export function demoBridgeKey(env: Environment): string | undefined {
  const h = env.host;
  if (h.type === 'sftp') return bridgeEndpointKey({ host: h.host, port: h.port ?? 22, user: h.user, root: h.root });
  if (h.type === 'ftp') return bridgeEndpointKey({ host: h.host, port: h.port ?? (h.security === 'ftps-implicit' ? 990 : 21), user: h.user, root: h.root });
  return undefined;
}

/** A fictional bridge file name (32 hex characters, stable per environment and purpose). */
export function demoBridgeName(env: Environment, purpose: string): string {
  const r = rng(`${demoBridgeKey(env) ?? env.id}:${purpose}`);
  let out = '';
  while (out.length < 32) out += Math.floor(r() * 16).toString(16);
  return out;
}

/** NAVETTE_DEMO_SYNC=bridge-leftovers: two bridges recorded two days and five hours before `now`, oldest first. */
export function demoLeftoverBridges(env: Environment, now: number): Array<{ path: string; recordedAt: string }> {
  if (env.host.type !== 'sftp' && env.host.type !== 'ftp') return [];
  const root = env.host.root.replace(/\/+$/, '');
  return [
    { path: `${root}/${demoBridgeName(env, 'leftover-1')}.php`, recordedAt: new Date(now - 2 * 86_400_000).toISOString() },
    { path: `${root}/${demoBridgeName(env, 'leftover-2')}.php`, recordedAt: new Date(now - 5 * 3_600_000).toISOString() },
  ];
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

const HOUR_MS = 3_600_000;

/**
 * T141: a site's past demo syncs, newest first, as core records them, with a backup of every kind: a pull two days ago
 * (a local database snapshot and an archive of the local files it overwrote) and a push six days ago to its protected
 * environment (the remote database and a folder of the remote files it overwrote, then a WP Engine backup point on
 * WP Engine). `standIns`: the files to write in `dir` (the push's folder of remote files is not among them: it was
 * deleted since, so it shows as missing). Fictional; none for a site with no environment that can sync.
 * T173: and, a day ago, a restore of that pull's local backups, as core's T133 records it (`kind: 'restore'`,
 * direction 'pull', the pull's environment, its own pre-restore snapshot and archive): Recent Syncs shows it as
 * "Restored local backup" while the environment's card still says when it was last pulled.
 */
export function demoPastSyncs(site: Site, dir: string, now: number): { entries: SyncHistoryEntry[]; standIns: Array<{ path: string; folder: boolean }> } {
  const envs = site.environments.filter((e) => e.host.type !== 'wpengine' || !!e.host.install);
  const first = envs[0];
  if (!first) return { entries: [], standIns: [] };
  const pullEnv = envs.find((e) => e.name === 'staging') ?? first;
  const pushEnv = envs.find((e) => isEnvironmentProtected(e)) ?? first;
  const r = rng(`${site.id}:past-syncs`);
  const entry = (env: Environment, direction: SyncDirection, endedAt: number, durationMs: number, extra: Pick<SyncHistoryEntry, 'files' | 'db' | 'backups'>): SyncHistoryEntry => ({
    id: newId('sync'),
    planId: newId('plan'),
    siteId: site.id,
    siteSlug: site.slug,
    envId: env.id,
    envName: env.name,
    direction,
    status: 'succeeded',
    startedAt: new Date(endedAt - durationMs).toISOString(),
    endedAt: new Date(endedAt).toISOString(),
    durationMs,
    warnings: [],
    ...extra,
  });

  const pullEnd = now - 51 * HOUR_MS;
  const pulledAt = new Date(pullEnd - 70_000);
  const pullTouched = int(r, 3, 12);
  const archive = path.join(dir, `${backupBaseName(pulledAt, pullEnv.name, 'pre-pull')}-files.tar.gz`);
  const pull = entry(pullEnv, 'pull', pullEnd, 84_000, {
    files: { paths: ['wp-content'], delete: false, counts: { add: int(r, 4, 30), update: pullTouched, delete: 0, dirsAdded: 1, dirsDeleted: 0 }, bytes: int(r, 2_000_000, 40_000_000) },
    db: { mode: 'full', tables: int(r, 12, 40) },
    backups: [
      { kind: 'local-db-snapshot', name: `navette-${fileTimestamp(pulledAt)}-pre-pull`, description: 'Local database before the pull' },
      { kind: 'local-files', path: archive, description: `${pullTouched} local file(s) that the pull overwrites or deletes` },
    ],
  });

  const pushEnd = now - 149 * HOUR_MS;
  const pushedAt = new Date(pushEnd - 120_000);
  const pushTouched = int(r, 2, 9);
  const base = backupBaseName(pushedAt, pushEnv.name, 'pre-push');
  const dbFile = path.join(dir, `${base}.sql.gz`);
  const install = pushEnv.host.type === 'wpengine' ? pushEnv.host.install : undefined;
  const push = entry(pushEnv, 'push', pushEnd, 141_000, {
    files: { paths: ['wp-content/themes', 'wp-content/plugins'], delete: false, counts: { add: int(r, 1, 6), update: pushTouched, delete: 0, dirsAdded: 0, dirsDeleted: 0 }, bytes: int(r, 200_000, 4_000_000) },
    db: { mode: 'full', tables: int(r, 12, 40) },
    backups: [
      { kind: 'remote-db', path: dbFile, description: `${pushEnv.name} database before the push` },
      { kind: 'remote-files', path: path.join(dir, `${base}-files`), description: `${pushTouched} remote file(s) that the push overwrites or deletes` },
      ...(install
        ? [{ kind: 'wpe-backup-point', name: `${int(r, 10_000_000, 99_999_999)}`, description: `WP Engine backup point of ${install} before the push` }]
        : []),
    ],
  });
  const restoreEnd = now - 26 * HOUR_MS;
  const restoredAt = new Date(restoreEnd - 40_000);
  const restoreArchive = path.join(dir, `${backupBaseName(restoredAt, 'local', 'pre-restore')}-files.tar.gz`);
  const restore: SyncHistoryEntry = {
    ...entry(pullEnv, 'pull', restoreEnd, 38_000, {
      files: { paths: [], delete: false, counts: { add: 0, update: pullTouched, delete: 0, dirsAdded: 0, dirsDeleted: 0 } },
      backups: [
        { kind: 'local-db-snapshot', name: `navette-${fileTimestamp(restoredAt)}-pre-restore`, description: 'Local database before the restore' },
        { kind: 'local-files', path: restoreArchive, description: `${pullTouched} local file(s) that the restore overwrites or removes` },
      ],
    }),
    kind: 'restore',
  };
  return {
    entries: [restore, pull, push],
    standIns: [
      { path: restoreArchive, folder: false },
      { path: archive, folder: false },
      { path: dbFile, folder: false },
    ],
  };
}
