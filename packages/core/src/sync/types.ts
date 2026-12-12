/*
 * Serializable shapes exchanged with the desktop app / CLI: SyncPlan (preview), SyncResult, history.
 */
import { z } from 'zod';
import type { SiteRegistry } from '../registry/registry.js';
import type { LocalTarget } from '../runtime/types.js';
import type { CollisionFolder, FileChange, FileChangeCounts, FilterRule, NameCollisionGroup, SkippedFileChange, Transport } from '../transports/types.js';
import type { TransportOptions } from '../transports/index.js';
import type { SyncStepName } from '../transports/shared/step-timeout.js';
import { SecurityWarningSchema } from '../types/index.js';
import type { Environment, SecurityWarning, Site, SyncDirection, SyncRequest } from '../types/index.js';
import type { WpeApiClient } from '../wpengine/client.js';
import type { SearchReplacePair } from './search-replace.js';

export const SYNC_PLAN_VERSION = 1;
/** Max file entries kept in a plan (deletes first, then updates, then adds); counts stay exact. */
export const PLAN_MAX_ENTRIES = 2000;

export interface SyncEndpointInfo {
  /** `home` URL (no trailing slash). */
  url: string;
  siteUrl: string;
  absPath: string;
  tablePrefix: string;
  multisite: boolean;
}

export interface FilePlan {
  /** Selected paths relative to the docroot; [] = whole site. */
  paths: string[];
  delete: boolean;
  /** Ordered rsync rules (defaults, ignore files, path selection). */
  filters: FilterRule[];
  /** Ignore files found in the local docroot and applied. */
  ignoreFiles: string[];
  counts: FileChangeCounts;
  /** Bytes to transfer (sizes of added/updated files). */
  bytes: number;
  /** `bytes` split by action, exact even when `entries` is truncated (optional for hand-built plans). */
  bytesByAction?: { add: number; update: number };
  /**
   * Capped at PLAN_MAX_ENTRIES: deletes first, then updates, then adds. Execute applies only the preview's
   * changes: the full list stays in memory with this plan object (a serialized copy of a truncated plan is
   * refused with SYNC_PLAN_STALE).
   */
  entries: FileChange[];
  truncated: boolean;
  /**
   * Environments with git deploy: code paths owned by the repo (docroot-relative). Pushes exclude them
   * (see `filters`); pulls keep them (with a warning that the git-managed copies get overwritten).
   */
  codeDeployed?: { repo: string; branch: string; paths: string[] };
  /**
   * A `keep-newest` pull (request `files.collisions`) that found remote names that are one file on this
   * Mac: the groups (with `kept`) and the folders holding them (contract sync-name-collisions), groups
   * with `tie` when kept by name order (T128).
   */
  nameCollisions?: { groups: NameCollisionGroup[]; folders: CollisionFolder[] };
  /**
   * With `nameCollisions`: each left-out file (reason `name-collision`, `kept`, `action` what it would have
   * been). Not in `entries`, `counts` or `bytes`; copied onto SyncResult.skipped and the history entry.
   */
  skipped?: SkippedFileChange[];
}

export interface DbTablePlan {
  name: string;
  bytes: number;
  included: boolean;
}

export interface DbPlan {
  mode: 'full' | 'tables';
  /** Tables of the SOURCE database. */
  tables: DbTablePlan[];
  totalBytes: number;
  includedBytes: number;
  /** Applied in order on the destination copy (pull: live local DB; push: scratch copy before upload). */
  searchReplace: SearchReplacePair[];
  /** Export options derived from the request (`tables` mode). */
  exportTables?: string[];
  excludeTables?: string[];
  /**
   * Full pulls only: local tables with the site prefix that the remote does not have. They are dropped
   * after the import so the local DB matches the remote (recomputed from the actual dump at execute time).
   */
  dropLocalTables?: string[];
  /** Full pulls only: local tables with another prefix that the remote does not have: kept untouched. */
  keptLocalTables?: string[];
}

export interface SyncPlan {
  version: typeof SYNC_PLAN_VERSION;
  id: string;
  createdAt: string;
  request: SyncRequest;
  direction: SyncDirection;
  site: { id: string; slug: string; name: string };
  env: { id: string; name: string; hostType: 'wpengine' | 'ssh' | 'sftp' | 'ftp'; protected: boolean; label: string };
  /** Local site (DDEV) as resolved at plan time. */
  local: SyncEndpointInfo & { docroot: string };
  /** Remote environment as resolved at plan time. */
  remote: SyncEndpointInfo & { root: string; wpVersion?: string };
  /** Source / destination of this sync, for display. */
  source: { side: 'local' | 'remote'; url: string };
  destination: { side: 'local' | 'remote'; url: string };
  transport: { kind: 'ssh' | 'sftp' | 'ftp'; label: string; rsync?: { path: string; flavor: string; version: string } };
  files?: FilePlan;
  db?: DbPlan;
  /**
   * Human-readable notes. Destructive ones contain an uppercase DELETED, REPLACED or DROPPED: the desktop
   * styles those as warnings (keep that wording when adding destructive warnings).
   */
  warnings: string[];
  /** Problems that make execution impossible (prefix mismatch, multisite DB...). */
  blockers: string[];
  /**
   * SFTP/FTP (contract sync-public-url-alias): the site the DB bridge found when its home URL is not on
   * the host of the environment's public URL. `url` is the origin of the remote home URL (e.g.
   * https://www.example.com), in https when either the public URL or the home URL is https (never
   * downgraded to http). `www-alias`: `host` vs `www.host`, the same site: no blocker, the bridge is
   * reached through the home's host (plan and execute), INFO line in the job log. `mismatch`: blocker for a
   * plan with a database step and for a files-only push to a protected environment (re-checked against
   * the live environment at execute); a files-worded warning for any other files-only plan. A sync never
   * stores a mismatched home as the environment's URL.
   */
  detectedPublicUrl?: { url: string; relation: 'www-alias' | 'mismatch' };
  requiresConfirmation: boolean;
  /** Exact text to type when `requiresConfirmation` (WP Engine install name, else the site slug). */
  confirmationPhrase?: string;
  /** WP Engine API steps of a push to a WP Engine environment (absent otherwise). */
  wpeApi?: SyncWpeApiPlan;
  /**
   * True when the plan has no file changes (zero adds/updates/deletes, after any code-deploy exclusion)
   * and no database step (`db` absent). `warnings` also carries "Nothing to push/pull: <env> already
   * matches". `execute` refuses such a plan (`SYNC_NOTHING_TO_DO`) before touching anything.
   */
  planEmpty?: boolean;
  /**
   * Contract T120: `[{ code: 'PLAIN_FTP', message: PLAIN_FTP_WARNING }]` when the remote host is plain FTP
   * (push and pull, any environment), absent otherwise. Not repeated in `warnings`.
   */
  securityWarnings?: SecurityWarning[];
}

export interface SyncWpeApiPlan {
  /** A WP Engine backup point is created (and awaited) after Navette's own backup, before anything is written. */
  backupPoint: boolean;
  /** Object + page caches are purged after a successful push. */
  purgeCache: boolean;
  /** Why a step is skipped, e.g. 'no API credentials'. */
  reason?: string;
}

export interface SyncBackup {
  kind: 'local-db-snapshot' | 'local-files' | 'remote-db' | 'remote-files' | 'wpe-backup-point';
  /** File or folder path (absent for local DB snapshots and WP Engine backup points, which have a `name`). */
  path?: string;
  name?: string;
  description: string;
}

export interface VerifyCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface SyncResult {
  planId: string;
  siteId: string;
  envId: string;
  direction: SyncDirection;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  files?: { counts: FileChangeCounts; bytes: number };
  db?: { tables: number; searchReplacePairs: number; droppedTables?: string[] };
  backups: SyncBackup[];
  verification: { ok: boolean; checks: VerifyCheck[] };
  warnings: string[];
  historyId: string;
  /**
   * The remote home URL this sync stored as the environment's `url` (with `urlSource: 'sync'`): set only
   * when it was actually stored (a registry was given and the environment had no URL).
   */
  storedEnvUrl?: string;
  /**
   * Every change the preview had that the sync left out of the apply (contract sync-skipped-structured),
   * deduplicated by action + path (the engine's own entry wins over the transport's for the same one), and
   * the files a `keep-newest` pull left out (reason `name-collision`, the plan's `files.skipped`, as
   * re-checked at execute; their warnings are the plan's "Left out …" lines). Absent when nothing was
   * skipped. The "Skipped …" warning lines are built from this same list.
   */
  skipped?: SkippedFileChange[];
  /** The plan's `securityWarnings` (contract T120), absent when it has none. */
  securityWarnings?: SecurityWarning[];
}

/** What executeSync / planSync need besides the request/plan. */
export interface SyncDeps {
  site: Site;
  env: Environment;
  local: LocalTarget;
  /** Navette data dir (backups, history, locks, tmp). */
  dataDir: string;
  /** Inject a transport (tests, or a session sharing one ssh master between plan and execute). */
  transport?: Transport;
  transportOptions?: TransportOptions;
  now?: () => Date;
  /**
   * HTTP status of a URL for the verify step (default: fetch, redirects not followed). `opts.signal` aborts
   * when the `verify` step times out.
   */
  httpStatus?: (url: string, opts?: { signal?: AbortSignal }) => Promise<number>;
  /**
   * Timeouts in ms of the steps the engine runs itself (`wpe-backup-point`, `cache-purge`, `verify`;
   * default SYNC_STEP_TIMEOUTS_MS; 0: none). The transport's steps take theirs from `transportOptions`.
   */
  stepTimeoutsMs?: Partial<Record<SyncStepName, number>>;
  /** WP Engine API (backup point before / cache purge after a push to a WP Engine install). */
  wpeApi?: WpeApiClient;
  /**
   * Registry of `site`: after a successful execute, the remote home URL is stored on the environment
   * when it has no `url` in the registry at write time (never overwritten). Absent: nothing is stored.
   */
  registry?: SiteRegistry;
}

// ---------------------------------------------------------------------------
// History (JSON lines)
// ---------------------------------------------------------------------------

/** Git deploy recorded in the sync history (`kind: 'deploy'`, direction 'push'). */
export const DeployHistoryInfoSchema = z.object({
  method: z.literal('git'),
  mode: z.enum(['push', 'redeploy']),
  /** GitHub `owner/name`. */
  repo: z.string(),
  branch: z.string(),
  /** origin/<branch> before the push (null: new branch, or a redeploy of `sha`). */
  fromSha: z.string().nullable(),
  /** The deployed commit. */
  sha: z.string(),
  runId: z.number().int().optional(),
  runUrl: z.string().optional(),
  /** Conclusion of the GitHub Actions run when it was followed to its end. */
  conclusion: z.string().nullable().optional(),
});
export type DeployHistoryInfo = z.infer<typeof DeployHistoryInfoSchema>;

/** `SkippedFileChange` (transports/types.ts), zod for history/IPC; the `reason` enum must match the TS union. */
export const SkippedFileChangeSchema = z.object({
  path: z.string(),
  action: z.enum(['add', 'update', 'delete']),
  kind: z.enum(['file', 'dir', 'symlink', 'other']),
  reason: z.enum(['unplanned', 'exists', 'gone', 'changed', 'unchanged', 'blocked', 'name-collision']),
  /** `name-collision` only: the source file kept in its place. */
  kept: z.string().optional(),
});

/**
 * Where a push (or a remote restore) wrote, as the environment's saved host said then (contract
 * backups-remote-restore, T136): a remote restore refuses an environment whose host is no longer this one.
 * `host` is lowercased and `root` has no trailing slash (see environmentEndpoint); `port` is absent for the
 * protocol's default port unless the environment named one.
 */
export const HistoryEndpointSchema = z.object({
  type: z.enum(['wpengine', 'ssh', 'sftp', 'ftp']),
  host: z.string(),
  port: z.number().int().optional(),
  user: z.string().optional(),
  root: z.string(),
});
export type HistoryEndpoint = z.infer<typeof HistoryEndpointSchema>;

/**
 * One line of `<dataDir>/history/<siteId>.jsonl`: a sync, or a git deploy (`kind: 'deploy'` + `deploy`).
 * Migration-safe: entries written before `kind` existed have none and are syncs (see historyEntryKind).
 */
export const SyncHistoryEntrySchema = z.object({
  id: z.string(),
  planId: z.string(),
  jobId: z.string().optional(),
  siteId: z.string(),
  siteSlug: z.string(),
  envId: z.string(),
  envName: z.string(),
  direction: z.enum(['pull', 'push']),
  status: z.enum(['succeeded', 'failed', 'cancelled']),
  startedAt: z.string(),
  endedAt: z.string(),
  durationMs: z.number(),
  files: z
    .object({
      paths: z.array(z.string()),
      delete: z.boolean(),
      counts: z.object({ add: z.number(), update: z.number(), delete: z.number(), dirsAdded: z.number(), dirsDeleted: z.number() }).optional(),
      bytes: z.number().optional(),
      /**
       * Contract backups-restore (T133): absolute path of the `<ts>-<env>-pre-pull-added.json.gz` sidecar in
       * the backups folder listing the files this pull added (`[{ path, size, mtimeMs }]`, see added-files.ts);
       * on a restore entry, the files the restore put back that did not exist. Absent on older entries and
       * when nothing was added. T136: a push lists the files it added to the remote the same way
       * (`<ts>-<env>-pre-push-added.json.gz`, size and mtime of the local files it sent), and a remote
       * restore the files it put back on the remote (`<ts>-<env>-pre-restore-added.json.gz`).
       */
      addedList: z.string().optional(),
    })
    .optional(),
  db: z.object({ mode: z.enum(['full', 'tables']), tables: z.number() }).optional(),
  backups: z.array(z.object({ kind: z.string(), path: z.string().optional(), name: z.string().optional(), description: z.string() })),
  warnings: z.array(z.string()),
  /**
   * Contract sync-skipped-structured: absent on entries written before it existed, and when nothing was
   * skipped. A sync that failed during the transfer keeps the engine's own entries (the transport's are lost).
   */
  skipped: z.array(SkippedFileChangeSchema).optional(),
  /** Contract T120: the plan's `securityWarnings` (also on a failed sync's entry); absent on older entries. */
  securityWarnings: z.array(SecurityWarningSchema).optional(),
  error: z.object({ code: z.string().optional(), message: z.string() }).optional(),
  /**
   * Absent = 'sync' (entries written before deploys were recorded). `restore` (T133): a restore of local
   * backups (direction 'pull', the restored pull's environment, or `local` with envId '' when there is none
   * or a restore is undone (T180), `backups` = the pre-restore backups). T136: direction 'push' is a remote
   * restore (a push's backups put back on its environment, `backups` = the remote's pre-restore backups).
   */
  kind: z.enum(['sync', 'deploy', 'restore']).optional(),
  deploy: DeployHistoryInfoSchema.optional(),
  /**
   * T136: the host a push (or a remote restore) wrote to (HistoryEndpointSchema). Absent on pulls, deploys
   * and entries written before T136.
   */
  endpoint: HistoryEndpointSchema.optional(),
});
export type SyncHistoryEntry = z.infer<typeof SyncHistoryEntrySchema>;

/** 'sync', 'deploy' or 'restore' (an entry without `kind` is a sync). */
export function historyEntryKind(entry: Pick<SyncHistoryEntry, 'kind'>): 'sync' | 'deploy' | 'restore' {
  return entry.kind ?? 'sync';
}
