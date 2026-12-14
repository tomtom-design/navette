/*
 * Pluggable engines behind the desktop service: `demo` (in-memory, ./demo) or `real` (core's
 * DdevRuntime + SyncSession, ./real). Selected in ./select.ts. Both speak core's types
 * (SyncPlan, SyncResult, SyncHistoryEntry), so swapping is a wiring change only.
 */
import type {
  AdminLoginUrl,
  AdminUser,
  BackupInventory,
  AdoptPlan,
  AdoptResult,
  CheckTemplateResult,
  CodeDeployCandidate,
  DbTableInfo,
  DeployPlan,
  DeployResult,
  DeployRunsResult,
  Environment,
  JobContext,
  LocalDbSource,
  LocalTarget,
  NewSiteInput,
  NewSitePlan,
  NewSiteResult,
  RuntimeChange,
  RuntimeChangePlan,
  RuntimeChangeResult,
  RuntimeChoices,
  RuntimeProvider,
  SftpConnectionTest,
  SftpConnectionTestOptions,
  SftpTestHost,
  Site,
  SiteRegistry,
  SiteTemplate,
  SiteTemplateInput,
  SiteSetupState,
  SshIdentitySettings,
  SshIdentityStatus,
  SyncDirection,
  SyncHistoryEntry,
  SyncPlan,
  SyncRequest,
  SyncResult,
  TemplateInputs,
  TemplateResult,
  UpdatesReport,
  WpeApiClient,
  WpeApiSettings,
} from '@navette/core';
import type { FtpConnectionTest, FtpConnectionTestOptions, FtpTestHost } from './ftp-core.js';
import type { DdevProjectRef } from './delete-guard.js';
import type { DeleteProgressStore } from './delete-progress.js';
import type { IgnoreEntryView } from '../../shared/ignore-list.js';
import type { BackendKind } from '../../shared/types.js';

/**
 * The part of core's RuntimeProvider the desktop uses (DdevRuntime satisfies it as is). `onStatus` (T79):
 * statuses pushed after a call returned (DB port, Mailpit URL and versions shortly after a start, the
 * stopped state after a stop); optional, the service subscribes once.
 */
export type RuntimeBackend = Pick<RuntimeProvider, 'health' | 'status' | 'statusAll' | 'start' | 'stop' | 'restart' | 'onStatus'> & {
  /** WP-CLI on a running site (active theme detection). The demo runtime has none: its sites never really run. */
  localTarget?(site: Site): LocalTarget;
};

export interface SyncPlanInput {
  request: SyncRequest;
  site: Site;
  env: Environment;
  /** Demo only (env.url, else Local's log hint). The real engine probes the remote's home URL. */
  remoteUrlHint?: string;
  /** WP Engine API client when credentials are configured (WP Engine environments only): plan.wpeApi, backup point, purge. */
  wpeApi?: WpeApiHandle;
  /** Navette's SSH identity from the settings (environments in `navette` identity mode). Absent: core's defaults. */
  sshIdentity?: SshIdentitySettings;
  /**
   * The service's registry (T56/T82): after a successful sync of an environment without `url`, the
   * engine stores the remote home on it (`urlSource: 'sync'`, `SyncResult.storedEnvUrl`). Absent: nothing stored.
   */
  registry?: SiteRegistry;
}

/** A WP Engine API client plus a non-secret fingerprint of the settings it was built from (session pool key). */
export interface WpeApiHandle {
  client: WpeApiClient;
  key: string;
}

export interface SyncTablesInput {
  site: Site;
  env: Environment;
  direction: SyncDirection;
  /** Same as SyncPlanInput.wpeApi: the session these tables open is reused by the preview. */
  wpeApi?: WpeApiHandle;
  /** Same as SyncPlanInput.sshIdentity. */
  sshIdentity?: SshIdentitySettings;
  /** Same as SyncPlanInput.registry (the session these tables open runs the sync). */
  registry?: SiteRegistry;
}

export interface SyncBackend {
  /** Build the preview (SyncSession.plan). Must not change anything on either side. */
  plan(input: SyncPlanInput, ctx: JobContext): Promise<SyncPlan>;
  /** Run a plan returned by `plan` (SyncSession.execute). The engine re-checks the confirmation. */
  execute(plan: SyncPlan, ctx: JobContext, opts: { confirmation?: string }): Promise<SyncResult & { demo?: boolean }>;
  /** Tables of the source database of a direction (SyncSession.sourceTables). */
  tables(input: SyncTablesInput, ctx: JobContext): Promise<DbTableInfo[]>;
  /** Sync history of a site, newest first (readSyncHistory). */
  history(site: Site, limit: number): Promise<SyncHistoryEntry[]>;
  /** Forget a plan that will not run (closes its SSH session). */
  discard?(planId: string): Promise<void>;
  /**
   * T109: the DB bridges an earlier run left on this SFTP/FTP environment's server and could not confirm as deleted
   * (core's pendingBridgeLeftovers, oldest first). Read-only, from the local record in the data dir: never connects.
   */
  bridgeLeftovers?(env: Environment): Promise<Array<{ path: string; recordedAt: string }>>;
  /**
   * T123 (engine T122): the site's `.navette-ignore` in its local docroot (core's readNavetteIgnore): its rule lines,
   * blank lines and comments left out. The demo keeps one list per site in memory (never a file).
   */
  ignoreList?(site: Site): Promise<{ exists: boolean; entries: IgnoreEntryView[] }>;
  /** Core's addNavetteIgnorePath: the anchored line `/<relPath>` (created when absent, de-duplicated). IGNORE_PATH_INVALID. */
  ignoreAdd?(site: Site, relPath: string): Promise<{ added: boolean; line: string }>;
  /** Core's removeNavetteIgnorePath: the lines whose rule is that anchored path, with or without the folder slash. */
  ignoreRemove?(site: Site, relPath: string): Promise<{ removed: boolean }>;
  /** Close open sessions (app quit). */
  dispose?(): Promise<void>;
}

export interface SetupPlanInput {
  /** Expanded (absolute) sites folder from the settings. */
  sitesRoot: string;
  /** Local's data folder (sites.json, run/): read only. */
  localDir?: string;
  folderName?: string;
  dbSource?: LocalDbSource;
}

export interface SetupRunInput extends SetupPlanInput {
  /** Core updates root / docroot / localUrl / importedFrom itself after the rewrite step. */
  registry: Pick<SiteRegistry, 'updateSite'>;
  reimport?: boolean;
}

/** "Set Up in Navette" (core: siteSetupState, planAdoptLocalSite, adoptLocalSite). */
export interface SetupBackend {
  /** Filesystem only: never calls DDEV or Docker. */
  state(site: Site): Promise<SiteSetupState>;
  /** Dry run: writes nothing, starts nothing. */
  plan(site: Site, input: SetupPlanInput): Promise<AdoptPlan>;
  /** The adopt job body (copy, configure, start, import, rewrite, verify). */
  adopt(site: Site, ctx: JobContext, input: SetupRunInput): Promise<AdoptResult & { demo?: boolean }>;
  /**
   * Demo only: the site as the simulated setup left it (copy path, importedFrom.localRoot). Nothing
   * is written anywhere; the real backend lets core update the registry instead.
   */
  view?(site: Site): Promise<Site>;
}

/**
 * WP Engine API credentials (core secrets/ + wpengine/). Real: 1Password `op`, macOS `security`, HTTPS.
 * Demo: fake accounts and installs, an in-memory "keychain"; never runs op/security nor calls the API.
 */
export interface WpeBackend {
  /** API client for stored settings (secrets are resolved lazily, on the first call). */
  createClient(settings: WpeApiSettings): WpeApiClient;
  keychainSetPassword(service: string, account: string, password: string): Promise<void>;
  /** Resolves false when no such item existed. */
  keychainDeletePassword(service: string, account: string): Promise<boolean>;
  /** Forget cached secret values (references changed). */
  clearSecretCache(): void;
  /** Mask any secret value this backend resolved (defence in depth: core never puts one in a message). */
  redact(text: string): string;
}

/**
 * Navette's SSH identity for Settings > Connections. Real: core's `sshIdentityStatus` (stats the
 * .pub and the agent socket, fingerprints a Navette-owned .pub). Demo: simulated, never touches the filesystem.
 */
export interface SshIdentityBackend {
  status(settings: SshIdentitySettings): Promise<SshIdentityStatus>;
}

export interface RuntimeEditInput {
  /** Core updates `site.runtime` / `site.localUrl` itself once the change is verified (real backend). */
  registry: Pick<SiteRegistry, 'updateSite'>;
}

/**
 * PHP / database / local URL edits of a set-up site (core: runtimeChoices, planRuntimeChange,
 * applyRuntimeChange, revertRuntimeChange). Demo: simulated in memory, shown through `view()`.
 */
export interface RuntimeEditBackend {
  /** What the installed DDEV supports (static table per DDEV version). */
  choices(site: Site): Promise<RuntimeChoices>;
  /** Read-only: starts nothing, writes nothing. */
  plan(site: Site, change: RuntimeChange): Promise<RuntimeChangePlan>;
  /** The `site.runtime` job body: snapshot first; a failure carries `error.details.snapshot`. */
  apply(plan: RuntimeChangePlan, ctx: JobContext, input: RuntimeEditInput): Promise<RuntimeChangeResult & { demo?: boolean }>;
  /** Undo a failed change with its pre-change snapshot (config back to `plan.from`, restore). */
  revert(plan: RuntimeChangePlan, snapshot: string, ctx: JobContext, input: RuntimeEditInput): Promise<{ site: Site; demo?: boolean }>;
  /** Demo only: the site with its simulated runtime / local URL (the registry is never written). */
  view?(site: Site): Promise<Site>;
}

export interface NewSitePlanInput {
  /** Expanded (absolute) sites folder from the settings. */
  sitesRoot: string;
  /** Slug checks (plan); core adds the site to it only once everything succeeded (create). */
  registry: SiteRegistry;
}

export interface NewSiteRunInput extends NewSitePlanInput {
  /** Navette's SSH identity from the settings (clone of an environment in `navette` identity mode). */
  sshIdentity?: SshIdentitySettings;
}

/**
 * New site (core: runtimeChoices, planNewSite, createSite). Real: a folder in the sites folder,
 * DDEV, wordpress.org or a full pull. Demo: simulated, never touches the disk, DDEV or a server;
 * the site it "creates" is added to the registry like a real one (demo data dir).
 */
export interface NewSiteBackend {
  /** What the installed DDEV supports (static table per DDEV version). */
  choices(): Promise<RuntimeChoices>;
  /** Read-only: writes nothing, starts nothing, never connects to the environment. */
  plan(input: NewSiteInput, opts: NewSitePlanInput): Promise<NewSitePlan>;
  /** The `site.create` job body. The admin password (blank sites) is in `input`: a job secret. */
  create(plan: NewSitePlan, input: NewSiteInput, ctx: JobContext, opts: NewSiteRunInput): Promise<NewSiteResult & { demo?: boolean }>;
}

/**
 * Git deploy of an environment's code (core: detectCodeDeploy, planDeploy, deploy, listDeployRuns).
 * Real: local git, `git push` (fast-forward only) and the GitHub CLI. Demo: simulated, never runs git
 * or gh, nor touches the network.
 */
export interface DeployBackend {
  /** Read-only scan of the site's git checkouts; scan-level problems go to `onWarning`. */
  detect(site: Site, opts: { onWarning: (warning: string) => void }): Promise<CodeDeployCandidate[]>;
  /** Read-only plan (`git fetch origin <branch>` at most, `gh auth status`): nothing is pushed. Says whether a redeploy is possible. */
  plan(site: Site, env: Environment, ctx: JobContext): Promise<DeployPlan>;
  /**
   * The `site.deploy` job body. `site` / `env` are the live ones: protection and settings are re-checked.
   * `redeploy`: start the workflow again on the commit already on GitHub (refused unless plan.redeploy.available).
   * The engine appends the deploy's history entry.
   */
  deploy(
    plan: DeployPlan,
    ctx: JobContext,
    opts: { confirmation?: string; redeploy?: true; site: Site; env: Environment },
  ): Promise<DeployResult & { demo?: boolean }>;
  /** Recent runs of the environment's deploy workflow (read-only; gh problems in `error`, never thrown). */
  runs(site: Site, env: Environment, opts: { limit: number }): Promise<DeployRunsResult>;
  /** Demo only: its deploys' history entries, newest first (the real engine writes them into the sync history). */
  history?(site: Site, limit: number): Promise<SyncHistoryEntry[]>;
  /** Demo only: forget the simulated deploys (screenshot passes). */
  reset?(): void;
}

/**
 * SFTP-only environments (core: testSftpConnection, forgetSftpHostKey, Keychain writes). Real: ssh2 and
 * `security`. Demo: simulated servers, host key pins and an in-memory "keychain" that keeps no password.
 */
export interface SftpBackend {
  /**
   * Core's read-only testSftpConnection (`knownHostsFile`: Navette's pins under its data dir, never
   * ~/.ssh). Throws core's typed SFTP_* / SECRET_* errors; the password is never in one.
   * `ctx`: the `sftp.test` job (T112, core T114): one log line per step and the error (saved like other job logs),
   * the password it resolves registered as a job secret.
   */
  test(host: SftpTestHost, opts: SftpConnectionTestOptions, ctx?: JobContext): Promise<SftpConnectionTest>;
  /** Remove a pinned host key; resolves whether one existed. */
  forgetHostKey(knownHostsFile: string, host: string, port: number): Promise<boolean>;
  keychainSetPassword(service: string, account: string, password: string): Promise<void>;
  /** Resolves false when no such item existed. */
  keychainDeletePassword(service: string, account: string): Promise<boolean>;
  /** Demo only: forget simulated pins, key changes and Keychain items (screenshot passes). */
  reset?(): void;
}

/**
 * FTP environments (core: testFtpConnection, pinFtpTlsCertificate / forgetFtpTlsPin, Keychain writes).
 * Real: core's FTP client and `security`. Demo: simulated servers, certificates and pins, and an in-memory
 * "keychain" that keeps no password.
 */
export interface FtpBackend {
  /**
   * Core's read-only testFtpConnection (`tlsPinsFile`: Navette's pins under its data dir; nothing is
   * pinned by a test). Throws core's typed FTP_* / SECRET_* errors; the password is never in one.
   * `ctx`: the `ftp.test` job (T112): one log line per step and the error (saved like other job logs), the
   * password it resolves registered as a job secret.
   */
  test(host: FtpTestHost, opts: FtpConnectionTestOptions, ctx?: JobContext): Promise<FtpConnectionTest>;
  /** Pin a certificate's SHA-256 fingerprint for `host:port` (after the user's explicit confirmation). */
  pinCertificate(tlsPinsFile: string, host: string, port: number, fingerprint256: string): Promise<void>;
  /** Remove the pin of `host:port`; resolves whether one existed. */
  forgetPin(tlsPinsFile: string, host: string, port: number): Promise<boolean>;
  keychainSetPassword(service: string, account: string, password: string): Promise<void>;
  /** Resolves false when no such item existed. */
  keychainDeletePassword(service: string, account: string): Promise<boolean>;
  /** Demo only: forget simulated pins, certificate changes and Keychain items (screenshot passes). */
  reset?(): void;
}

/**
 * Delete Site (T72): what the delete job needs besides the runtime's start/stop and main's Trash. Real:
 * node:fs and core's DdevRuntime (`ddev list` / `ddev describe`, a full mysqldump, `ddev delete`). Demo
 * (`simulated`): never touches the disk, DDEV or the registry: the site is only hidden until the next launch.
 */
export interface DeleteSiteBackend {
  /** Demo: no folder is checked or moved, and the registry is never written (`forget` hides the site). */
  readonly simulated?: {
    trash(folder: string, ctx: JobContext): Promise<void>;
    forget(siteId: string): void;
    isHidden(siteId: string): boolean;
    /** T117: the record of a delete that got past `ddev delete`, in memory like the simulated projects. */
    progress: DeleteProgressStore;
  };
  realpath(p: string): Promise<string>;
  /** The path itself (not its parents) is a symbolic link. */
  isSymlink(p: string): Promise<boolean>;
  /** Size of a regular file; undefined when there is none. */
  fileSize(p: string): Promise<number | undefined>;
  /** `<root>/.ddev/navette.json` exists (Navette wrote the DDEV project). */
  isNavetteProject(root: string): Promise<boolean>;
  /** Every project DDEV knows (`ddev list`), approots as DDEV reports them. Throws when DDEV does not answer. */
  projects(): Promise<DdevProjectRef[]>;
  /** The project `ddev` commands run in the site folder act on (`ddev describe`); undefined when none. */
  describe(site: Site): Promise<DdevProjectRef | undefined>;
  /** Full dump of the site's database (every table, routines, triggers) to `file` (.sql.gz). The site must run. */
  exportDatabase(site: Site, file: string, ctx: JobContext): Promise<void>;
  /** Remove the DDEV project: containers and database volume (no snapshot: the export is the copy). Files stay. */
  remove(site: Site, ctx: JobContext): Promise<void>;
  /** T101: the folder's identity (device and inode): the folder the Trash step moves must be the one checked. */
  folderIdentity(p: string): Promise<string>;
  /** T101: the export read back (core's inspectDumpFile and dumpTableNames). Throws when it is not a readable gzip. */
  inspectExport(file: string): Promise<ExportCheck>;
  /** T101: the site's table prefix (wp-config.php's literal `$table_prefix`); undefined when it cannot be read. */
  tablePrefix(site: Site): Promise<string | undefined>;
  /**
   * T101: why the site's setup state cannot be trusted, as a plain sentence (core's setup state reads any error as
   * "not set up"); undefined when it can: a readable folder, or one gone from a folder that is still there.
   */
  unreadableReason(root: string): Promise<string | undefined>;
  /** Demo only: forget the hidden sites and simulated exports (screenshot passes). */
  reset?(): void;
}

/** The final export read back before anything is removed (T101). */
export interface ExportCheck {
  /** mysqldump's “-- Dump completed” line is there. */
  complete: boolean;
  /** Bytes of SQL (uncompressed). */
  bytes: number;
  /** The tables it creates. */
  tables: string[];
}

/**
 * WP Admin login (T74, core: adminLoginUrl and adminUsers, CONTRACTS.md#admin-login). Real: a one-time token file in
 * the project's `.ddev`, and a read-only `wp user list`. Demo: fictional administrators and a random token; never
 * touches a site folder, DDEV or WP-CLI. The URL holds a secret token: never log it.
 */
export interface AdminLoginBackend {
  /** `<local https URL>/?navette_login=<token>`, single use, valid 60 s. Errors: ADMIN_LOGIN_UNAVAILABLE, ADMIN_LOGIN_FAILED. */
  loginUrl(site: Site, opts: { user?: string }): Promise<AdminLoginUrl>;
  /** The site's administrators, lowest ID first. Errors: ADMIN_LOGIN_UNAVAILABLE. */
  users(site: Site, opts: { signal?: AbortSignal }): Promise<AdminUser[]>;
}

/** Where templates live (core's TemplateStore has exactly this surface). */
export interface TemplateStoreLike {
  list(): Promise<SiteTemplate[]>;
  get(id: string): Promise<SiteTemplate | undefined>;
  /** Validated (TEMPLATE_INVALID); adds, or replaces the template with the same id. */
  put(template: SiteTemplateInput): Promise<SiteTemplate>;
  /** False when there was none with this id. */
  remove(id: string): Promise<boolean>;
}

/**
 * Site templates (T76, core: TemplateStore, checkTemplate, applyTemplate; CONTRACTS.md#site-templates). Real: core's
 * TemplateStore in the data dir, a shallow `git clone` to check, then the template applied to a new site (clone, copies,
 * replacements, git, the template's commands on the host, wp activate). Demo: an in-memory store seeded with fictional
 * templates and simulated steps; never runs git, a command or WP-CLI, nor touches the disk.
 */
export interface TemplateBackend {
  readonly store: TemplateStoreLike;
  /** Shallow clone into a temp dir (removed) that looks for the theme path; never throws for a clone problem (`error`). */
  check(template: SiteTemplate, opts: { extraPath: readonly string[]; signal?: AbortSignal }): Promise<CheckTemplateResult>;
  /**
   * The `site.template` job body on a newly created site. `extraPath`: absolute folders searched first for git and the
   * template's commands (main's host command PATH, T94). A failed step: TEMPLATE_STEP_FAILED `{ step, reason, steps, themeDir }`.
   */
  apply(site: Site, template: SiteTemplate, inputs: TemplateInputs, ctx: JobContext, opts: { extraPath: readonly string[] }): Promise<TemplateResult & { demo?: boolean }>;
  /** Demo only: back to the fictional templates (screenshot passes). */
  reset?(): void;
}

export interface UpdatesCheckInput {
  /** Navette's SSH identity from the settings (environments in `navette` identity mode), as the sync path passes it. */
  sshIdentity?: SshIdentitySettings;
  /**
   * False for a Local import not set up in Navette: the local location is reported not running without asking the
   * runtime (nothing runs from Local's folder). Default true.
   */
  localRunnable?: boolean;
}

/**
 * Updates report (T78, core: updatesReport / readUpdatesReport, CONTRACTS.md#updates-report): read-only, never starts a
 * site. Real: WP-CLI through the DDEV runtime and over SSH, the report cached in `<dataDir>/updates/<siteId>.json`.
 * Demo: fictional plugins and themes, reports kept in memory; never runs WP-CLI nor connects.
 */
export interface UpdatesBackend {
  /** The `site.updates` job body: every location gets a result; only a cancel throws. Caches the report. */
  report(site: Site, ctx: JobContext, input: UpdatesCheckInput): Promise<UpdatesReport>;
  /** The site's last report, undefined when none (or unreadable). Reads only. */
  cached(site: Site): Promise<UpdatesReport | undefined>;
  /** Demo only: forget the simulated checks (screenshot passes). */
  reset?(): void;
}

/**
 * The local database of a site set up in Navette (T147: Export Database…, Import Database…, Take Snapshot). Real: core's
 * LocalTarget of the DDEV runtime (dbExport, dbImport, snapshot, restoreSnapshot), the CLI's `navette db` calls. Demo:
 * simulated jobs with progress; never reads or writes a file, nor runs DDEV. The site must run (the service starts it).
 */
export interface DatabaseBackend {
  /** Demo: nothing is real (results say so). */
  readonly simulated?: true;
  /** The database to `file` (.sql, or .sql.gz with `gzip`): core writes a partial file, then renames it. */
  export(site: Site, file: string, ctx: JobContext, opts: { gzip: boolean }): Promise<void>;
  /**
   * Import a .sql / .sql.gz file (core: `ddev import-db --no-drop`): the tables it holds replace the same tables, the
   * others stay. T173: a failure here may come after writing began, so the service restores its snapshot.
   */
  import(site: Site, file: string, ctx: JobContext): Promise<void>;
  /** A restorable snapshot (`ddev snapshot --name`); resolves with its name. */
  snapshot(site: Site, name: string, ctx: JobContext): Promise<string>;
  /** Back to a snapshot (`ddev snapshot restore`). */
  restore(site: Site, name: string, ctx: JobContext): Promise<void>;
}

/**
 * A site's backups (T142, core: listSiteBackups, CONTRACTS.md#backups-inventory). Real: core's inventory of
 * `<dataDir>/backups/<slug>` matched with the sync history, the local database snapshots listed through the runtime
 * (DDEV's snapshot folder read on the host: never starts the site). Demo: an invented inventory of every kind and state,
 * only on a scratch data dir (T168: nothing invented or written on the real one).
 */
export interface BackupsBackend {
  /** Read-only. Newest first; core's shape (main validates it with BackupInventorySchema). */
  list(site: Site): Promise<BackupInventory>;
}

export interface Backends {
  kind: BackendKind;
  runtime: RuntimeBackend;
  sync: SyncBackend;
  setup: SetupBackend;
  /** Absent (tests): runtime edits report RUNTIME_EDIT_UNAVAILABLE; nothing is called. */
  runtimeEdit?: RuntimeEditBackend;
  /** Absent (tests): new sites report NEW_SITE_UNAVAILABLE; nothing is called. */
  newSite?: NewSiteBackend;
  /** Absent (tests): every WP Engine API action reports the API as unavailable; nothing is called. */
  wpe?: WpeBackend;
  /** Absent (tests): Settings > Connections reports the identity status as unavailable. */
  sshIdentity?: SshIdentityBackend;
  /** Absent (tests): git deploys report DEPLOY_UNAVAILABLE; nothing is called. */
  deploy?: DeployBackend;
  /** Absent (tests): SFTP tests, host key trust and Keychain writes report SFTP_UNAVAILABLE; nothing is called. */
  sftp?: SftpBackend;
  /** Absent (tests): FTP tests, certificate trust and Keychain writes report FTP_UNAVAILABLE; nothing is called. */
  ftp?: FtpBackend;
  /** Absent (tests): Delete Site reports DELETE_UNAVAILABLE (Remove from Navette still works); nothing is called. */
  deleteSite?: DeleteSiteBackend;
  /** Absent (tests): WP Admin opens /wp-admin/ (a note says why) and Log In As… reports ADMIN_LOGIN_UNAVAILABLE. */
  adminLogin?: AdminLoginBackend;
  /** Absent (tests): Settings › Templates and New Site › Start from report TEMPLATES_UNAVAILABLE; nothing is called. */
  templates?: TemplateBackend;
  /** Absent (tests): Check for Updates reports UPDATES_UNAVAILABLE and no report is cached; nothing is called. */
  updates?: UpdatesBackend;
  /** Absent (tests): Export / Import Database… and Take Snapshot report DATABASE_UNAVAILABLE; nothing is called. */
  database?: DatabaseBackend;
  /**
   * T148: whether Homebrew is installed (real: a file check for the brew binary; demo: NAVETTE_DEMO_HEALTH's
   * `homebrew-missing`), asked when a health fix is a `brew` command. Absent (tests): health is core's answer as is.
   */
  homebrew?: () => Promise<boolean>;
  /** Absent (tests): the backups list and Show Backups Folder report BACKUPS_UNAVAILABLE; nothing is called. */
  backups?: BackupsBackend;
}
