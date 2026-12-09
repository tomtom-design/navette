/*
 * Transport contract: how the sync engine talks to a remote environment.
 * SshTransport (rsync + remote WP-CLI), SftpTransport and FtpTransport (manifest diff with the same rsync
 * filter semantics + temporary PHP DB bridge) implement the same plan/execute shape.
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

/** A change the apply found but did not make, because the previewed plan did not have it. */
export interface SkippedFileChange {
  path: string;
  action: FileAction;
  kind: FileKind;
  /**
   * `unplanned`: not in the plan (with that action). `exists`: planned as an add, but the destination now
   * has something at that path, which was never backed up.
   */
  reason: 'unplanned' | 'exists';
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
}

export interface FileTransferResult {
  counts: FileChangeCounts;
  bytes: number;
  /** Non-fatal problems (e.g. source files vanished during the transfer). */
  warnings: string[];
  /**
   * Present when the transport applied only `opts.allowed`: the changes it found but skipped. Absent when it
   * cannot restrict an apply to a plan (SSH: rsync compares and applies on its own).
   */
  skipped?: SkippedFileChange[];
}

export interface FileTransferOptions {
  /** Byte progress total, when known. */
  totalBytes?: number;
  /** Apply only these changes (the previewed plan); everything else is skipped and listed in `skipped`. */
  allowed?: PlannedFileChanges;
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
  /** Reachability + "is it WordPress" + URLs/paths/prefix. Cached per instance unless `refresh`. */
  probe(ctx: JobContext, opts?: { refresh?: boolean }): Promise<RemoteSiteInfo>;
  /** What a transfer would change, without changing anything (dry run). */
  planFiles(spec: FileTransferSpec, ctx: JobContext): Promise<FileChangeSet>;
  /**
   * Run the transfer; reports byte progress through ctx.progress (total = `totalBytes` when known). With
   * `allowed`, a transport that can restrict the apply makes only those changes (see FileTransferResult.skipped).
   */
  transferFiles(spec: FileTransferSpec, ctx: JobContext, opts?: FileTransferOptions): Promise<FileTransferResult>;
  /**
   * Download remote files (relative paths) into `destDir`, keeping their relative layout. Missing files are
   * skipped (listed in `missing` when the transport can tell). SFTP/FTP: a file that exists but cannot be
   * downloaded throws SYNC_BACKUP_FAILED (`details.path`).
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
  /** Close the connection (ssh master). Safe to call more than once. */
  close(): Promise<void>;
}
