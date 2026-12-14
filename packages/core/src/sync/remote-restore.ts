/*
 * Remote restore (contract backups-remote-restore, T136): a push's pre-push backups (the SQL dump and/or the
 * files folder) put back on the environment the push went to, and the files the push added removed. Works on
 * every transport (SSH, WP Engine, SFTP, FTP) through the Transport contract only.
 *
 * A plan/preview first (planRemoteRestore: connects read-only, probes the remote, compares files; nothing is
 * written), then a job (executeRemoteRestore, kind `backup.remote-restore`, under the site's job key and
 * cross-process lock): re-plan and compare, typed confirmation for a protected environment, back up the
 * remote's current state, WP Engine backup point (when configured), re-check, import the dump, upload the
 * folder's files and remove the added ones, flush caches, verify. The same safety rules as a push, all
 * enforced here.
 *
 * T136 follow-up: an added file is removed only while the remote still has it as the push sent it (its
 * recorded size; over SSH its mtime too; a link's target); tables are dropped only by a non-empty prefix,
 * never another install's (`wp_shop_` beside `wp_`); a dump whose home URL cannot be read needs
 * allowUnverified; SSH folders keep the remote's modes.
 *
 * Files are compared and sent as a push from a scratch copy of the backup folder (hard links, else copies
 * with their times): it also holds the folders above the added files, so every transport (rsync, SFTP/FTP
 * listings) compares inside them; only the backup's paths are selected, and the apply is restricted to the
 * planned changes (`allowed`), as every push.
 */
import { createHash } from 'node:crypto';
import { appendFile, chmod, copyFile, link, lstat, lutimes, mkdir, open, readdir, readlink, rm, stat, symlink, utimes } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { NavetteError, serializeError } from '../errors.js';
import type { Job, JobContext, JobManager } from '../jobs/index.js';
import { createTransport } from '../transports/index.js';
import type { TransportOptions } from '../transports/index.js';
import { ftpEndpointLabel, plainFtpSecurityWarnings, warnPlainFtpOnce } from '../transports/ftp/ftp-transport.js';
import { sftpEndpointLabel } from '../transports/sftp/sftp-transport.js';
import { bridgeSiteCheck } from '../transports/shared/remote-checks.js';
import type { BridgeSiteCheck } from '../transports/shared/remote-checks.js';
import { SYNC_STEP_TIMEOUTS_MS } from '../transports/shared/step-timeout.js';
import type { SyncStepName } from '../transports/shared/step-timeout.js';
import { stripTrailingSlash } from '../transports/ssh/ssh-transport.js';
import type { FileChange, FileChangeCounts, FileChangeSet, FileTransferResult, FileTransferSpec, RemoteSiteInfo, SkippedFileChange, Transport } from '../transports/types.js';
import { environmentNeedsInstall, isEnvironmentProtected, SecurityWarningSchema } from '../types/index.js';
import type { Environment, Site } from '../types/index.js';
import { isNotFound } from '../util/fs.js';
import { newId } from '../util/ids.js';
import { isPathInside } from '../util/paths.js';
import { translatedDumpFor } from '../util/sql-collations.js';
import type { DbServer } from '../util/sql-collations.js';
import { inspectDumpFile, readDumpSite, sanitizeDumpFile } from '../util/sql-dump.js';
import type { WpeApiClient } from '../wpengine/client.js';
import { readAddedList, writeAddedList } from './added-files.js';
import type { AddedFile } from './added-files.js';
import { listSiteBackups } from './backups.js';
import type { BackupItem } from './backups.js';
import { endpointText, environmentEndpoint, sameEndpoint } from './endpoint.js';
import { httpVerifyCheck } from './engine.js';
import {
  appendSyncHistory,
  assertConfirmed,
  backupBaseName,
  backupsDir,
  confirmationPhrase,
  readSyncHistory,
  requiresConfirmation,
  siteJobKey,
  withSiteLock,
} from './history.js';
import { defaultExcludes, pathSelectionRules } from './ignore.js';
import { RESTORE_LIST_MAX, SyncBackupSchema, unverifiedNote } from './restore.js';
import { diffLocalTables, tableList } from './tables.js';
import { historyEntryKind } from './types.js';
import type { SyncBackup, SyncDeps, SyncHistoryEntry, VerifyCheck } from './types.js';
import { createWpeBackupPoint, planWpeApi, purgeWpeCaches, wpeApiSteps } from './wpe.js';

/** Job kind of executeRemoteRestore (enqueueRemoteRestore). */
export const BACKUP_REMOTE_RESTORE_JOB_KIND = 'backup.remote-restore';

/** Above this many paths, the file comparison selects their folders instead of each path (rsync takes the rules as arguments). */
const EXACT_SELECTION_MAX = 1000;
/** What a push assumes when the remote does not report its database server (as the sync engine). */
const DB_BASELINE: DbServer = { type: 'mysql', version: '8.0' };

export const RemoteRestoreRequestSchema = z.object({
  siteId: z.string().min(1),
  /** The push whose pre-push backups are put back (T136: or a remote restore, to undo it). */
  historyEntryId: z.string().min(1),
  /** A subset of that entry's inventory ids (`remote-db`, `remote-files`); absent or empty: all of them. */
  items: z.array(z.string().min(1)).optional(),
  /**
   * As a local restore: allow backups the history does not name, and a files-only restore of a push recorded
   * before Navette saved the host it went to (its target cannot be checked).
   */
  allowUnverified: z.boolean().optional(),
});
export type RemoteRestoreRequest = z.infer<typeof RemoteRestoreRequestSchema>;

export const RemoteRestorePlanSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  /** Pass the plan back to executeRemoteRestore exactly as returned. */
  request: RemoteRestoreRequestSchema,
  siteId: z.string(),
  envId: z.string(),
  envName: z.string(),
  protected: z.boolean(),
  requiresConfirmation: z.boolean(),
  /** Exact text to type when `requiresConfirmation` (as a push: the WP Engine install name, else the site slug). */
  confirmationPhrase: z.string().optional(),
  /** The remote database is replaced by this dump. */
  db: z
    .object({
      file: z.string(),
      sizeBytes: z.number().int().nonnegative(),
      modifiedAt: z.string(),
      /** The dump's home URL (checked against the remote's current home). */
      home: z.string().optional(),
      /**
       * Tables of the site's prefix on the remote that the dump does not have (created since, e.g. by the push):
       * dropped, exactly these. Never with an empty prefix, nor a table of another install whose longer prefix
       * starts with the site's (`wp_shop_` beside `wp_`: it has its own `<prefix>options`).
       */
      dropTables: z.array(z.string()).optional(),
      /**
       * T136 follow-up: the push sent only this many selected tables (its `db.mode` was `tables`), but its
       * backup is the whole database: the restore puts back EVERY table (a warning says so).
       */
      selectedTablesPush: z.object({ tables: z.number().int().nonnegative() }).optional(),
    })
    .optional(),
  files: z
    .object({
      /** The pre-push files folder; absent when the push overwrote nothing (it only added files). */
      dir: z.string().optional(),
      /** Files written from the folder (overwritten, or put back), sorted, at most RESTORE_LIST_MAX. */
      upload: z.array(z.string()),
      /**
       * Files the push added, removed (sorted, at most RESTORE_LIST_MAX); the folders it added go once empty.
       * Only those the remote still has as the push sent them: the recorded size (and mtime over SSH, the
       * target of a link).
       */
      remove: z.array(z.string()),
      /** T136 follow-up: files the push added that changed on the remote since: left in place (sorted, at most RESTORE_LIST_MAX). */
      changed: z.array(z.string()).optional(),
      /** Exact numbers of files in `upload` and `remove`. */
      count: z.object({ upload: z.number().int().nonnegative(), remove: z.number().int().nonnegative() }),
      /** sha256 of the full lists: execute re-checks it (SYNC_PLAN_STALE). */
      digest: z.string(),
    })
    .optional(),
  /** A WP Engine backup point is created after Navette's own backup, before any write (as a push). */
  wpeBackupPoint: z.boolean(),
  /** Plain sentence: what is backed up first. */
  preBackup: z.string(),
  /** Each one blocks execution. */
  problems: z.array(z.string()),
  /** Destructive ones contain an uppercase REPLACED, DROPPED, OVERWRITTEN or REMOVED. */
  warnings: z.array(z.string()),
  /** Plain FTP (contract T120), as a push plan. */
  securityWarnings: z.array(SecurityWarningSchema).optional(),
});
export type RemoteRestorePlan = z.infer<typeof RemoteRestorePlanSchema>;

export const RemoteRestoreResultSchema = z.object({
  historyId: z.string(),
  restored: z.object({ db: z.boolean(), filesUploaded: z.number().int().nonnegative(), filesRemoved: z.number().int().nonnegative() }),
  /** The remote's pre-restore backups (`<ts>-<env>-pre-restore.sql.gz`, `<ts>-<env>-pre-restore-files/`, a WP Engine backup point). */
  backups: z.array(SyncBackupSchema),
  warnings: z.array(z.string()),
  /**
   * T136 follow-up: the checks after writing, as a push's (`remote home` after a database restore, `files
   * written`, `remote site responds`). A failed one is a warning ("Verification failed: check the site"); a
   * home URL that is not the backup's fails the restore instead (BACKUP_RESTORE_FAILED, PARTLY applied).
   */
  verification: z.object({ ok: z.boolean(), checks: z.array(z.object({ name: z.string(), ok: z.boolean(), detail: z.string() })) }).optional(),
});
export type RemoteRestoreResult = z.infer<typeof RemoteRestoreResultSchema>;

/** What planRemoteRestore / executeRemoteRestore need, as a push (SyncDeps). */
export interface RemoteRestoreDeps {
  dataDir: string;
  site: Site;
  /** Inject a transport (tests, a shared session): used as is, never closed here. Else one is created (and closed). */
  transport?: Transport;
  /** As a push: the SSH identity (`ssh.identity`), the SFTP/FTP files, the data dir. */
  transportOptions?: TransportOptions;
  /** WP Engine API: a backup point before the restore, a cache purge after (as a push). */
  wpeApi?: WpeApiClient;
  /** Timeouts of the steps run here (`wpe-backup-point`, `cache-purge`, `verify`); default SYNC_STEP_TIMEOUTS_MS. */
  stepTimeoutsMs?: Partial<Record<SyncStepName, number>>;
  /** T136 follow-up: HTTP status of a URL for the verify step, as a push's (default: fetch, redirects not followed). */
  httpStatus?: SyncDeps['httpStatus'];
  now?: () => Date;
}

export interface RemoteRestoreOptions {
  /** Typed confirmation phrase (protected environments). */
  confirmation?: string;
}

const firstLine = (err: unknown): string => ((err instanceof Error ? err.message : String(err)).split('\n')[0] ?? '').trim();
const when = (iso: string): string => `${iso.replace('T', ' ').slice(0, 19)} UTC`;
const bare = (p: string): string => p.replace(/\/+$/, '');
const parentsOf = (p: string): string[] => {
  const parts = p.split('/');
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
};
const byPath = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A docroot-relative path that stays inside it (no absolute path, no `.` or `..` segment). */
function safeRelative(p: string): boolean {
  const b = bare(p);
  return b !== '' && !b.startsWith('/') && !b.includes('\0') && b.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

/** A history entry whose remote backups a remote restore puts back: a push, or a remote restore (to undo it). */
function remoteUndoable(entry: SyncHistoryEntry): boolean {
  const kind = historyEntryKind(entry);
  return entry.direction === 'push' && (kind === 'sync' || kind === 'restore');
}

/** SFTP / FTP: the DB bridge's site check of the remote home against the environment's public URL (as a push). */
function bridgeCheck(env: Environment, remoteHome: string): BridgeSiteCheck | undefined {
  if (env.host.type === 'sftp') return bridgeSiteCheck(sftpEndpointLabel(env.host), env.host.publicUrl, remoteHome);
  if (env.host.type === 'ftp') return bridgeSiteCheck(ftpEndpointLabel(env.host), env.host.publicUrl, remoteHome);
  return undefined;
}

function listDigest(...lists: readonly (readonly string[])[]): string {
  return createHash('sha256').update(JSON.stringify(lists)).digest('hex');
}

/**
 * Prefixes of other WordPress installs in the same database whose prefix starts with the site's: each
 * `<prefix><x>options` table (`x` not empty) of `tables` gives `<prefix><x>` (`wp_shop_options`: `wp_shop_`).
 * Their tables are never dropped by the site's prefix.
 */
function siblingPrefixes(prefix: string, tables: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const t of tables) {
    if (prefix !== '' && t.startsWith(prefix) && t.endsWith('options') && t.length > prefix.length + 'options'.length) out.add(t.slice(0, -'options'.length));
  }
  return [...out].sort(byPath);
}

/** One transport for the whole plan or execute: the injected one, else created for the environment (and closed). */
class Connection {
  private transport: Transport | undefined;
  constructor(private readonly deps: RemoteRestoreDeps) {}
  get(env: Environment): Transport {
    this.transport ??= this.deps.transport ?? createTransport(env, this.deps.transportOptions);
    return this.transport;
  }
  async close(): Promise<void> {
    if (!this.deps.transport && this.transport) await this.transport.close();
  }
}

/** The files of the backup folder (and symbolic links, never followed), relative, sorted. */
async function folderFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const e of await readdir(path.join(root, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(r);
      else if (e.isFile() || e.isSymbolicLink()) out.push(r);
    }
  };
  await walk('');
  return out.sort(byPath);
}

/**
 * The scratch root the files are compared and sent from: each file of the backup folder (a hard link, else
 * a copy with its mode and times; a symbolic link as a link) and, for each added path, the nearest folder
 * above it that the push did not add (it is on the remote: the comparison then looks inside it).
 *
 * Its folders carry the attributes a transport may give the remote's (rsync sends the attributes of the
 * folders above the files it writes, existing ones included; SFTP and FTP create missing folders with them):
 * T136 follow-up: a folder the remote has (`remoteModes`, its permission bits read just before, SSH) gets
 * that mode (owner rwx added, so the scratch copy stays readable and removable), so an existing remote
 * folder is never widened (a 0700 folder stays 0700; the backup folder cannot tell: its folders are made
 * locally). Any other folder, one the restore may create: the backup folder's mode (at least rwxr-xr-x)
 * and time, else rwxr-xr-x. The folders that are only above removed files are never sent (rsync does not
 * write those files).
 */
async function buildStage(
  stage: string,
  folder: string | undefined,
  uploads: readonly string[],
  removes: readonly string[],
  addedDirs: ReadonlySet<string>,
  remoteModes: ReadonlyMap<string, number> | undefined,
): Promise<void> {
  for (const rel of uploads) {
    const src = path.join(folder!, rel);
    const dest = path.join(stage, rel);
    await mkdir(path.dirname(dest), { recursive: true });
    const st = await lstat(src);
    if (st.isSymbolicLink()) await symlink(await readlink(src), dest);
    else {
      try {
        await link(src, dest);
      } catch {
        await copyFile(src, dest);
        await chmod(dest, st.mode & 0o7777);
        await utimes(dest, st.atime, st.mtime);
      }
    }
  }
  const dirs = stageDirs(uploads, removes, addedDirs);
  for (const d of dirs) await mkdir(path.join(stage, d), { recursive: true });
  // deepest first: setting a folder's time after its children were made keeps it
  for (const d of [...dirs].sort((a, b) => b.split('/').length - a.split('/').length || byPath(a, b))) {
    const st = folder ? await lstat(path.join(folder, d)).catch(() => undefined) : undefined;
    const dest = path.join(stage, d);
    const remote = remoteModes?.get(d);
    if (remote !== undefined) await chmod(dest, remote | 0o700);
    else await chmod(dest, st?.isDirectory() ? (st.mode & 0o7777) | 0o755 : 0o755);
    if (st?.isDirectory()) await utimes(dest, st.atime, st.mtime);
  }
  await chmod(stage, 0o755);
}

/**
 * The folders of the scratch root (buildStage): those above each upload and, for each removed path, the
 * nearest folder above it that the push did not add, with the folders above that one.
 */
function stageDirs(uploads: readonly string[], removes: readonly string[], addedDirs: ReadonlySet<string>): Set<string> {
  const dirs = new Set<string>();
  for (const rel of uploads) for (const d of parentsOf(rel)) dirs.add(d);
  for (const rel of removes) {
    let parent = path.posix.dirname(bare(rel));
    while (parent !== '.' && addedDirs.has(parent)) parent = path.posix.dirname(parent);
    if (parent === '.') continue;
    for (const d of [...parentsOf(parent), parent]) dirs.add(d);
  }
  return dirs;
}

/**
 * The files the push added (`paths`, found on the remote) that changed there since: those the remote no
 * longer has as the push sent them (`recorded`, its added list). Compared by the transport itself, as a pull
 * of those paths into `dir`, a scratch folder of stand-ins with the recorded size and mtime (sparse files,
 * never read: every transport's quick check looks at size and whole-second mtime only), or the recorded
 * target of a link. Any difference is a change, except a mtime-only one where uploads may not keep their
 * times (SFTP, FTP: there the size is what is compared). Names the transport cannot compare on this Mac
 * (SYNC_NAME_COLLISION) count as changed: left in place.
 */
async function changedSincePush(transport: Transport, paths: readonly string[], recorded: ReadonlyMap<string, AddedFile>, dir: string, ctx: JobContext): Promise<Set<string>> {
  const changed = new Set<string>();
  const checked: string[] = [];
  for (const p of paths) {
    const a = recorded.get(p);
    if (!a) continue;
    const dest = path.join(dir, p);
    await mkdir(path.dirname(dest), { recursive: true });
    const seconds = a.mtimeMs / 1000;
    if (a.target !== undefined) {
      await symlink(a.target, dest);
      await lutimes(dest, seconds, seconds);
    } else {
      const fh = await open(dest, 'w', 0o600);
      try {
        await fh.truncate(a.size);
      } finally {
        await fh.close();
      }
      await utimes(dest, seconds, seconds);
    }
    checked.push(p);
  }
  if (checked.length === 0) return changed;
  const spec: FileTransferSpec = { direction: 'pull', localRoot: dir, filters: [...defaultExcludes(), ...pathSelectionRules(selectionPaths(checked))], delete: false };
  let set: FileChangeSet;
  try {
    set = await transport.planFiles(spec, ctx);
  } catch (err) {
    if (!(err instanceof NavetteError && err.code === 'SYNC_NAME_COLLISION')) throw err;
    return new Set(checked);
  }
  const candidates = new Set(checked);
  const sizeOnly = transport.kind !== 'ssh';
  for (const c of set.changes) {
    const p = bare(c.path);
    // the path itself, or what is inside it when it is a folder now
    const hit = candidates.has(p) ? p : parentsOf(p).find((d) => candidates.has(d));
    if (hit === undefined) continue;
    if (sizeOnly && hit === p && c.action === 'update' && c.kind === 'file' && recorded.get(p)?.target === undefined && c.bytes === recorded.get(p)?.size) continue;
    changed.add(hit);
  }
  return changed;
}

/** The paths the comparison selects: each one, or (past EXACT_SELECTION_MAX) their folders, then top folders. */
function selectionPaths(paths: readonly string[]): string[] {
  let sel = [...new Set(paths.map(bare))];
  for (const up of [(p: string) => path.posix.dirname(p), (p: string) => p.split('/')[0]!]) {
    if (sel.length <= EXACT_SELECTION_MAX) break;
    sel = [...new Set(sel.map((p) => (p.includes('/') ? up(p) : p)))];
  }
  return sel.sort(byPath);
}

/** What execute applies, beyond the serializable plan. */
interface FilesWork {
  spec: FileTransferSpec;
  allowed: { add: Set<string>; update: Set<string>; delete: Set<string> };
  /** Remote files written over (update): backed up first. */
  overwrite: string[];
  /** Added files removed: backed up first. */
  removeFiles: string[];
  totalBytes: number;
}

interface Resolved {
  plan: RemoteRestorePlan;
  env?: Environment;
  remote?: RemoteSiteInfo;
  files?: FilesWork;
  db?: { file: string; dropTables: string[]; tables: number };
}

/** The entry's remote backups as inventory items (missing ones included), in the entry's order. */
async function entryItems(entry: SyncHistoryEntry, deps: RemoteRestoreDeps): Promise<BackupItem[]> {
  const inventory = await listSiteBackups(deps.dataDir, deps.site);
  const out: BackupItem[] = [];
  for (const b of entry.backups) {
    if ((b.kind !== 'remote-db' && b.kind !== 'remote-files') || !b.path) continue;
    const name = path.basename(b.path);
    const item =
      inventory.items.find((i) => i.historyEntryId === entry.id && i.kind === b.kind && i.path !== undefined && path.basename(i.path) === name) ??
      inventory.items.find((i) => i.id === name && i.kind === b.kind);
    out.push(
      item ?? {
        id: name,
        kind: b.kind,
        at: entry.startedAt,
        path: b.path,
        state: 'missing',
        verified: true,
        historyEntryId: entry.id,
        description: b.description,
      },
    );
  }
  return out;
}

async function resolve(input: RemoteRestoreRequest, deps: RemoteRestoreDeps, ctx: JobContext, conn: Connection, scratch: string): Promise<Resolved> {
  const request = RemoteRestoreRequestSchema.parse(input);
  const { site, dataDir } = deps;
  if (request.siteId !== site.id) throw new NavetteError('SYNC_BAD_REQUEST', `Request is for site ${request.siteId}, not ${site.id}`);
  const now = deps.now?.() ?? new Date();
  const backupDir = backupsDir(dataDir, site.slug);

  // 0. The entry: a push (or a remote restore) of this site
  const entry = (await readSyncHistory(dataDir, site.id)).find((h) => h.id === request.historyEntryId);
  if (!entry) {
    throw new NavetteError('BACKUP_MISSING', `No sync history entry "${request.historyEntryId}" for ${site.slug}`, { details: { historyEntryId: request.historyEntryId } });
  }
  if (!remoteUndoable(entry)) {
    throw new NavetteError('SYNC_BAD_REQUEST', `${entry.id} is not a push: only a push's backups (or a remote restore's) are put back on its environment`, {
      details: { historyEntryId: entry.id },
    });
  }
  const what = historyEntryKind(entry) === 'restore' ? 'restore' : 'push';

  // 1. Its backups: the chosen ones, present, named by the history (else allowUnverified), regular on disk
  const candidates = await entryItems(entry, deps);
  if (candidates.length === 0 && !entry.files?.addedList) {
    throw new NavetteError('BACKUP_MISSING', `${entry.id} has no backup of ${entry.envName} and no list of the files it added: nothing to restore`, {
      details: { historyEntryId: entry.id },
    });
  }
  const explicit = request.items !== undefined && request.items.length > 0;
  const chosen: BackupItem[] = [];
  for (const id of explicit ? [...new Set(request.items)] : candidates.map((c) => c.id)) {
    const item = candidates.find((c) => c.id === id);
    if (!item) {
      throw new NavetteError('SYNC_BAD_REQUEST', `${id} is not a backup of ${entry.id} (navette backups list ${site.slug} shows them)`, {
        details: { id, historyEntryId: entry.id },
      });
    }
    chosen.push(item);
  }
  const warnings: string[] = [];
  for (const item of chosen) {
    if (item.state !== 'present') {
      throw new NavetteError(
        'BACKUP_MISSING',
        item.state === 'missing' ? `${item.id} is named in the sync history but is no longer on disk` : `${item.id} could not be checked: it is not restored`,
        { details: { id: item.id, state: item.state } },
      );
    }
    if (!item.verified) {
      if (!request.allowUnverified) {
        throw new NavetteError('BACKUP_UNVERIFIED', `${unverifiedNote(item.id)}. Restore it only if you know where it came from`, { details: { id: item.id } });
      }
      warnings.push(unverifiedNote(item.id));
    }
    const st = item.path !== undefined && isPathInside(item.path, backupDir) ? await lstat(item.path).catch(() => undefined) : undefined;
    if (!st || (item.kind === 'remote-files' ? !st.isDirectory() : !st.isFile())) {
      throw new NavetteError('BACKUP_MISSING', `${item.id} is not a regular backup ${item.kind === 'remote-files' ? 'folder' : 'file'} in ${backupDir}`, {
        details: { id: item.id },
      });
    }
  }
  const dbItem = chosen.find((i) => i.kind === 'remote-db');
  const filesItem = chosen.find((i) => i.kind === 'remote-files');
  const filesInScope = !explicit || filesItem !== undefined;

  // 2. The environment: still there, on the host the push used
  const env = site.environments.find((e) => e.id === entry.envId);
  const problems: string[] = [];
  const plan: RemoteRestorePlan = {
    id: newId('rrestore'),
    createdAt: now.toISOString(),
    request,
    siteId: site.id,
    envId: entry.envId,
    envName: env?.name ?? entry.envName,
    protected: env ? isEnvironmentProtected(env) : false,
    requiresConfirmation: env ? requiresConfirmation('push', env) : false,
    wpeBackupPoint: false,
    preBackup: 'Nothing is backed up: the restore cannot run',
    problems,
    warnings,
  };
  if (!env) {
    problems.push(`The environment ${entry.envName} the ${what} went to no longer exists: its backups have nowhere to go back to`);
    return { plan };
  }
  if (plan.requiresConfirmation) plan.confirmationPhrase = confirmationPhrase(site, env);
  const current = environmentEndpoint(env);
  if (entry.endpoint && current && !sameEndpoint(entry.endpoint, current)) {
    problems.push(
      `The host of ${env.name} changed since the ${what} (${endpointText(entry.endpoint)}, now ${endpointText(current)}): its backups are not put on another host`,
    );
  }
  if (environmentNeedsInstall(env)) problems.push(`Environment "${env.name}" has no WP Engine install name yet: set it first`);
  if (problems.length > 0) return { plan, env };

  // 3. Connect (read-only) and probe
  const transport = conn.get(env);
  const securityWarnings = plainFtpSecurityWarnings(env.host);
  if (securityWarnings) {
    warnPlainFtpOnce(ctx);
    plan.securityWarnings = securityWarnings;
  }
  const remote = await ctx.step(`Connect to ${env.name}`, () => transport.probe(ctx));
  const remoteHome = stripTrailingSlash(remote.home);
  const check = bridgeCheck(env, remote.home);
  if (check) {
    transport.setBridgeUrl?.(check.relation === 'www-alias' ? check.bridgeUrl : undefined);
    if (check.relation === 'www-alias') ctx.info(check.message);
    // the DB bridge may reach another site's database, and files would be written (and removed) in its root
    if (check.relation === 'mismatch') problems.push(dbItem ? check.message : check.filesPushMessage);
  }

  // 4. Database
  let db: Resolved['db'];
  if (dbItem) {
    const file = dbItem.path!;
    const name = path.basename(file);
    const st = await stat(file);
    const facts = await ctx.step('Read the database backup', () => readDumpSite(file, { prefix: remote.tablePrefix }));
    if (!facts.complete || facts.tables.length === 0) problems.push(`${name} is incomplete (no table, or no "Dump completed" trailer): it is not imported`);
    const home = facts.home !== undefined ? stripTrailingSlash(facts.home.trim()) : undefined;
    // A dump whose home cannot be read cannot be checked against the remote: never imported unless allowed.
    if (home === undefined) {
      if (request.allowUnverified) warnings.push(`Could not read the home URL in ${name}: ${env.name} is not checked against it (allowed)`);
      else problems.push(`Could not read the home URL in ${name}: ${env.name} cannot be checked against it. Allow it explicitly (allowUnverified, --unverified)`);
    } else if (home !== remoteHome) {
      problems.push(`The backup's home URL ${home} is not the home URL of ${env.name} now (${remoteHome}): it is not put back there`);
    }
    if (remote.multisite) problems.push('Multisite database restore is not supported yet');
    const prefix = remote.tablePrefix;
    let drop: string[] = [];
    let siblingWarning: string | undefined;
    if (prefix === '') {
      if (facts.tables.length > 0) {
        warnings.push(`${env.name} has no table prefix: the tables of ${env.name} that the backup does not have are NOT dropped (nothing tells them from another install's)`);
      }
    } else if (facts.tables.includes(`${prefix}options`)) {
      const tables = (await ctx.step(`List the tables of ${env.name}`, () => transport.dbTables(ctx))).map((t) => t.name);
      // Another install whose prefix starts with the site's (`wp_shop_` beside `wp_`): never dropped.
      const siblings = siblingPrefixes(prefix, [...facts.tables, ...tables]);
      const theirs = (t: string): boolean => siblings.some((s) => t.startsWith(s));
      const stale = diffLocalTables(tables, facts.tables, prefix).drop;
      drop = stale.filter((t) => !theirs(t)).sort(byPath);
      if (siblings.length > 0) {
        const back = facts.tables.filter(theirs);
        const kept = stale.filter(theirs);
        siblingWarning =
          `The ${env.name} database is shared with other WordPress install(s) (table prefix ${siblings.join(', ')}): ` +
          `${back.length > 0 ? `the backup puts back their ${back.length} table(s) too, and ` : ''}their tables the backup does not have are NOT dropped${kept.length > 0 ? `: ${tableList(kept)}` : ''}`;
      }
    } else if (facts.tables.length > 0) {
      warnings.push(`${name} has no ${prefix}options table: the tables it does not have are NOT dropped`);
    }
    const foreign = facts.tables.filter((t) => !t.startsWith(prefix));
    if (foreign.length > 0) warnings.push(`${foreign.length} table(s) of the backup do not start with ${prefix}: they are put back too: ${tableList(foreign)}`);
    warnings.push(`The ${env.name} database is REPLACED by the backup from ${when(dbItem.at)}`);
    // Undoing a selected-tables push: its backup is the whole database, so every table goes back.
    const selected = what === 'push' && entry.db?.mode === 'tables' ? { tables: entry.db.tables } : undefined;
    if (selected) {
      warnings.push(
        `That push sent only ${selected.tables} selected table(s), but its backup is the WHOLE database: EVERY table of ${env.name} goes back to ${when(dbItem.at)}, ` +
          'and what changed since in the tables the push never touched (orders, users, form entries) is lost (the pre-restore backup keeps it)',
      );
    }
    if (siblingWarning) warnings.push(siblingWarning);
    if (drop.length > 0) warnings.push(`${drop.length} table(s) of ${env.name} that the backup does not have are DROPPED (the pre-restore backup keeps them): ${drop.join(', ')}`);
    plan.db = {
      file,
      sizeBytes: st.size,
      modifiedAt: st.mtime.toISOString(),
      ...(home !== undefined ? { home } : {}),
      ...(drop.length > 0 ? { dropTables: drop } : {}),
      ...(selected ? { selectedTablesPush: selected } : {}),
    };
    db = { file, dropTables: drop, tables: facts.tables.length };
  }

  // 5. A push recorded before T136 has no endpoint: the dump's home is the check (step 4), files alone have none
  if (!entry.endpoint && !dbItem) {
    const why = `This ${what} was recorded before Navette saved the host it went to`;
    if (request.allowUnverified) warnings.push(`${why}: ${env.name} is not checked against it (allowed)`);
    else problems.push(`${why}: ${env.name} cannot be checked against it. Restore its database too, or allow it explicitly (allowUnverified, --unverified)`);
  }

  // 6. Files: the folder's files written back, the files the push added removed
  let files: FilesWork | undefined;
  const addsRecorded = entry.files?.addedList !== undefined || (entry.files !== undefined && (entry.files.counts?.add ?? 1) + (entry.files.counts?.dirsAdded ?? 0) > 0);
  if (!filesInScope && addsRecorded) {
    warnings.push(`Only the database is restored: the files the ${what} added stay on ${env.name} (to remove them too, restore the whole ${what}: ${entry.id})`);
  }
  if (filesInScope) {
    const uploads = filesItem ? (await folderFiles(filesItem.path!)).filter(safeRelative) : [];
    const added = await addedPaths(entry, backupDir, env.name, what, warnings);
    const uploadSet = new Set(uploads);
    const removeFiles = added.files.filter((p) => !uploadSet.has(p));
    const removeDirs = added.dirs;
    if (uploads.length + removeFiles.length + removeDirs.length > 0) {
      const stage = path.join(scratch, 'stage');
      const removes = [...removeFiles, ...removeDirs];
      // SSH: the folders above the files written get the remote's own modes (never widened by the restore)
      const dirs = [...stageDirs(uploads, removes, new Set(removeDirs))];
      const modes =
        transport.folderModes && dirs.length > 0 ? await ctx.step(`Read the folder modes on ${env.name}`, () => transport.folderModes!(dirs, ctx)) : undefined;
      await buildStage(stage, filesItem?.path, uploads, removes, new Set(removeDirs), modes);
      const spec: FileTransferSpec = {
        direction: 'push',
        localRoot: stage,
        filters: [...defaultExcludes(), ...pathSelectionRules(selectionPaths([...uploads, ...removeFiles, ...removeDirs]))],
        delete: removeFiles.length + removeDirs.length > 0,
      };
      const set = await ctx.step('Compare files (dry run)', () => transport.planFiles(spec, ctx));
      files = classify(set.changes, spec, uploadSet, new Set(removeFiles), new Set(removeDirs));
      // Only the added files the remote still has as the push sent them are removed: the others stay.
      let changed: string[] = [];
      if (files.removeFiles.length > 0) {
        const work = files;
        const since = await ctx.step(`Check the files the ${what} added`, () => changedSincePush(transport, work.removeFiles, added.recorded, path.join(scratch, 'check'), ctx));
        changed = work.removeFiles.filter((p) => since.has(p));
        work.removeFiles = work.removeFiles.filter((p) => !since.has(p));
        for (const p of changed) work.allowed.delete.delete(p);
      }
      const changedSet = new Set(changed);
      if (changed.length > 0) {
        const shown = changed.slice(0, 20).join(', ');
        warnings.push(
          `${changed.length} file(s) the ${what} added were changed on ${env.name} since: left in place: ${shown}${changed.length > 20 ? ` (+${changed.length - 20} more)` : ''}`,
        );
      }
      const up = [...files.allowed.add, ...files.allowed.update].filter((p) => !p.endsWith('/')).sort(byPath);
      const upActions = up.map((p) => `${files!.allowed.update.has(p) ? 'update' : 'add'} ${p}`);
      const goneDirs = [...files.allowed.delete].filter((p) => p.endsWith('/')).sort(byPath);
      // in a folder the push added, a file it did not add (any other delete is outside the restore: ignored)
      const inAdded = (p: string): boolean => parentsOf(bare(p)).some((d) => removeDirs.includes(d));
      const others = set.changes.filter((c) => c.action === 'delete' && !files!.allowed.delete.has(c.path) && !changedSet.has(bare(c.path)) && inAdded(c.path)).length;
      if (others > 0) warnings.push(`${others} file(s) in folders the ${what} added on ${env.name} were made since: left in place, with their folders`);
      if (up.length + files.removeFiles.length + goneDirs.length === 0) {
        if (changed.length === 0) warnings.push(`The files of the backup are already on ${env.name} as they were: no file to restore`);
        files = undefined;
      } else {
        plan.files = {
          ...(filesItem ? { dir: filesItem.path! } : {}),
          upload: up.slice(0, RESTORE_LIST_MAX),
          remove: files.removeFiles.slice(0, RESTORE_LIST_MAX),
          ...(changed.length > 0 ? { changed: changed.slice(0, RESTORE_LIST_MAX) } : {}),
          count: { upload: up.length, remove: files.removeFiles.length },
          digest: listDigest(upActions, files.removeFiles, goneDirs, changed),
        };
        if (up.length > 0) {
          warnings.push(`${up.length} file(s) on ${env.name} are OVERWRITTEN with (or put back from) their copy in ${path.basename(filesItem?.path ?? '')}`);
        }
        if (files.removeFiles.length > 0 || goneDirs.length > 0) {
          warnings.push(
            `${files.removeFiles.length} file(s) the ${what} added are REMOVED from ${env.name}${goneDirs.length > 0 ? `, and ${goneDirs.length} folder(s) it added once empty` : ''}`,
          );
        }
        for (const [n, verb] of [
          [up.length, 'written'],
          [files.removeFiles.length, 'removed'],
        ] as const) {
          if (n > RESTORE_LIST_MAX) warnings.push(`${n - RESTORE_LIST_MAX} of the ${n} file(s) ${verb} are not listed in this preview (it lists the first ${RESTORE_LIST_MAX})`);
        }
      }
    }
  }
  if (!plan.db && !plan.files && problems.length === 0) problems.push(`Nothing to restore: ${env.name} already matches the ${what}'s backups`);

  // 7. What is backed up first, and the WP Engine backup point
  const saved = (files?.overwrite.length ?? 0) + (files?.removeFiles.length ?? 0);
  const parts = [plan.db ? `the ${env.name} database` : '', saved > 0 ? `the ${saved} file(s) the restore overwrites or removes` : ''].filter(Boolean);
  plan.preBackup =
    parts.length > 0 ? `Before writing anything, Navette backs up ${parts.join(' and ')} into ${backupDir}` : `Nothing on ${env.name} is overwritten or removed: no backup needed`;
  plan.wpeBackupPoint = planWpeApi('push', env, deps.wpeApi)?.backupPoint === true;
  return { plan, env, remote, ...(files ? { files } : {}), ...(db ? { db } : {}) };
}

/**
 * The planned changes the restore makes: a file of the backup folder written (add or update) and the folders
 * it needs, an added file or folder removed. Anything else the comparison found (a file made since in a
 * folder the push added) is left alone.
 */
function classify(changes: readonly FileChange[], spec: FileTransferSpec, uploads: ReadonlySet<string>, removeFiles: ReadonlySet<string>, removeDirs: ReadonlySet<string>): FilesWork {
  const parents = new Set([...uploads].flatMap(parentsOf));
  const allowed = { add: new Set<string>(), update: new Set<string>(), delete: new Set<string>() };
  const overwrite: string[] = [];
  const removed: string[] = [];
  let totalBytes = 0;
  for (const c of changes) {
    const p = bare(c.path);
    if (c.action === 'delete') {
      if (c.kind === 'dir' ? removeDirs.has(p) : removeFiles.has(p)) {
        allowed.delete.add(c.path);
        if (c.kind !== 'dir') removed.push(p);
      }
      continue;
    }
    if (c.kind === 'dir') {
      if (c.action === 'add' && parents.has(p)) allowed.add.add(c.path);
      continue;
    }
    if (!uploads.has(p)) continue;
    allowed[c.action].add(c.path);
    totalBytes += c.bytes;
    if (c.action === 'update') overwrite.push(c.path);
  }
  return { spec, allowed, overwrite: overwrite.sort(byPath), removeFiles: removed.sort(byPath), totalBytes };
}

/**
 * The files and folders the entry added (its `files.addedList`), docroot-relative, with each file's recorded
 * entry (size, mtime, link target: what the remote must still have for it to be removed); a warning when not
 * recorded.
 */
async function addedPaths(
  entry: SyncHistoryEntry,
  backupDir: string,
  envName: string,
  what: string,
  warnings: string[],
): Promise<{ files: string[]; dirs: string[]; recorded: Map<string, AddedFile> }> {
  const none = { files: [], dirs: [], recorded: new Map<string, AddedFile>() };
  const list = entry.files?.addedList;
  if (!list) {
    const c = entry.files?.counts;
    if (entry.files && !(c && c.add === 0 && c.dirsAdded === 0)) {
      // An entry with an endpoint was written by a Navette that lists added files: its list was not written.
      warnings.push(
        entry.endpoint
          ? `The list of files this ${what} added was not recorded: the files it added stay on ${envName}`
          : `This ${what} was recorded before Navette listed the files it adds: the files it added stay on ${envName}`,
      );
    }
    return none;
  }
  if (!isPathInside(list, backupDir)) {
    warnings.push(`The list of files the ${what} added is outside the backups folder (${list}): they stay on ${envName}`);
    return none;
  }
  let entries;
  try {
    entries = await readAddedList(list);
  } catch (err) {
    warnings.push(
      isNotFound(err)
        ? `The list of files the ${what} added is gone (${list}): they stay on ${envName}`
        : `Could not read the list of files the ${what} added (${firstLine(err)}): they stay on ${envName}`,
    );
    return none;
  }
  const files: string[] = [];
  const dirs: string[] = [];
  const recorded = new Map<string, AddedFile>();
  let unsafe = 0;
  for (const a of entries) {
    if (!safeRelative(a.path)) unsafe++;
    else if (a.path.endsWith('/')) dirs.push(bare(a.path));
    else {
      files.push(a.path);
      recorded.set(a.path, a);
    }
  }
  if (unsafe > 0) warnings.push(`${unsafe} entry(ies) of the list of files the ${what} added are not docroot paths: ignored`);
  return { files: files.sort(byPath), dirs: dirs.sort(byPath), recorded };
}

/**
 * Preview a remote restore (contract backups-remote-restore): connects read-only and probes the remote,
 * reads the dump's home URL and tables, compares the backup folder with the remote. `problems` block it: the
 * environment is gone or its saved host is not the one the push used, the dump's home URL is not the remote's
 * home now or cannot be read (unless allowUnverified), a push recorded before T136 restored without its
 * database (unless allowUnverified), a DB bridge that reaches another site, nothing to restore. It checks the
 * files the push added against its list (a dry-run pull of them; those changed since are left in place).
 * Refuses an unknown entry or a gone backup (BACKUP_MISSING),
 * an entry that is not a push (SYNC_BAD_REQUEST), a backup the history does not name (BACKUP_UNVERIFIED,
 * unless allowUnverified). Writes nothing (a scratch copy of the folder, removed before it returns).
 */
export async function planRemoteRestore(deps: RemoteRestoreDeps, request: RemoteRestoreRequest, ctx: JobContext): Promise<RemoteRestorePlan> {
  const conn = new Connection(deps);
  const scratch = path.join(deps.dataDir, 'tmp', newId('rrplan'));
  try {
    return (await resolve(request, deps, ctx, conn, scratch)).plan;
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    await conn.close().catch(() => undefined);
  }
}

const sameList = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean =>
  (a ?? []).length === (b ?? []).length && (a ?? []).every((v, i) => v === b?.[i]);

/** SYNC_PLAN_STALE unless the fresh plan puts back and removes what the preview showed. */
function assertSamePlan(given: RemoteRestorePlan, fresh: RemoteRestorePlan): void {
  const stale = (what: string): NavetteError => new NavetteError('SYNC_PLAN_STALE', `${what} changed since the preview: nothing was changed, preview again`);
  if (given.envId !== fresh.envId) throw stale('The environment');
  const gd = given.db;
  const fd = fresh.db;
  if (gd?.file !== fd?.file || gd?.sizeBytes !== fd?.sizeBytes || gd?.modifiedAt !== fd?.modifiedAt || gd?.home !== fd?.home || !sameList(gd?.dropTables, fd?.dropTables)) {
    throw stale('The database to restore');
  }
  const gf = given.files;
  const ff = fresh.files;
  if (gf?.dir !== ff?.dir || gf?.digest !== ff?.digest || gf?.count.upload !== ff?.count.upload || gf?.count.remove !== ff?.count.remove) {
    throw stale(`The files to restore on ${fresh.envName}`);
  }
  if (given.wpeBackupPoint !== fresh.wpeBackupPoint) throw stale('The WP Engine backup point');
}

/** The applying steps: the one running when it failed may have written part of its work. */
type RemoteStep = 'db' | 'files';
const STEP_TEXT: Record<RemoteStep, string> = { db: 'while importing the database', files: 'while restoring files' };

function describeRestored(r: RemoteRestoreResult['restored']): string {
  return [r.db ? 'the database' : '', r.filesUploaded + r.filesRemoved > 0 ? `${r.filesUploaded} file(s) written, ${r.filesRemoved} removed` : ''].filter(Boolean).join(', ');
}

const describeRemoteBackup = (b: SyncBackup): string => (b.kind === 'wpe-backup-point' ? `WP Engine backup point ${b.name ?? '?'}` : (b.path ?? b.name ?? '?'));

/**
 * BACKUP_RESTORE_FAILED naming the remote's pre-restore backups (`details.backups`), what was applied
 * (`details.restored`), the step that stopped midway (`details.interrupted`: what it wrote may be there, the
 * message says PARTLY applied) and the restore's history entry (`details.historyId`: restoring it with
 * `--remote` goes back).
 */
function remoteRestoreFailed(
  err: unknown,
  envName: string,
  backups: readonly SyncBackup[],
  restored: RemoteRestoreResult['restored'],
  interrupted: RemoteStep | undefined,
  historyId: string,
): NavetteError {
  const cause = (firstLine(err) || 'unknown error').replace(/\.$/, '');
  const applied = describeRestored(restored);
  const where = [interrupted ? STEP_TEXT[interrupted] : '', applied ? `after restoring ${applied}` : ''].filter(Boolean).join(', ');
  const how = interrupted === 'db' ? ' (the database may be partly imported)' : interrupted === 'files' ? ' (some files may be written or removed)' : '';
  const partly = interrupted !== undefined || applied ? `The restore is PARTLY applied${how}` : `Nothing was changed on ${envName}`;
  const saved = backups.length ? `${envName} from before the restore is backed up in ${backups.map(describeRemoteBackup).join(' and ')}` : 'Nothing had to be backed up first';
  const code = (err as { code?: unknown }).code;
  return new NavetteError('BACKUP_RESTORE_FAILED', `Restore of ${envName} failed${where ? ` ${where}` : ''}: ${cause}. ${partly}. ${saved}`, {
    cause: err,
    details: {
      historyId,
      backups: backups.map((b) => ({ ...b })),
      restored: { ...restored },
      ...(interrupted ? { interrupted } : {}),
      ...(typeof code === 'string' ? { causeCode: code } : {}),
    },
  });
}

/** The first second from `start` whose pre-restore names are all free in the backups folder. */
async function freeStamp(start: Date, backupDir: string, envName: string): Promise<Date> {
  let t = Math.floor(start.getTime() / 1000) * 1000;
  const taken = async (p: string): Promise<boolean> => lstat(p).then(
    () => true,
    () => false,
  );
  for (let i = 0; i < 300; i++, t += 1000) {
    const base = path.join(backupDir, backupBaseName(new Date(t), envName, 'pre-restore'));
    if ((await taken(`${base}.sql.gz`)) || (await taken(`${base}-files`)) || (await taken(`${base}-added.json.gz`))) continue;
    break;
  }
  return new Date(t);
}

/** A backup write that fails or is cancelled leaves nothing in the backups folder (as the sync engine's). */
async function removedOnFailure<T>(dest: string, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (err) {
    await rm(dest, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

/** The plain SQL to import: the dump sanitized (complete, or nothing is imported), the stale tables dropped after it, collations the server knows. */
async function importFile(dump: string, drop: readonly string[], dir: string, server: DbServer, ctx: JobContext): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const sql = path.join(dir, 'restore.sql');
  const { complete } = await sanitizeDumpFile(dump, sql, { outputGzip: false });
  if (!complete) throw new NavetteError('SYNC_BACKUP_FAILED', `${path.basename(dump)} is incomplete: nothing was imported`);
  if (drop.length > 0) {
    const drops = drop.map((t) => `DROP TABLE IF EXISTS \`${t.replace(/`/g, '``')}\`;`).join('\n');
    await appendFile(sql, `\n-- Navette: tables the backup does not have\nSET FOREIGN_KEY_CHECKS=0;\n${drops}\n`);
  }
  const translated = await translatedDumpFor(sql, server, ctx);
  return translated ?? sql;
}

/**
 * Run a remote restore plan (job kind `backup.remote-restore`; see enqueueRemoteRestore) under the site's
 * cross-process lock (op `restore`). Order: re-plan and compare (SYNC_PLAN_STALE; SYNC_BLOCKED for problems);
 * typed confirmation for a protected environment (SYNC_CONFIRMATION_REQUIRED / _MISMATCH, as a push; nothing
 * written, no history); back up the remote (`<ts>-<env>-pre-restore.sql.gz`, `<ts>-<env>-pre-restore-files/`:
 * every file overwritten or removed); WP Engine backup point when the plan says so (a failure stops it, nothing
 * written); re-check the remote home, import the dump (then drop the tables it does not have); write the
 * folder's files and remove the added ones (the transport applies only the planned changes); flush caches
 * (and purge WP Engine's); verify (verifyRestore: a home URL that is not the backup's is SYNC_VERIFY_FAILED,
 * so BACKUP_RESTORE_FAILED, PARTLY applied; other failed checks are warnings, `result.verification`).
 * Appends its own history entry (`kind: 'restore'`, `direction: 'push'`, `backups` =
 * the pre-restore backups, `files.addedList` = the files it put back that were not there, so restoring that
 * entry undoes it). From the backup on, a failure is BACKUP_RESTORE_FAILED (see remoteRestoreFailed).
 */
export async function executeRemoteRestore(input: RemoteRestorePlan, deps: RemoteRestoreDeps, opts: RemoteRestoreOptions, ctx: JobContext): Promise<RemoteRestoreResult> {
  const plan = RemoteRestorePlanSchema.parse(input);
  const { site, dataDir } = deps;
  if (plan.siteId !== site.id) throw new NavetteError('SYNC_BAD_REQUEST', `Plan is for site ${plan.siteId}, not ${site.id}`);
  if (plan.problems.length > 0) throw new NavetteError('SYNC_BLOCKED', `Restore blocked: ${plan.problems.join('; ')}`);
  return await withSiteLock(dataDir, site.id, { op: 'restore', jobId: ctx.jobId, planId: plan.id }, async () => {
    const conn = new Connection(deps);
    const historyId = newId('restore');
    const scratch = path.join(dataDir, 'tmp', historyId);
    try {
      const fresh = await ctx.step('Check the plan', () => resolve(plan.request, deps, ctx, conn, scratch));
      assertSamePlan(plan, fresh.plan);
      if (fresh.plan.problems.length > 0) throw new NavetteError('SYNC_BLOCKED', `Restore blocked: ${fresh.plan.problems.join('; ')}`);
      const env = fresh.env!;
      // Protection from the live environment too (never trust a plan to lower it).
      assertConfirmed(
        { requiresConfirmation: plan.requiresConfirmation || requiresConfirmation('push', env), confirmationPhrase: confirmationPhrase(site, env), env: { name: env.name } },
        opts.confirmation,
      );
      const wpe = wpeApiSteps({ direction: 'push', ...(plan.wpeBackupPoint ? { wpeApi: { backupPoint: true, purgeCache: true } } : {}) }, env, deps.wpeApi);
      return await apply(plan, fresh, conn.get(env), env, deps, ctx, { historyId, scratch, wpe });
    } finally {
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
      await conn.close().catch(() => undefined);
    }
  });
}

async function apply(
  plan: RemoteRestorePlan,
  fresh: Resolved,
  transport: Transport,
  env: Environment,
  deps: RemoteRestoreDeps,
  ctx: JobContext,
  run: { historyId: string; scratch: string; wpe: ReturnType<typeof wpeApiSteps> },
): Promise<RemoteRestoreResult> {
  const { site, dataDir } = deps;
  const now = (): Date => deps.now?.() ?? new Date();
  const stepMs = (s: SyncStepName): number => deps.stepTimeoutsMs?.[s] ?? SYNC_STEP_TIMEOUTS_MS[s];
  const backupDir = backupsDir(dataDir, site.slug);
  const started = now();
  const backups: SyncBackup[] = [];
  const warnings: string[] = [...fresh.plan.warnings];
  const restored: RemoteRestoreResult['restored'] = { db: false, filesUploaded: 0, filesRemoved: 0 };
  const files = fresh.files;
  let counts: FileChangeCounts | undefined;
  let bytes: number | undefined;
  let addedList: string | undefined;
  let interrupted: RemoteStep | undefined;
  let failure: unknown;
  let transferred: FileTransferResult | undefined;
  let verification: RemoteRestoreResult['verification'];
  try {
    // 1. Back up the remote: its database, every file the restore overwrites or removes ------------------
    const stamp = await ctx.step(`Back up ${env.name}`, async () => {
      const ts = await freeStamp(now(), backupDir, env.name);
      const base = path.join(backupDir, backupBaseName(ts, env.name, 'pre-restore'));
      await mkdir(backupDir, { recursive: true, mode: 0o700 });
      if (fresh.db) {
        const file = `${base}.sql.gz`;
        await removedOnFailure(file, async () => {
          await transport.dbExport(file, ctx);
          const check = await inspectDumpFile(file);
          if (!check.complete || !check.hasCreateTable) throw new NavetteError('SYNC_BACKUP_FAILED', `The backup of the ${env.name} database ${file} is incomplete`);
        });
        backups.push({ kind: 'remote-db', path: file, description: `${env.name} database before the restore` });
      }
      const save = files ? [...new Set([...files.overwrite, ...files.removeFiles])] : [];
      if (save.length > 0 && files) {
        const dir = `${base}-files`;
        const res = await removedOnFailure(dir, () => transport.downloadFiles(save, dir, ctx));
        warnings.push(...res.warnings);
        // Gone since the preview: nothing to write over or remove there (never written without a backup).
        const missing = new Set(res.missing ?? []);
        for (const p of missing) {
          files.allowed.update.delete(p);
          files.allowed.delete.delete(p);
        }
        if (missing.size > 0) warnings.push(`Skipped ${missing.size} file(s) gone from ${env.name} since the preview: ${[...missing].slice(0, 20).join(', ')}`);
        backups.push({ kind: 'remote-files', path: dir, description: `${save.length - missing.size} remote file(s) that the restore overwrites or removes` });
      }
      if (backups.length === 0) ctx.info(`Nothing on ${env.name} is overwritten: no backup needed`);
      for (const b of backups) ctx.info(`Backup: ${b.path ?? ''} (${b.description})`);
      return ts;
    });

    // 2. WP Engine backup point: after Navette's own backup; a failure stops it before anything is written
    if (run.wpe?.backupPoint) {
      const wpe = run.wpe;
      backups.push(
        await ctx.step('WP Engine backup point', () => createWpeBackupPoint(wpe, describeRemoteScope(plan), site, ctx, { timeoutMs: stepMs('wpe-backup-point'), operation: 'restore' })),
      );
    }

    // 3. Database: re-check, then import -----------------------------------------------------------------
    if (fresh.db && fresh.remote) {
      const dbWork = fresh.db;
      const remote = fresh.remote;
      const sql = await ctx.step('Prepare the database backup', () => importFile(dbWork.file, dbWork.dropTables, run.scratch, remote.db ?? DB_BASELINE, ctx));
      await ctx.step(`Check ${env.name}`, async () => {
        const live = await transport.probe(ctx, { refresh: true });
        if (stripTrailingSlash(live.home) !== stripTrailingSlash(remote.home)) {
          throw new NavetteError('SYNC_PLAN_STALE', `The home URL of ${env.name} changed (${remote.home} → ${live.home}): nothing was imported, preview again`);
        }
      });
      interrupted = 'db';
      await ctx.step(`Import the database into ${env.name}`, () => transport.dbImport(sql, ctx));
      interrupted = undefined;
      restored.db = true;
    }

    // 4. Files: the folder's files written, the added ones removed (only the planned changes) -------------
    if (files) {
      const recordAdds = async (adds: readonly string[]): Promise<void> => {
        if (adds.length === 0) return;
        const file = path.join(backupDir, `${backupBaseName(stamp, env.name, 'pre-restore')}-added.json.gz`);
        try {
          if ((await writeAddedList(file, files.spec.localRoot, adds)) > 0) addedList = file;
        } catch (err) {
          warnings.push(`Could not list the files the restore put back (${firstLine(err)}): undoing it leaves them in place`);
        }
      };
      interrupted = 'files';
      let res;
      try {
        res = await ctx.step('Restore files', () => transport.transferFiles(files.spec, ctx, { allowed: files.allowed, totalBytes: files.totalBytes }));
      } catch (err) {
        // what it may have put back: undoing the restore removes it (each one still checked by the transport)
        await recordAdds([...files.allowed.add]);
        throw err;
      }
      transferred = res;
      interrupted = undefined;
      counts = res.counts;
      bytes = res.bytes;
      restored.filesUploaded = res.counts.add + res.counts.update;
      restored.filesRemoved = res.counts.delete;
      warnings.push(...res.warnings);
      const skipped: SkippedFileChange[] = res.skipped ?? [];
      if (skipped.length > 0) {
        warnings.push(`Skipped ${skipped.length} change(s) that no longer applied: ${skipped.slice(0, 20).map((s) => `${s.action} ${s.path} (${s.reason})`).join(', ')}`);
      }
      const notAdded = new Set(skipped.filter((s) => s.action === 'add').map((s) => s.path));
      await recordAdds([...files.allowed.add].filter((p) => !notAdded.has(p)));
    }

    // 5. Caches --------------------------------------------------------------------------------------------
    await ctx.step('Flush caches', async () => {
      warnings.push(...(await transport.flushCaches(ctx)));
    });
    if (run.wpe?.purgeCache) {
      const wpe = run.wpe;
      await ctx.step('Purge WP Engine cache', async () => {
        warnings.push(...(await purgeWpeCaches(wpe, ctx, { dataDir, now, stepTimeoutMs: stepMs('cache-purge') })));
      });
    }

    // 6. Verify, as a push: a home URL that is not the backup's fails it (PARTLY applied); any other failed
    //    check is a warning ----------------------------------------------------------------------------------
    const checked = await ctx.step('Verify', () => verifyRestore(transport, env, fresh, restored.db, transferred, deps, ctx, stepMs('verify')));
    verification = { ok: checked.checks.every((c) => c.ok), checks: checked.checks };
    for (const c of checked.checks) {
      if (c.ok) ctx.info(`ok: ${c.name}: ${c.detail}`);
      else ctx.warn(`FAILED: ${c.name}: ${c.detail}`);
    }
    if (checked.mismatched.length > 0) {
      const shown = checked.mismatched.slice(0, 20).join(', ');
      warnings.push(`${checked.mismatched.length} file(s) on ${env.name} are not as the restore wrote them: ${shown}${checked.mismatched.length > 20 ? ` (+${checked.mismatched.length - 20} more)` : ''}`);
    }
    if (!verification.ok) warnings.push('Verification failed: check the site');
    ctx.info(`Restored ${describeRestored(restored) || 'nothing'} on ${env.name}`);
  } catch (err) {
    const applied = describeRestored(restored);
    if (interrupted !== undefined || applied) warnings.push(`The restore stopped${interrupted ? ` ${STEP_TEXT[interrupted]}` : ''}: it is PARTLY applied`);
    failure = remoteRestoreFailed(err, env.name, backups, restored, interrupted, run.historyId);
    throw failure;
  } finally {
    const ended = now();
    const entry: SyncHistoryEntry = {
      id: run.historyId,
      planId: plan.id,
      jobId: ctx.jobId,
      siteId: site.id,
      siteSlug: site.slug,
      envId: env.id,
      envName: env.name,
      direction: 'push',
      status: failure === undefined ? 'succeeded' : ctx.signal.aborted ? 'cancelled' : 'failed',
      startedAt: started.toISOString(),
      endedAt: ended.toISOString(),
      durationMs: ended.getTime() - started.getTime(),
      backups,
      warnings,
      kind: 'restore',
    };
    const endpoint = environmentEndpoint(env);
    if (endpoint) entry.endpoint = endpoint;
    if (files) {
      entry.files = { paths: [], delete: files.allowed.delete.size > 0, ...(counts ? { counts, bytes: bytes ?? 0 } : {}), ...(addedList ? { addedList } : {}) };
    }
    if (fresh.db) entry.db = { mode: 'full', tables: fresh.db.tables };
    if (fresh.plan.securityWarnings) entry.securityWarnings = fresh.plan.securityWarnings;
    if (failure !== undefined) {
      const e = serializeError(failure);
      entry.error = { message: e.message, ...(e.code ? { code: e.code } : {}) };
    }
    await appendSyncHistory(dataDir, entry).catch((e: unknown) => ctx.warn(`Could not write the sync history: ${String(e)}`));
  }
  return { historyId: run.historyId, restored, backups, warnings, ...(verification ? { verification } : {}) };
}

/**
 * The Verify step of a remote restore, as a push's: after a database restore the remote home, probed again,
 * must be the backup's (the plan checked it was the remote's): else SYNC_VERIFY_FAILED, which fails the
 * restore (PARTLY applied). The files written and removed are compared again (the same comparison as the plan:
 * a planned write that still differs, a removed file still there, are `mismatched`), and the site must answer
 * a GET (2xx/3xx). A check that cannot run is a failed check, never a failed restore.
 */
async function verifyRestore(
  transport: Transport,
  env: Environment,
  fresh: Resolved,
  restoredDb: boolean,
  transferred: FileTransferResult | undefined,
  deps: RemoteRestoreDeps,
  ctx: JobContext,
  timeoutMs: number,
): Promise<{ checks: VerifyCheck[]; mismatched: string[] }> {
  const checks: VerifyCheck[] = [];
  let mismatched: string[] = [];
  const remote = fresh.remote!;
  if (restoredDb) {
    const expected = stripTrailingSlash(remote.home);
    let home: string | undefined;
    try {
      home = stripTrailingSlash((await transport.probe(ctx, { refresh: true, step: 'verify' })).home);
    } catch (err) {
      checks.push({ name: 'remote home', ok: false, detail: `could not read it: ${firstLine(err)}` });
    }
    if (home !== undefined && home !== expected) {
      throw new NavetteError('SYNC_VERIFY_FAILED', `The home URL of ${env.name} is ${home} after the restore, not the backup's ${expected}: check the site`, {
        details: { home, expected },
      });
    }
    if (home !== undefined) checks.push({ name: 'remote home', ok: true, detail: `${home} (expected ${expected})` });
  }
  if (fresh.files && transferred) {
    const f = fresh.files;
    const skipped = new Set((transferred.skipped ?? []).map((s) => s.path));
    const written = new Set([...f.allowed.add, ...f.allowed.update].filter((p) => !p.endsWith('/') && !skipped.has(p)));
    const removed = new Set([...f.allowed.delete].filter((p) => !p.endsWith('/') && !skipped.has(p)));
    try {
      const again = await transport.planFiles(f.spec, ctx);
      mismatched = [...new Set(again.changes.filter((c) => c.kind !== 'dir' && (c.action === 'delete' ? removed.has(c.path) : written.has(c.path))).map((c) => c.path))].sort(byPath);
      checks.push(
        mismatched.length === 0
          ? { name: 'files written', ok: true, detail: `${written.size} written and ${removed.size} removed file(s) as planned on ${env.name}` }
          : { name: 'files written', ok: false, detail: `${mismatched.length} file(s) not as the restore wrote them: ${mismatched.slice(0, 20).join(', ')}` },
      );
    } catch (err) {
      checks.push({ name: 'files written', ok: false, detail: `could not compare them again: ${firstLine(err)}` });
    }
  }
  checks.push(await httpVerifyCheck(remote.home, 'remote site responds', { timeoutMs, ...(deps.httpStatus ? { httpStatus: deps.httpStatus } : {}) }));
  return { checks, mismatched };
}

/** What a plan restores, for job titles: "database + files", "files", "database". */
export function describeRemoteScope(plan: Pick<RemoteRestorePlan, 'db' | 'files'>): string {
  return [plan.db ? 'database' : '', plan.files ? 'files' : ''].filter(Boolean).join(' + ') || 'nothing';
}

/** Queue executeRemoteRestore on a JobManager (kind `backup.remote-restore`, the site's exclusive key: never beside a sync). */
export function enqueueRemoteRestore(jobs: JobManager, plan: RemoteRestorePlan, deps: RemoteRestoreDeps, opts: RemoteRestoreOptions = {}): Job<RemoteRestoreResult> {
  return jobs.enqueue(BACKUP_REMOTE_RESTORE_JOB_KIND, (ctx) => executeRemoteRestore(plan, deps, opts, ctx), {
    title: `Restore ${describeRemoteScope(plan)} on ${plan.envName}`,
    exclusiveKey: siteJobKey(deps.site.id),
    meta: { siteId: deps.site.id, envId: plan.envId, planId: plan.id, historyEntryId: plan.request.historyEntryId },
  });
}
