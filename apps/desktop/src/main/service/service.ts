import { homedir } from 'node:os';
import path from 'node:path';
import {
  applyLocalImportPlan,
  BackupInventorySchema,
  CancelledError,
  confirmationPhrase,
  DEFAULT_DB,
  DEFAULT_PHP,
  defaultLocalHostname,
  DEPLOY_RUNS_DEFAULT_LIMIT,
  describeRuntimeChange,
  detectActiveTheme,
  environmentNeedsInstall,
  expandHome,
  GH_PROBLEM_PREFIX,
  historyEntryKind,
  isPathInside,
  NavetteError,
  newId,
  requiresConfirmation,
  revertSteps,
  RUNTIME_JOB_KIND,
  serializeError,
  sameThemeCache,
  SiteRegistry,
  siteJobKey,
  suggestWpeEnvironments,
  themeCacheEntry,
  tildify,
  wpeSuggestSiteFromSite,
} from '@navette/core';
import type {
  ActiveTheme,
  BackupInventory,
  DeployPlan,
  Environment,
  JobContext,
  JobSnapshot,
  LocalImportPlan,
  LocalTarget,
  NewSiteInput,
  NewSitePlan,
  RuntimeChangePlan,
  RuntimeEndpoint,
  RuntimeHealth,
  RuntimeSiteStatus,
  Site,
  SyncHistoryEntry,
  SyncPlan,
  SyncRequest,
  SiteTemplate,
  WpeInstall,
} from '@navette/core';
import { adoptedFrom } from '../../shared/adopt.js';
import { DEPLOY_JOB_KIND, DEPLOY_PLAN_JOB_KIND, deployRunUrl, githubRunUrl, isGitHubRepo } from '../../shared/deploy.js';
import type { CodeDeployDetection, DeployPlanView, SiteDeployRuns } from '../../shared/deploy.js';
import type { SetupOptions, SetupStateMap, SiteSetupState } from '../../shared/adopt.js';
import { hostnameOf, restorableSnapshot } from '../../shared/runtime-edit.js';
import type { RuntimeChangePlanView } from '../../shared/runtime-edit.js';
import type { NewSiteDraft, NewSitePlanView } from '../../shared/new-site.js';
import { DELETE_SITE_JOB_KIND, deleteNameConfirmed, deleteSteps } from '../../shared/delete-site.js';
import type { DeletePlanMode, DeleteResumeView, DeleteSitePlanView, RemoveReason } from '../../shared/delete-site.js';
import type {
  AppHealth,
  AppInfo,
  BridgeLeftoversView,
  ImportApplyResult,
  MenuCommand,
  NavetteService,
  RuntimeStatusMap,
  ServiceEvent,
  Settings,
  ShellTarget,
  SiteHints,
  SiteThemeInfo,
  SiteUpdate,
  SyncBackupItem,
  SyncHistoryItem,
  SyncPlanOptions,
} from '../../shared/types.js';
import type { Backends, DeleteSiteBackend, SyncBackend } from './backends.js';
import { backupItems, revealableBackup, revealableItem, siteBackupsFolder } from './backups.js';
import { createConnections } from './connections.js';
import { checkTrashFolder } from './delete-guard.js';
import { FileDeleteProgressStore, resumeView } from './delete-progress.js';
import type { DeleteProgress, DeleteProgressStore } from './delete-progress.js';
import { deleteSiteFlow, folderGuardInput, removeAfterDeleteFlow, removeFromNavetteFlow } from './delete-site.js';
import type { FolderContext } from './delete-site.js';
import type { ChooseFile } from './connections.js';
import { bridgeLeftoversView, isSyncResult } from '../../shared/sync-view.js';
import { syncSkippedGroups } from '../../shared/sync-safety.js';
import { needsHomebrew } from '../../shared/prerequisites.js';
import { IGNORE_TOP_LEVEL, ignorePathProblem, isTopLevelIgnorePath, topLevelIgnoreProblem } from '../../shared/ignore-list.js';
import type { IgnoreEntryView, IgnoreListView } from '../../shared/ignore-list.js';
import { activeSiteJobs, runtimeToggle } from '../../shared/site-jobs.js';
import type { RuntimeToggle } from '../../shared/site-jobs.js';
import { Emitter } from './emitter.js';
import { JobHub } from './jobs.js';
import { RefreshThrottle, SharedFetch } from './runtime-refresh.js';
import { sameValue } from '../../shared/same-value.js';
import type { JobMeta } from './jobs.js';
import { LocalData } from './local-data.js';
import { DEFAULT_SETTINGS, SettingsStore } from './settings.js';
import { ShellService } from './shell.js';
import type { BrowserRoute, ShellAdapter, ShellContext } from './shell.js';
import { BrowserCatalog } from './browsers.js';
import { HostTools, nodeHostToolsProbe } from './host-tools.js';
import { fallbackLoginPath, LoginPathCache } from '../login-path.js';
import { knownBrowser } from '../../shared/browsers.js';
import type { SiteBrowserSetting } from '../../shared/browsers.js';
import { themeLaunch } from './theme.js';
import { nodeIconFs, normaliseIcon, resolveSiteIcon, SiteIconCache, wpSiteIconFile } from './site-icon.js';
import { WpSiteInfoCache, wpThemeOf } from './wp-site-info.js';
import type { IconFs, IconImageAdapter } from './site-icon.js';
import type { SiteIconView } from '../../shared/site-icon.js';
import type { WpAdminUser } from '../../shared/wp-admin.js';
import { redactLoginToken, resolveWpAdmin } from './wp-admin.js';
import { UpdateController } from './updater.js';
import type { UpdaterAdapter } from './updater.js';
import type { UpdateDisabledReason } from '../../shared/updates.js';
import { installChoices, WpeCredentials, WpeSettingsStore } from './wpe.js';
import { WPE_NOT_CONFIGURED } from '../../shared/wpe.js';
import { wantsWpeSuggestions } from '../../shared/wpe-suggest.js';
import type { WpeSuggestStatus } from '../../shared/wpe-suggest.js';
import { assertNoEnvironments, selectedImportItems, suggestedEnvironments } from './wpe-suggest.js';
import { assertSftpEnvironment, navetteSftpAccounts, rendererJobError, SftpEnvironments, storedEnvironments } from './sftp.js';
import { assertFtpEnvironment, FtpEnvironments, navetteFtpAccounts, securityWarningsOf } from './ftp.js';
import { jobLogsService, JobLogStore } from './job-logs.js';
import { redactingRepoSecrets, repoUrlSecrets, templateView, TemplatesService, usableExtraPath } from './templates.js';
import { formatCommandLine, TEMPLATE_JOB_KIND, templateSteps } from '../../shared/templates.js';
import type { NewSiteTemplateChoice, NewSiteTemplateOutcome, TemplateJobMeta } from '../../shared/templates.js';
import { SITE_UPDATES_JOB_KIND } from '../../shared/site-updates.js';
import type { UpdatesReport } from '../../shared/site-updates.js';
import { hasPriorUse, WhatsNew } from './whats-new.js';
import { createDatabaseActions } from './database.js';
import type { FilePanelRequest } from '../file-panels.js';

export interface CreateServiceOptions {
  dataDir: string;
  backends: Backends;
  shell: ShellAdapter;
  local: { dataDir: string; logsDir: string | false };
  app: Omit<AppInfo, 'backend' | 'dataDir' | 'registryPath' | 'localDataDir'>;
  /** Called after settings change (main applies the theme). */
  onSettings?: (s: Awaited<ReturnType<SettingsStore['get']>>) => void;
  now?: () => number;
  /** How long a preview may be executed after it was built (default 15 min). */
  planTtlMs?: number;
  /** Home folder (Warp tab configs, ~/Applications, `~` in the sites folder). Default: os.homedir(). */
  home?: string;
  /** Native folder picker (main: dialog.showOpenDialog). Resolves with the chosen folder, or undefined when cancelled. */
  chooseFolder?: (opts: { title: string; defaultPath?: string }) => Promise<string | undefined>;
  /** Native file picker (Settings > Connections: Navette's SSH public key). Undefined when cancelled. */
  chooseFile?: ChooseFile;
  /**
   * T147: Export Database…'s save panel and Import Database…'s open panel (main: on the window; a background launch
   * answers from its script, else cancelled). Resolves with the chosen path, or undefined when cancelled.
   */
  chooseDatabaseFile?: (request: FilePanelRequest) => Promise<string | undefined>;
  /**
   * Native context menu at the pointer (main: Menu.popup; a background launch shows none). The service
   * builds the items from a fixed list; a click runs in main.
   */
  popupMenu?: (items: ContextMenuItem[]) => void;
  /**
   * Auto-update: the updater (release builds launched by a person) or why this launch has none.
   * Absent: disabled as `unpackaged`. Main calls `updater.start()` once the window is up.
   */
  updates?: { adapter?: UpdaterAdapter; disabledReasons?: UpdateDisabledReason[]; log?: (line: string) => void };
  /**
   * Site icons (T58): main's image codec (Electron nativeImage) that re-encodes PNG / JPEG icons as PNG of
   * at most 256 px. Absent (unit tests): PNGs are cached as found, JPEGs are skipped.
   */
  siteIconImage?: IconImageAdapter;
  /** File access of the site icon lookup (tests). Default: node:fs. */
  siteIconFs?: IconFs;
  /**
   * Installed browsers (T64: Settings › Open sites in, the "Open in ▸" menu). Main: real detection, or a fixture
   * list in screenshot mode and background launches. Absent: none detected (site links open in the default browser).
   */
  browsers?: BrowserCatalog;
  /** Monotonic milliseconds of the runtime states' shared answer and refresh throttle (T68; tests). Default: performance.now. */
  runtimeClock?: () => number;
  /**
   * Saved job logs (T70): `<dataDir>/logs/jobs` unless `dir`; `log` gets a failed write or prune (default console.warn);
   * `false`: none saved (unit tests that do not look at them). Copy goes through `clipboard` (main: Electron's, recorded
   * instead in a background launch); absent, Copy fails.
   */
  jobLogs?: false | { dir?: string; log?: (line: string) => void };
  clipboard?: { writeText(text: string): void | Promise<void> };
  /**
   * Delete Site (T72): move a checked site folder to the Trash (main: shell.trashItem, or a background launch's
   * scratch trash). Absent: Delete Site is unavailable with the real engines (Remove from Navette still works).
   */
  trashItem?: (folder: string) => Promise<void>;
  /**
   * A site's context menu item that opens a sheet in the window (T72: Delete Site… / Remove from Navette…): main
   * sends the command with the site id. Absent: the menu has no such item.
   */
  siteCommand?: (command: MenuCommand, siteId: string) => void;
  /**
   * What's New at launch (T88, src/main/service/whats-new.ts): true for a launch a person made (main: never
   * background or screenshot launches unless the e2e suite asks). Absent or false: nothing offered or recorded.
   */
  whatsNew?: boolean;
  /**
   * Host tools (T94, src/main/service/host-tools.ts): the PATH of host commands that run the user's tooling (main: read
   * once from the login shell at launch; the fallback in background launches, fixture values in screenshot mode) and
   * Settings › Runtime › Node and npm. Absent: the process PATH plus Homebrew's folders, never a login shell.
   */
  hostTools?: HostTools;
}

/** What made main ask for runtime states and health again (T68): throttled to every 30 s. */
export type RuntimeRefreshTrigger = 'focus' | 'tray';

/**
 * One item of a native context menu (sidebar rows, site links' "Open in ▸"): an action that runs in main, a
 * submenu, or a separator.
 */
export type ContextMenuItem =
  | {
      id:
        | 'runtime-start'
        | 'runtime-stop'
        | 'runtime-busy'
        | 'favorite-add'
        | 'favorite-remove'
        | 'site-icon-refresh'
        | 'site-delete'
        | 'site-remove'
        | 'site-login-as'
        | 'open-in-system'
        | `open-in:${string}`;
      label: string;
      /** False: shown greyed out (e.g. Start while another job holds the site). Default true. */
      enabled?: boolean;
      /** A small image (data: URL, e.g. a browser's icon) shown before the label. */
      icon?: string;
      click: () => void;
    }
  | { id: 'open-in'; label: string; submenu: ContextMenuItem[] }
  | { id: 'separator'; type: 'separator' };

/** The service plus main-process-only hooks (events, teardown). */
export interface NavetteServiceHost extends NavetteService {
  onEvent(listener: (e: ServiceEvent) => void): () => void;
  /** Release engine resources (open SSH sessions). */
  dispose(): Promise<void>;
  readonly registry: SiteRegistry;
  readonly hub: JobHub;
  /** Auto-update state machine (main starts it and drives the app menu from its status events). */
  readonly updater: UpdateController;
  /**
   * Runtime states and health (T68): `refresh` on window focus or menu-bar open asks again at most every
   * 30 s (changes reach the renderer and the menu-bar item as events); `invalidate` after the engines
   * changed behind the service (screenshot mode's demo reset). True when a refresh started.
   */
  readonly runtimeStates: { refresh(trigger: RuntimeRefreshTrigger): boolean; invalidate(): void };
  /**
   * T94: absolute folders to search first for host commands that run the user's own tooling (a template's npm, from
   * T76 core's `extraPath`): the login shell's PATH read at launch (after a launch read that timed out, the first caller
   * waits for one longer re-read, up to 15 s), else the fallback. Never applied to process.env.PATH:
   * ddev, docker, rsync, ssh and git deploys keep their own resolution.
   */
  hostCommandPath(): Promise<string[]>;
}

const HISTORY_LIMIT = 50;

/** DDEV missing or Docker not running (T148): `ddev list` can't answer, so a site's last known state can't be trusted. */
function runtimeDown(health: RuntimeHealth): boolean {
  return !health.providerInstalled || !health.dockerRunning;
}

/**
 * A fresh state says nothing `known` does not already say: same state, and every detail it has (URL,
 * PHP…) the same. `raw` (the engine's own record, never shown) is left out.
 */
function agreesWith(known: RuntimeSiteStatus, fresh: RuntimeSiteStatus): boolean {
  const k = known as unknown as Record<string, unknown>;
  return Object.entries(fresh).every(([key, value]) => key === 'raw' || value === undefined || sameValue(k[key], value));
}

/** Stands in for the admin password while planning (core requires one; a plan never contains it). */
const PLAN_PASSWORD_PLACEHOLDER = 'navette-plan-placeholder';

/** T125: a sync preview a sheet asked for under its own id: its plan job, then the plan it built; `stopped` by the sheet. */
interface SheetPreview {
  jobId?: string;
  planId?: string;
  stopped: boolean;
}

/**
 * Core history entry → a row of the site's history (a git deploy keeps what its row shows, not its URL). T141: a pull
 * or push's `backups`, each file or folder checked by main (backups.ts), in core's order. T173: a restore (core's kind
 * `restore`) keeps its kind, its direction (`pull`: local backups, T133; `push`: on the remote, T136) and what it
 * restored (`db` like a push's, or a local pre-restore snapshot); its own backups are not offered as a sync's.
 */
function historyItem(h: SyncHistoryEntry, backups?: SyncBackupItem[]): SyncHistoryItem {
  const kind = historyEntryKind(h);
  const d = kind === 'deploy' ? h.deploy : undefined;
  return {
    id: h.id,
    siteId: h.siteId,
    envId: h.envId,
    envName: h.envName,
    direction: h.direction,
    at: h.endedAt,
    status: h.status,
    source: 'navette',
    ...(d
      ? {
          kind: 'deploy' as const,
          deploy: {
            mode: d.mode,
            repo: d.repo,
            branch: d.branch,
            sha: d.sha,
            ...(d.runId !== undefined ? { runId: d.runId } : {}),
            ...(d.conclusion !== undefined ? { conclusion: d.conclusion } : {}),
          },
        }
      : kind === 'restore'
        ? { kind: 'restore' as const, scope: { files: !!h.files, db: !!h.db || (h.direction === 'pull' && h.backups.some((b) => b.kind === 'local-db-snapshot')) } }
        : { scope: { files: !!h.files, db: !!h.db }, ...skippedOf(h), ...securityWarningsOfEntry(h), ...(backups?.length ? { backups } : {}) }),
    ...(h.jobId ? { jobId: h.jobId } : {}),
  };
}

/** A pull or push over plain FTP (engine T120, failed ones too): core's warnings, for the row's red line (T121). */
function securityWarningsOfEntry(h: SyncHistoryEntry): Pick<SyncHistoryItem, 'securityWarnings'> {
  const securityWarnings = securityWarningsOf(h.securityWarnings);
  return securityWarnings ? { securityWarnings } : {};
}

/**
 * A pull or push's changes skipped because they were not what the preview showed (T81): core's structured list
 * (T110), else the "Skipped …" warnings of an entry written before it.
 */
/** T123: a site's ignore list as the renderer gets it (core's absolute `file` left out, entries as they are). */
function ignoreView(list: { exists: boolean; entries: IgnoreEntryView[] }): IgnoreListView {
  return { exists: list.exists, entries: list.entries.map((e) => ({ line: e.line, text: e.text, ...(e.path !== undefined ? { path: e.path } : {}) })) };
}

function skippedOf(h: SyncHistoryEntry): Pick<SyncHistoryItem, 'skipped'> {
  const skipped = syncSkippedGroups(h);
  return skipped.length ? { skipped } : {};
}

/** https://github.com/<repo>/actions/runs/<id>, when `repo` is owner/name. */
function computedRunUrl(repo: string, runId: number): string | undefined {
  return isGitHubRepo(repo) && Number.isSafeInteger(runId) && runId > 0 ? `https://github.com/${repo}/actions/runs/${runId}` : undefined;
}

export function createNavetteService(opts: CreateServiceOptions): NavetteServiceHost {
  const now = opts.now ?? Date.now;
  // Before anything below writes into the data dir: an earlier launch's files tell an update from a fresh install.
  const priorUse = opts.whatsNew ? hasPriorUse(opts.dataDir) : false;
  const events = new Emitter<ServiceEvent>();
  const registry = new SiteRegistry({ dataDir: opts.dataDir });
  const hub = new JobHub(events);
  /** Saved job logs (T70): every finished sync, deploy, setup, new-site and runtime job, from its redacted events. */
  const jobLogOpts = opts.jobLogs === false ? undefined : opts.jobLogs;
  const jobLogs = new JobLogStore({
    dir: jobLogOpts?.dir ?? path.join(opts.dataDir, 'logs', 'jobs'),
    job: (id) => hub.manager.get(id),
    site: (id) => registry.getSite(id),
    ...(jobLogOpts?.log ? { log: jobLogOpts.log } : {}),
    onSaved: (log) => events.emit({ type: 'job-log-saved', log }),
  });
  if (opts.jobLogs !== false) {
    hub.manager.subscribe((e) => jobLogs.onEvent(e));
    void jobLogs.prune();
  }
  const settings = new SettingsStore(opts.dataDir);
  const whatsNew = new WhatsNew({
    settings,
    current: opts.app.version,
    enabled: !!opts.whatsNew,
    priorUse,
    log: (line) => console.log(`[navette] ${line}`),
  });
  const shell = new ShellService(opts.shell, ...(opts.home ? [opts.home] : []));
  const browsers = opts.browsers ?? new BrowserCatalog({ detect: () => Promise.resolve([]) });
  const local = new LocalData({ localDir: opts.local.dataDir, logsDir: opts.local.logsDir });
  const { runtime, sync, setup } = opts.backends;
  const home = opts.home ?? homedir();
  const hostTools =
    opts.hostTools ??
    new HostTools({ path: new LoginPathCache(() => fallbackLoginPath(process.env.PATH, 'not read in this launch')), probe: nodeHostToolsProbe(), home });

  /** Previews that may still run (single use, expire after planTtl). */
  const plans = new Map<string, { plan: SyncPlan; expiresAt: number }>();
  /**
   * T125: previews a Pull/Push sheet asked for under its own id (SyncPlanOptions.previewId), so that closing it stops
   * them: the plan job while it is built, then the plan it built (until that plan runs, is dropped or expires).
   * `stopped`: the sheet stopped it (before main queued the job, none is queued).
   */
  const previews = new Map<string, SheetPreview>();
  const planTtl = opts.planTtlMs ?? 15 * 60_000;
  const statuses = new Map<string, RuntimeSiteStatus>();
  /** Runtime-edit previews (single use, expire after planTtl), and failed changes that can be reverted. */
  const runtimePlans = new Map<string, { plan: RuntimeChangePlan; expiresAt: number }>();
  const runtimeReverts = new Map<string, { plan: RuntimeChangePlan; snapshot: string; jobId?: string }>();
  let lastImportPlan: LocalImportPlan | undefined;
  /**
   * New-site previews (single use, expire after planTtl): the draft (no password) and the sites folder they were planned
   * for; `templateHash` (T117), the hash of the template the preview showed (TemplatesService.contentHash).
   */
  const newSitePlans = new Map<string, { plan: NewSitePlan; draft: NewSiteDraft; sitesRoot: string; expiresAt: number; templateHash?: string }>();
  /** Git deploy previews (single use, expire after planTtl). */
  const deployPlans = new Map<string, { plan: DeployPlan; expiresAt: number }>();
  /** GitHub Actions runs main last listed per `<siteId>\0<envId>` (run id → checked URL and repo): `actionsRun` opens only these or history's. */
  const listedRuns = new Map<string, Map<number, { url: string; repo: string }>>();
  /** WP Engine API credentials: references in `<dataDir>/wpengine-api.json`, values only ever in main. */
  const wpe = new WpeCredentials(new WpeSettingsStore(opts.dataDir), opts.backends.wpe);
  /** SFTP-only environments: connection test, host key trust, Keychain passwords (values only ever in main). */
  const sftp = new SftpEnvironments({ dataDir: opts.dataDir, kind: opts.backends.kind, hub, backend: opts.backends.sftp, now });
  /** FTP environments: connection test, certificate trust (explicit pins only), Keychain passwords (values only ever in main). */
  const ftp = new FtpEnvironments({ dataDir: opts.dataDir, kind: opts.backends.kind, hub, backend: opts.backends.ftp, now });
  /** Last active-theme detection per site (the buttons reuse it for a while instead of asking WordPress again). */
  const themes = new Map<string, { theme: ActiveTheme | undefined; at: number }>();
  const THEME_REUSE_MS = 2 * 60_000;
  /** Site icons (T58): normalised copies in `<dataDir>/site-icons`, keyed by site id. */
  const icons = new SiteIconCache(opts.dataDir, { now, ...(opts.siteIconFs ? { fs: opts.siteIconFs } : {}) });
  /** Sites looked up at least once since launch (finding nothing is not stored: the next launch looks again). */
  const iconsLookedUp = new Set<string>();
  /** One icon lookup per site at a time (a start and a menu refresh may overlap). */
  const iconQueue = new Map<string, Promise<unknown>>();
  /**
   * What a running WordPress says about its theme and Site Icon (T80): one read-only `wp eval` per site,
   * kept until the site starts again or its theme / uploads folders change.
   */
  const wpInfo = new WpSiteInfoCache({ now, fs: opts.siteIconFs ?? nodeIconFs });
  /** Sites in a Navette start / restart job (that job counts as the start, not the running state it reports). */
  const startingSites = new Set<string>();
  /**
   * A site seen turning running from a state main knew, outside Navette's start jobs (`ddev start` in a
   * terminal), started: WordPress may say something new. The first state seen (at launch) is no start.
   */
  const noteRunning = (siteId: string, next: RuntimeSiteStatus): void => {
    const prev = statuses.get(siteId)?.state;
    if (next.state === 'running' && prev !== undefined && prev !== 'running' && !startingSites.has(siteId)) wpInfo.markStart(siteId);
  };

  /** Demo (T72): a site its simulated Delete Site or Remove from Navette hid (still in the registry, never shown again until the next launch). */
  const hiddenByDemo = (id: string): boolean => opts.backends.deleteSite?.simulated?.isHidden(id) ?? false;
  /** T117: records of deletes that got past `ddev delete` (`<dataDir>/delete-progress`; the demo's in memory). */
  const deleteProgress: DeleteProgressStore = opts.backends.deleteSite?.simulated?.progress ?? new FileDeleteProgressStore(opts.dataDir);

  const requireSite = async (id: string): Promise<Site> => {
    const site = await registry.getSite(id);
    if (!site || hiddenByDemo(site.id)) throw new NavetteError('SITE_NOT_FOUND', `No site "${id}"`);
    return site;
  };

  /** The site as the UI sees it (the demo's simulated setup / runtime edits overlay it; real: as stored). */
  const shown = async (site: Site): Promise<Site> => {
    const copied = setup.view ? await setup.view(site) : site;
    return opts.backends.runtimeEdit?.view ? opts.backends.runtimeEdit.view(copied) : copied;
  };

  /** Expanded sites folder from the settings (where setup copies Local sites). */
  const sitesRoot = async (): Promise<string> => expandHome((await settings.get()).sitesRoot, home);

  /**
   * A Local import runs from its copy only: starting it before setup would make DDEV write into
   * Local's folder.
   */
  const requireSetUp = async (site: Site): Promise<void> => {
    if (!site.importedFrom?.localDomain) return;
    const state = await setup.state(site);
    if (state !== 'set-up') {
      throw new NavetteError('SITE_NOT_SET_UP', `${site.name} isn’t set up in Navette yet. Set it up first: Navette copies it from Local, whose folder stays untouched.`);
    }
  };

  /**
   * T123: the site whose ignore list is read or changed, and the backend that keeps it. A Local import not set up yet
   * is refused (its docroot is Local's folder, which Navette never writes). A path (from Skip a Folder… one of the
   * plan's folders, from the editor what was typed) must be relative and stay inside the site's docroot: the IPC schema
   * already refused absolute paths, `..` and wildcards, and core refuses them again (IGNORE_PATH_INVALID).
   */
  const ignoreTarget = async (siteId: string, relPath?: string): Promise<{ site: Site; backend: Required<Pick<SyncBackend, 'ignoreList' | 'ignoreAdd' | 'ignoreRemove'>> }> => {
    const site = await requireSite(siteId);
    const backend = sync;
    if (!backend.ignoreList || !backend.ignoreAdd || !backend.ignoreRemove) {
      throw new NavetteError('IGNORE_UNAVAILABLE', 'The ignore list is not available here.');
    }
    await requireSetUp(site);
    if (relPath !== undefined) {
      const problem = ignorePathProblem(relPath);
      const target = path.resolve(site.docroot, relPath);
      if (problem || path.isAbsolute(relPath) || target === path.resolve(site.docroot) || !isPathInside(target, site.docroot)) {
        throw new NavetteError('IGNORE_PATH_INVALID', problem ?? `"${relPath}" is not a path inside ${site.name}'s folder`, { details: { path: relPath } });
      }
    }
    return { site, backend: backend as Required<Pick<SyncBackend, 'ignoreList' | 'ignoreAdd' | 'ignoreRemove'>> };
  };

  const requireEnv = (site: Site, envId: string): Environment => {
    const env = site.environments.find((e) => e.id === envId);
    if (!env) throw new NavetteError('ENV_NOT_FOUND', `${site.name} has no environment "${envId}"`);
    return env;
  };

  /*
   * Runtime states and health (T68): one request shared by the menu-bar item and the window, reused for
   * ~2 s; dropped when a site's state is known to change (start/stop/restart, setup, edits, sites-changed).
   * A fresh answer publishes what changed (`runtime-statuses`, `runtime-health`), so every window and the
   * menu-bar item follow a Docker started or a site stopped in a terminal.
   */
  const runtimeClock = opts.runtimeClock ?? (() => performance.now());
  const stateAnswer = new SharedFetch<RuntimeStatusMap>({
    clock: runtimeClock,
    fetch: async () => {
      // T148: without DDEV (or with Docker down) `ddev list` fails. Not an error, so the window still loads and says
      // what's missing: a site's state is then unknown (not `missing`: a list that failed doesn't say the projects are
      // gone). Unless health is down, a known state stays as it was: one failed list (a timeout under load) says nothing.
      const map = await runtime.statusAll().catch((err: unknown) => {
        console.warn(`[navette] ddev list failed: ${(err instanceof Error ? err.message : String(err)).split('\n')[0]}`);
        return undefined;
      });
      const down = lastHealth !== undefined && runtimeDown(lastHealth);
      const out: RuntimeStatusMap = {};
      for (const site of await registry.listSites()) {
        const known = statuses.get(site.id);
        if (!map) {
          out[site.id] = known && !down ? known : { state: 'unknown' };
          continue;
        }
        const fresh = map.get(site.id) ?? { state: 'missing' };
        // `ddev list` knows less than `ddev describe` (DB port…): a known state it agrees with stays as it is.
        out[site.id] = known && agreesWith(known, fresh) ? known : fresh;
      }
      return out;
    },
    onFresh: (out) => {
      const changed: RuntimeStatusMap = {};
      for (const [id, status] of Object.entries(out)) {
        if (!sameValue(statuses.get(id), status)) changed[id] = status;
        noteRunning(id, status);
        statuses.set(id, status);
      }
      if (Object.keys(changed).length > 0) events.emit({ type: 'runtime-statuses', statuses: changed });
    },
  });
  let lastHealth: AppHealth | undefined;
  const homebrew = opts.backends.homebrew;
  const healthAnswer = new SharedFetch<AppHealth>({
    clock: runtimeClock,
    // T148: with a `brew install` fix (DDEV, mkcert), whether Homebrew is there (a file check in main).
    fetch: async () => {
      const health: AppHealth = await runtime.health();
      return homebrew && needsHomebrew(health) ? { ...health, homebrew: await homebrew() } : health;
    },
    onFresh: (health) => {
      if (sameValue(lastHealth, health)) return;
      const wasDown = lastHealth && runtimeDown(lastHealth);
      lastHealth = health;
      events.emit({ type: 'runtime-health', health });
      // T148: DDEV or Docker came back (or went away): the states again now, so sites leave (or turn) unknown at once.
      if (wasDown !== undefined && wasDown !== runtimeDown(health)) {
        stateAnswer.invalidate();
        void stateAnswer.get().catch(() => undefined);
      }
    },
  });
  const refreshThrottle = new RefreshThrottle(runtimeClock);
  const refreshRuntime = (): void => {
    void Promise.all([stateAnswer.get(), healthAnswer.get()]).catch(() => undefined);
  };
  events.on((e) => {
    if (e.type === 'sites-changed') stateAnswer.invalidate();
    // A start, stop or restart ended (whatever its outcome): states and health again, now.
    else if (e.type === 'job-updated' && e.job.kind.startsWith('runtime.') && !hub.isActive(e.job)) {
      stateAnswer.invalidate();
      healthAnswer.invalidate();
      refreshThrottle.mark();
      refreshRuntime();
    }
  });

  const setStatus = (siteId: string, status: RuntimeSiteStatus) => {
    noteRunning(siteId, status);
    statuses.set(siteId, status);
    stateAnswer.invalidate();
    events.emit({ type: 'runtime-status', siteId, status });
  };

  /**
   * A status the runtime pushed after a call returned (T79: the DB port, Mailpit URL and versions about
   * 1 s after a start, the stopped state after a stop), or one `detailedStatus` asked for. It becomes the
   * site's state and reaches the window and the menu-bar item (`runtime-status`). The shared statusAll
   * answer takes it in place, an answer already under way included, so an older `ddev list` never
   * replaces it and no new one is asked for.
   */
  const pushedStatus = (siteId: string, status: RuntimeSiteStatus): void => {
    stateAnswer.amend((map) => (siteId in map ? { ...map, [siteId]: status } : map));
    if (sameValue(statuses.get(siteId), status)) return;
    noteRunning(siteId, status);
    statuses.set(siteId, status);
    events.emit({ type: 'runtime-status', siteId, status });
  };
  const unsubscribeStatus = runtime.onStatus?.((e) => pushedStatus(e.siteId, e.status));

  /**
   * The site's status with its per-start details: a running state without a DB port yet (a start just
   * returned, its details still on their way; T79) is asked for again, and the answer kept.
   */
  const detailedStatus = async (site: Site): Promise<RuntimeSiteStatus | undefined> => {
    const known = statuses.get(site.id);
    if (known && (known.state !== 'running' || known.dbHostPort !== undefined)) return known;
    const fresh = await runtime.status(site).catch(() => undefined);
    if (!fresh) return known;
    pushedStatus(site.id, fresh);
    return fresh;
  };

  const runtimeEdit = () => {
    if (!opts.backends.runtimeEdit) {
      throw new NavetteError('RUNTIME_EDIT_UNAVAILABLE', 'Changing PHP, the database or the local URL is not available here.');
    }
    return opts.backends.runtimeEdit;
  };

  const deployBackend = () => {
    if (!opts.backends.deploy) throw new NavetteError('DEPLOY_UNAVAILABLE', 'Git deploys are not available here.');
    return opts.backends.deploy;
  };

  /*
   * Delete Site / Remove from Navette (T72). A site set up in Navette (its own folder, Navette's DDEV project) is
   * deleted; anything else (a Local import not set up yet, a DDEV project Navette did not write) is only removed
   * from the registry. Main decides the mode and computes every path: the renderer sends the site id and the
   * name typed. A setup state that cannot be read is `unknown` (T101): neither, with the reason, never Remove
   * from Navette (that would leave a set-up site's DDEV project behind, unmanaged).
   */
  const deleteMode = async (site: Site): Promise<{ mode: DeletePlanMode; removeReason?: RemoveReason; unknownReason?: string }> => {
    const unknown = (why: string) => ({
      mode: 'unknown' as const,
      unknownReason: `${why} Navette cannot tell whether ${site.name} is set up, so it offers neither Delete nor Remove from Navette: reconnect its disk or fix the folder, then try again.`,
    });
    let state: SiteSetupState;
    try {
      state = await setup.state(site);
    } catch (err) {
      return unknown(`Its setup could not be read (${err instanceof Error ? err.message : String(err)}).`);
    }
    if (state === 'set-up') return { mode: 'delete' };
    // Core reads any error as "not set up": only a folder that can be read, or is gone from one that is there, says so.
    const unreadable = await opts.backends.deleteSite
      ?.unreadableReason(site.root)
      .catch((err: unknown) => `The site folder ${site.root} cannot be checked (${err instanceof Error ? err.message : String(err)}).`);
    if (unreadable) return unknown(unreadable);
    return { mode: 'remove', removeReason: state === 'foreign-ddev' ? 'foreign-ddev' : site.importedFrom?.localDomain ? 'local' : 'not-set-up' };
  };
  /** The delete backend, when a delete can run here (the real engines need main's Trash). */
  const deleteBackend = (): DeleteSiteBackend | undefined => {
    const b = opts.backends.deleteSite;
    return b && (b.simulated || opts.trashItem) ? b : undefined;
  };
  const deleteFolderContext = async (): Promise<FolderContext> => ({
    home,
    dataDir: opts.dataDir,
    sitesRoot: await sitesRoot(),
    localDataDir: opts.local.dataDir,
    sites: await registry.listSites(),
  });
  /**
   * Out of Navette: the registry entry goes (the demo only hides the site), and, like sites.update, the Keychain
   * passwords Navette wrote that no environment of any site uses any more (T101).
   */
  const forgetSite = async (siteId: string): Promise<void> => {
    // T117: out of Navette, an earlier delete's record goes too (best effort: it is only read for a listed site).
    const clearProgress = () => deleteProgress.clear(siteId).catch((err: unknown) => console.warn(`[navette] delete record of ${siteId}: ${err instanceof Error ? err.message : String(err)}`));
    const sim = opts.backends.deleteSite?.simulated;
    if (sim) {
      sim.forget(siteId);
      return clearProgress();
    }
    const sitesBefore = await registry.listSites();
    const keychainBefore = { sftp: navetteSftpAccounts(sitesBefore), ftp: navetteFtpAccounts(sitesBefore) };
    await registry.removeSite(siteId);
    await clearProgress();
    // Best effort: the site is out of Navette already, whatever happens here.
    try {
      const sitesAfter = await registry.listSites();
      await sftp.collectKeychain(keychainBefore.sftp, navetteSftpAccounts(sitesAfter));
      await ftp.collectKeychain(keychainBefore.ftp, navetteFtpAccounts(sitesAfter));
    } catch (err) {
      console.warn(`[navette] Keychain cleanup after removing ${siteId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  /**
   * T117: what an earlier delete of `site` that got past `ddev delete` had done, for the sheet; undefined when there
   * is no record, or DDEV lists the project again (the record no longer holds: the delete starts over).
   */
  const deleteResume = async (site: Site, mode: DeletePlanMode, realRoot: string): Promise<{ view: DeleteResumeView; record: DeleteProgress } | undefined> => {
    if (mode === 'unknown') return undefined;
    const record = await deleteProgress.get(site.id).catch(() => undefined);
    if (!record) return undefined;
    const listed = await opts.backends.deleteSite?.projects().catch(() => undefined);
    // A project at the folder again (started meanwhile): the delete starts over, as the job decides.
    if (listed?.some((p) => p.approot === record.realRoot || p.approot === realRoot)) return undefined;
    // A folder still there is never "trashed" (taken back out of the Trash): the delete resumes from the Trash step.
    return { view: resumeView(record, mode === 'delete' ? 'project-removed' : record.stage), record };
  };
  const deleteSiteItems = async (site: Site): Promise<ContextMenuItem[]> => {
    const command = opts.siteCommand;
    if (!command) return [];
    const { mode } = await deleteMode(site);
    // `unknown` (T101): the sheet says why it offers neither.
    const remove = mode === 'remove';
    return [
      { id: 'separator', type: 'separator' },
      {
        id: remove ? 'site-remove' : 'site-delete',
        label: remove ? 'Remove from Navette…' : 'Delete Site…',
        click: () => command('site.delete', site.id),
      },
    ];
  };

  /**
   * Log In As… (T74): on a site set up in Navette (DDEV), opens its sheet in the window (main sends the command with the
   * site id); greyed out while the site is stopped (WordPress lists its administrators only while it runs).
   */
  const loginAsItems = async (site: Site): Promise<ContextMenuItem[]> => {
    const command = opts.siteCommand;
    if (!command || !opts.backends.adminLogin || site.runtime.provider !== 'ddev') return [];
    if ((await setup.state(site).catch(() => undefined)) !== 'set-up') return [];
    const status = statuses.get(site.id) ?? (await runtime.status(await shown(site)).catch(() => undefined));
    return [
      { id: 'site-login-as', label: 'Log In As…', enabled: status?.state === 'running', click: () => command('site.login-as', site.id) },
      { id: 'separator', type: 'separator' },
    ];
  };

  /** T142: the backups backend, or why there is none (tests). */
  const backupsBackend = () => {
    const backend = opts.backends.backups;
    if (!backend) throw new NavetteError('BACKUPS_UNAVAILABLE', 'The backups list is not available in this build.');
    return backend;
  };

  /** T142: the site's backups inventory (core's), validated with core's schema before it crosses the bridge. */
  const siteBackups = async (site: Site): Promise<BackupInventory> => {
    const parsed = BackupInventorySchema.safeParse(await backupsBackend().list(site));
    if (!parsed.success) throw new NavetteError('BACKUPS_INVALID', `The backups of ${site.name} could not be read: the list is not in the expected form.`);
    return parsed.data;
  };

  /** Navette's own history of a site: syncs and git deploys (core writes both; the demo keeps its deploys apart). */
  const navetteHistory = async (site: Site): Promise<SyncHistoryEntry[]> => {
    const [syncs, deploys] = await Promise.all([
      sync.history(site, HISTORY_LIMIT).catch(() => []),
      opts.backends.deploy?.history?.(site, HISTORY_LIMIT).catch(() => []) ?? Promise.resolve([]),
    ]);
    const ids = new Set(syncs.map((h) => h.id));
    return [...syncs, ...deploys.filter((h) => !ids.has(h.id))];
  };

  /** URL of a GitHub Actions run of an environment: from the site's deploy history, else from the runs main last listed. */
  const actionsRunUrl = async (site: Site, envId: string, runId: number): Promise<{ url: string; repo: string } | undefined> => {
    const entry = (await navetteHistory(site)).find((h) => historyEntryKind(h) === 'deploy' && h.envId === envId && h.deploy?.runId === runId);
    if (entry?.deploy) {
      const repo = entry.deploy.repo;
      const url = githubRunUrl(entry.deploy.runUrl, repo) ?? computedRunUrl(repo, runId);
      return url ? { url, repo } : undefined;
    }
    return listedRuns.get(`${site.id}\0${envId}`)?.get(runId);
  };

  const newSiteBackend = () => {
    if (!opts.backends.newSite) throw new NavetteError('NEW_SITE_UNAVAILABLE', 'Creating a site is not available here.');
    return opts.backends.newSite;
  };

  /**
   * Core's input from a renderer draft. Planning passes a placeholder password (core validates a
   * non-empty one; a plan never contains it); creating passes the one typed, sent once. The template
   * (T76) is Navette's own: it runs as a job of its own once the site exists.
   */
  const newSiteInput = (draft: NewSiteDraft, adminPassword: string): NewSiteInput => {
    const { source, template: _template, ...rest } = draft;
    return { ...rest, source: source.kind === 'blank' ? { ...source, admin: { ...source.admin, password: adminPassword } } : source };
  };

  /** Site templates (T76): Settings › Templates and New Site › Start from. */
  const templateBackend = () => {
    if (!opts.backends.templates) throw new NavetteError('TEMPLATES_UNAVAILABLE', 'Site templates are not available here.');
    return opts.backends.templates;
  };
  const templates = new TemplatesService({ backend: templateBackend, hostCommandPath: () => hostTools.dirs() });

  /**
   * Queue the template on a site New Site just created (job kind `site.template`, the site's job key): called by the
   * creation job itself, so it runs right after it and before anything else queued on the site. Core's
   * applyTemplate (real) gets main's host command PATH as `extraPath`, read when the job starts. T117: the repository
   * URL's credentials (its password, or a token given as its username, which core does not know is one) are the job's
   * secrets before core runs (masked in every log line, progress and error message, so in the saved log), and are
   * redacted from its result and error details (step details and reasons quote the repository).
   */
  const queueTemplate = (site: Site, template: SiteTemplate, choice: NewSiteTemplateChoice, createJobId: string): JobSnapshot => {
    const backend = templateBackend();
    const meta: TemplateJobMeta = {
      siteId: site.id,
      templateId: template.id,
      templateName: template.name,
      themeSlug: choice.slug,
      themeName: choice.name,
      createJobId,
      copyPlugins: template.copyPlugins,
      copyMuPlugins: template.copyMuPlugins,
      gitMode: template.gitMode,
      commands: template.commands.map((argv) => formatCommandLine(argv)),
      activateTheme: template.activate.theme,
      activatePlugins: [...template.activate.plugins],
      // T115: the result card's "Left to do" and notes, also when the job fails (TEMPLATE_STEP_FAILED carries neither).
      ...(template.notes?.trim() ? { notes: template.notes } : {}),
      ...(template.manualSteps?.length ? { manualSteps: [...template.manualSteps] } : {}),
    };
    const secrets = repoUrlSecrets(template.repo.url);
    const job = hub.run(
      {
        kind: TEMPLATE_JOB_KIND,
        title: `${site.name}: ${template.name} template`,
        meta: { ...meta, action: 'template' },
        exclusiveKey: siteJobKey(site.id),
        ...(secrets.length ? { secrets } : {}),
      },
      async (ctx) => {
        const extraPath = usableExtraPath(await hostTools.dirs());
        return redactingRepoSecrets(template.repo.url, () => backend.apply(site, template, { slug: choice.slug, name: choice.name }, ctx, { extraPath }));
      },
    );
    // A new theme (and maybe its activation): what WordPress says about the site is stale either way.
    void job.done.then(() => refreshThemeAfterDbImport(site.id).catch(() => undefined));
    return job.snapshot();
  };

  /** Core's plan without the site (the renderer has it): main keeps the plan under `id`. */
  const runtimePlanView = (id: string, plan: RuntimeChangePlan): RuntimeChangePlanView => {
    const { site: _site, ...rest } = plan;
    return { ...rest, id, revertSteps: revertSteps(plan), ...(opts.backends.kind === 'demo' ? { demo: true } : {}) };
  };

  /** The site still has the runtime / URL the plan starts from (no other change landed since). */
  const sameAsPlanned = (site: Site, from: RuntimeEndpoint): boolean =>
    site.runtime.php === from.php &&
    site.runtime.webserver === from.webserver &&
    site.runtime.database.type === from.database.type &&
    site.runtime.database.version === from.database.version &&
    hostnameOf(site.localUrl) === hostnameOf(from.localUrl);

  /** After a runtime edit or its revert: the registry may have changed (core), and the runtime did. */
  const afterRuntimeEdit = async (siteId: string): Promise<void> => {
    wpInfo.forget(siteId); // its home URL may have changed
    events.emit({ type: 'sites-changed' });
    const fresh = await registry.getSite(siteId);
    if (fresh) setStatus(siteId, await runtime.status(await shown(fresh)).catch(() => ({ state: 'unknown' as const })));
  };

  /** Start (or restart) a site inside a job: Start / Stop's, and the database actions' start first (T147). */
  const bootSite = async (site: Site, ctx: JobContext, action: 'start' | 'restart' = 'start'): Promise<RuntimeSiteStatus> => {
    // This start makes what WordPress said before stale (T80); the running state it reports is not another start.
    wpInfo.markStart(site.id);
    startingSites.add(site.id);
    try {
      const status = action === 'start' ? await runtime.start(site, ctx) : await runtime.restart(site, ctx);
      setStatus(site.id, status);
      // T117: started again, the site has a DDEV project again: an earlier delete's record no longer holds.
      await deleteProgress.clear(site.id).catch(() => undefined);
      return status;
    } finally {
      startingSites.delete(site.id);
    }
  };

  const runtimeJob = async (siteId: string, action: 'start' | 'stop' | 'restart'): Promise<JobSnapshot> => {
    const raw = await requireSite(siteId);
    if (action !== 'stop') await requireSetUp(raw);
    const site = await shown(raw);
    const verb = { start: 'Start', stop: 'Stop', restart: 'Restart' }[action];
    const job = hub.run(
      {
        kind: `runtime.${action}`,
        title: `${verb} ${site.name}`,
        meta: { siteId: site.id, action },
        exclusiveKey: siteJobKey(site.id),
      },
      async (ctx) => {
        if (action === 'stop') {
          await runtime.stop(site, ctx);
          // A runtime with onStatus pushed the stopped state before its stop resolved (T79), and the
          // refresh once this job ends checks every state again: asking DDEV here too would be a third read.
          const pushed = statuses.get(site.id);
          const status = unsubscribeStatus && pushed?.state === 'stopped' ? pushed : await runtime.status(site);
          if (status !== pushed) setStatus(site.id, status);
          return { state: status.state };
        }
        const status = await bootSite(site, ctx, action);
        return { state: status.state, url: status.url };
      },
    );
    // A failed start leaves the runtime in an unknown state: refresh it.
    void job.done.then(async (snap) => {
      if (snap.status !== 'succeeded') setStatus(site.id, await runtime.status(site).catch(() => ({ state: 'unknown' as const })));
      // Running again: WordPress can say which Site Icon it has (T58).
      else if (action !== 'stop') await refreshSiteIcon(site.id, { live: true }).catch(() => undefined);
    });
    return job.snapshot();
  };

  /** What the site's Start/Stop offers now (row context menu): its setup, runtime state and active jobs, as the renderer reads them. */
  const siteRuntimeToggle = async (raw: Site): Promise<RuntimeToggle> => {
    const setupState = await setup.state(raw).catch(() => undefined);
    const status = statuses.get(raw.id) ?? (await runtime.status(await shown(raw)).catch(() => undefined));
    return runtimeToggle({ setup: setupState, state: status?.state, jobs: activeSiteJobs(hub.list(), raw.id) });
  };

  /** A Start/Stop menu item, clicked: only if the site still offers it (nothing else started meanwhile). */
  const runtimeFromMenu = async (raw: Site, action: 'start' | 'stop'): Promise<void> => {
    const now = await siteRuntimeToggle(raw);
    if (now.kind !== action || now.blockedBy) return;
    await runtimeJob(raw.id, action);
  };

  /**
   * Active theme: WordPress when the site runs (real engine only; the answer is cached on the site
   * so a stopped site keeps it), else the cache, else the folder heuristic. Read-only on the site.
   */
  const activeTheme = async (site: Site, maxAgeMs = 0): Promise<ActiveTheme | undefined> => {
    const last = themes.get(site.id);
    if (last && maxAgeMs > 0 && now() - last.at <= maxAgeMs) return last.theme;
    const status = statuses.get(site.id) ?? (await runtime.status(site).catch(() => undefined));
    const target = status?.state === 'running' ? runtime.localTarget?.(site) : undefined;
    const theme = target ? await themeFromWordPress(site, target) : await detectActiveTheme(site);
    const cache = themeCacheEntry(theme);
    if (cache && !sameThemeCache(cache, site.theme)) await registry.updateSite(site.id, { theme: cache }).catch(() => undefined);
    themes.set(site.id, { theme, at: now() });
    return theme;
  };

  /**
   * The running site's active theme from WordPress's shared answer (T80): core resolves the folders from
   * the names it gave, like a cached answer. A theme folder that is missing falls back to the site's own
   * cache, then the guess; an unusable answer to the per-option commands (before T80).
   */
  const themeFromWordPress = async (site: Site, target: LocalTarget): Promise<ActiveTheme | undefined> => {
    const read = await wpInfo.get(site, target);
    if (read.kind === 'fallback') return detectActiveTheme(site, target);
    const named = read.kind === 'ok' ? wpThemeOf(read.info) : undefined;
    if (read.kind === 'ok' && named) {
      const theme = await detectActiveTheme({ ...site, theme: { ...named, detectedAt: new Date(read.at).toISOString() } });
      if (theme?.source === 'wp-cli' && theme.slug === named.stylesheet) return theme;
    }
    return detectActiveTheme(site);
  };

  /** The running site's Site Icon file (relative to uploads) from the same answer; throws when WordPress could not be asked. */
  const wpSiteIconOf = async (site: Site, target: LocalTarget): Promise<string | null> => {
    const read = await wpInfo.get(site, target);
    if (read.kind === 'ok') return read.info.siteIconFile;
    if (read.kind === 'fallback') return wpSiteIconFile(target);
    throw read.error instanceof Error ? read.error : new Error('WordPress could not be asked');
  };

  const themeInfo = async (site: Site, maxAgeMs = 0): Promise<SiteThemeInfo> => {
    const [theme, s] = await Promise.all([activeTheme(site, maxAgeMs), settings.get()]);
    const terminal = shell.terminals().find((t) => t.id === s.terminal) ?? { id: s.terminal, name: s.terminal, installed: false };
    if (!theme) return { siteId: site.id, terminal };
    const folder = (f: { slug: string; name?: string; path: string }) => ({ slug: f.slug, path: f.path, ...(f.name ? { name: f.name } : {}) });
    return {
      siteId: site.id,
      terminal,
      theme: {
        ...folder(theme),
        source: theme.source,
        ...(theme.detectedAt ? { detectedAt: theme.detectedAt } : {}),
        ...(theme.parent ? { parent: folder(theme.parent) } : {}),
        launch: themeLaunch(theme.path, site.root, s.claudeCommand),
      },
    };
  };

  /**
   * A pull that imported the database replaced wp_options (`stylesheet` / `template`): the cached
   * answer may be stale. Ask WordPress again, ignoring the cache; without a fresh answer (engine
   * cannot reach WordPress) drop the cache rather than keep a value that predates the import.
   */
  const refreshThemeAfterDbImport = async (siteId: string): Promise<void> => {
    themes.delete(siteId);
    wpInfo.forget(siteId);
    const site = await registry.getSite(siteId);
    if (!site) return;
    const { theme: _stale, ...uncached } = site;
    const theme = await activeTheme(uncached);
    if (site.theme && theme?.source !== 'wp-cli') await registry.updateSite(site.id, { theme: undefined });
    events.emit({ type: 'theme-changed', info: await themeInfo((await registry.getSite(siteId)) ?? site, THEME_REUSE_MS) });
  };

  /** Run `task` after the site's previous icon lookup (if any) has ended. */
  const queueIcon = <T>(siteId: string, task: () => Promise<T>): Promise<T> => {
    const next = (iconQueue.get(siteId) ?? Promise.resolve()).catch(() => undefined).then(task);
    iconQueue.set(siteId, next);
    void next
      .finally(() => {
        if (iconQueue.get(siteId) === next) iconQueue.delete(siteId);
      })
      .catch(() => undefined);
    return next;
  };

  /**
   * Look the site's icon up again and update the cache (T58). `live` (after a start, Refresh Site Icon):
   * the runtime status is asked for when unknown, so WordPress gives its Site Icon when the site runs.
   * Otherwise (first display) only the runtime status main already knows. Read-only on the site; WP-CLI
   * read-only commands only.
   */
  const refreshSiteIcon = (siteId: string, how: { live: boolean; manual?: boolean }): Promise<void> =>
    queueIcon(siteId, async () => {
      const site = await registry.getSite(siteId);
      if (!site || !(await loadSettings()).showSiteIcons) return;
      // Refresh Site Icon asks WordPress again (T80), whatever it said since the last start.
      if (how.manual) wpInfo.forget(site.id);
      const status = how.live ? (statuses.get(site.id) ?? (await runtime.status(site).catch(() => undefined))) : statuses.get(site.id);
      const target = status?.state === 'running' ? runtime.localTarget?.(site) : undefined;
      // The active theme: asked again only for Refresh Site Icon; otherwise the last detection (the theme
      // card's), else the cached WordPress answer or the folder guess (no WP-CLI call of its own).
      const themeDirs = async (): Promise<string[]> => {
        const theme = how.manual ? await activeTheme(site, THEME_REUSE_MS) : (themes.get(site.id)?.theme ?? (await detectActiveTheme(site)));
        return theme ? [theme.path, ...(theme.parent ? [theme.parent.path] : [])] : [];
      };
      const result = await resolveSiteIcon({
        site,
        themeDirs,
        ...(target ? { wpSiteIcon: () => wpSiteIconOf(site, target) } : {}),
        jpeg: !!opts.siteIconImage,
        ...(opts.siteIconFs ? { fs: opts.siteIconFs } : {}),
      });
      const previous = await icons.entry(site.id);
      let changed = false;
      if (result.wp !== 'found' && result.wp !== 'none' && previous?.source === 'wp-site-icon' && (await icons.isCurrent(previous))) {
        // WordPress could not be asked (stopped, or WP-CLI failed): its last answer still stands.
      } else if (result.icon && SiteIconCache.sameSource(previous, result.icon) && previous && (await icons.isCurrent(previous))) {
        // The same file as last time, unchanged: no need to normalise it again.
      } else {
        const normalised = result.icon ? await normaliseIcon(result.icon, opts.siteIconImage) : undefined;
        if (result.icon && normalised) {
          await icons.put(site.id, result.icon, normalised);
          changed = true;
        } else {
          changed = await icons.remove(site.id);
        }
      }
      iconsLookedUp.add(site.id);
      if (how.live && (changed || how.manual)) {
        events.emit({ type: 'site-icon-changed', siteId: site.id, found: !!(await icons.entry(site.id)), manual: !!how.manual });
      }
    });

  /** `sites.icon`: the cached copy while it is current; looked up again when stale or never looked up since launch. */
  const siteIcon = async (siteId: string): Promise<SiteIconView | null> => {
    const site = await requireSite(siteId);
    if (!(await loadSettings()).showSiteIcons) return null;
    let entry = await icons.entry(site.id);
    if (!entry || !(await icons.isCurrent(entry))) {
      if (entry || !iconsLookedUp.has(site.id)) await refreshSiteIcon(site.id, { live: false });
      entry = await icons.entry(site.id);
    }
    const view = entry ? await icons.view(site.id, entry) : undefined;
    // An unreadable copy (damaged by hand): dropped, so the next refresh or launch makes a new one.
    if (entry && !view) await icons.remove(site.id);
    return view ?? null;
  };

  /** Forget a preview (and let the engine close its SSH session). */
  const dropPlan = (planId: string) => {
    plans.delete(planId);
    void sync.discard?.(planId).catch(() => undefined);
  };

  /** T125: a sheet's preview whose plan ran, was dropped or expired has nothing left to stop. */
  const forgetSettledPreviews = () => {
    for (const [id, p] of previews) if (p.planId && !plans.has(p.planId)) previews.delete(id);
  };

  /** WP Engine API client for a sync of this environment (WP Engine only, when configured). */
  const wpeApiFor = async (env: Environment) => (env.host.type === 'wpengine' ? await wpe.handle().catch(() => undefined) : undefined);

  /**
   * A WP Engine API call as a background job (it may wait for Touch ID; cancellable; the resolved
   * credentials are registered as job secrets). Errors reach the renderer as code + message only.
   */
  const wpeJob = async <R>(kind: 'wpe.test' | 'wpe.installs', title: string, meta: JobMeta, task: (ctx: JobContext) => Promise<R>): Promise<R> => {
    await wpe.requireConfigured(); // before any job: "not connected" is not an activity
    const job = hub.run({ kind, title, meta }, task);
    const snap = await job.done;
    if (snap.status !== 'succeeded' || job.result === undefined) {
      throw wpe.sanitize(new NavetteError(snap.error?.code ?? 'WPE_API_FAILED', snap.error?.message ?? 'The WP Engine API call failed'));
    }
    return job.result;
  };

  /**
   * The WP Engine API's install list for environment suggestions (import, site page) and "Find on WP
   * Engine…" (New Site, Add/Edit Environment), reused for a few minutes with the same credentials: browsing
   * sites or opening the list again must not call the API (and maybe Touch ID) each time. A failed fetch is
   * not kept.
   */
  const INSTALLS_REUSE_MS = 5 * 60_000;
  let installsCache: { key: string; at: number; installs: Promise<WpeInstall[]> } | undefined;
  const suggestInstalls = async (): Promise<WpeInstall[]> => {
    await wpe.requireConfigured();
    // References and email (not secret): other credentials, other list.
    const key = (await wpe.handle())?.key ?? '';
    if (installsCache && installsCache.key === key && now() - installsCache.at <= INSTALLS_REUSE_MS) return installsCache.installs;
    const entry = {
      key,
      at: now(),
      installs: wpeJob('wpe.installs', 'List WP Engine installs', { action: 'wpe-installs' }, (ctx) => wpe.rawInstalls(ctx)),
    };
    installsCache = entry;
    entry.installs.catch(() => {
      if (installsCache === entry) installsCache = undefined;
    });
    return entry.installs;
  };

  /** A missing or failing API never blocks anything: its error becomes a status (code + sanitized message). */
  const suggestStatus = (err: unknown): WpeSuggestStatus => {
    const e = wpe.sanitize(err);
    return e.code === WPE_NOT_CONFIGURED ? { state: 'not-configured' } : { state: 'failed', code: e.code ?? 'WPE_API_FAILED', message: e.message };
  };

  const updater = new UpdateController({
    currentVersion: opts.app.version,
    ...(opts.updates?.adapter ? { adapter: opts.updates.adapter } : {}),
    ...(opts.updates?.disabledReasons ? { disabledReasons: opts.updates.disabledReasons } : {}),
    ...(opts.updates?.log ? { log: opts.updates.log } : {}),
    runningJobs: () => hub.list(),
    onStatus: (status) => events.emit({ type: 'update-status', status }),
  });
  // "Restart to Update" is refused while a sync, deploy, setup or runtime job runs.
  events.on((e) => {
    if (e.type === 'job-added' || e.type === 'job-updated') updater.jobsChanged();
  });

  const applySettings = (next: Settings): Settings => {
    updater.setAutoCheck(next.checkForUpdates);
    opts.onSettings?.(next);
    events.emit({ type: 'settings-changed', settings: next });
    return next;
  };

  /** Favorites of sites no longer in the registry are dropped (first settings read, then whenever the site list changes). */
  const pruneFavorites = async (): Promise<void> => {
    const next = await settings.pruneFavorites(async () => (await registry.listSites()).map((s) => s.id));
    if (next) applySettings(next);
  };
  let firstPrune: Promise<void> | undefined;
  const loadSettings = async (): Promise<Settings> => {
    // Best effort: an unreadable registry must not keep the settings (theme, window) from loading.
    await (firstPrune ??= pruneFavorites().catch(() => undefined));
    return settings.get();
  };
  events.on((e) => {
    if (e.type !== 'sites-changed') return;
    void pruneFavorites().catch(() => undefined);
    // Icons of removed sites go too (T58).
    void registry
      .listSites()
      .then((sites) => {
        wpInfo.prune(sites.map((s) => s.id));
        return icons.prune(sites.map((s) => s.id));
      })
      .catch(() => undefined);
  });

  /** Settings › Open sites in → where a site link opens (T64). A browser not detected any more opens in the default, with a notice. */
  const browserRoute = async (choice: SiteBrowserSetting): Promise<BrowserRoute> => {
    if (choice === 'system') return { kind: 'system' };
    const found = await browsers.find(choice);
    return { kind: 'browser', bundleId: choice, name: found?.name ?? knownBrowser(choice)?.name ?? choice, installed: !!found };
  };
  const browserFallback = (name: string) => events.emit({ type: 'browser-fallback', browser: name });

  /** Log In As… (T74): the logins main last listed per site (sites.adminUsers); a `wpAdmin` target's user must be one. */
  const listedAdmins = new Map<string, Set<string>>();
  const requireListedAdmin = (site: Site, user: string | undefined): void => {
    if (user === undefined || listedAdmins.get(site.id)?.has(user)) return;
    throw new NavetteError('ADMIN_LOGIN_USER_UNKNOWN', `${user} is not one of the administrators Navette listed for ${site.name}: choose Log In As… again.`);
  };

  /**
   * WP Admin (T74), in `route`'s browser: a one-time login URL from core when the site can have one (running, set up in
   * Navette; the setting on or a Log In As… user), else /wp-admin/. A login URL that cannot be had opens /wp-admin/ and
   * says why (`wp-admin-fallback`). The login URL is never logged, sent to the renderer or put in an error.
   */
  const openWpAdmin = async (target: Extract<ShellTarget, { kind: 'wpAdmin' }>, route: BrowserRoute): Promise<void> => {
    const raw = await requireSite(target.siteId);
    requireListedAdmin(raw, target.user);
    const site = await shown(raw);
    const [{ wpAdminAutoLogin }, status, setupState, urlContext] = await Promise.all([
      loadSettings(),
      statuses.get(raw.id) ?? runtime.status(site).catch(() => undefined),
      setup.state(raw).catch(() => undefined),
      siteUrlContext(raw),
    ]);
    const decision = await resolveWpAdmin({
      site,
      ...(status ? { status } : {}),
      ...(setupState ? { setup: setupState } : {}),
      autoLogin: wpAdminAutoLogin,
      ...(target.user !== undefined ? { user: target.user } : {}),
      ...(opts.backends.adminLogin ? { backend: opts.backends.adminLogin } : {}),
      checkUrl: (url) => shell.checkUrl(url, raw, urlContext),
    });
    if (decision.kind === 'login') {
      try {
        await shell.openWebUrl(decision.url, route, browserFallback);
      } catch (err) {
        // Never the URL: an opener's error may quote it.
        throw new NavetteError('WP_ADMIN_OPEN_FAILED', `Could not open WP Admin: ${redactLoginToken(err instanceof Error ? err.message : String(err))}`);
      }
      return;
    }
    await shell.openWebUrl(shell.checkUrl(decision.url, raw, urlContext), route, browserFallback);
    if (decision.reason) events.emit({ type: 'wp-admin-fallback', siteId: raw.id, siteName: raw.name, reason: decision.reason });
  };

  /** What a site link may point at: the site's hosts, its runtime's URLs (Mailpit…) and Local's URL hints. */
  const siteUrlContext = async (site: Site): Promise<Pick<ShellContext, 'status' | 'extraUrls'>> => {
    const status = statuses.get(site.id) ?? (await runtime.status(site).catch(() => undefined));
    const hints: SiteHints = await local.hints(site).catch(() => ({}));
    const extraUrls = Object.values(hints)
      .map((h) => h.urlHint)
      .filter((u): u is string => !!u);
    return { ...(status ? { status } : {}), extraUrls };
  };

  const setWpeSuggestionsDismissed = async (siteId: string, dismissed: boolean): Promise<Settings> => {
    await loadSettings();
    const site = await registry.getSite(siteId);
    // Only a site of the registry is hidden; a gone one can still be shown again (pruned anyway).
    if (dismissed && !site) throw new NavetteError('SITE_NOT_FOUND', `No site "${siteId}"`);
    return applySettings(await settings.setWpeSuggestionsDismissed(site?.id ?? siteId, dismissed));
  };

  const setFavorite = async (siteId: string, favorite: boolean): Promise<Settings> => {
    await loadSettings();
    const site = await registry.getSite(siteId);
    // Only a site of the registry becomes a favorite; a gone one can still be removed.
    if (favorite && !site) throw new NavetteError('SITE_NOT_FOUND', `No site "${siteId}"`);
    return applySettings(await settings.setFavorite(site?.id ?? siteId, favorite));
  };

  /** Settings > Connections: Navette's SSH identity (status from the backend, picker in main). */
  const connections = createConnections({
    settings,
    ...(opts.backends.sshIdentity ? { backend: opts.backends.sshIdentity } : {}),
    home,
    ...(opts.chooseFile ? { chooseFile: opts.chooseFile } : {}),
    onChange: applySettings,
  });

  /** T147: Export Database…, Import Database…, Take Snapshot. */
  const database = createDatabaseActions({
    hub,
    backend: opts.backends.database,
    choose: opts.chooseDatabaseFile,
    requireSite,
    requireSetUp,
    shown,
    status: (site) => runtime.status(site),
    start: (site, ctx) => bootSite(site, ctx),
    afterStart: (siteId, started) => {
      void (async () => {
        const site = await registry.getSite(siteId);
        if (!site) return;
        // A failed start leaves the runtime in an unknown state; a start that worked may show a new Site Icon (T58).
        if (!started) setStatus(siteId, await runtime.status(await shown(site)).catch(() => ({ state: 'unknown' as const })));
        else await refreshSiteIcon(siteId, { live: true });
      })().catch(() => undefined);
    },
    afterImport: (siteId) => void refreshThemeAfterDbImport(siteId).catch(() => undefined),
    home,
    now,
    ttlMs: planTtl,
  });

  const service: NavetteServiceHost = {
    registry,
    hub,
    database,
    updater,
    runtimeStates: {
      refresh: () => {
        if (!refreshThrottle.take()) return false;
        refreshRuntime();
        return true;
      },
      invalidate: () => {
        stateAnswer.invalidate();
        healthAnswer.invalidate();
      },
    },
    hostCommandPath: () => hostTools.dirs(),
    onEvent: (listener) => events.on(listener),
    dispose: () => {
      unsubscribeStatus?.();
      updater.dispose();
      return Promise.all([jobLogs.flush(), sync.dispose?.()]).then(() => undefined);
    },

    app: {
      info: async () => {
        const offer = await whatsNew.current();
        return {
          ...opts.app,
          backend: opts.backends.kind,
          dataDir: opts.dataDir,
          registryPath: registry.filePath,
          localDataDir: opts.local.dataDir,
          ...(offer ? { whatsNew: offer } : {}),
        };
      },
      dismissWhatsNew: async () => {
        applySettings(await whatsNew.dismiss());
      },
    },

    settings: {
      get: loadSettings,
      update: async (patch) => applySettings(await settings.update(patch)),
      editors: () => Promise.resolve(shell.editors()),
      terminals: () => Promise.resolve(shell.terminals()),
      // Detected again each time Settings opens (read-only); names and icons only, never a path.
      browsers: () => browsers.choices(),
      // T94: Node and npm in the host command PATH (display strings only); `readAgain` asks the login shell again.
      hostTools: (o) => hostTools.view(o?.readAgain ? { readAgain: true } : {}),
      chooseSitesRoot: async () => {
        const current = await settings.get();
        if (!opts.chooseFolder) throw new NavetteError('DIALOG_UNAVAILABLE', 'No folder picker in this context.');
        const picked = await opts.chooseFolder({ title: 'Choose the Sites Folder', defaultPath: expandHome(current.sitesRoot, home) });
        if (!picked) return current;
        const dir = path.resolve(picked);
        // Never inside a site (Local's folder or a copy) nor Local's own data.
        const sites = await registry.listSites();
        const inside = sites.find((site) => isPathInside(dir, site.root) || isPathInside(dir, adoptedFrom(site)?.localRoot ?? site.root));
        if (inside) throw new NavetteError('SITES_ROOT_INVALID', `The sites folder can’t be inside ${inside.name}’s folder.`);
        if (isPathInside(dir, opts.local.dataDir)) throw new NavetteError('SITES_ROOT_INVALID', 'The sites folder can’t be inside Local’s data.');
        // Stored as ~/… when inside the home folder.
        return applySettings(await settings.setSitesRoot(tildify(dir, home)));
      },
      resetSitesRoot: async () => applySettings(await settings.setSitesRoot(DEFAULT_SETTINGS.sitesRoot)),
      setFavorite,
      setWpeSuggestionsDismissed,
    },

    wpengine: {
      status: () => wpe.status(),
      saveRefs: (input) => wpe.saveRefs(input),
      saveKeychain: async (input) => {
        try {
          return await wpe.saveKeychain(input);
        } catch (err) {
          throw wpe.sanitize(err); // `security` failures: never echo what was typed
        }
      },
      setEmail: (email) => wpe.setEmail(email),
      remove: async () => {
        try {
          return await wpe.remove();
        } catch (err) {
          throw wpe.sanitize(err);
        }
      },
      test: () => wpeJob('wpe.test', 'Test WP Engine API connection', { action: 'wpe-test' }, (ctx) => wpe.test(ctx)),
      // "Linked to" is read from the registry on every call; only the API's list is reused.
      listInstalls: async () => installChoices(await registry.listSites(), await suggestInstalls()),
      suggest: async (siteId) => {
        const site = await requireSite(siteId);
        // Suggestions are for sites without environments: no API call for the others.
        if (site.environments.length > 0) return { siteId: site.id, status: { state: 'ok' }, suggestions: [] };
        try {
          const installs = await suggestInstalls();
          return { siteId: site.id, status: { state: 'ok' }, suggestions: suggestWpeEnvironments(wpeSuggestSiteFromSite(site), installs) };
        } catch (err) {
          return { siteId: site.id, status: suggestStatus(err), suggestions: [] };
        }
      },
      primaryDomains: async (siteId) => {
        const site = await requireSite(siteId);
        const ownInstalls = new Set(site.environments.flatMap((e) => (e.host.type === 'wpengine' && e.host.install ? [e.host.install] : [])));
        if (ownInstalls.size === 0) return {}; // no WP Engine install on this site: no API call
        try {
          const found = await suggestInstalls();
          const out: Record<string, string> = {};
          for (const i of found) {
            const domain = ownInstalls.has(i.name) ? i.primaryDomain ?? i.cname : undefined;
            if (domain) out[i.name] = domain;
          }
          return out;
        } catch {
          return {}; // not configured, or the API failed: skip this source silently
        }
      },
    },

    connections,

    environments: {
      testSftp: async (siteId, draft, testOpts = {}) => sftp.test(await requireSite(siteId), draft, testOpts),
      trustSftpHostKey: async (siteId, target, trustOpts) => {
        // IPC requires the flag; the service checks it too (other callers: CLI-like tests).
        if (trustOpts?.confirmed !== true) throw new NavetteError('CONFIRMATION_REQUIRED', 'Confirm that you trust the new host key first.');
        return sftp.trust(await requireSite(siteId), target);
      },
      saveSftpPassword: (input) => sftp.savePassword(input),
      testFtp: async (siteId, draft, testOpts = {}) => ftp.test(await requireSite(siteId), draft, testOpts),
      trustFtpCertificate: async (siteId, target, trustOpts) => {
        // IPC requires the flag; the service checks it too (other callers: CLI-like tests).
        if (trustOpts?.confirmed !== true) throw new NavetteError('CONFIRMATION_REQUIRED', 'Confirm that you trust this certificate first.');
        return ftp.trust(await requireSite(siteId), target);
      },
      saveFtpPassword: (input) => ftp.savePassword(input),
      // T109: a local file read per SFTP/FTP environment (never a connection); best effort per environment.
      bridgeLeftovers: async (siteId) => {
        const site = await requireSite(siteId);
        const out: Record<string, BridgeLeftoversView> = {};
        if (!sync.bridgeLeftovers) return out;
        const bridged = site.environments.filter((e) => e.host.type === 'sftp' || e.host.type === 'ftp');
        await Promise.all(
          bridged.map(async (env) => {
            const view = bridgeLeftoversView(await sync.bridgeLeftovers!(env).catch(() => []));
            if (view) out[env.id] = view;
          }),
        );
        return out;
      },
    },

    sites: {
      list: async () =>
        (await Promise.all((await registry.listSites()).filter((s) => !hiddenByDemo(s.id)).map(shown))).sort((a, b) =>
          a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }),
        ),
      get: async (id) => shown(await requireSite(id)),
      update: async (id, patch: SiteUpdate) => {
        const site = await requireSite(id);
        // SFTP and FTP hosts: https public URL, safe root, plain FTP only opted in (protected: confirmed for this
        // server, T127), a password reference main can vouch for (before anything is written).
        for (const { env, before } of storedEnvironments(site, patch)) {
          assertSftpEnvironment(env, before);
          assertFtpEnvironment(env, before, { plainFtpConfirmed: patch.plainFtpConfirmed === true });
        }
        const sitesBefore = await registry.listSites();
        const keychainBefore = { sftp: navetteSftpAccounts(sitesBefore), ftp: navetteFtpAccounts(sitesBefore) };
        if (patch.name !== undefined) await registry.updateSite(site.id, { name: patch.name });
        for (const envId of patch.removeEnvironments ?? []) await registry.removeEnvironment(site.id, envId);
        for (const u of patch.updateEnvironments ?? []) await registry.updateEnvironment(site.id, u.id, u.patch);
        for (const e of patch.addEnvironments ?? []) await registry.addEnvironment(site.id, e);
        // A Keychain password Navette wrote that no environment of any site uses any more is deleted, not orphaned.
        const sitesAfter = await registry.listSites();
        await sftp.collectKeychain(keychainBefore.sftp, navetteSftpAccounts(sitesAfter));
        await ftp.collectKeychain(keychainBefore.ftp, navetteFtpAccounts(sitesAfter));
        events.emit({ type: 'sites-changed' });
        return requireSite(site.id);
      },
      hints: async (id) => local.hints(await requireSite(id)),
      theme: async (id) => themeInfo(await requireSite(id)),
      icon: siteIcon,
      showMenu: async (id) => {
        const site = await requireSite(id);
        if (!opts.popupMenu) throw new NavetteError('MENU_UNAVAILABLE', 'No context menu here.');
        const { favoriteSites, showSiteIcons } = await loadSettings();
        const favorite = favoriteSites.includes(site.id);
        // A fixed list: nothing from the renderer but the site id. Start or Stop from the site's state in main (T57).
        const toggle = await siteRuntimeToggle(site);
        const runtimeItems: ContextMenuItem[] =
          toggle.kind === 'none'
            ? []
            : [
                toggle.kind === 'busy'
                  ? { id: 'runtime-busy', label: `${toggle.verb}…`, enabled: false, click: () => undefined }
                  : {
                      id: toggle.kind === 'stop' ? 'runtime-stop' : 'runtime-start',
                      label: toggle.kind === 'stop' ? 'Stop' : 'Start',
                      enabled: !toggle.blockedBy,
                      click: () => void runtimeFromMenu(site, toggle.kind).catch(() => undefined),
                    },
                { id: 'separator', type: 'separator' },
              ];
        // Refresh Site Icon (T58): looks the icon up again (asking WordPress when the site runs); hidden while site icons are off.
        const iconItems: ContextMenuItem[] = showSiteIcons
          ? [
              { id: 'separator', type: 'separator' },
              { id: 'site-icon-refresh', label: 'Refresh Site Icon', click: () => void refreshSiteIcon(site.id, { live: true, manual: true }).catch(() => undefined) },
            ]
          : [];
        // Delete Site… / Remove from Navette… (T72): opens its sheet in the window (main sends the command with the site id).
        const deleteItems = await deleteSiteItems(site);
        // Log In As… (T74): its sheet lists the administrators.
        const loginItems = await loginAsItems(site);
        opts.popupMenu([
          ...runtimeItems,
          ...loginItems,
          {
            id: favorite ? 'favorite-remove' : 'favorite-add',
            label: favorite ? 'Remove from Favorites' : 'Add to Favorites',
            click: () => void setFavorite(site.id, !favorite).catch(() => undefined),
          },
          ...iconItems,
          ...deleteItems,
        ]);
      },

      adminUsers: async (id) => {
        const raw = await requireSite(id);
        const backend = opts.backends.adminLogin;
        if (!backend) throw new NavetteError('ADMIN_LOGIN_UNAVAILABLE', 'Log In As… is not available here.');
        const users = await backend.users(await shown(raw), {});
        listedAdmins.set(raw.id, new Set(users.map((u) => u.login)));
        // Logins and display names only: the emails stay in main.
        return users.map(({ login, displayName }): WpAdminUser => ({ login, displayName }));
      },

      newChoices: async () => {
        const choices = await newSiteBackend().choices();
        return { ...choices, defaults: { php: DEFAULT_PHP, webserver: 'nginx-fpm', database: { ...DEFAULT_DB } } };
      },

      planNew: async (draft) => {
        const backend = newSiteBackend();
        const root = await sitesRoot();
        const raw = await backend.plan(newSiteInput(draft, PLAN_PASSWORD_PLACEHOLDER), { sitesRoot: root, registry });
        // T76: the template the site starts from (read from the store now and again at create; nothing cloned here).
        let plan = raw;
        let templatePlan: NewSitePlanView['template'];
        if (draft.template) {
          const t = await templates.get(draft.template.id);
          if (!t) plan = { ...raw, blockers: [...raw.blockers, `the template "${draft.template.id}" no longer exists: choose another one`] };
          else {
            const view = templateView(t);
            templatePlan = {
              id: t.id,
              name: t.name,
              repo: view.repo.url,
              ...(t.repo.branch ? { branch: t.repo.branch } : {}),
              themePath: t.themePath,
              slug: draft.template.slug,
              themeName: draft.template.name,
              themeDir: path.join(raw.docroot, 'wp-content', 'themes', draft.template.slug),
              steps: templateSteps(),
              // T117: what it will run, and the hash Create sends back (the template that runs is this one).
              commands: t.commands.map((argv) => formatCommandLine(argv)),
              hash: templates.contentHash(t),
            };
          }
        }
        for (const [id, p] of newSitePlans) if (p.expiresAt < now()) newSitePlans.delete(id);
        // The sheet plans again while the user types: keep only the most recent previews.
        while (newSitePlans.size >= 50) newSitePlans.delete(newSitePlans.keys().next().value!);
        const id = newId('nsplan');
        newSitePlans.set(id, { plan, draft, sitesRoot: root, expiresAt: now() + planTtl, ...(templatePlan ? { templateHash: templatePlan.hash } : {}) });
        const view: NewSitePlanView = { ...plan, id, ...(opts.backends.kind === 'demo' ? { demo: true } : {}), ...(templatePlan ? { template: templatePlan } : {}) };
        return view;
      },

      create: async (planId, createOpts = {}) => {
        const backend = newSiteBackend();
        const entry = newSitePlans.get(planId);
        if (!entry) throw new NavetteError('PLAN_NOT_FOUND', 'This preview is no longer available. Check the new site again.');
        if (entry.expiresAt < now()) {
          newSitePlans.delete(planId);
          throw new NavetteError('PLAN_EXPIRED', 'This preview is out of date. Check the new site again.');
        }
        const { plan, draft } = entry;
        if (plan.blockers.length) throw new NavetteError('SITE_CREATE_BLOCKED', `This site cannot be created: ${plan.blockers.join('; ')}`);
        const password = createOpts.adminPassword;
        if (draft.source.kind === 'blank' && !password) throw new NavetteError('SITE_CREATE_BAD_INPUT', 'Enter the WordPress admin password.');
        if (draft.source.kind === 'environment' && password !== undefined) {
          throw new NavetteError('SITE_CREATE_BAD_INPUT', 'A copy of an environment keeps its own WordPress users: it takes no admin password.');
        }
        // T76: the template as stored now (refused before anything is created when it was removed meanwhile).
        const choice = draft.template;
        const template = choice ? await templates.require(choice.id) : undefined;
        // T117: exactly the template the preview showed (its hash, sent back), unchanged in the store since.
        if (template && (!entry.templateHash || createOpts.templateHash !== entry.templateHash || templates.contentHash(template) !== entry.templateHash)) {
          newSitePlans.delete(planId);
          throw new NavetteError('TEMPLATE_CHANGED', 'The template changed since the preview: preview again.');
        }
        newSitePlans.delete(planId); // single use
        const input = newSiteInput(draft, password ?? '');
        const { sshIdentity } = await settings.get();
        const job = hub.run(
          {
            kind: 'site.create',
            title: plan.source.kind === 'environment' ? `Create ${plan.name} from ${plan.source.envName}` : `Create ${plan.name}`,
            // siteName / siteSlug: the saved log names the site even when a failed creation removed it (T70).
            meta: {
              siteId: plan.siteId,
              action: 'create',
              source: plan.source.kind,
              planId,
              siteName: plan.name,
              siteSlug: plan.slug,
              ...(template ? { templateId: template.id, templateName: template.name } : {}),
            },
            exclusiveKey: siteJobKey(plan.siteId),
            // Registered before the job starts: masked in every log line, step and error.
            ...(password ? { secrets: [password] } : {}),
          },
          // Core adds the site to the registry only after success; a failure removes what it created.
          async (ctx) => {
            const result = await backend.create(plan, input, ctx, { registry, sitesRoot: entry.sitesRoot, sshIdentity });
            if (!template || !choice) return result;
            // The site exists and works from here on: its template is a job of its own (queued before this one ends).
            let outcome: NewSiteTemplateOutcome;
            try {
              outcome = { templateJobId: queueTemplate(result.site, template, choice, ctx.jobId).id };
              ctx.info(`the ${template.name} template is applied next (its own job)`);
            } catch (err) {
              outcome = { templateError: serializeError(err) };
              ctx.warn(`the ${template.name} template could not be queued: ${err instanceof Error ? err.message : String(err)}`);
            }
            return { ...result, ...outcome };
          },
        );
        void job.done.then(async (snap) => {
          events.emit({ type: 'sites-changed' });
          if (snap.status !== 'succeeded') return;
          const site = await registry.getSite(plan.siteId);
          if (site) setStatus(site.id, await runtime.status(await shown(site)).catch(() => ({ state: 'unknown' as const })));
        });
        return job.snapshot();
      },

      addSuggestedEnvironments: async (siteId, choice) => {
        const site = await requireSite(siteId);
        assertNoEnvironments(site);
        let installs: WpeInstall[];
        try {
          installs = await suggestInstalls();
        } catch (err) {
          throw wpe.sanitize(err);
        }
        // Built here from the suggestions computed now: the renderer only names the installs.
        const envs = suggestedEnvironments(site, suggestWpeEnvironments(wpeSuggestSiteFromSite(site), installs), choice);
        for (const env of envs) await registry.addEnvironment(site.id, env);
        events.emit({ type: 'sites-changed' });
        return requireSite(site.id);
      },

      deletePlan: async (id): Promise<DeleteSitePlanView> => {
        // As shown: the folder a set-up site runs from, and the Local copy it came from.
        const site = await shown(await requireSite(id));
        const { mode, removeReason, unknownReason } = await deleteMode(site);
        const backend = deleteBackend();
        const busy = activeSiteJobs(hub.list(), site.id)[0]?.title;
        let root = site.root;
        let refusal: DeleteSitePlanView['refusal'];
        if (mode === 'unknown') refusal = { rule: 'setup-unknown', message: unknownReason! };
        if (mode === 'delete') {
          if (!backend) refusal = { rule: 'unavailable', message: 'Deleting a site is not available here.' };
          else if (!backend.simulated) {
            // The folder rules now (read-only); the job checks them again, and DDEV's project, before any change.
            try {
              const input = await folderGuardInput(site, await deleteFolderContext(), backend);
              root = input.realRoot;
              refusal = checkTrashFolder(input);
            } catch (err) {
              refusal = { rule: err instanceof NavetteError ? err.code : 'unreadable', message: err instanceof Error ? err.message : String(err) };
            }
          }
        }
        const resume = await deleteResume(site, mode, root);
        // T117: Try Again needs the folder the earlier attempt checked (the job checks again); Remove from Navette does not.
        if (resume && mode === 'delete' && !refusal && backend && !backend.simulated) {
          const r = resume.record;
          const now = root === r.realRoot ? await backend.folderIdentity(root).catch(() => undefined) : undefined;
          if (root !== r.realRoot || now === undefined || now !== r.folderIdentity) {
            refusal = {
              rule: 'root-changed',
              message: `${root} is no longer the folder the delete started with (moved or replaced meanwhile), so Navette does not move it to the Trash. Remove from Navette leaves it where it is.`,
            };
          }
        }
        return {
          siteId: site.id,
          siteName: site.name,
          mode,
          steps: mode === 'unknown' ? [] : deleteSteps(mode),
          root,
          ...(removeReason ? { removeReason } : {}),
          ...(site.importedFrom?.localRoot ? { copiedFrom: site.importedFrom.localRoot } : {}),
          ...(refusal ? { refusal } : {}),
          ...(busy ? { busy } : {}),
          ...(opts.backends.deleteSite?.simulated ? { demo: true } : {}),
          ...(resume ? { resume: resume.view } : {}),
        };
      },

      delete: async (id, { confirmName, action }) => {
        const site = await requireSite(id);
        if (!deleteNameConfirmed(site.name, confirmName)) {
          throw new NavetteError('CONFIRMATION_REQUIRED', `Type the site’s name, “${site.name}”, to confirm.`);
        }
        const { mode, unknownReason } = await deleteMode(site);
        if (mode === 'unknown') throw new NavetteError('DELETE_REFUSED', `${unknownReason} Nothing was deleted.`, { details: { rule: 'setup-unknown' } });
        // T117: Remove from Navette for a set-up site, only once a delete got past `ddev delete` (its record; the job asks DDEV again).
        const afterDelete = action === 'remove' && mode === 'delete';
        const removeBackend = opts.backends.deleteSite;
        if (afterDelete && (!removeBackend || !(await deleteProgress.get(site.id).catch(() => undefined)))) {
          throw new NavetteError('DELETE_REFUSED', `${site.name} is set up in Navette: Delete Site exports its database and removes its DDEV project first. Nothing was changed.`, {
            details: { rule: 'no-progress' },
          });
        }
        const backend = deleteBackend();
        if (mode === 'delete' && !afterDelete && !backend) throw new NavetteError('DELETE_UNAVAILABLE', 'Deleting a site is not available here.');
        const runAs = afterDelete ? 'remove' : mode;
        // Checked right before the job is queued (no await in between), so no other job of the site slips in.
        const busy = activeSiteJobs(hub.list(), site.id)[0];
        if (busy) throw new NavetteError('SITE_BUSY', `Wait for “${busy.title}” to finish.`);
        const job = hub.run(
          {
            kind: DELETE_SITE_JOB_KIND,
            title: runAs === 'delete' ? `Delete ${site.name}` : `Remove ${site.name} from Navette`,
            // The name and slug outlive the registry entry (saved log, Activity).
            meta: { siteId: site.id, action: runAs, siteName: site.name, siteSlug: site.slug },
            exclusiveKey: siteJobKey(site.id),
          },
          async (ctx) => {
            // The site as it is now: nothing else changed it since the sheet asked (the lock keeps others out from here).
            const fresh = await shown(await requireSite(site.id));
            const current = await deleteMode(fresh);
            if (current.mode === 'unknown') throw new NavetteError('DELETE_REFUSED', `${current.unknownReason} Nothing was deleted.`, { details: { rule: 'setup-unknown' } });
            if (current.mode !== mode) {
              throw new NavetteError('DELETE_REFUSED', `${fresh.name} changed since the sheet opened (set up or not). Nothing was deleted.`);
            }
            if (afterDelete) return removeAfterDeleteFlow(fresh, ctx, { backend: removeBackend!, forget: forgetSite, progress: deleteProgress });
            if (mode === 'remove') return removeFromNavetteFlow(fresh, ctx, { forget: forgetSite, simulated: !!opts.backends.deleteSite?.simulated });
            const b = backend!;
            return deleteSiteFlow(fresh, ctx, {
              backend: b,
              runtime,
              // Simulated (demo): no folder is checked nor moved.
              guardInput: async (s) => (b.simulated ? undefined : folderGuardInput(s, await deleteFolderContext(), b)),
              trash: (folder) => (opts.trashItem ? opts.trashItem(folder) : Promise.reject(new Error('no Trash here'))),
              forget: forgetSite,
              progress: deleteProgress,
              now: () => new Date(now()),
            });
          },
        );
        void job.done.then(async (snap) => {
          // Gone (or hidden), or still there after a failure: the list, states and statuses again.
          events.emit({ type: 'sites-changed' });
          stateAnswer.invalidate();
          if (snap.status === 'succeeded') {
            statuses.delete(site.id);
            themes.delete(site.id);
            wpInfo.forget(site.id);
            return;
          }
          const fresh = await registry.getSite(site.id);
          if (fresh) setStatus(site.id, await runtime.status(await shown(fresh)).catch(() => ({ state: 'unknown' as const })));
        });
        return job.snapshot();
      },
    },

    import: {
      planLocal: async () => {
        lastImportPlan = await local.plan(await registry.listSites());
        return lastImportPlan;
      },
      wpeSuggestions: async () => {
        const base = lastImportPlan ?? (lastImportPlan = await local.plan(await registry.listSites()));
        // Only sites Local gave no environment get suggestions: no API call when there is none.
        if (!base.items.some(wantsWpeSuggestions)) return { status: { state: 'ok' } };
        let installs: WpeInstall[];
        try {
          installs = await suggestInstalls();
        } catch (err) {
          return { status: suggestStatus(err) };
        }
        lastImportPlan = await local.plan(await registry.listSites(), installs);
        return { status: { state: 'ok' }, plan: lastImportPlan };
      },
      applyLocal: async (selectedIds, choices = []): Promise<ImportApplyResult> => {
        const plan = lastImportPlan ?? (await local.plan(await registry.listSites()));
        const unknown = selectedIds.filter((id) => !plan.items.some((i) => i.localSiteId === id));
        if (unknown.length) throw new NavetteError('IMPORT_UNKNOWN_SITE', `Not in the import plan: ${unknown.join(', ')}`);
        // Chosen WP Engine suggestions become planned environments (only ones this plan offered).
        const items = selectedImportItems(plan, selectedIds, choices);
        const result = await applyLocalImportPlan({ ...plan, items }, registry);
        lastImportPlan = undefined;
        if (result.created.length) events.emit({ type: 'sites-changed' });
        return {
          created: result.created,
          skipped: result.skipped.map((s) => ({ localSiteId: s.item.localSiteId, slug: s.item.site.slug, reason: s.reason })),
        };
      },
    },

    setup: {
      states: async () => {
        const out: SetupStateMap = {};
        await Promise.all(
          (await registry.listSites()).map(async (site) => {
            const state: SiteSetupState | undefined = await setup.state(site).catch(() => undefined);
            if (state) out[site.id] = state;
          }),
        );
        return out;
      },
      plan: async (siteId, o: SetupOptions = {}) => {
        const site = await requireSite(siteId);
        return setup.plan(site, {
          sitesRoot: await sitesRoot(),
          localDir: opts.local.dataDir,
          ...(o.folderName ? { folderName: o.folderName } : {}),
          ...(o.dbSource ? { dbSource: o.dbSource } : {}),
        });
      },
      run: async (siteId, o: SetupOptions = {}) => {
        const site = await requireSite(siteId);
        const root = await sitesRoot();
        const job = hub.run(
          {
            kind: 'site.adopt',
            title: o.reimport ? `Re-import ${site.name} database from Local` : `Set up ${site.name} in Navette`,
            meta: { siteId: site.id, action: 'adopt', reimport: !!o.reimport },
            exclusiveKey: siteJobKey(site.id),
          },
          // Core updates the registry (root, docroot, localUrl, importedFrom) after the rewrite step.
          (ctx) =>
            setup.adopt(site, ctx, {
              sitesRoot: root,
              localDir: opts.local.dataDir,
              registry,
              ...(o.folderName ? { folderName: o.folderName } : {}),
              ...(o.dbSource ? { dbSource: o.dbSource } : {}),
              ...(o.reimport ? { reimport: true } : {}),
            }),
        );
        void job.done.then(async (snap) => {
          // The site may now run from its copy: reload sites, setup states and the runtime status.
          events.emit({ type: 'sites-changed' });
          const fresh = await registry.getSite(site.id);
          if (fresh) setStatus(site.id, await runtime.status(await shown(fresh)).catch(() => ({ state: 'unknown' as const })));
          if (snap.status === 'succeeded') await refreshThemeAfterDbImport(site.id).catch(() => undefined);
        });
        return job.snapshot();
      },
    },

    runtime: {
      health: () => healthAnswer.get(),
      // A copy: callers (the menu-bar item) keep and update theirs.
      statusAll: async () => ({ ...(await stateAnswer.get()) }),
      start: (siteId) => runtimeJob(siteId, 'start'),
      stop: (siteId) => runtimeJob(siteId, 'stop'),
      restart: (siteId) => runtimeJob(siteId, 'restart'),

      choices: async (siteId) => {
        const site = await shown(await requireSite(siteId));
        const choices = await runtimeEdit().choices(site);
        return { ...choices, siteId: site.id, defaultHostname: defaultLocalHostname(site.slug), currentHostname: hostnameOf(site.localUrl) };
      },

      planChange: async (siteId, change) => {
        const site = await shown(await requireSite(siteId));
        const plan = await runtimeEdit().plan(site, change);
        for (const [id, p] of runtimePlans) if (p.expiresAt < now()) runtimePlans.delete(id);
        // The sheet re-plans while the user picks: keep only the most recent previews.
        while (runtimePlans.size >= 50) runtimePlans.delete(runtimePlans.keys().next().value!);
        const id = newId('rtplan');
        runtimePlans.set(id, { plan, expiresAt: now() + planTtl });
        return runtimePlanView(id, plan);
      },

      applyChange: async (siteId, planId) => {
        const backend = runtimeEdit();
        const entry = runtimePlans.get(planId);
        if (!entry || entry.plan.siteId !== siteId) throw new NavetteError('PLAN_NOT_FOUND', 'This preview is no longer available. Check the change again.');
        if (entry.expiresAt < now()) {
          runtimePlans.delete(planId);
          throw new NavetteError('PLAN_EXPIRED', 'This preview is out of date. Check the change again.');
        }
        const { plan } = entry;
        if (plan.blockers.length) throw new NavetteError('RUNTIME_CHANGE_BLOCKED', `This change cannot run: ${plan.blockers.join('; ')}`);
        const site = await shown(await requireSite(siteId));
        if (!sameAsPlanned(site, plan.from)) {
          runtimePlans.delete(planId);
          throw new NavetteError('PLAN_EXPIRED', `${site.name} changed since this preview. Check the change again.`);
        }
        runtimePlans.delete(planId); // single use
        const job = hub.run(
          {
            kind: RUNTIME_JOB_KIND,
            title: `${site.name}: ${describeRuntimeChange(plan)}`,
            meta: { siteId: site.id, action: 'runtime-change', change: plan.change, planId },
            exclusiveKey: siteJobKey(site.id),
          },
          // Core snapshots first and updates site.runtime / site.localUrl itself once verified.
          (ctx) => backend.apply(plan, ctx, { registry }),
        );
        void job.done.then(async (snap) => {
          // A failed (or stopped) change after the snapshot can be reverted while the app runs.
          const snapshot = snap.status === 'succeeded' ? undefined : restorableSnapshot(snap.error);
          if (snapshot) runtimeReverts.set(planId, { plan, snapshot });
          await afterRuntimeEdit(site.id);
        });
        return job.snapshot();
      },

      revertChange: async (siteId, planId) => {
        const backend = runtimeEdit();
        const entry = runtimeReverts.get(planId);
        if (!entry || entry.plan.siteId !== siteId) {
          throw new NavetteError('RUNTIME_NO_SNAPSHOT', 'Nothing to restore for this change: Navette keeps the snapshot of a failed change only while the app runs.');
        }
        const running = entry.jobId ? hub.manager.get(entry.jobId) : undefined;
        if (running && hub.isActive(running.snapshot())) return running.snapshot();
        const site = await shown(await requireSite(siteId));
        const { plan, snapshot } = entry;
        const job = hub.run(
          {
            kind: RUNTIME_JOB_KIND,
            title: `${site.name}: revert ${describeRuntimeChange(plan)}`,
            meta: { siteId: site.id, action: 'runtime-revert', change: plan.change, planId, snapshot, revert: true },
            exclusiveKey: siteJobKey(site.id),
          },
          (ctx) => backend.revert(plan, snapshot, ctx, { registry }),
        );
        entry.jobId = job.id;
        void job.done.then(async (snap) => {
          if (snap.status === 'succeeded') runtimeReverts.delete(planId);
          await afterRuntimeEdit(site.id);
        });
        return job.snapshot();
      },
    },

    sync: {
      plan: async (request: SyncRequest, planOpts: SyncPlanOptions = {}) => {
        // T125: known before anything is awaited, so a cancel the sheet sends right after its request finds it.
        const previewId = planOpts.previewId;
        const preview: SheetPreview | undefined = previewId ? { stopped: false } : undefined;
        if (previewId && preview) {
          forgetSettledPreviews();
          previews.set(previewId, preview);
        }
        try {
          const site = await requireSite(request.siteId);
          const env = requireEnv(site, request.envId);
          if (environmentNeedsInstall(env)) {
            throw new NavetteError('ENV_NEEDS_INSTALL', `Set the WP Engine install name for ${env.name} first.`);
          }
          // Demo only: Local's log hint stands in for the remote home URL (the real engine probes it).
          const hints: SiteHints = await local.hints(site).catch(() => ({}));
          const remoteUrlHint = env.url ?? hints[env.id]?.urlHint;
          const wpeApi = await wpeApiFor(env);
          const { sshIdentity } = await settings.get();
          // Stopped while main read the site: nothing is queued.
          if (preview?.stopped) throw new CancelledError('Cancelled by user');
          const job = hub.run(
            {
              kind: 'sync.plan',
              title: `Preview ${request.direction} ${request.direction === 'pull' ? 'from' : 'to'} ${env.name}`,
              meta: { siteId: site.id, envId: env.id, action: 'plan', direction: request.direction },
            },
            // The registry: an environment without a URL gets the remote home after a successful sync (T82).
            (ctx) => sync.plan({ request, site, env, ...(remoteUrlHint ? { remoteUrlHint } : {}), ...(wpeApi ? { wpeApi } : {}), sshIdentity, registry }, ctx),
          );
          if (preview) preview.jobId = job.id;
          const snap = await job.done;
          if (snap.status !== 'succeeded' || !job.result) {
            // A changed SFTP host key keeps its fingerprints: the sheet shows them and offers "Trust the New Key";
            // an untrusted or changed FTPS certificate keeps its details and a trust id ("Trust This Certificate…").
            throw ftp.previewError(site, env, snap.error) ?? rendererJobError(snap.error, 'SYNC_PLAN_FAILED', 'Could not build the preview');
          }
          const plan = job.result;
          // Stopped as the engine finished it: the engine forgets it (and its connection), nothing can run it.
          if (preview?.stopped) {
            dropPlan(plan.id);
            throw new CancelledError('Cancelled by user');
          }
          // Never let an engine lower protection: core's rule decides.
          if (requiresConfirmation(request.direction, env)) {
            plan.requiresConfirmation = true;
            plan.confirmationPhrase = confirmationPhrase(site, env);
          }
          for (const [id, p] of plans) if (p.expiresAt < now()) dropPlan(id);
          plans.set(plan.id, { plan, expiresAt: now() + planTtl });
          if (preview) preview.planId = plan.id;
          return plan;
        } catch (err) {
          if (previewId && previews.get(previewId) === preview) previews.delete(previewId);
          throw err;
        }
      },

      execute: async (planId, execOpts) => {
        const entry = plans.get(planId);
        if (!entry) throw new NavetteError('PLAN_NOT_FOUND', 'This preview is no longer available. Build a new one.');
        const plan = entry.plan;
        if (entry.expiresAt < now()) {
          dropPlan(planId);
          throw new NavetteError('PLAN_EXPIRED', 'This preview is out of date. Build a new one.');
        }
        if (plan.blockers.length) {
          throw new NavetteError('SYNC_BLOCKED', `This ${plan.direction} cannot run: ${plan.blockers.join('; ')}`);
        }
        // Re-check protection against the registry as it is now, not as it was at preview time.
        const site = await requireSite(plan.site.id);
        const env = requireEnv(site, plan.env.id);
        if (requiresConfirmation(plan.direction, env)) {
          const phrase = confirmationPhrase(site, env);
          if (execOpts?.confirmation !== phrase) {
            throw new NavetteError('CONFIRMATION_REQUIRED', `Type "${phrase}" to push to ${env.name}.`);
          }
        }
        plans.delete(planId); // single use (the backend forgets it once executed)
        const job = hub.run(
          {
            kind: `sync.${plan.direction}`,
            title:
              plan.direction === 'pull' ? `Pull ${env.name} → Local · ${site.name}` : `Push Local → ${env.name} · ${site.name}`,
            meta: { siteId: site.id, envId: env.id, action: plan.direction, planId },
            exclusiveKey: siteJobKey(site.id),
          },
          (ctx) => sync.execute(plan, ctx, execOpts?.confirmation !== undefined ? { confirmation: execOpts.confirmation } : {}),
        );
        // The engine writes the history entry; the UI reloads it.
        void job.done.then(async (snap) => {
          events.emit({ type: 'history-changed', siteId: site.id });
          // The engine stored the remote home as the environment's URL (T56): the card and the Edit sheet show it now.
          if (snap.status === 'succeeded' && isSyncResult(snap.result) && snap.result.storedEnvUrl) events.emit({ type: 'sites-changed' });
          if (plan.direction === 'pull' && snap.status === 'succeeded' && isSyncResult(snap.result) && snap.result.db) {
            await refreshThemeAfterDbImport(site.id).catch(() => undefined);
          }
        });
        return job.snapshot();
      },

      tables: async (req) => {
        const site = await requireSite(req.siteId);
        const env = requireEnv(site, req.envId);
        const wpeApi = await wpeApiFor(env);
        const { sshIdentity } = await settings.get();
        // A job like any other engine call (it may open the SSH session): hidden in the Activity list.
        const job = hub.run(
          { kind: 'sync.tables', title: `List ${req.direction === 'pull' ? env.name : 'local'} tables`, meta: { siteId: site.id, envId: env.id, action: 'tables' } },
          (ctx) => sync.tables({ site, env, direction: req.direction, ...(wpeApi ? { wpeApi } : {}), sshIdentity, registry }, ctx),
        );
        const snap = await job.done;
        if (snap.status !== 'succeeded' || !job.result) {
          throw ftp.previewError(site, env, snap.error) ?? rendererJobError(snap.error, 'SYNC_TABLES_FAILED', 'Could not list the tables');
        }
        return job.result;
      },

      history: async (siteId) => {
        const site = await requireSite(siteId);
        const fromLocal = await local.history(site).catch(() => []);
        // T168: an entry whose backups cannot be listed keeps its row (without them), never failing the whole history.
        const fromNavette = await Promise.all(
          (await navetteHistory(site)).map(async (h) =>
            historyItem(h, historyEntryKind(h) === 'sync' ? await backupItems(opts.dataDir, h.backups).catch(() => undefined) : undefined),
          ),
        );
        return [...fromNavette, ...fromLocal].sort((a, b) => b.at.localeCompare(a.at)).slice(0, HISTORY_LIMIT);
      },

      discard: (planId) => {
        const known = plans.has(planId);
        if (known) dropPlan(planId);
        return Promise.resolve(known);
      },

      // T123: the site's ignore list (.navette-ignore in its local docroot). No absolute path either way.
      ignoreList: async (siteId) => {
        const { site, backend } = await ignoreTarget(siteId);
        return ignoreView(await backend.ignoreList(site));
      },

      ignoreAdd: async (siteId, relPath, opts) => {
        const { site, backend } = await ignoreTarget(siteId, relPath);
        // T127: a top-level path (wp-content/) leaves out all of it from every later pull and push: only once confirmed.
        if (isTopLevelIgnorePath(relPath) && opts?.topLevel !== true) {
          throw new NavetteError(IGNORE_TOP_LEVEL, topLevelIgnoreProblem(relPath), { details: { path: relPath } });
        }
        const { added, line } = await backend.ignoreAdd(site, relPath);
        return { added, line, list: ignoreView(await backend.ignoreList(site)) };
      },

      ignoreRemove: async (siteId, relPath) => {
        const { site, backend } = await ignoreTarget(siteId, relPath);
        const { removed } = await backend.ignoreRemove(site, relPath);
        return { removed, list: ignoreView(await backend.ignoreList(site)) };
      },

      // T141: a history entry id and a backup index from the renderer; the path comes from the site's history, and only
      // a file or folder inside the realpath of <dataDir>/backups is shown (a background launch records it).
      revealBackup: async (siteId, historyId, index) => {
        const site = await requireSite(siteId);
        const entry = (await navetteHistory(site)).find((h) => h.id === historyId && historyEntryKind(h) === 'sync');
        opts.shell.revealInFinder(await revealableBackup(opts.dataDir, entry, index));
      },

      // T125: only what the sheet asked for under this id; any other job is cancelled through jobs.cancel.
      cancelPlan: (previewId) => {
        const preview = previews.get(previewId);
        if (!preview) return Promise.resolve(false);
        if (preview.planId) {
          // Built by then: dropped, unless it already runs (execute took it out of the store; the run is the user's).
          previews.delete(previewId);
          const waiting = plans.has(preview.planId);
          if (waiting) dropPlan(preview.planId);
          return Promise.resolve(waiting);
        }
        if (preview.stopped) return Promise.resolve(false);
        preview.stopped = true;
        // The engine sees the job's signal: core's transports stop, the backend lets go of the connection.
        if (preview.jobId) hub.cancel(preview.jobId);
        return Promise.resolve(true);
      },
    },

    // T142: a site's backups (core's inventory). Ids only from the renderer: Reveal looks the item up in a fresh
    // inventory and goes through T141's guard; Show Backups Folder shows <dataDir>/backups/<slug>, creating nothing.
    backups: {
      list: async (siteId) => siteBackups(await shown(await requireSite(siteId))),

      reveal: async (siteId, itemId) => {
        const inventory = await siteBackups(await shown(await requireSite(siteId)));
        opts.shell.revealInFinder(await revealableItem(opts.dataDir, inventory.items.find((i) => i.id === itemId)));
      },

      showFolder: async (siteId) => {
        const site = await requireSite(siteId);
        backupsBackend();
        // Revealed (selected in Navette's backups folder): a background launch records it, never shows Finder.
        opts.shell.revealInFinder(await siteBackupsFolder(opts.dataDir, site.slug));
      },
    },

    deploy: {
      detect: async (siteId): Promise<CodeDeployDetection> => {
        const backend = deployBackend();
        const site = await shown(await requireSite(siteId));
        const warnings: string[] = [];
        const candidates = await backend.detect(site, { onWarning: (w) => warnings.push(w) });
        return { siteId: site.id, candidates, warnings, ...(opts.backends.kind === 'demo' ? { demo: true } : {}) };
      },

      plan: async (siteId, envId): Promise<DeployPlanView> => {
        const backend = deployBackend();
        const raw = await requireSite(siteId);
        // A Local import deploys from its copy only (git fetch writes into the checkout's .git).
        await requireSetUp(raw);
        const site = await shown(raw);
        const env = requireEnv(site, envId);
        if (!env.codeDeploy) throw new NavetteError('DEPLOY_NOT_CONFIGURED', `${env.name} has no code deploy settings: set them in the environment first.`);
        const job = hub.run(
          { kind: DEPLOY_PLAN_JOB_KIND, title: `Check the deploy to ${env.name}`, meta: { siteId: site.id, envId: env.id, action: 'deploy-plan' } },
          (ctx) => backend.plan(site, env, ctx),
        );
        const snap = await job.done;
        if (snap.status !== 'succeeded' || !job.result) {
          throw new NavetteError(snap.error?.code ?? 'DEPLOY_PLAN_FAILED', snap.error?.message ?? 'Could not check the deploy', {
            ...(snap.error?.details ? { details: snap.error.details } : {}),
          });
        }
        const plan = job.result;
        // Never let an engine lower protection: core's rule decides (same as a push).
        if (requiresConfirmation('push', env)) {
          plan.requiresConfirmation = true;
          plan.confirmationPhrase = confirmationPhrase(site, env);
        }
        for (const [id, p] of deployPlans) if (p.expiresAt < now()) deployPlans.delete(id);
        while (deployPlans.size >= 20) deployPlans.delete(deployPlans.keys().next().value!);
        const id = newId('dplan');
        deployPlans.set(id, { plan, expiresAt: now() + planTtl });
        return { ...plan, id, envName: env.name, ...(opts.backends.kind === 'demo' ? { demo: true } : {}) };
      },

      run: async (planId, runOpts = {}) => {
        const backend = deployBackend();
        const entry = deployPlans.get(planId);
        if (!entry) throw new NavetteError('PLAN_NOT_FOUND', 'This deploy check is no longer available. Check the deploy again.');
        if (entry.expiresAt < now()) {
          deployPlans.delete(planId);
          throw new NavetteError('PLAN_EXPIRED', 'This deploy check is out of date. Check the deploy again.');
        }
        const { plan } = entry;
        // A redeploy only of what the plan offered (sha and branch from the plan, never from the renderer).
        const redeploy = runOpts.redeploy === true ? plan.redeploy : undefined;
        if (runOpts.redeploy === true && !redeploy?.available) {
          throw new NavetteError(
            'DEPLOY_REDEPLOY_UNAVAILABLE',
            redeploy ? `Can’t redeploy: ${redeploy.message}` : 'This deploy check offers no redeploy. Check the deploy again.',
            { details: { reason: redeploy?.reason ?? 'unsupported' } },
          );
        }
        if (plan.blockers.length) {
          const code = plan.behind > 0 ? 'DEPLOY_NOT_FAST_FORWARD' : plan.blockers.every((b) => b.startsWith(GH_PROBLEM_PREFIX)) ? 'DEPLOY_GH_UNAVAILABLE' : 'DEPLOY_BLOCKED';
          throw new NavetteError(code, `This deploy cannot run: ${plan.blockers.join('; ')}`);
        }
        // Re-checked against the registry as it is now, not as it was when the plan was built.
        const raw = await requireSite(plan.siteId);
        await requireSetUp(raw);
        const site = await shown(raw);
        const env = requireEnv(site, plan.envId);
        const cd = env.codeDeploy;
        if (!cd || cd.branch !== plan.branch) {
          deployPlans.delete(planId);
          throw new NavetteError('PLAN_EXPIRED', `The code deploy settings of ${env.name} changed since this check. Check the deploy again.`);
        }
        if (requiresConfirmation('push', env)) {
          const phrase = confirmationPhrase(site, env);
          if (runOpts.confirmation?.trim() !== phrase) throw new NavetteError('CONFIRMATION_REQUIRED', `Type "${phrase}" to deploy to ${env.name}.`);
        }
        deployPlans.delete(planId); // single use
        // 'redeploy': the workflow started again on the commit already on GitHub.
        const mode = redeploy?.available ? 'redeploy' : 'push';
        const job = hub.run(
          {
            kind: DEPLOY_JOB_KIND,
            title: `${mode === 'redeploy' ? 'Redeploy' : 'Deploy'} ${plan.branch} to ${env.name} · ${site.name}`,
            meta: {
              siteId: site.id,
              envId: env.id,
              action: 'deploy',
              mode,
              planId,
              repo: plan.repo,
              branch: plan.branch,
              sha: redeploy?.available ? redeploy.sha : plan.localSha,
            },
            exclusiveKey: siteJobKey(site.id),
          },
          // Core re-checks protection, the settings (and for a redeploy, local == GitHub) against this live site / environment.
          (ctx) =>
            backend.deploy(plan, ctx, {
              site,
              env,
              ...(runOpts.confirmation !== undefined ? { confirmation: runOpts.confirmation } : {}),
              ...(mode === 'redeploy' ? { redeploy: true as const } : {}),
            }),
        );
        // The engine writes the deploy's history entry; the UI reloads it (and the runs list).
        void job.done.then(() => events.emit({ type: 'history-changed', siteId: site.id }));
        return job.snapshot();
      },

      runs: async (siteId): Promise<SiteDeployRuns> => {
        const backend = deployBackend();
        const site = await shown(await requireSite(siteId));
        const envs = await Promise.all(
          site.environments
            .filter((env) => env.codeDeploy)
            .map(async (env) => {
              const repo = env.codeDeploy!.repo;
              const result = await backend.runs(site, env, { limit: DEPLOY_RUNS_DEFAULT_LIMIT }).catch((err: unknown) => {
                const e = serializeError(err);
                return { runs: [], error: { code: e.code ?? 'DEPLOY_RUNS_FAILED', message: e.message } };
              });
              // Only runs of the environment's repository, with a URL main checked (or computed).
              const runs = result.runs.flatMap((run) => {
                const url = githubRunUrl(run.url, repo) ?? computedRunUrl(repo, run.id);
                return url ? [{ ...run, url }] : [];
              });
              listedRuns.set(`${site.id}\0${env.id}`, new Map(runs.map((r) => [r.id, { url: r.url, repo }])));
              return { envId: env.id, envName: env.name, runs, ...(result.error ? { error: result.error } : {}) };
            }),
        );
        return { siteId: site.id, envs, ...(opts.backends.kind === 'demo' ? { demo: true } : {}) };
      },
    },

    jobs: {
      list: () => Promise.resolve(hub.list()),
      subscribe: () => Promise.resolve(hub.replay()),
      events: (jobId, sinceSeq) => Promise.resolve(hub.events(jobId, sinceSeq)),
      cancel: (jobId) => Promise.resolve(hub.cancel(jobId)),
    },

    templates: {
      list: () => templates.list(),
      save: (draft) => templates.save(draft),
      remove: (id) => templates.remove(id),
      check: (draft) => templates.check(draft),
    },

    logs: jobLogsService({
      store: jobLogs,
      revealInFinder: (file) => opts.shell.revealInFinder(file),
      writeClipboard: (text) => {
        if (!opts.clipboard) throw new NavetteError('CLIPBOARD_UNAVAILABLE', 'The clipboard is not available.');
        return opts.clipboard.writeText(text);
      },
    }),

    siteUpdates: {
      // T78: core's cache, read only (nothing runs, nothing connects); a cache that cannot be read counts as none.
      cached: async (siteId) => {
        const site = await shown(await requireSite(siteId));
        return (await opts.backends.updates?.cached(site).catch(() => undefined)) ?? null;
      },

      overview: async () => {
        const backend = opts.backends.updates;
        const out: Record<string, UpdatesReport> = {};
        if (!backend) return out;
        const sites = (await registry.listSites()).filter((s) => !hiddenByDemo(s.id));
        await Promise.all(
          sites.map(async (raw) => {
            const report = await backend.cached(await shown(raw)).catch(() => undefined);
            if (report) out[raw.id] = report;
          }),
        );
        return out;
      },

      check: async (siteId) => {
        const backend = opts.backends.updates;
        if (!backend) throw new NavetteError('UPDATES_UNAVAILABLE', 'Checking for updates is not available here.');
        const raw = await requireSite(siteId);
        // One check per site at a time: a second click shows the one under way.
        const running = hub.list().find((j) => j.kind === SITE_UPDATES_JOB_KIND && j.meta?.siteId === raw.id && hub.isActive(j));
        if (running) return running;
        const site = await shown(raw);
        // A Local import not set up yet runs nothing from Local's folder: its local location is "not running" without asking DDEV.
        const localRunnable = !site.importedFrom?.localDomain || (await setup.state(site).catch(() => undefined)) === 'set-up';
        // The sync path's SSH identity (core adds Navette's SFTP host key and FTPS certificate pins in the real backend).
        const { sshIdentity } = await settings.get();
        const job = hub.run(
          {
            kind: SITE_UPDATES_JOB_KIND,
            title: `${site.name}: check for updates`,
            meta: { siteId: site.id, action: 'updates' },
            exclusiveKey: siteJobKey(site.id),
          },
          (ctx) => backend.report(site, ctx, { sshIdentity, localRunnable }),
        );
        return job.snapshot();
      },
    },

    update: {
      status: () => Promise.resolve(updater.status()),
      check: () => updater.check(),
      restart: () => Promise.resolve().then(() => updater.restart()),
    },

    shell: {
      open: async (target) => {
        const s = await settings.get();
        if (target.kind === 'dataDir' || target.kind === 'vendorSite' || target.kind === 'releasePage' || target.kind === 'toolDownload') {
          await shell.open(target, { editorPreference: s.editor, dataDir: opts.dataDir });
          return;
        }
        if (target.kind === 'wpAdmin') {
          // T74: main builds the URL (one-time login, or /wp-admin/), in the browser of Settings › Open sites in.
          await openWpAdmin(target, await browserRoute(s.siteBrowser));
          return;
        }
        const site = await requireSite(target.siteId);
        if (target.kind === 'localOriginal') {
          // Computed here from the site: the renderer sends its id only.
          const from = adoptedFrom(await shown(site));
          if (!from) throw new NavetteError('SHELL_NO_ORIGINAL', `${site.name} was not copied from Local.`);
          await shell.open(target, { site, localRoot: from.localRoot, editorPreference: s.editor, dataDir: opts.dataDir });
          return;
        }
        if (target.kind === 'actionsRun') {
          // A run of the site's deploy history or of the runs main listed: the URL is computed here, never sent from the renderer.
          const run = await actionsRunUrl(site, target.envId, target.runId);
          if (!run) throw new NavetteError('SHELL_NO_RUN', 'Unknown GitHub Actions run.');
          await shell.open(target, { site, deployRun: run, editorPreference: s.editor, dataDir: opts.dataDir });
          return;
        }
        if (target.kind === 'deployRun') {
          // The URL comes from the deploy job itself (result, error details or log), never from the renderer.
          const snap = hub.manager.get(target.jobId)?.snapshot();
          if (!snap || snap.kind !== DEPLOY_JOB_KIND || snap.meta?.siteId !== site.id) throw new NavetteError('SHELL_NO_RUN', 'Unknown deploy.');
          const repo = typeof snap.meta.repo === 'string' ? snap.meta.repo : '';
          const url = deployRunUrl(snap, hub.events(snap.id), repo);
          if (!url) throw new NavetteError('SHELL_NO_RUN', 'GitHub has not started a run for this deploy yet.');
          await shell.open(target, { site, deployRun: { url, repo }, editorPreference: s.editor, dataDir: opts.dataDir });
          return;
        }
        if (target.kind === 'url') {
          // A site link: in the browser of Settings › Open sites in (T64).
          await shell.open(target, {
            site,
            ...(await siteUrlContext(site)),
            browser: await browserRoute(s.siteBrowser),
            onBrowserFallback: browserFallback,
            editorPreference: s.editor,
            dataDir: opts.dataDir,
          });
          return;
        }
        // The database client needs the DB port, which follows a start by about a second (T79).
        const status = target.kind === 'dbClient' ? await detailedStatus(site) : (statuses.get(site.id) ?? (await runtime.status(site).catch(() => undefined)));
        await shell.open(target, { site, ...(status ? { status } : {}), editorPreference: s.editor, dataDir: opts.dataDir });
      },
      showOpenInMenu: async (target) => {
        if (!opts.popupMenu) throw new NavetteError('MENU_UNAVAILABLE', 'No context menu here.');
        const site = await requireSite(target.siteId);
        let open: (route: BrowserRoute) => () => void;
        if (target.kind === 'wpAdmin') {
          // T74: the URL is built when a browser is picked (a login URL works once, for 60 s).
          requireListedAdmin(site, target.user);
          open = (route) => () => void openWpAdmin(target, route).catch(() => undefined);
        } else {
          // Checked before any menu shows: the clicks open this URL only, in the browser picked (once; the setting is unchanged).
          const url = shell.checkUrl(target.url, site, await siteUrlContext(site));
          open = (route) => () => void shell.openWebUrl(url, route, browserFallback).catch(() => undefined);
        }
        const [installed, systemDefault] = await Promise.all([browsers.list(), browsers.systemDefault()]);
        const browserItems: ContextMenuItem[] = installed.map((b) => ({
          id: `open-in:${b.bundleId}`,
          label: b.name,
          ...(b.icon ? { icon: b.icon } : {}),
          click: open({ kind: 'browser', bundleId: b.bundleId, name: b.name, installed: true }),
        }));
        opts.popupMenu([
          {
            id: 'open-in',
            label: 'Open in',
            submenu: [
              { id: 'open-in-system', label: 'System Default', ...(systemDefault?.icon ? { icon: systemDefault.icon } : {}), click: open({ kind: 'system' }) },
              ...(browserItems.length ? [{ id: 'separator', type: 'separator' } as const, ...browserItems] : []),
            ],
          },
        ]);
      },
      openTheme: async (siteId, { target }) => {
        const site = await requireSite(siteId);
        // Recomputed here (or reused from the view's recent detection): the renderer sends no path or command.
        const info = await themeInfo(site, THEME_REUSE_MS);
        if (!info.theme) throw new NavetteError('THEME_NOT_FOUND', `${site.name} has no theme folder in wp-content/themes.`);
        await shell.openTheme(target, { site, theme: info.theme, terminal: info.terminal.id });
      },
    },
  };
  return service;
}
