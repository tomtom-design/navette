/*
 * Types shared by the main process, the preload bridge and the renderer.
 * Type-only: nothing here may pull Node code into the renderer bundle.
 */
import type {
  BackupInventory,
  DbTableInfo,
  EnvironmentInput,
  EnvironmentPatch,
  InstallCandidate,
  JobEvent,
  JobSnapshot,
  LocalImportPlan,
  RuntimeHealth,
  RuntimeSiteStatus,
  SecurityWarning,
  SerializedError,
  Site,
  SshIdentitySettings,
  SyncDirection,
  SyncPlan,
  SyncRequest,
} from '@navette/core';
import type { AdoptPlan, SetupOptions, SetupStateMap } from './adopt.js';
import type { BrowserChoices, SiteBrowserSetting } from './browsers.js';
import type { CodeDeployDetection, DeployMode, DeployPlanView, DeployRunOptions, SiteDeployRuns } from './deploy.js';
import type { DatabaseImportChoice } from './database.js';
import type { DeleteSiteOptions, DeleteSitePlanView } from './delete-site.js';
import type { HostToolsView } from './host-tools.js';
import type { IgnoreAddOptions, IgnoreAddResult, IgnoreListView, IgnoreRemoveResult } from './ignore-list.js';
import type { NewSiteChoicesView, NewSiteCreateOptions, NewSiteDraft, NewSitePlanView } from './new-site.js';
import type { WhatsNewOffer } from './release-notes.js';
import type { RuntimeChange, RuntimeChangePlanView, RuntimeChoicesView } from './runtime-edit.js';
import type { JobLogCopyResult, JobLogHeader, JobLogView } from './job-logs.js';
import type { WpAdminUser } from './wp-admin.js';
import type { FtpDraft, FtpPasswordInput, FtpPasswordSaved, FtpTestOptions, FtpTestView, FtpTrustResult, FtpTrustTarget } from './ftp.js';
import type { SftpDraft, SftpPasswordInput, SftpPasswordSaved, SftpTestOptions, SftpTestView, SftpTrustResult, SftpTrustTarget } from './sftp.js';
import type { SshIdentityView } from './ssh-identity.js';
import type { SkippedGroup } from './sync-safety.js';
import type { SiteTemplateView, TemplateCheckView, TemplateDraft } from './templates.js';
import type { SiteIconView } from './site-icon.js';
import type { UpdatesReport } from './site-updates.js';
import type { UpdateStatus } from './updates.js';
import type { ImportWpeChoice, ImportWpeSuggestions, WpeSiteSuggestionsView, WpeSuggestionChoice } from './wpe-suggest.js';

export type {
  BackupInventory,
  BackupItem,
  DbTableInfo,
  Environment,
  EnvironmentInput,
  EnvironmentPatch,
  Host,
  InstallCandidate,
  JobEvent,
  JobSnapshot,
  JobStatus,
  LocalImportPlan,
  LocalImportPlanItem,
  LogLevel,
  PlannedEnvironment,
  RuntimeHealth,
  RuntimeSiteStatus,
  RuntimeState,
  SerializedError,
  Site,
  SshIdentitySettings,
  SyncDirection,
  SyncPlan,
  SyncRequest,
  SyncResult,
  FileChange,
  FileChangeCounts,
} from '@navette/core';

// ---------------------------------------------------------------------------
// App / settings
// ---------------------------------------------------------------------------

export type BackendKind = 'demo' | 'real';

/**
 * Core's health answer as main sends it (T148). `homebrew`: whether Homebrew is installed, asked only when a fix is a
 * `brew` command (main looks for the brew binary); absent otherwise.
 */
export type AppHealth = RuntimeHealth & { homebrew?: boolean };

/** Where to get a tool Navette needs (T148): a fixed page main opens (Docker Desktop's download page, brew.sh). */
export type ToolDownload = 'docker-desktop' | 'homebrew';

export interface AppInfo {
  name: string;
  version: string;
  electron: string;
  backend: BackendKind;
  dataDir: string;
  registryPath: string;
  localDataDir: string;
  isDev: boolean;
  /** Set when NAVETTE_SCREENSHOT_DIR drives the window (dev-only capture mode). */
  screenshotMode: boolean;
  /**
   * What's New (T88): what this launch offers, until dismissed (app.dismissWhatsNew). Absent: nothing
   * (same version, a downgrade, background and screenshot launches). Main decides, the renderer shows it.
   */
  whatsNew?: WhatsNewOffer;
}

export type ThemePreference = 'system' | 'light' | 'dark';
export type EditorId = 'vscode' | 'cursor';
export type PerformanceMode = 'none' | 'mutagen';
/** Terminal app for the theme's agent button (Warp only for now). */
export type TerminalId = 'warp';

export interface Settings {
  theme: ThemePreference;
  /** Preferred editor; `auto` picks the first installed one. */
  editor: EditorId | 'auto';
  /** DDEV performance mode for new runtime projects (spike: VirtioFS `none` is the better default). */
  defaultPerformanceMode: PerformanceMode;
  /** Terminal the theme's agent button opens. */
  terminal: TerminalId;
  /** Run in the theme folder when it has no agent teams (`claude` + plain flags only). */
  claudeCommand: string;
  /** Register Navette as a macOS login item (packaged app only; dev just stores the choice). */
  openAtLogin: boolean;
  /**
   * Where "Set Up in Navette" copies Local sites (`~/…` or absolute). Chosen with a folder picker in
   * main only: never part of a renderer patch.
   */
  sitesRoot: string;
  /**
   * Navette's own SSH key (Settings > Connections): `~/…` or absolute paths, absent = core's
   * default. Set in main only (file picker / resets): never part of a renderer patch.
   */
  sshIdentity: SshIdentitySettings;
  /** Check for updates ~30 s after launch and every 6 h (release builds only; manual checks work either way). */
  checkForUpdates: boolean;
  /**
   * Favorite sites (ids), pinned at the top of the sidebar and first in Quick Open. Changed through
   * settings.setFavorite only (main checks the site exists); ids of removed sites are pruned.
   */
  favoriteSites: string[];
  /**
   * Sites whose "Found on WP Engine" card was dismissed (Not Now), by id. Changed through
   * settings.setWpeSuggestionsDismissed only (main checks the site exists); ids of removed sites are pruned.
   */
  dismissedWpeSuggestions: string[];
  /**
   * Show each site's own icon (WordPress Site Icon, apple-touch-icon, favicon) in the site header and
   * Quick Open instead of its initials (T58). Absent from older files: on.
   */
  showSiteIcons: boolean;
  /**
   * Settings › Open sites in (T64): the browser site links open in (Open Site, WP Admin, Mailpit, environment
   * URLs): `system` (the default browser) or a KNOWN_BROWSERS bundle id. Absent from older files: `system`.
   */
  siteBrowser: SiteBrowserSetting;
  /**
   * Settings › General › Notifications (T71): a macOS notification when a pull, push, deploy, setup or new
   * site ends, or a start fails, while no Navette window has focus (see src/main/job-notification.ts).
   * Absent from older files: on.
   */
  notifyBackgroundJobs: boolean;
  /**
   * Settings › General › WP Admin (T74): WP Admin on a running site set up in Navette opens a one-time login URL
   * (main asks core for it), so WordPress asks for no password; off, it opens /wp-admin/. Absent from older files: on.
   */
  wpAdminAutoLogin: boolean;
  /**
   * What's New (T88): the app version last launched and acknowledged (`1.2.3`), null when never recorded
   * (a fresh install, or data from a version before T88). Set by main only (app.dismissWhatsNew, and at
   * a fresh install's first launch); never part of a renderer patch.
   */
  lastSeenVersion: string | null;
}

/**
 * What the renderer may change directly (sitesRoot goes through settings.chooseSitesRoot / resetSitesRoot,
 * favorites through settings.setFavorite, dismissed suggestions through settings.setWpeSuggestionsDismissed,
 * the last seen version through app.dismissWhatsNew).
 */
export type SettingsPatch = Partial<Omit<Settings, 'sitesRoot' | 'sshIdentity' | 'favoriteSites' | 'dismissedWpeSuggestions' | 'lastSeenVersion'>>;

export interface EditorInfo {
  id: EditorId;
  name: string;
  installed: boolean;
}

export interface TerminalInfo {
  id: TerminalId;
  name: string;
  installed: boolean;
}

// ---------------------------------------------------------------------------
// WP Engine API (credentials are references only: values never leave main)
// ---------------------------------------------------------------------------

/** Where the API password lives: a 1Password reference, a Keychain item Navette wrote, or nothing yet. */
export type WpeCredentialSource = 'op' | 'keychain' | 'none';

/** Everything the renderer learns about the stored credentials. Never a secret value. */
export interface WpeCredentialStatus {
  configured: boolean;
  source: WpeCredentialSource;
  /** API user: the plain user id, or its 1Password reference (`op://…`). */
  user?: string;
  /** The password's 1Password reference (source `op` only; a pointer, not the password). */
  passwordRef?: string;
  /** Address WP Engine emails when a backup point is ready (backup points need one). */
  email?: string;
}

/** Save 1Password references (`op://vault/item/field`); validated in main. */
export interface WpeRefsInput {
  /** The plain API user id, or its 1Password reference. */
  user: string;
  /** 1Password reference of the API password. */
  password: string;
  /** Empty or absent: no backup points. */
  notificationEmail?: string;
}

/** Keychain alternative: the password is typed once, sent to main, stored in the login keychain and never sent back. */
export interface WpeKeychainInput {
  /** Plain API user id (the Keychain account name). */
  user: string;
  password: string;
  notificationEmail?: string;
}

export interface WpeTestResult {
  accountCount: number;
}

/** One WP Engine install offered by "Find on WP Engine…" (New Site, Add/Edit Environment). */
export interface WpeInstallChoice {
  name: string;
  environment: 'production' | 'staging' | 'development' | null;
  /** Primary domain, else the WP Engine cname. */
  primaryDomain?: string;
  /** WP Engine site id (groups the production, staging and development installs). */
  siteId?: string;
  /** WP Engine site name. */
  siteName?: string;
  /** `<site name> · <environment name>` of a registered environment already linked to this install. */
  usedBy?: string;
}

// ---------------------------------------------------------------------------
// Sites
// ---------------------------------------------------------------------------

/** Changes applied by `sites.update`, in order: name, removals, updates, additions. */
export interface SiteUpdate {
  name?: string;
  removeEnvironments?: string[];
  updateEnvironments?: Array<{ id: string; patch: EnvironmentPatch }>;
  addEnvironments?: EnvironmentInput[];
  /**
   * T127: "Use Plain FTP" was answered for the server of the protected plain-FTP environment this update writes.
   * Main refuses (FTP_INSECURE) a protected plain-FTP environment for a server its stored one wasn't confirmed for
   * (another host, user or port, a new environment, Protection turned on) without it.
   */
  plainFtpConfirmed?: true;
}

/** DB bridges left on an SFTP/FTP server (T109, core's pendingBridgeLeftovers): the environment card's line. */
export interface BridgeLeftoversView {
  count: number;
  /** Their remote paths, redacted like core's log lines (`/public_html/3f9a….php`), oldest first (at most BRIDGE_LEFTOVER_PATHS_MAX, shared/sync-view.ts). */
  paths: string[];
  /** When the oldest was recorded (ISO). */
  since: string;
}

/** Read-only hints from Local's data for one environment (never applied automatically). */
export interface EnvironmentHints {
  candidates: InstallCandidate[];
  urlHint?: string;
}

/** envId → hints. */
export type SiteHints = Record<string, EnvironmentHints>;

export interface ImportApplyResult {
  created: Site[];
  skipped: Array<{ localSiteId: string; slug: string; reason: string }>;
}

export type RuntimeStatusMap = Record<string, RuntimeSiteStatus>;

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

// Sync: plans and results are core's own types (SyncPlan, SyncResult from @navette/core);
// display helpers live in ./sync-view.ts.

export interface SyncExecuteOptions {
  confirmation?: string;
}

/**
 * T125: `previewId`, a fresh id the Pull/Push sheet picks for each preview it asks for, so that closing it (or Back)
 * while the preview is built stops that preview in main (`sync.cancelPlan`). Without one, nothing can stop it.
 */
export interface SyncPlanOptions {
  previewId?: string;
}

export interface SyncTablesRequest {
  siteId: string;
  envId: string;
  direction: SyncDirection;
}

/**
 * T141: a safety copy a Navette pull or push made before writing anything (core's SyncHistoryEntry.backups, in its
 * order: Reveal in Finder names one by its index, never by its path). Core's kinds: `local-db-snapshot` (a DDEV
 * snapshot, `name`), `local-files` (a .tar.gz) and `remote-db` (a .sql.gz) and `remote-files` (a folder), each a
 * `path` in `<dataDir>/backups/<site>`, and `wpe-backup-point` (`name`: the WP Engine backup point's id).
 */
export interface SyncBackupItem {
  kind: string;
  /** Core's words ("Local database before the pull", "WP Engine backup point of … before the push"). */
  description: string;
  path?: string;
  name?: string;
  /**
   * A backup with a `path`, checked by main when it lists the history: `present` (Reveal in Finder), `missing` (deleted
   * since), `elsewhere` (not inside the realpath of Navette's backups folder: never revealed). Absent: not checked
   * (a finished job's result, just made), or a backup with no file (a snapshot, a backup point).
   */
  state?: 'present' | 'missing' | 'elsewhere';
}

/** One row of a site's sync history: Navette's own syncs (core's history file) and Local's. */
export interface SyncHistoryItem {
  id: string;
  siteId: string;
  envId?: string;
  envName: string;
  direction: SyncDirection;
  /** ISO date. */
  at: string;
  status: 'succeeded' | 'failed' | 'cancelled';
  /** `local`: imported from Local's push/pull history. */
  source: 'navette' | 'local';
  scope?: { files: boolean; db: boolean };
  /**
   * Navette pulls and pushes: the changes the sync skipped because they were not (or no longer) what the preview
   * showed, one group per reason, from core's structured `skipped` (T110), else the "Skipped …" warnings of older entries (T81, shared/sync-safety.ts). Absent: none.
   */
  skipped?: SkippedGroup[];
  /** Core's (engine T120) on a pull or push over plain FTP, failed ones included: the row's red "FTP (not encrypted)" line (T121). */
  securityWarnings?: SecurityWarning[];
  /** T141: a Navette pull or push's backups, in core's order (failed ones keep those they made). Absent: none. */
  backups?: SyncBackupItem[];
  jobId?: string;
  /**
   * `deploy`: a Navette git deploy (its `direction` stays 'push'). `restore` (T173): direction 'pull', a restore of
   * local backups (engine T133: `navette backups restore`, `navette db restore`; the restored pull's environment,
   * `local` when there is none); direction 'push', a push's pre-push backups put back on its environment (engine T136).
   * Never a pull or push. Absent: a pull or push.
   */
  kind?: 'deploy' | 'restore';
  deploy?: {
    mode: DeployMode;
    repo: string;
    branch: string;
    /** The deployed commit. */
    sha: string;
    /** Its GitHub Actions run (opens through the `actionsRun` shell target). */
    runId?: number;
    conclusion?: string | null;
  };
}

// ---------------------------------------------------------------------------
// Jobs / shell
// ---------------------------------------------------------------------------

export interface JobsReplay {
  jobs: JobSnapshot[];
  /** Recent events of every retained job (bounded per job), oldest first. */
  events: JobEvent[];
}

/** What the theme's terminal button launches (computed in main, display only in the renderer). */
export interface ThemeLaunch {
  kind: 'teams' | 'teams-resume' | 'claude';
  /** Button label part: "Teams", "Teams (resume)", "Claude". */
  label: string;
  /** Command typed in the new tab. */
  command: string;
  /** Working directory of the tab (the theme folder, or the folder holding `.teams`). */
  cwd: string;
}

export interface ThemeFolderInfo {
  slug: string;
  /** `Theme Name:` from style.css. */
  name?: string;
  path: string;
}

/** The site's active theme and what its two buttons do. */
export interface SiteThemeInfo {
  siteId: string;
  theme?: ThemeFolderInfo & {
    /** `wp-cli`: WordPress said so (live or cached); `heuristic`: guessed from the theme folders. */
    source: 'wp-cli' | 'heuristic';
    detectedAt?: string;
    parent?: ThemeFolderInfo;
    launch: ThemeLaunch;
  };
  terminal: TerminalInfo;
}

export type ThemeOpenTarget = 'finder' | 'terminal';

/** Everything the renderer may ask the OS to open. Validated against the site in main. */
export type ShellTarget =
  | { kind: 'url'; siteId: string; url: string }
  /**
   * WP Admin (T74): main builds the URL. On a running site set up in Navette, with Settings › General › "Log in to WP
   * Admin automatically" on (or a `user`), a one-time login URL from core; otherwise, or when that fails, /wp-admin/.
   * `user`: "Log In As…", a login of the administrators main last listed for the site (sites.adminUsers).
   */
  | { kind: 'wpAdmin'; siteId: string; user?: string }
  | { kind: 'folder'; siteId: string; path?: string }
  | { kind: 'reveal'; siteId: string; path?: string }
  | { kind: 'editor'; siteId: string; editor?: EditorId }
  | { kind: 'dbClient'; siteId: string }
  /** Reveal the Local folder a set-up site was copied from (path computed in main from the site). */
  | { kind: 'localOriginal'; siteId: string }
  /** The GitHub Actions run of a deploy job (URL computed and checked in main from the job). */
  | { kind: 'deployRun'; siteId: string; jobId: string }
  /**
   * A GitHub Actions run of an environment's deploy workflow, by id: one of the site's deploy history
   * entries or of the runs main last listed for it (URL computed and checked in main).
   */
  | { kind: 'actionsRun'; siteId: string; envId: string; runId: number }
  | { kind: 'dataDir' }
  /** The vendor's website (About Navette): main opens its fixed URL, the renderer sends none. */
  | { kind: 'vendorSite' }
  /**
   * Navette's GitHub releases (T88): a version's release page, or the list. Main builds the URL from its fixed
   * repository and the checked version: the renderer never sends a URL.
   */
  | { kind: 'releasePage'; version?: string }
  /** T148: where to get a tool this Mac lacks (Docker Desktop, Homebrew): main opens its fixed page, the renderer sends none. */
  | { kind: 'toolDownload'; tool: ToolDownload };

/** A site link: Open Site, Mailpit, an environment URL (checked against the site's hosts in main). */
export type SiteUrlTarget = Extract<ShellTarget, { kind: 'url' }>;

/** What "Open in ▸" offers a one-off browser for (T64): a site link, or WP Admin (T74: its URL is main's). */
export type SiteLinkTarget = Extract<ShellTarget, { kind: 'url' | 'wpAdmin' }>;

// ---------------------------------------------------------------------------
// Events pushed main → renderer
// ---------------------------------------------------------------------------

export type MenuCommand =
  | 'quick-open'
  | 'site.new'
  | 'site.toggle'
  | 'site.restart'
  /** Site › Delete Site… (T72): the selected site, or the event's `siteId` (a site's context menu); Remove from Navette… when not set up. */
  | 'site.delete'
  | 'site.pull'
  | 'site.push'
  | 'site.open'
  | 'site.admin'
  | 'site.reveal'
  | 'site.editor'
  /** Site › Toggle Favorite (⌘D): the selected site. */
  | 'site.favorite'
  /** Site › Export Database…, Import Database…, Take Snapshot (T147): the selected site. */
  | 'site.db-export'
  | 'site.db-import'
  | 'site.db-snapshot'
  /** A site's context menu › Log In As… (T74): the event's `siteId`; its administrators, one to open WP Admin as. */
  | 'site.login-as'
  | 'activity.toggle'
  | 'import.local'
  | 'settings.open'
  | 'about.open'
  | 'sidebar.toggle'
  /** Navette › Check for Updates… (main runs the check): Settings › General shows its progress. */
  | 'updates.show'
  /** A job notification was clicked (T71): select the event's `siteId`, open the saved log of its `logJobId`. */
  | 'job.show'
  /** Help › Release Notes (T88): the bundled CHANGELOG.md. */
  | 'release-notes.open'
  /** Window › Site Updates and the menu-bar item's All Sites › Site Updates… (T78): every site's cached updates report. */
  | 'site-updates.overview'
  /** Navette › What's New in vX.Y.Z… (T88): the downloaded update's release notes. */
  | 'update-notes.open';

export type ServiceEvent =
  | { type: 'job-added'; job: JobSnapshot }
  | { type: 'job-updated'; job: JobSnapshot }
  | { type: 'job-events'; events: JobEvent[] }
  | { type: 'runtime-status'; siteId: string; status: RuntimeSiteStatus }
  /** States that changed since main last knew them (a fresh `statusAll`: refresh on focus, after a start/stop…; T68). */
  | { type: 'runtime-statuses'; statuses: RuntimeStatusMap }
  /** Docker / DDEV health changed (a fresh `health`; T68). */
  | { type: 'runtime-health'; health: AppHealth }
  | { type: 'sites-changed' }
  | { type: 'history-changed'; siteId: string }
  /** The active theme was detected again (e.g. after a pull replaced the local database). */
  | { type: 'theme-changed'; info: SiteThemeInfo }
  /**
   * A site's icon was looked up again (after a start, or "Refresh Site Icon": `manual`); the renderer
   * asks `sites.icon` for it. `found`: the site has an icon now.
   */
  | { type: 'site-icon-changed'; siteId: string; found: boolean; manual: boolean }
  | { type: 'settings-changed'; settings: Settings }
  /** A site link opened in the system default because the chosen browser (`browser`, its name) is not installed (T64). */
  | { type: 'browser-fallback'; browser: string }
  /**
   * WP Admin could not log in by itself (T74): /wp-admin/ opened instead; `reason` is the plain reason (never the
   * URL nor its token).
   */
  | { type: 'wp-admin-fallback'; siteId: string; siteName: string; reason: string }
  /** Auto-update state (checks, download progress, ready / restart allowed, errors). */
  | { type: 'update-status'; status: UpdateStatus }
  /** A finished job's log was saved (T70): its Show Log buttons appear. */
  | { type: 'job-log-saved'; log: JobLogHeader };

export type RendererEvent = ServiceEvent | { type: 'menu'; command: MenuCommand; siteId?: string; logJobId?: string };

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/** The app's whole IPC surface. The preload exposes exactly this as `window.navette`. */
export interface NavetteService {
  app: {
    info(): Promise<AppInfo>;
    /** What's New (or the welcome line) dismissed: main records the running version as seen (no argument, T88). */
    dismissWhatsNew(): Promise<void>;
  };
  settings: {
    get(): Promise<Settings>;
    update(patch: SettingsPatch): Promise<Settings>;
    editors(): Promise<EditorInfo[]>;
    terminals(): Promise<TerminalInfo[]>;
    /** Settings › Open sites in (T64): the installed browsers, detected again (read-only), with their icons; no paths. */
    browsers(): Promise<BrowserChoices>;
    /**
     * Settings › Runtime › Node and npm (T94): where node and npm are in the PATH of host commands (the login shell's,
     * read at launch), as display strings. `readAgain` asks the login shell again. Never takes a path.
     */
    hostTools(opts?: { readAgain?: true }): Promise<HostToolsView>;
    /** Folder picker shown by main; resolves with the settings (unchanged when cancelled). */
    chooseSitesRoot(): Promise<Settings>;
    resetSitesRoot(): Promise<Settings>;
    /** Add a site to the favorites (it must be in the registry) or remove it; pushes settings-changed. */
    setFavorite(siteId: string, favorite: boolean): Promise<Settings>;
    /** Hide (Not Now) or show again a site's "Found on WP Engine" card (the site must be in the registry to hide it). */
    setWpeSuggestionsDismissed(siteId: string, dismissed: boolean): Promise<Settings>;
  };
  /** WP Engine API: credentials (references only) and install lookup. No method ever returns a secret value. */
  wpengine: {
    status(): Promise<WpeCredentialStatus>;
    /** Store 1Password references (clears cached secret values). */
    saveRefs(input: WpeRefsInput): Promise<WpeCredentialStatus>;
    /** Write the password to the login keychain and store its `keychain:` reference. */
    saveKeychain(input: WpeKeychainInput): Promise<WpeCredentialStatus>;
    /** Change only the backup-point notification email (`''` removes it). */
    setEmail(email: string): Promise<WpeCredentialStatus>;
    /** Forget the credentials; deletes the Keychain item Navette wrote (source `keychain`). */
    remove(): Promise<WpeCredentialStatus>;
    /** Resolve the secrets in main and call GET /accounts. */
    test(): Promise<WpeTestResult>;
    /**
     * Every install the API user can see ("Find on WP Engine…": New Site, Add/Edit Environment). Reuses the
     * suggestions' installs cache (a few minutes, same credentials); the renderer orders and filters locally.
     */
    listInstalls(): Promise<WpeInstallChoice[]>;
    /**
     * WP Engine sites whose installs probably belong to a site with no environment (computed in main from
     * the API's install list; `[]` for a site that has environments). Never throws for a missing or failing
     * API: `status` says so.
     */
    suggest(siteId: string): Promise<WpeSiteSuggestionsView>;
    /**
     * Install → primary domain, for this site's own WP Engine environments that already have an install
     * name (T55's Site URL inference). Reuses the suggestions' installs cache: never a fresh API call per
     * render. `{}` when the API isn't configured, the lookup failed, or the site has no WP Engine installs.
     */
    primaryDomains(siteId: string): Promise<Record<string, string>>;
  };
  /** Settings > Connections: Navette's SSH identity. Paths are picked or reset in main only. */
  connections: {
    /** Public key and agent socket, found or missing (fingerprint, or the command that exports the key). */
    sshIdentity(): Promise<SshIdentityView>;
    /** File picker shown by main (*.pub only, re-validated); resolves unchanged when cancelled. */
    chooseSshPublicKey(): Promise<SshIdentityView>;
    resetSshPublicKey(): Promise<SshIdentityView>;
    resetSshAgentSocket(): Promise<SshIdentityView>;
  };
  /**
   * SFTP-only and FTP environments: connection test, host key / certificate trust, password to the Keychain. Form values
   * and ids only; a password goes renderer → main once (test or save) and never comes back.
   */
  environments: {
    /** Connect read-only (no remote write; the host key is pinned on first use) and look at the WordPress root. */
    testSftp(siteId: string, draft: SftpDraft, opts?: SftpTestOptions): Promise<SftpTestView>;
    /** Forget the pinned host key (after an explicit confirmation); the next connection trusts the server's current key. */
    trustSftpHostKey(siteId: string, target: SftpTrustTarget, opts: { confirmed: true }): Promise<SftpTrustResult>;
    /** Write the password to the login keychain (service navette.sftp, account <user>@<host>:<port>); returns its reference. */
    saveSftpPassword(input: SftpPasswordInput): Promise<SftpPasswordSaved>;
    /** Connect read-only to an FTP server (nothing written, nothing pinned): TLS state, login, WordPress root. */
    testFtp(siteId: string, draft: FtpDraft, opts?: FtpTestOptions): Promise<FtpTestView>;
    /**
     * Pin the certificate a recent test or preview reported (FTP_TLS_UNTRUSTED), or replace the pinned one
     * (FTP_TLS_PIN_MISMATCH), after an explicit confirmation. Main holds the fingerprint; the renderer sends its id.
     */
    trustFtpCertificate(siteId: string, target: FtpTrustTarget, opts: { confirmed: true }): Promise<FtpTrustResult>;
    /** Write the password to the login keychain (service navette.ftp, account <user>@<host>:<port>); returns its reference. */
    saveFtpPassword(input: FtpPasswordInput): Promise<FtpPasswordSaved>;
    /**
     * T109: envId → the DB bridges an earlier run could not confirm as deleted on that SFTP/FTP environment's server
     * (removed at its next connection). Read from the local record only: never connects. Environments without any are absent.
     */
    bridgeLeftovers(siteId: string): Promise<Record<string, BridgeLeftoversView>>;
  };
  sites: {
    list(): Promise<Site[]>;
    get(id: string): Promise<Site>;
    update(id: string, patch: SiteUpdate): Promise<Site>;
    hints(id: string): Promise<SiteHints>;
    /** Active theme (asks WordPress when the site runs) and what its buttons launch. */
    theme(id: string): Promise<SiteThemeInfo>;
    /**
     * The site's own icon as a data: URL, from main's cache (resolved from the site's files the first
     * time; read-only on the site). `null` when none was found or Settings › Show site icons is off.
     */
    icon(id: string): Promise<SiteIconView | null>;
    /**
     * Sidebar row context menu: main builds it from a fixed item list (Start / Stop, Add to / Remove from
     * Favorites, Refresh Site Icon, Delete Site… or Remove from Navette…) and shows it natively at the pointer;
     * resolves once shown. A click acts in main (Delete Site… sends the `site.delete` command back).
     */
    showMenu(id: string): Promise<void>;
    /**
     * "Log In As…" (T74): the administrators of a running site set up in Navette (WP-CLI, read-only), login and display
     * name only (main drops their emails). Main remembers the logins: a `wpAdmin` target's `user` must be one of them.
     */
    adminUsers(id: string): Promise<WpAdminUser[]>;
    /** New site: PHP / web server / database choices of the installed DDEV, and the defaults. */
    newChoices(): Promise<NewSiteChoicesView>;
    /** New site: read-only plan of a draft (no password, no path); kept in main under its `id`. */
    planNew(draft: NewSiteDraft): Promise<NewSitePlanView>;
    /** New site: queue a planned creation (job kind `site.create`); the admin password is sent here, once. */
    create(planId: string, opts?: NewSiteCreateOptions): Promise<JobSnapshot>;
    /**
     * "Found on WP Engine › Add": add the chosen installs of the site's suggestion as WP Engine environments
     * (production protected). Checked in main against the suggestion it computes again; the site must have
     * no environment.
     */
    addSuggestedEnvironments(siteId: string, choice: WpeSuggestionChoice): Promise<Site>;
    /**
     * Delete Site / Remove from Navette (T72), read-only: the mode (delete a site set up in Navette, else remove
     * it from the list only), the steps, the folder, and a safety rule that refuses the delete, computed in main.
     */
    deletePlan(id: string): Promise<DeleteSitePlanView>;
    /**
     * Queue the delete or the removal (job kind `site.delete`, the site's lock). `confirmName` must be the site's
     * name; main decides the mode and computes every path again.
     */
    delete(id: string, opts: DeleteSiteOptions): Promise<JobSnapshot>;
  };
  import: {
    planLocal(): Promise<LocalImportPlan>;
    /**
     * Ask the WP Engine API for the installs of the last plan's sites without environments: the plan again,
     * with `wpeSuggestions` on those items (kept in main for applyLocal). Never throws for a missing or
     * failing API: `status` says so.
     */
    wpeSuggestions(): Promise<ImportWpeSuggestions>;
    /**
     * `selectedIds` are Local site ids from the last plan; `choices`: installs chosen from its WP Engine
     * suggestions (only offered ones are accepted), added to those sites as environments.
     */
    applyLocal(selectedIds: string[], choices?: ImportWpeChoice[]): Promise<ImportApplyResult>;
  };
  /** "Set Up in Navette": copy a Local site into the sites folder and run it with DDEV. */
  setup: {
    /** Setup state of every site (filesystem only). */
    states(): Promise<SetupStateMap>;
    /** Dry run (read-only). */
    plan(siteId: string, opts?: SetupOptions): Promise<AdoptPlan>;
    /** Queue the adopt job (kind `site.adopt`). */
    run(siteId: string, opts?: SetupOptions): Promise<JobSnapshot>;
  };
  runtime: {
    health(): Promise<AppHealth>;
    statusAll(): Promise<RuntimeStatusMap>;
    start(siteId: string): Promise<JobSnapshot>;
    stop(siteId: string): Promise<JobSnapshot>;
    restart(siteId: string): Promise<JobSnapshot>;
    /** PHP versions, web servers and database versions the installed DDEV supports (runtime edits). */
    choices(siteId: string): Promise<RuntimeChoicesView>;
    /** Read-only plan of a PHP / database / local URL change; kept in main under its `id`. */
    planChange(siteId: string, change: RuntimeChange): Promise<RuntimeChangePlanView>;
    /** Queue a planned change (job kind `site.runtime`): snapshot first, then the change. */
    applyChange(siteId: string, planId: string): Promise<JobSnapshot>;
    /** After a failed change: config back to the plan's `from`, restore the pre-change snapshot (kept in main). */
    revertChange(siteId: string, planId: string): Promise<JobSnapshot>;
  };
  /**
   * T147: the local database of a site set up in Navette (the Site menu's Export Database…, Import Database…, Take
   * Snapshot). Main shows the panels and keeps every path: no method takes one. Each action is a job under the site's
   * key (kinds `db.export`, `db.import`, `db.snapshot`, the CLI's), starting the site first when it isn't running.
   */
  database: {
    /** Save panel in main, then the export job (.sql, or gzipped .sql.gz); null when the panel was cancelled. */
    export(siteId: string): Promise<JobSnapshot | null>;
    /** Open panel in main: the chosen file's name and size, kept in main under `id` until confirmed; null when cancelled. */
    chooseImport(siteId: string): Promise<DatabaseImportChoice | null>;
    /** The confirmed import of a chosen file (single use): a snapshot first, restored when the import fails. */
    import(siteId: string, choiceId: string): Promise<JobSnapshot>;
    /** A snapshot named like the CLI's (`navette-<UTC yyyymmddhhmmss>`). */
    snapshot(siteId: string): Promise<JobSnapshot>;
  };
  sync: {
    plan(request: SyncRequest, opts?: SyncPlanOptions): Promise<SyncPlan>;
    execute(planId: string, opts?: SyncExecuteOptions): Promise<JobSnapshot>;
    tables(request: SyncTablesRequest): Promise<DbTableInfo[]>;
    history(siteId: string): Promise<SyncHistoryItem[]>;
    /** Drop a preview that will not run (frees the engine's SSH session). */
    discard(planId: string): Promise<boolean>;
    /**
     * The site's ignore list (T123, engine T122): the `.navette-ignore` in its local docroot, whose paths every pull and
     * push leaves out. Blank lines and comments are not listed; no absolute path is sent. A site set up in Navette only
     * (a Local import not set up yet: SITE_NOT_SET_UP, Local's folder is never written).
     */
    ignoreList(siteId: string): Promise<IgnoreListView>;
    /**
     * Add a docroot-relative path (a trailing `/` = a folder: what Skip a Folder… sends), as the anchored line
     * `/<path>`. Main checks it is a relative path inside the site; core refuses patterns (IGNORE_PATH_INVALID).
     * T127: a path at the top of the site folder (isTopLevelIgnorePath) only with `{ topLevel: true }`, sent once the
     * user confirmed that every later pull and push leaves it out; else IGNORE_TOP_LEVEL.
     */
    ignoreAdd(siteId: string, relPath: string, opts?: IgnoreAddOptions): Promise<IgnoreAddResult>;
    /** Remove the lines whose rule is that anchored path (with or without the folder slash); comments are kept. */
    ignoreRemove(siteId: string, relPath: string): Promise<IgnoreRemoveResult>;
    /**
     * T125: stop the preview asked for under `previewId` (SyncPlanOptions): its plan job is cancelled (the engine lets go
     * of its connection), or the plan it built meanwhile is dropped. Nothing else: false when there is nothing left
     * to stop (unknown id, a preview that failed or was stopped, a plan already running or discarded).
     */
    cancelPlan(previewId: string): Promise<boolean>;
    /**
     * T141: Reveal in Finder for a backup of a history row: its entry id and the backup's index, never a path. Main
     * reads the path from the site's history and shows only a file or folder inside the realpath of
     * `<dataDir>/backups` (BACKUP_OUTSIDE_BACKUPS otherwise); BACKUP_NOT_FOUND, BACKUP_NOT_A_FILE (a snapshot, a
     * backup point), BACKUP_MISSING (deleted since).
     */
    revealBackup(siteId: string, historyId: string, index: number): Promise<void>;
  };
  /**
   * T142: a site's backups (core's listSiteBackups, CONTRACTS.md#backups-inventory): local database snapshots, archives of
   * local files a pull or restore replaced, copies of the remote database and files a push replaced. Ids only from here.
   */
  backups: {
    /**
     * The site's inventory, newest first, validated in main with core's BackupInventorySchema (BACKUPS_INVALID otherwise).
     * The snapshots are listed through the runtime, read on the host: the site is never started.
     */
    list(siteId: string): Promise<BackupInventory>;
    /**
     * Reveal in Finder for an item of the list, by its id: main finds it in a fresh inventory and shows only a file or
     * folder inside the realpath of `<dataDir>/backups` (T141's guard). BACKUP_NOT_FOUND, BACKUP_NOT_A_FILE (a
     * snapshot), BACKUP_MISSING (gone since), BACKUP_OUTSIDE_BACKUPS.
     */
    reveal(siteId: string, itemId: string): Promise<void>;
    /** Show the site's backups folder (`<dataDir>/backups/<slug>`) in Finder; nothing is created (BACKUP_FOLDER_MISSING). */
    showFolder(siteId: string): Promise<void>;
  };
  /** Git deploy of an environment's code (theme via the WP Engine GitHub Action). No path or command from the renderer. */
  deploy: {
    /** GitHub Action deploys found in the site's git checkouts (read-only), matched to its environments. */
    detect(siteId: string): Promise<CodeDeployDetection>;
    /** Read-only plan (local git, `git fetch`, gh status); kept in main under its `id`. */
    plan(siteId: string, envId: string): Promise<DeployPlanView>;
    /**
     * Queue a planned deploy (job kind `site.deploy`): push (fast-forward only), then follow the run.
     * `redeploy`: start the workflow again on the commit already on GitHub (only when plan.redeploy.available).
     */
    run(planId: string, opts?: DeployRunOptions): Promise<JobSnapshot>;
    /** Recent GitHub Actions runs of each environment deployed with git (read-only; problems per environment, never thrown). */
    runs(siteId: string): Promise<SiteDeployRuns>;
  };
  jobs: {
    list(): Promise<JobSnapshot[]>;
    subscribe(): Promise<JobsReplay>;
    events(jobId: string, sinceSeq?: number): Promise<JobEvent[]>;
    cancel(jobId: string): Promise<boolean>;
  };
  /**
   * Saved job logs (T70): finished syncs, deploys, setups, new sites and runtime jobs, kept across restarts. By job id
   * only: main maps ids to files and never sends a path.
   */
  logs: {
    /** Every saved log's header, newest first. */
    list(): Promise<JobLogHeader[]>;
    /** A job's saved log (its last LOG_READ_MAX_LINES lines); null when there is none (rotated or deleted). */
    read(jobId: string): Promise<JobLogView | null>;
    /** Show the log file in Finder (JOB_LOG_NOT_FOUND when it is gone). */
    reveal(jobId: string): Promise<void>;
    /** Put the whole log on the clipboard, or `selection` (text the user selected in it). */
    copy(jobId: string, opts?: { selection?: string }): Promise<JobLogCopyResult>;
  };
  /**
   * Settings › Templates (T76): site templates in core's TemplateStore (`<dataDir>/templates.json`, shared with the CLI).
   * A repository URL comes back with its password masked (`***`); sending it back unchanged keeps the stored one.
   */
  templates: {
    list(): Promise<SiteTemplateView[]>;
    /** Add (no `id`: main derives one from the name) or replace a template; core validates it (TEMPLATE_INVALID). */
    save(draft: TemplateDraft): Promise<SiteTemplateView>;
    remove(id: string): Promise<void>;
    /** A shallow clone into a temp folder (removed) that only looks for the theme path; problems are in `error`. */
    check(draft: TemplateDraft): Promise<TemplateCheckView>;
  };
  /**
   * WordPress core, plugin and theme updates per site (T78, core's updatesReport; CONTRACTS.md#updates-report). Read-only:
   * nothing here updates, installs or starts anything. Site ids only; main passes core the data dir and the sync path's
   * transport options (Navette's SSH identity, its SFTP host key and FTPS certificate pins).
   */
  siteUpdates: {
    /** The site's last report (core's cache), read from disk: nothing runs, nothing connects. `null` when never checked. */
    cached(siteId: string): Promise<UpdatesReport | null>;
    /** Every site's last report, by site id (All Sites › Updates): cache files only, no network. Sites never checked are left out. */
    overview(): Promise<Record<string, UpdatesReport>>;
    /**
     * Queue a check (job kind `site.updates`, the site's lock): the local site (never started: a stopped one is
     * `unavailable`) and every environment with a shell. Returns the running check when one is already under way.
     */
    check(siteId: string): Promise<JobSnapshot>;
  };
  /** Auto-update (release builds only; see UpdateStatus.disabled otherwise). No arguments from the renderer. */
  update: {
    status(): Promise<UpdateStatus>;
    /** Ask GitHub Releases now; resolves once the check has an answer (a found update keeps downloading). */
    check(): Promise<UpdateStatus>;
    /** Quit, install the downloaded update and relaunch; refused (UPDATE_RESTART_BLOCKED) while a sync, deploy, setup or runtime job runs. */
    restart(): Promise<UpdateStatus>;
  };
  shell: {
    open(target: ShellTarget): Promise<void>;
    /**
     * Right-click or ⌥-click on Open Site / WP Admin / an environment URL (T64): main checks the URL against the
     * site, then shows a native "Open in ▸" menu (System Default and the installed browsers); a click opens it
     * there once (the setting is unchanged). WP Admin (T74): main builds its URL when a browser is picked. Resolves once shown.
     */
    showOpenInMenu(target: SiteLinkTarget): Promise<void>;
    /** Open the active theme folder in Finder, or in the terminal app running Teams/Claude. Paths and commands are computed in main. */
    openTheme(siteId: string, opts: { target: ThemeOpenTarget }): Promise<void>;
  };
}

/**
 * `window.navette` in the renderer: the service methods returning IpcResult envelopes (errors
 * cross contextBridge as data so their `code` survives), plus the event subscription.
 * The renderer's `api` module unwraps it back into a NavetteService.
 */
export type NavetteBridge = {
  [NS in keyof NavetteService]: {
    [M in keyof NavetteService[NS]]: NavetteService[NS][M] extends (...args: infer A) => Promise<infer R>
      ? (...args: A) => Promise<IpcResult<R>>
      : never;
  };
} & {
  /** Subscribe to pushed events; returns an unsubscribe function. */
  onEvent(listener: (event: RendererEvent) => void): () => void;
};

/** IPC envelope: errors cross the bridge as data so `code` survives. */
export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: SerializedError };
