/*
 * Transport contract: how the sync engine talks to a remote environment.
 * SshTransport (rsync + remote WP-CLI), SftpTransport and FtpTransport (manifest diff with the same rsync
 * filter semantics + temporary PHP DB bridge) implement the same plan/execute shape. Every transport
 * applies only the previewed plan (`FileTransferOptions.allowed`) and reports what it skipped.
 *
 * All paths in FileChange / FileTransferSpec are relative to the WordPress root on both sides
 * (local docroot <-> remote root), with `/` separators and no leading slash.
 */
import type { JobContext } from '../jobs/index.js';
import type { SyncDirection } from '../types/index.js';

export type FileAction = 'add' | 'update' | 'delete';
export type FileKind = 'file' | 'dir' | 'symlink' | 'other';

export interface FileChange {
  /** Relative path; directories end with `/`. */
  path: string;
  action: FileAction;
  kind: FileKind;
  /** Bytes that would be sent (source size) for added/updated regular files; 0 otherwise. */
  bytes: number;
}

export interface FileChangeCounts {
  /** Files and symlinks (not directories). */
  add: number;
  update: number;
  delete: number;
  dirsAdded: number;
  dirsDeleted: number;
}

/**
 * How a pull treats source names that are one file on the local disk (`CV.pdf` / `cv.pdf` on a
 * case-insensitive Mac; contract sync-name-collisions): `refuse` (SYNC_NAME_COLLISION, the default) or
 * `keep-newest` (each group of files keeps its newest one, the others are left out). Pushes always refuse.
 */
export type NameCollisionMode = 'refuse' | 'keep-newest';

/** Source names that differ only by case or accent encoding: one file on the local disk. */
export interface NameCollisionGroup {
  /** Source spelling, docroot-relative, sorted in UTF-8 byte order. */
  paths: string[];
  /**
   * What the members are (T126): `files` (none is a folder: files, symlinks), `folders` (every one is) or
   * `mixed`. Set by core on every group (error details and plan); optional only for older readers. A group
   * holding a folder is resolved by leaving out the colliding folder itself (a member), never its parent.
   */
  kind?: 'files' | 'folders' | 'mixed';
  /** `keep-newest` only: the member kept (the newest; a tie goes to the first path). */
  kept?: string;
  /**
   * `keep-newest` only: another member has the same modification time as `kept`, which was chosen by
   * UTF-8 name order (T128). Absent otherwise; never in SYNC_NAME_COLLISION details.
   */
  tie?: true;
}

/**
 * A folder holding groups of files (`kind: 'files'`): each such group's parent and every ancestor, never
 * the docroot nor a top-level folder (a path without `/`, e.g. `wp-content`).
 */
export interface CollisionFolder {
  /** Docroot-relative folder, never `''`. */
  path: string;
  /** Groups at or below it. */
  groups: number;
}

export interface FileChangeSet {
  changes: FileChange[];
  counts: FileChangeCounts;
  /** Sum of `bytes`. */
  bytes: number;
  /**
   * Pull with delete (SFTP/FTP): source (remote) folders listed empty whose destination (local) files the
   * changes delete, with how many (`path` ends with `/`; `''` = the root). A listing glitch shows up here.
   */
  emptySourceDirs?: Array<{ path: string; deletes: number }>;
  /**
   * A `keep-newest` pull that found at least one group: the groups (with `kept`) and their folders. The
   * left-out files are not in `changes` / `counts` / `bytes`. `sameTime`: the left-out paths whose kept file
   * has the same time (kept by name order), for the plan's wording only.
   */
  nameCollisions?: { groups: NameCollisionGroup[]; folders: CollisionFolder[]; sameTime?: string[] };
  /** With `nameCollisions`: each left-out file (reason `name-collision`, `kept`, the action it would have had). */
  skipped?: SkippedFileChange[];
}

/**
 * The changes an apply may make, by action (FileChange paths: directories end with `/`): the previewed
 * plan's changes that are still there when the destination is backed up.
 */
export interface PlannedFileChanges {
  add: ReadonlySet<string>;
  update: ReadonlySet<string>;
  delete: ReadonlySet<string>;
}

/** A change the apply did not make, because it is not (or no longer) what the previewed plan had. */
export interface SkippedFileChange {
  path: string;
  action: FileAction;
  kind: FileKind;
  /**
   * `unplanned`: not in the plan (with that action). `exists`: the destination now has something there
   * that the plan did not have, so it was never backed up: for `add`/`update`, a path previewed as a new
   * file (an `update` = what the fresh comparison makes of it); for `delete`, a folder that still holds
   * other entries, another kind of entry, or a parent folder that is now a symlink. `gone`: no longer there
   * (the source of a planned add/update, the destination of a planned update/delete, a file the backup did
   * not find). `changed`: changed since the preview in another way (no longer in the comparison or with
   * another action, a planned delete the source has again, an entry of another kind). `unchanged`: a
   * planned update the destination already matched when it was applied (rsync's quick check: same size and
   * time), so nothing was transferred. `blocked` (SSH): a plain deletion withheld because a planned write
   * (add/update) in the same apply was skipped as `gone` or `changed`: applying it could lose the old side
   * of a rename whose add never happened; run the sync again once the source has settled. `name-collision`
   * (a `keep-newest` pull): a source file left out because another spelling of its name (`kept`) is the same
   * local file and is kept; `action` is what it would have been (`add` or `update`), `kind` is `file`. The
   * sync engine reports what the refreshed list left out (`unplanned`, `exists`, `changed`, `gone`) and the
   * plan's `name-collision` files; the transports what they find at apply time (SSH: `unplanned` to
   * `blocked`, SFTP/FTP: `unplanned`, `exists`).
   */
  reason: 'unplanned' | 'exists' | 'gone' | 'changed' | 'unchanged' | 'blocked' | 'name-collision';
  /** `name-collision` only: the source file kept in its place. */
  kept?: string;
}

/** One include/exclude rule with rsync semantics (first match wins, rsync pattern syntax). */
export interface FilterRule {
  type: 'include' | 'exclude';
  pattern: string;
  /** Where the rule came from (`default`, `.wpe-push-ignore`, `--files`...), for display. */
  source?: string;
}

export interface FileTransferSpec {
  direction: SyncDirection;
  /** Absolute local docroot. */
  localRoot: string;
  /** Ordered filter rules (excludes and path selection), already merged. */
  filters: FilterRule[];
  /** Delete destination files that do not exist on the source (excluded files are never deleted). */
  delete: boolean;
  /** Pulls only (absent = `refuse`): source names that are one local file (see NameCollisionMode). */
  collisions?: NameCollisionMode;
}

export interface FileTransferResult {
  counts: FileChangeCounts;
  bytes: number;
  /** Non-fatal problems (e.g. source files vanished during the transfer). */
  warnings: string[];
  /**
   * Present when the transport applied only `opts.allowed` (every transport does when it is given): the
   * changes it found or was given but skipped.
   */
  skipped?: SkippedFileChange[];
}

export interface FileTransferOptions {
  /** Byte progress total, when known. */
  totalBytes?: number;
  /** Apply only these changes (the previewed plan); everything else is skipped and listed in `skipped`. */
  allowed?: PlannedFileChanges;
  /**
   * A `keep-newest` pull: the groups the plan resolved (with `kept`). The apply never transfers another
   * member; SFTP/FTP, which list again, refuse with SYNC_PLAN_STALE when their listing has other groups.
   */
  nameCollisions?: readonly NameCollisionGroup[];
}

export interface RemoteSiteInfo {
  /** `home` option (no trailing slash). */
  home: string;
  siteUrl: string;
  /** ABSPATH as PHP sees it (no trailing slash), e.g. `/nas/content/live/<install>`. */
  absPath: string;
  /** Root used for transfers and WP-CLI (`/sites/<install>`, or the ssh host's `root`). */
  root: string;
  tablePrefix: string;
  multisite: boolean;
  wpVersion?: string;
  /**
   * The database server, from `SELECT VERSION()` (SSH) or the DB bridge's server info (SFTP/FTP):
   * e.g. `{ type: 'mariadb', version: '10.11.6' }`. Absent when the remote did not say.
   */
  db?: { type: 'mysql' | 'mariadb'; version: string };
}

export interface DbTableInfo {
  name: string;
  bytes: number;
}

export interface RemoteDbExportOptions {
  tables?: string[];
  excludeTables?: string[];
}

export interface Transport {
  readonly kind: 'ssh' | 'sftp' | 'ftp';
  /** Human-readable endpoint, e.g. `acmeprod@acmeprod.ssh.wpengine.net:/sites/acmeprod`. */
  readonly label: string;
  /** Open the connection (one authentication for the whole session). Idempotent. */
  connect(ctx: JobContext): Promise<void>;
  /**
   * Reachability + "is it WordPress" + URLs/paths/prefix. Cached per instance unless `refresh`. `step`: the
   * step a timeout of the probe reports (SSH: `probe`, or `verify` for the check after a push; default
   * `probe`); transports with their own steps (the DB bridge) ignore it.
   */
  probe(ctx: JobContext, opts?: { refresh?: boolean; step?: 'probe' | 'verify' }): Promise<RemoteSiteInfo>;
  /** What a transfer would change, without changing anything (dry run). */
  planFiles(spec: FileTransferSpec, ctx: JobContext): Promise<FileChangeSet>;
  /**
   * Run the transfer; reports byte progress through ctx.progress (total = `totalBytes` when known). With
   * `allowed`, the transport makes only those changes, after checking that each one still applies (see
   * FileTransferResult.skipped); without it, it compares and applies on its own.
   */
  transferFiles(spec: FileTransferSpec, ctx: JobContext, opts?: FileTransferOptions): Promise<FileTransferResult>;
  /**
   * T136: the permission bits (`& 0o7777`) of these remote folders (relative paths, no trailing `/`), by
   * path; a path that is not a folder there is left out. Only a transport whose writes give existing folders
   * the local folders' attributes implements it (SSH: rsync sends the folders above each file it writes), so
   * that a caller writing from a scratch copy can give that copy the remote's own modes.
   */
  folderModes?(paths: readonly string[], ctx: JobContext): Promise<Map<string, number>>;
  /**
   * Download remote files (relative paths) into `destDir`, keeping their relative layout. Missing files are
   * skipped (listed in `missing` when the transport can tell). A file that exists but cannot be downloaded
   * throws SYNC_BACKUP_FAILED (`details.path`).
   */
  downloadFiles(paths: string[], destDir: string, ctx: JobContext): Promise<{ warnings: string[]; missing?: string[] }>;
  /** Every table of the remote database (what a full export contains), with sizes. */
  dbTables(ctx: JobContext): Promise<DbTableInfo[]>;
  /** Export the remote DB to a local gzip file (`.sql.gz`), validated complete. */
  dbExport(destFile: string, ctx: JobContext, opts?: RemoteDbExportOptions): Promise<void>;
  /** Import a local plain `.sql` file into the remote DB. Remote temp files are removed in all cases. */
  dbImport(srcFile: string, ctx: JobContext): Promise<void>;
  /** Flush object/page caches after a push. Returns warnings (never throws for missing cache commands). */
  flushCaches(ctx: JobContext): Promise<string[]>;
  /**
   * SFTP/FTP (DB bridge) only: reach the bridge through `url` instead of the host's public URL; undefined
   * restores the public URL. `url` must be the public URL's host or its www alias (bridgeSiteCheck's
   * `bridgeUrl`), else SYNC_BAD_REQUEST. Per transport instance, never stored in the registry: the sync
   * engine sets it from the plan (contract sync-public-url-alias).
   */
  setBridgeUrl?(url: string | undefined): void;
  /** Close the connection (ssh master). Safe to call more than once. */
  close(): Promise<void>;
}
