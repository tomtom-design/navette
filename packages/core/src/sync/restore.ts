/*
 * Restore local backups onto the local site (contract backups-restore, T133): a pull's DB snapshot and/or
 * its pre-pull files archive (or a restore's own pre-restore backups, to undo it). A plan/preview first
 * (planBackupRestore: what is overwritten and removed, nothing written), then a job (executeBackupRestore,
 * kind `backup.restore`, under the site's job key and cross-process lock): re-check the plan, back up the
 * current local state, restore the DB, extract the files, remove the files the pull added.
 */
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, realpath, rm, rmdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { NavetteError, serializeError } from '../errors.js';
import type { Job, JobContext, JobManager } from '../jobs/index.js';
import type { DbSnapshotInfo, LocalTarget, RuntimeProvider } from '../runtime/types.js';
import type { Site } from '../types/index.js';
import { isNotFound } from '../util/fs.js';
import { newId } from '../util/ids.js';
import { isPathInside } from '../util/paths.js';
import { readAddedList, writeAddedList } from './added-files.js';
import type { AddedFile } from './added-files.js';
import { archiveProblems, createTarGz, describeProblems, extractTarGz, memberPath, readTarGzMembers, restorableFiles, targetProblems } from './archive.js';
import type { TarMember } from './archive.js';
import { BackupItemSchema, listSiteBackups } from './backups.js';
import type { BackupItem } from './backups.js';
import { appendSyncHistory, backupBaseName, backupsDir, fileTimestamp, readSyncHistory, siteJobKey, withSiteLock } from './history.js';
import { removalDay } from './removed-log.js';
import { removeFailedSnapshot, snapshotNamesBefore } from './snapshot-cleanup.js';
import { historyEntryKind } from './types.js';
import type { SyncBackup, SyncHistoryEntry } from './types.js';

/** Job kind of executeBackupRestore (enqueueBackupRestore). */
export const BACKUP_RESTORE_JOB_KIND = 'backup.restore';
/** Most paths a plan lists in `files.overwrite`, `added.remove` and `added.changed` (counts stay exact). */
export const RESTORE_LIST_MAX = 500;

const SNAPSHOT_ID_PREFIX = 'snapshot:';
/** What DDEV accepts as a snapshot name; never starts with `-` (it is passed as an argument). */
const SNAPSHOT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export const RestoreRequestSchema = z.object({
  siteId: z.string().min(1),
  /**
   * BackupItem ids (listSiteBackups): at most one `local-db-snapshot` and one `local-files`. `snapshot:<name>`
   * may name any snapshot the runtime lists. May be empty when `historyEntryId` is given (T172).
   */
  items: z.array(z.string().min(1)),
  /**
   * T172: the sync history entry this restore undoes, a pull or a restore of this site (the CLI sends it for a
   * history entry id, with that entry's local backups as `items`). Its added files are removed (unless
   * keepAdded), also when it has no files archive: a pull that only added files, a restore that only put
   * files back. T177: when it made a files archive that is not part of this restore (pruned, missing,
   * name-only), they are kept unless removeAddedWithoutArchive. Without it, added files are removed only
   * for the entry of the chosen files archive: a database snapshot alone never removes files.
   */
  historyEntryId: z.string().min(1).optional(),
  /** Leave the files the pull added in place. */
  keepAdded: z.boolean().optional(),
  /**
   * T177: with historyEntryId, remove the files the entry added even though the files archive it made is
   * not part of this restore (what it overwrote or deleted is then NOT put back: a mix of its files and
   * the local ones). Never implied; keepAdded wins.
   */
  removeAddedWithoutArchive: z.boolean().optional(),
  /** Allow items the site's sync history does not name (T167: BACKUP_UNVERIFIED otherwise). */
  allowUnverified: z.boolean().optional(),
});
export type RestoreRequest = z.infer<typeof RestoreRequestSchema>;

/** `SyncBackup` (sync/types.ts) for IPC / JSON. */
export const SyncBackupSchema = z.object({
  kind: z.enum(['local-db-snapshot', 'local-files', 'remote-db', 'remote-files', 'wpe-backup-point']),
  path: z.string().optional(),
  name: z.string().optional(),
  description: z.string(),
});

const AddedListedSchema = z.object({
  /** Added files still as the pull wrote them: removed unless keepAdded (capped at RESTORE_LIST_MAX). */
  remove: z.array(z.string()),
  /** Added files modified since: left in place (capped). */
  changed: z.array(z.string()),
  /** Exact number of files in `remove`. */
  count: z.number().int().nonnegative(),
  truncated: z.boolean(),
  /** T172: sha256 of the full `remove`, `changed` (and T174 `dirs`) lists (beyond the cap): execute re-checks it (SYNC_PLAN_STALE). */
  digest: z.string().optional(),
  /**
   * T174: folders it added that are real folders now, docroot-relative without a trailing `/` (sorted,
   * capped). Listed only alongside files to remove (empty when `remove` is): removed after them, once
   * empty, unless keepAdded. Never removed when they are not listed here.
   */
  dirs: z.array(z.string()).optional(),
  /** T174: exact number of folders in `dirs`. */
  dirCount: z.number().int().nonnegative().optional(),
  /**
   * T177: set when the files in `remove` (and the folders in `dirs`) stay in place: `keepAdded` (asked), or
   * `archiveLeftOut` (the entry undone made a files archive that is not part of this restore, and
   * removeAddedWithoutArchive is not set: its files part cannot be undone). Absent: they are removed.
   */
  kept: z.enum(['keepAdded', 'archiveLeftOut']).optional(),
});

export const RestorePlanSchema = z.object({
  id: z.string(),
  siteId: z.string(),
  createdAt: z.string(),
  items: z.array(BackupItemSchema),
  /** The local DB is replaced by this snapshot. */
  db: z
    .object({
      snapshot: z.string(),
      at: z.string(),
      /** T172: the snapshot's identity in the runtime's listing (bytes, file time): execute re-checks it (SYNC_PLAN_STALE). */
      sizeBytes: z.number().int().nonnegative().optional(),
      modifiedAt: z.string().optional(),
    })
    .optional(),
  /** Archive members written over (or back into) the docroot (sorted, capped at RESTORE_LIST_MAX). */
  files: z
    .object({
      archive: z.string(),
      overwrite: z.array(z.string()),
      count: z.number().int().nonnegative(),
      truncated: z.boolean(),
      /** T172: the archive's identity (bytes, file time) and a sha256 of every member written: execute re-checks them (SYNC_PLAN_STALE). */
      sizeBytes: z.number().int().nonnegative().optional(),
      modifiedAt: z.string().optional(),
      digest: z.string().optional(),
    })
    .optional(),
  /** Files the pull (or restore) added; `{ unknown: true }`: recorded before T133, they stay in place. */
  added: z.union([AddedListedSchema, z.object({ unknown: z.literal(true) })]).optional(),
  /** What is backed up first. */
  preRestore: z.object({ db: z.boolean(), files: z.boolean() }),
  warnings: z.array(z.string()),
  blockers: z.array(z.string()),
  /** The request this plan answers (keepAdded / allowUnverified carried to execute). Absent: the items, no options. */
  request: RestoreRequestSchema.optional(),
});
export type RestorePlan = z.infer<typeof RestorePlanSchema>;

export const RestoreResultSchema = z.object({
  planId: z.string(),
  /** Snapshot `navette-<ts>-pre-restore` and/or `<ts>-local-pre-restore-files.tar.gz`. */
  preRestoreBackups: z.array(SyncBackupSchema),
  restored: z.object({
    /** The snapshot restored. */
    db: z.string().optional(),
    /** Files written from the archive. */
    files: z.number().int().nonnegative().optional(),
    /** Added files removed. */
    removed: z.number().int().nonnegative().optional(),
  }),
  historyId: z.string(),
});
export type RestoreResult = z.infer<typeof RestoreResultSchema>;

/** The runtime calls a restore makes: the local target (snapshots, docroot) and the site's state. */
export type RestoreRuntime = Pick<RuntimeProvider, 'localTarget' | 'status'>;

export interface RestoreDeps {
  dataDir: string;
  site: Site;
  runtime: RestoreRuntime;
  now?: () => Date;
}

/** Whether the site's sync history names this item (inventory `verified`): a restore trusts only those unless allowUnverified. */
export function isVerifiedBackup(item: Pick<BackupItem, 'verified'>): boolean {
  return item.verified;
}

/** Why a backup the history does not name is not trusted (T170 wording): the BACKUP_UNVERIFIED refusal and the plan's warning. */
export function unverifiedNote(id: string): string {
  return `${id} is not named in this site's sync history: it may belong to another site that used the same name, or be incomplete`;
}

const firstLine = (err: unknown): string => ((err instanceof Error ? err.message : String(err)).split('\n')[0] ?? '').trim();
const when = (iso: string): string => `${iso.replace('T', ' ').slice(0, 19)} UTC`;

/** A docroot-relative path that stays inside the docroot (no absolute path, no `..`). */
function safeRelative(p: string): boolean {
  return !p.startsWith('/') && !p.split('/').includes('..') && memberPath(p) !== '';
}

async function exists(p: string): Promise<boolean> {
  return lstat(p).then(
    () => true,
    () => false,
  );
}

/** An added file now: `same` (as the pull wrote it: removable), `changed` (left in place) or `gone`. Never follows a symbolic link. */
async function addedState(docroot: string, a: AddedFile): Promise<'same' | 'changed' | 'gone'> {
  const rel = memberPath(a.path);
  const parts = rel.split('/');
  for (let i = 1; i < parts.length; i++) {
    const st = await lstat(path.join(docroot, ...parts.slice(0, i))).catch(() => undefined);
    if (!st) return 'gone';
    if (!st.isDirectory()) return 'changed'; // a symbolic link (or a file) where a folder was: never followed
  }
  const st = await lstat(path.join(docroot, rel)).catch(() => undefined);
  if (!st) return 'gone';
  if (st.isDirectory()) return 'changed';
  return st.size === a.size && st.mtimeMs === a.mtimeMs ? 'same' : 'changed';
}

/** Every component of `rel` under `docroot` is a real folder (no symbolic link on the way). */
async function realFolder(docroot: string, rel: string): Promise<boolean> {
  const parts = rel.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const st = await lstat(path.join(docroot, ...parts.slice(0, i))).catch(() => undefined);
    if (!st?.isDirectory()) return false;
  }
  return true;
}

/** A history entry a restore can undo locally: a pull, or a local restore (T136: a remote restore is `direction: 'push'`). */
function undoable(entry: SyncHistoryEntry): boolean {
  const kind = historyEntryKind(entry);
  return entry.direction === 'pull' && (kind === 'restore' || kind === 'sync');
}

/** A history entry whose added files a restore can remove: a pull, or a restore (what it put back). */
function recordsAdds(entry: SyncHistoryEntry): boolean {
  return entry.files !== undefined && undoable(entry);
}

/** sha256 of full lists (T172): the plan shows at most RESTORE_LIST_MAX paths, execute compares all of them. */
function listDigest(...lists: readonly (readonly string[])[]): string {
  return createHash('sha256').update(JSON.stringify(lists)).digest('hex');
}

/** The docroot-relative paths an archive writes as files (sorted, unique): `files.overwrite` and its digest. */
function restorableMembers(all: readonly TarMember[]): string[] {
  return [...new Set(restorableFiles(all).map((m) => memberPath(m.name)))].sort();
}

/** "MySQL 8.0", "MariaDB 10.11". */
const dbLabel = (type: string | undefined, version: string | undefined): string =>
  `${type === 'mysql' ? 'MySQL' : type === 'mariadb' ? 'MariaDB' : type === 'postgres' ? 'PostgreSQL' : (type ?? '?')} ${version ?? '?'}`;

interface AddedResolution {
  added?: RestorePlan['added'];
  /** Every removable file (the plan lists at most RESTORE_LIST_MAX). */
  remove: AddedFile[];
  /** Folders it added, real folders now: removed once empty, only alongside `remove` (empty when `remove` is). */
  dirs: string[];
}

/**
 * `p`, a path a history entry recorded in the backups folder, as `backupDir` spells it; undefined when it is
 * not there (T174). Lexically inside: as is. Else directly in a folder whose realpath is the backups
 * folder's (another spelling of the data folder: a symlink, /tmp vs /private/tmp): re-spelled under
 * `backupDir`. As the inventory matches backups (T172): only folders are resolved, never the file itself.
 */
async function inBackupsFolder(p: string, backupDir: string): Promise<string | undefined> {
  if (isPathInside(p, backupDir)) return p;
  const abs = path.resolve(p);
  const base = path.basename(abs);
  if (base === '') return undefined;
  const real = (d: string): Promise<string> => realpath(d).catch(() => path.resolve(d));
  return (await real(path.dirname(abs))) === (await real(backupDir)) ? path.join(backupDir, base) : undefined;
}

/** Why the files an entry added stay in place (T177: `added.kept`); undefined: they are removed. */
type KeepReason = 'keepAdded' | 'archiveLeftOut';

async function addedFromEntry(
  entry: SyncHistoryEntry,
  docroot: string,
  backupDir: string,
  restoredPaths: ReadonlySet<string>,
  keep: KeepReason | undefined,
  warnings: string[],
): Promise<AddedResolution> {
  const what = historyEntryKind(entry) === 'restore' ? 'the restore' : 'the pull';
  const unknown = (warning: string): AddedResolution => {
    warnings.push(warning);
    return { added: { unknown: true }, remove: [], dirs: [] };
  };
  const recorded = entry.files?.addedList;
  if (!recorded) {
    const c = entry.files?.counts;
    if (c && c.add === 0 && c.dirsAdded === 0) return { remove: [], dirs: [] };
    return unknown(`${what === 'the pull' ? 'This pull' : 'This restore'} was recorded before Navette listed the files it adds: the files it added stay in place`);
  }
  const list = await inBackupsFolder(recorded, backupDir);
  if (list === undefined) return unknown(`The list of files ${what} added is outside the backups folder (${recorded}): they stay in place`);
  const gone = `The list of files ${what} added is gone (${list}): they stay in place`;
  const unreadable = (err: unknown): string => `Could not read the list of files ${what} added (${firstLine(err)}): they stay in place`;
  // T177: the list itself is lstat-ed: a symbolic link (or anything but a regular file) at its name is never read
  let st: Stats;
  try {
    st = await lstat(list);
  } catch (err) {
    return unknown(isNotFound(err) ? gone : unreadable(err));
  }
  if (!st.isFile()) return unknown(`The list of files ${what} added is not a regular file (${list}): they stay in place`);
  let entries: AddedFile[];
  try {
    entries = await readAddedList(list);
  } catch (err) {
    return unknown(isNotFound(err) ? gone : unreadable(err));
  }
  const remove: AddedFile[] = [];
  const changed: string[] = [];
  const listedDirs = new Set<string>();
  let unsafe = 0;
  for (const a of entries) {
    if (!safeRelative(a.path)) {
      unsafe++;
      continue;
    }
    const rel = memberPath(a.path);
    if (a.path.endsWith('/')) {
      listedDirs.add(rel);
      continue;
    }
    if (restoredPaths.has(rel)) continue; // the archive writes it back instead
    const s = await addedState(docroot, a);
    if (s === 'same') remove.push({ ...a, path: rel });
    else if (s === 'changed') changed.push(rel);
  }
  remove.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  changed.sort();
  // T174: its folders go only alongside files it added that are removed (and only those that are real folders
  // now): a plan never removes folders alone, and every folder it may remove is in the preview and the digest.
  const dirs: string[] = [];
  if (remove.length > 0) for (const d of [...listedDirs].sort()) if (await realFolder(docroot, d)) dirs.push(d);
  if (unsafe > 0) warnings.push(`${unsafe} entry(ies) of the list of files ${what} added are not docroot paths: ignored`);
  if (remove.length > 0) {
    warnings.push(
      keep === 'archiveLeftOut'
        ? // T177: removing them alone would leave what it overwrote as it wrote it: a mix nobody chose
          `Without its files archive, the files part of ${entry.id} cannot be undone: the ${remove.length} file(s) ${what} added are KEPT`
        : keep === 'keepAdded'
          ? `Keeping the ${remove.length} file(s) ${what} added`
          : `${remove.length} file(s) ${what} added are REMOVED`,
    );
  }
  if (!keep && remove.length > RESTORE_LIST_MAX) {
    warnings.push(`${remove.length - RESTORE_LIST_MAX} of the ${remove.length} file(s) to remove are not listed in this preview (it lists the first ${RESTORE_LIST_MAX})`);
  }
  if (!keep && dirs.length > 0) {
    warnings.push(
      `${dirs.length} folder(s) ${what} added are removed if left empty` +
        (dirs.length > RESTORE_LIST_MAX ? ` (this preview lists the first ${RESTORE_LIST_MAX})` : ''),
    );
    // T177: the pre-restore archive holds files only: undoing this restore re-creates a folder only for a file in it
    warnings.push('If this restore is undone, the folders it removes come back only with files in them: empty ones are not put back');
  }
  if (changed.length > 0) warnings.push(`${changed.length} file(s) ${what} added were changed since: left in place`);
  return {
    added: {
      remove: remove.slice(0, RESTORE_LIST_MAX).map((a) => a.path),
      changed: changed.slice(0, RESTORE_LIST_MAX),
      count: remove.length,
      truncated: remove.length > RESTORE_LIST_MAX || changed.length > RESTORE_LIST_MAX || dirs.length > RESTORE_LIST_MAX,
      digest: listDigest(
        remove.map((a) => a.path),
        changed,
        dirs,
      ),
      dirs: dirs.slice(0, RESTORE_LIST_MAX),
      dirCount: dirs.length,
      ...(keep ? { kept: keep } : {}),
    },
    remove,
    dirs,
  };
}

/** A plan with everything execute needs that the (capped, serializable) plan does not carry. */
interface Resolved {
  plan: RestorePlan;
  local: LocalTarget;
  docroot: string;
  /** Restorable archive members (sorted, docroot-relative). */
  members: string[];
  remove: AddedFile[];
  dirs: string[];
  /** T177: the added files stay in place (keepAdded, or the entry's files archive left out): `remove` and `dirs` are not removed. */
  keepAdded: boolean;
  /** The environment recorded on the restore's history entry: the restored pull's; `local` (id '') when there is none or a restore is undone (T180). */
  env: { id: string; name: string };
}

async function resolve(input: RestoreRequest, deps: RestoreDeps, ctx: JobContext): Promise<Resolved> {
  const request = RestoreRequestSchema.parse(input);
  const { site, dataDir, runtime } = deps;
  if (request.siteId !== site.id) throw new NavetteError('SYNC_BAD_REQUEST', `Request is for site ${request.siteId}, not ${site.id}`);
  const local = runtime.localTarget(site);
  const now = deps.now?.() ?? new Date();
  const backupDir = backupsDir(dataDir, site.slug);
  if (request.items.length === 0 && request.historyEntryId === undefined) {
    throw new NavetteError('SYNC_BAD_REQUEST', 'Name a backup to restore, or the sync history entry to undo');
  }
  const inventory = await listSiteBackups(dataDir, site, { runtime });
  const history = await readSyncHistory(dataDir, site.id);

  // 0. The history entry the request undoes (T172): a pull or a restore of this site
  let named: SyncHistoryEntry | undefined;
  if (request.historyEntryId !== undefined) {
    const id = request.historyEntryId;
    named = history.find((h) => h.id === id);
    if (!named) throw new NavetteError('BACKUP_MISSING', `No sync history entry "${id}" for ${site.slug}`, { details: { historyEntryId: id } });
    if (!undoable(named)) {
      throw new NavetteError('SYNC_BAD_REQUEST', `${id} is not a pull or a restore: only those can be undone with local backups`, { details: { historyEntryId: id } });
    }
  }

  // 1. The items, from the inventory (any snapshot the runtime lists may be named too: `navette db restore`)
  const items: BackupItem[] = [];
  /** Items the history does not name, taken with allowUnverified: each one gets a warning. */
  const unverified: string[] = [];
  let listing: DbSnapshotInfo[] | undefined;
  for (const id of [...new Set(request.items)]) {
    let item = inventory.items.find((i) => i.id === id);
    if (!item && id.startsWith(SNAPSHOT_ID_PREFIX)) {
      const name = id.slice(SNAPSHOT_ID_PREFIX.length);
      try {
        listing ??= await local.listSnapshots(ctx);
      } catch (err) {
        throw new NavetteError('BACKUP_MISSING', `Could not list the database snapshots of ${site.slug}: ${firstLine(err)}`, { cause: err, details: { id } });
      }
      const s = listing.find((x) => x.name === name);
      if (s) {
        item = BackupItemSchema.parse({
          id,
          kind: 'local-db-snapshot',
          at: s.at ?? now.toISOString(),
          name,
          ...(s.sizeBytes !== undefined ? { sizeBytes: s.sizeBytes } : {}),
          state: 'present',
          // listed by the runtime, not in the inventory: no history entry names it
          verified: false,
        });
      }
    }
    if (!item) throw new NavetteError('BACKUP_MISSING', `No backup "${id}" for ${site.slug} (navette backups list ${site.slug} shows them)`, { details: { id } });
    if (item.kind === 'remote-db' || item.kind === 'remote-files') {
      throw new NavetteError(
        'BACKUP_RESTORE_UNSUPPORTED',
        `${id} is a backup of ${item.envName ?? 'a remote environment'} (${item.kind}): only local backups (a database snapshot, a files archive) can be restored onto the local site`,
        { details: { id, kind: item.kind } },
      );
    }
    // Anything but present (missing, and T170's `unknown`: the listing could not check it) is refused.
    if (item.state !== 'present') {
      throw new NavetteError(
        'BACKUP_MISSING',
        // T175: one Navette removed says so; T180: neutral (a prune or `backups delete`), on the local day
        item.state === 'missing' && item.removedAt !== undefined
          ? `${id} was removed by Navette on ${removalDay(item.removedAt)}: it can no longer be restored`
          : item.state === 'missing'
            ? `${id} is named in the sync history but is no longer on disk`
            : `${id} could not be checked (its listing failed): it is not restored`,
        { details: { id, state: item.state, ...(item.removedAt !== undefined ? { removedAt: item.removedAt } : {}) } },
      );
    }
    if (!isVerifiedBackup(item)) {
      if (!request.allowUnverified) {
        throw new NavetteError('BACKUP_UNVERIFIED', `${unverifiedNote(id)}. Restore it only if you know where it came from`, { details: { id } });
      }
      unverified.push(id);
    }
    items.push(item);
  }
  const dbItems = items.filter((i) => i.kind === 'local-db-snapshot');
  const fileItems = items.filter((i) => i.kind === 'local-files');
  if (dbItems.length > 1 || fileItems.length > 1) {
    throw new NavetteError('SYNC_BAD_REQUEST', 'Restore at most one database snapshot and one files archive at a time');
  }
  const dbItem = dbItems[0];
  const filesItem = fileItems[0];
  if (named) {
    if (filesItem && filesItem.historyEntryId !== named.id) {
      throw new NavetteError('SYNC_BAD_REQUEST', `${filesItem.id} is not a backup of ${named.id}: restore that entry's own files archive, or the archive alone`, {
        details: { id: filesItem.id, historyEntryId: named.id },
      });
    }
    // T174: the snapshot too (a snapshot no entry names included): undoing an entry restores only its own backups
    if (dbItem && dbItem.historyEntryId !== named.id) {
      throw new NavetteError('SYNC_BAD_REQUEST', `${dbItem.id} is not a backup of ${named.id}: restore that entry's own snapshot, or the snapshot alone`, {
        details: { id: dbItem.id, historyEntryId: named.id },
      });
    }
    if (items.length === 0 && !named.files?.addedList) {
      // T178: its backups Navette removed say so, and when (T180: neutral, the local day)
      const cleaned = inventory.items
        .filter((i) => i.historyEntryId === named.id && (i.kind === 'local-db-snapshot' || i.kind === 'local-files') && i.state === 'missing' && i.removedAt !== undefined)
        .map((i) => i.removedAt!);
      const days = [...new Set(cleaned.map(removalDay))].sort();
      throw new NavetteError(
        'BACKUP_MISSING',
        `${named.id} has no local backup to restore and no list of the files it added: nothing to restore${days.length ? ` (its backup(s) were removed by Navette on ${days.join(', ')})` : ''}`,
        { details: { historyEntryId: named.id, ...(cleaned.length ? { removedAt: cleaned.sort().at(-1) } : {}) } },
      );
    }
  }
  const warnings: string[] = unverified.map(unverifiedNote);
  const archiveMade = named?.backups.find((b) => b.kind === 'local-files');
  /** T177: the entry undone made a files archive this restore leaves out: the files part cannot be undone. */
  const archiveLeftOut = archiveMade !== undefined && !filesItem;
  if (named) {
    // T178: the backup of that kind Navette removed: when, for the warning (T180: neutral, the local day)
    const cleanedOn = (kind: BackupItem['kind']): string | undefined => {
      const at = inventory.items.find((i) => i.historyEntryId === named.id && i.kind === kind && i.state === 'missing' && i.removedAt !== undefined)?.removedAt;
      return at !== undefined ? removalDay(at) : undefined;
    };
    const leftOut = (kind: BackupItem['kind']): string => {
      const on = cleanedOn(kind);
      return on !== undefined ? `that was removed by Navette on ${on}` : 'that is not part of this restore';
    };
    // T174: a backup the entry made that this restore leaves out (not chosen, name-only, missing): what it holds stays as it is now
    if (archiveMade && !filesItem) {
      warnings.push(
        `${named.id} made a files archive (${path.basename(archiveMade.path ?? '') || '?'}) ${leftOut('local-files')}: the files it overwrote or deleted are NOT put back`,
      );
    }
    const snapshotMade = named.backups.find((b) => b.kind === 'local-db-snapshot');
    if (snapshotMade && !dbItem) {
      warnings.push(`${named.id} made a database snapshot (${snapshotMade.name ?? '?'}) ${leftOut('local-db-snapshot')}: the database is NOT put back`);
    }
  }
  const blockers: string[] = [];
  const docroot = local.docroot;
  const docrootOk = await stat(docroot).then(
    (s) => s.isDirectory(),
    () => false,
  );

  // 2. Database
  let db: RestorePlan['db'];
  if (dbItem) {
    const name = dbItem.name ?? '';
    if (!SNAPSHOT_NAME.test(name)) throw new NavetteError('SYNC_BAD_REQUEST', `"${name}" is not a snapshot name Navette can restore`);
    // T172: what the runtime lists under that name, now: its identity (re-checked at execute) and its database.
    try {
      listing ??= await local.listSnapshots(ctx);
    } catch (err) {
      throw new NavetteError('BACKUP_MISSING', `Could not list the database snapshots of ${site.slug}: ${firstLine(err)}`, { cause: err, details: { id: dbItem.id } });
    }
    const found = listing.filter((s) => s.name === name);
    if (found.length === 0) throw new NavetteError('BACKUP_MISSING', `${dbItem.id} is no longer listed by the runtime`, { details: { id: dbItem.id } });
    const sizeBytes = found.every((s) => s.sizeBytes !== undefined) ? found.reduce((n, s) => n + (s.sizeBytes ?? 0), 0) : undefined;
    const modifiedAt = found.map((s) => s.at ?? '').sort().at(-1) || undefined;
    db = { snapshot: name, at: dbItem.at, ...(sizeBytes !== undefined ? { sizeBytes } : {}), ...(modifiedAt ? { modifiedAt } : {}) };
    const st = await runtime.status(site).catch((): { state: 'unknown'; database?: undefined } => ({ state: 'unknown' }));
    if (st.state !== 'running') {
      blockers.push(`Start the site first: restoring the database needs ${site.slug} running (it is ${st.state}; Navette does not start it for a restore)`);
    }
    // T172: DDEV restores a snapshot only onto the database it was made for (its file's `<type>_<version>`).
    const want = st.database ?? site.runtime.database;
    if (found.some((s) => s.dbType !== undefined && (s.dbType !== want.type || s.dbVersion !== want.version))) {
      blockers.push(
        found.length > 1
          ? `Snapshot ${name} exists for ${found.map((s) => dbLabel(s.dbType, s.dbVersion)).join(' and ')}; ${site.slug} runs ${dbLabel(want.type, want.version)}: DDEV may restore the one made for another database`
          : `Snapshot ${name} was made for ${dbLabel(found[0]!.dbType, found[0]!.dbVersion)}; ${site.slug} runs ${dbLabel(want.type, want.version)}: DDEV cannot restore it onto another database`,
      );
    }
    warnings.push(`The local database is REPLACED by snapshot ${name} (${when(dbItem.at)})`);
  }

  // 3. Files archive
  let files: RestorePlan['files'];
  let members: string[] = [];
  const existing: string[] = [];
  if (filesItem) {
    const archive = filesItem.path ?? '';
    let all: TarMember[] = [];
    let identity: { sizeBytes: number; modifiedAt: string } | undefined;
    if (!isPathInside(archive, backupDir)) blockers.push(`${archive} is not in the backups folder ${backupDir}`);
    else {
      try {
        const st = await lstat(archive);
        identity = { sizeBytes: st.size, modifiedAt: st.mtime.toISOString() };
        all = await readTarGzMembers(archive);
      } catch (err) {
        blockers.push(`Could not read ${archive}: ${firstLine(err)}`);
      }
    }
    if (!docrootOk) blockers.push(`The local docroot ${docroot} does not exist`);
    const problems = [...archiveProblems(all), ...(docrootOk ? await targetProblems(docroot, all) : [])];
    if (problems.length > 0) blockers.push(`${path.basename(archive)} cannot be restored safely: ${describeProblems(problems)}`);
    members = restorableMembers(all);
    if (problems.length === 0 && docrootOk) {
      for (const m of members) if (await exists(path.join(docroot, m))) existing.push(m);
    }
    files = {
      archive,
      overwrite: members.slice(0, RESTORE_LIST_MAX),
      count: members.length,
      truncated: members.length > RESTORE_LIST_MAX,
      ...(identity ?? {}),
      digest: listDigest(members),
    };
    if (members.length > 0) {
      warnings.push(`${members.length} file(s) of the docroot are OVERWRITTEN with (or put back from) their copy in ${path.basename(archive)}`);
    }
    if (members.length > RESTORE_LIST_MAX) {
      warnings.push(`${members.length - RESTORE_LIST_MAX} of the ${members.length} file(s) written are not listed in this preview (it lists the first ${RESTORE_LIST_MAX})`);
    }
  }

  // 4. Files the pull (or restore) added: only when files are part of the choice (T172): the entry the
  //    request undoes (historyEntryId), else the entry of the files archive. A snapshot alone never
  //    removes files (the preview says they stay).
  const entryOf = (i: BackupItem | undefined): SyncHistoryEntry | undefined =>
    i?.historyEntryId ? history.find((h) => h.id === i.historyEntryId) : undefined;
  let source: SyncHistoryEntry | undefined;
  if (named) source = named;
  else if (filesItem) source = entryOf(filesItem);
  else {
    const e = entryOf(dbItem);
    if (e && recordsAdds(e) && (e.files?.addedList !== undefined || (e.files?.counts?.add ?? 0) > 0)) {
      const what = historyEntryKind(e) === 'restore' ? 'restore' : 'pull';
      warnings.push(`Only the database is restored: the files the ${what} added stay in place (to remove them too, restore the whole ${what}: ${e.id})`);
    }
  }
  // T177: without the files archive of the entry undone, the files it added are kept unless asked otherwise
  const keep: KeepReason | undefined =
    request.keepAdded === true ? 'keepAdded' : archiveLeftOut && request.removeAddedWithoutArchive !== true ? 'archiveLeftOut' : undefined;
  const keepAdded = keep !== undefined;
  const addedRes: AddedResolution =
    source && recordsAdds(source) && docrootOk
      ? await addedFromEntry(source, docroot, backupDir, new Set(members), keep, warnings)
      : { remove: [], dirs: [] };
  // T174: folders alone are never a restore (they go only alongside files to remove)
  if (!db && !files && (keepAdded || addedRes.remove.length === 0)) {
    const id = named?.id ?? 'the entry';
    blockers.push(
      keep === 'keepAdded'
        ? `Nothing to restore: ${id} has no local backup, and the files it added are kept`
        : keep === 'archiveLeftOut' && addedRes.remove.length > 0
          ? `Nothing to restore: no local backup of ${id} is part of this restore, and the files it added are kept because its files archive is not`
          : `Nothing to restore: ${id} has no local backup, and none of the files it added is left as it wrote it`,
    );
  }

  // T180: the environment of the pull whose backups are restored; undoing a restore (a restore entry's
  // backups, or a restore entry named) is local: never the environment that restore itself inherited.
  const fromRestore = (e: SyncHistoryEntry | undefined): boolean => e !== undefined && historyEntryKind(e) === 'restore';
  const envItem = [filesItem, dbItem].find((i) => i?.envName !== undefined && !fromRestore(entryOf(i)));
  const envSource = source && !fromRestore(source) ? source : undefined;
  const plan: RestorePlan = {
    id: newId('restore'),
    siteId: site.id,
    createdAt: now.toISOString(),
    items,
    ...(db ? { db } : {}),
    ...(files ? { files } : {}),
    ...(addedRes.added ? { added: addedRes.added } : {}),
    preRestore: { db: dbItem !== undefined, files: existing.length > 0 || (!keepAdded && addedRes.remove.length > 0) },
    warnings,
    blockers,
    request,
  };
  return {
    plan,
    local,
    docroot,
    members,
    remove: addedRes.remove,
    dirs: addedRes.dirs,
    keepAdded,
    env: envItem ? { id: envItem.envId ?? '', name: envItem.envName! } : envSource ? { id: envSource.envId, name: envSource.envName } : { id: '', name: 'local' },
  };
}

/**
 * Preview a restore of local backups (contract backups-restore): the snapshot that replaces the local
 * DB, the archive members written over (or back into) the docroot, the files the pull added (removed
 * unless keepAdded; `changed` ones left in place; `{ unknown: true }` for pulls recorded before T133),
 * what is backed up first, warnings and blockers ("Start the site first" for a DB restore of a stopped
 * site, an archive that is unsafe to extract, a snapshot made for another database, nothing to restore).
 * The files the pull added are removed only when files are part of the choice: the entry named by
 * `historyEntryId`, else the entry of the chosen files archive (a snapshot alone never removes files: a
 * warning says they stay); the folders it added only alongside them (T174: `added.dirs`, never alone).
 * With `historyEntryId`, every item must be that entry's (SYNC_BAD_REQUEST), and a backup of the entry
 * left out is a warning (what it holds is NOT put back); T177: when that is its files archive, the files
 * it added are kept too (`added.kept: 'archiveLeftOut'`) unless removeAddedWithoutArchive. Refuses remote
 * kinds (BACKUP_RESTORE_UNSUPPORTED), gone or unknown items and entries (BACKUP_MISSING) and items the
 * history does not name without allowUnverified (BACKUP_UNVERIFIED). Writes nothing.
 */
export async function planBackupRestore(request: RestoreRequest, deps: RestoreDeps, ctx: JobContext): Promise<RestorePlan> {
  return (await resolve(request, deps, ctx)).plan;
}

const sameList = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean =>
  (a ?? []).length === (b ?? []).length && (a ?? []).every((v, i) => v === b?.[i]);

function sameAdded(a: RestorePlan['added'], b: RestorePlan['added']): boolean {
  if (!a || !b) return !a && !b;
  if ('unknown' in a || 'unknown' in b) return 'unknown' in a && 'unknown' in b;
  // T172: the digest covers the full lists; one on a single side is a difference too. T174: the folders too.
  return (
    a.count === b.count &&
    sameList(a.remove, b.remove) &&
    sameList(a.changed, b.changed) &&
    sameList(a.dirs, b.dirs) &&
    (a.dirCount ?? 0) === (b.dirCount ?? 0) &&
    a.kept === b.kept &&
    a.digest === b.digest
  );
}

/**
 * SYNC_PLAN_STALE unless the fresh plan restores and removes what the preview showed: the same snapshot
 * (name, bytes, file time), the same archive (path, bytes, file time, every member), the same added
 * files and folders (every one, beyond the listed ones: T172, T174). `afterBackup` (T174): checked again
 * once the pre-restore backup is taken, the message says nothing was restored (not that nothing changed).
 */
function assertSamePlan(given: RestorePlan, fresh: RestorePlan, afterBackup = false): void {
  const stale = (what: string): NavetteError =>
    new NavetteError('SYNC_PLAN_STALE', `${what} changed since the preview: nothing was ${afterBackup ? 'restored' : 'changed'}, preview again`);
  const gd = given.db;
  const fd = fresh.db;
  if (gd?.snapshot !== fd?.snapshot || gd?.sizeBytes !== fd?.sizeBytes || gd?.modifiedAt !== fd?.modifiedAt) throw stale('The database snapshot to restore');
  const gf = given.files;
  const ff = fresh.files;
  if (
    gf?.archive !== ff?.archive ||
    gf?.count !== ff?.count ||
    !sameList(gf?.overwrite, ff?.overwrite) ||
    gf?.sizeBytes !== ff?.sizeBytes ||
    gf?.modifiedAt !== ff?.modifiedAt ||
    gf?.digest !== ff?.digest
  ) {
    throw stale(`The files of ${ff?.archive ?? gf?.archive ?? 'the archive'}`);
  }
  if (!sameAdded(given.added, fresh.added)) throw stale('The files the pull added');
}

/**
 * The first second from `start` whose pre-restore names (snapshot, archive, added list) are all free,
 * and the snapshot names listed then (undefined: the listing failed; a failed snapshot is then not removed).
 */
async function freeStamp(start: Date, local: LocalTarget, backupDir: string, ctx: JobContext): Promise<{ ts: Date; taken: ReadonlySet<string> | undefined }> {
  const taken = await snapshotNamesBefore(local, ctx);
  let t = Math.floor(start.getTime() / 1000) * 1000;
  for (let i = 0; i < 300; i++, t += 1000) {
    const d = new Date(t);
    const base = path.join(backupDir, backupBaseName(d, 'local', 'pre-restore'));
    if (taken?.has(`navette-${fileTimestamp(d)}-pre-restore`)) continue;
    if ((await exists(`${base}-files.tar.gz`)) || (await exists(`${base}-added.json.gz`))) continue;
    return { ts: d, taken };
  }
  return { ts: new Date(t), taken };
}

/** Those of `rels` that are there now (lstat). */
async function present(docroot: string, rels: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const r of rels) if (await exists(path.join(docroot, r))) out.push(r);
  return out;
}

/** Members that are not on disk yet, and the folders the extraction creates for them. */
async function notYetThere(docroot: string, members: readonly string[]): Promise<{ files: string[]; dirs: string[] }> {
  const files: string[] = [];
  const dirs = new Set<string>();
  const known = new Map<string, boolean>();
  const there = async (rel: string): Promise<boolean> => {
    let v = known.get(rel);
    if (v === undefined) {
      v = await exists(path.join(docroot, rel));
      known.set(rel, v);
    }
    return v;
  };
  for (const m of members) {
    const parts = m.split('/');
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join('/');
      if (!dirs.has(d) && !(await there(d))) dirs.add(d);
    }
    if (!(await there(m))) files.push(m);
  }
  return { files, dirs: [...dirs] };
}

/**
 * Remove the added files that are still as written (re-checked one by one), then their folders once
 * empty. Counts into `done` as it goes, so a failure midway still tells what was removed.
 */
async function removeAdded(
  docroot: string,
  files: readonly AddedFile[],
  dirs: readonly string[],
  ctx: JobContext,
  done: { files: number; dirs: number; changed: number },
): Promise<void> {
  for (const a of files) {
    ctx.throwIfCancelled();
    const s = await addedState(docroot, a);
    if (s === 'changed') done.changed++;
    if (s !== 'same') continue;
    await unlink(path.join(docroot, memberPath(a.path)));
    done.files++;
  }
  const deepestFirst = [...new Set(dirs)].sort((a, b) => b.split('/').length - a.split('/').length || (a < b ? 1 : a > b ? -1 : 0));
  for (const d of deepestFirst) {
    if (!(await realFolder(docroot, d))) continue;
    try {
      await rmdir(path.join(docroot, d));
      done.dirs++;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'ENOENT') throw err;
    }
  }
}

/** The applying steps of a restore: the one running when it failed may have written part of its work (T172). */
type RestoreStep = 'db' | 'files' | 'removed';
const STEP_TEXT: Record<RestoreStep, string> = {
  db: 'while restoring the database',
  files: 'while restoring files',
  removed: 'while removing the files the pull added',
};

function describeRestored(r: RestoreResult['restored']): string {
  return [
    r.db !== undefined ? `the database (snapshot ${r.db})` : '',
    r.files !== undefined ? `${r.files} file(s)` : '',
    r.removed !== undefined ? `${r.removed} added file(s) removed` : '',
  ]
    .filter(Boolean)
    .join(', ');
}

/** How a pre-restore backup is named in messages: `snapshot <name>` or the archive path. */
export function describeBackup(b: Pick<SyncBackup, 'kind' | 'name' | 'path'>): string {
  return b.kind === 'local-db-snapshot' ? `snapshot ${b.name ?? '?'}` : (b.path ?? b.name ?? '?');
}

/** "The restore is PARTLY applied (...)" when anything may be written (a step done, or one stopped midway); else ''. */
function partlyApplied(restored: RestoreResult['restored'], interrupted: RestoreStep | undefined): string {
  if (interrupted === undefined && describeRestored(restored) === '') return '';
  const how =
    interrupted === 'db'
      ? ' (the database may be partly restored)'
      : interrupted === 'files'
        ? ' (some files may be written)'
        : interrupted === 'removed'
          ? ` (${restored.removed ?? 0} added file(s) removed)`
          : '';
  return `The restore is PARTLY applied${how}`;
}

/**
 * T174: a stale or blocked plan found after the pre-restore backup, before anything was restored: the same
 * code, its message naming the backups taken, with `details.preRestoreBackups` and `details.historyId`.
 */
function nothingRestored(err: NavetteError, pre: readonly SyncBackup[], historyId: string): NavetteError {
  const kept = pre.length ? ` The local state was backed up first, in ${pre.map(describeBackup).join(' and ')}` : '';
  return new NavetteError(err.code, `${err.message.replace(/\.$/, '')}.${kept}`, {
    cause: err,
    details: { ...(err.details ?? {}), preRestoreBackups: pre.map((b) => ({ ...b })), historyId },
  });
}

/**
 * BACKUP_RESTORE_FAILED naming the pre-restore backups, with what was applied before the failure
 * (`details.restored`), the step that stopped midway (`details.interrupted`, T172: what it wrote may be
 * there), the restore's history entry (`details.historyId`: restoring it goes back) and the list of the
 * files it put back (`details.addedList`).
 */
function restoreFailed(
  err: unknown,
  pre: readonly SyncBackup[],
  restored: RestoreResult['restored'],
  extra: { interrupted: RestoreStep | undefined; historyId: string; addedList: string | undefined },
): NavetteError {
  const cause = firstLine(err) || 'unknown error';
  const applied = describeRestored(restored);
  const where = [extra.interrupted ? STEP_TEXT[extra.interrupted] : '', applied ? `after restoring ${applied}` : ''].filter(Boolean).join(', ');
  const partly = partlyApplied(restored, extra.interrupted);
  const backedUp = pre.length
    ? `The local state from before the restore is backed up in ${pre.map(describeBackup).join(' and ')}`
    : 'Nothing had to be backed up first';
  const code = (err as { code?: unknown }).code;
  return new NavetteError('BACKUP_RESTORE_FAILED', `Restore failed${where ? ` ${where}` : ''}: ${cause.replace(/\.$/, '')}. ${partly ? `${partly}. ` : ''}${backedUp}`, {
    cause: err,
    details: {
      preRestoreBackups: pre.map((b) => ({ ...b })),
      restored: { ...restored },
      historyId: extra.historyId,
      ...(extra.interrupted ? { interrupted: extra.interrupted } : {}),
      ...(extra.addedList ? { addedList: extra.addedList } : {}),
      ...(typeof code === 'string' ? { causeCode: code } : {}),
    },
  });
}

/**
 * Run a restore plan (job kind `backup.restore`; see enqueueBackupRestore) under the site's
 * cross-process lock (op `restore`: SYNC_SITE_BUSY while a sync or another operation holds it).
 * Order: re-check the plan (SYNC_PLAN_STALE when the snapshot, the archive or any listed path changed,
 * also past the shown 500; SYNC_BLOCKED; nothing written, no history); back up the
 * current local state (snapshot `navette-<ts>-pre-restore`, archive `<ts>-local-pre-restore-files.tar.gz`
 * of every file it overwrites or removes); re-check the plan and its backups again, right before the first
 * write (T174: SYNC_PLAN_STALE or SYNC_BLOCKED, nothing restored, the message and `details.preRestoreBackups`
 * name the backup taken; a history entry is written); restore the DB; extract the archive (every member
 * checked first, and T174 the archive itself: bytes, file time, every member, as previewed; T177 a file
 * that appeared since the backup where a member was absent: SYNC_PLAN_STALE, no file written); remove the
 * files the pull added, then its listed folders once empty (unless kept: `added.kept`). Appends a history
 * entry (`kind: 'restore'`, `backups` = the pre-restore backups; `files.addedList` lists the files it put back that did not exist,
 * so restoring its history entry id removes them again, even when nothing was backed up). A failure
 * from the backup on is BACKUP_RESTORE_FAILED naming the pre-restore backups (`details.preRestoreBackups`,
 * `details.restored`, `details.historyId`); a step that stopped midway is `details.interrupted` and the
 * restore is reported and recorded as PARTLY applied, with the list of the files it put back so far.
 */
export async function executeBackupRestore(input: RestorePlan, deps: RestoreDeps, ctx: JobContext): Promise<RestoreResult> {
  const plan = RestorePlanSchema.parse(input);
  const { site, dataDir } = deps;
  if (plan.siteId !== site.id) throw new NavetteError('SYNC_BAD_REQUEST', `Plan is for site ${plan.siteId}, not ${site.id}`);
  if (plan.blockers.length > 0) throw new NavetteError('SYNC_BLOCKED', `Restore blocked: ${plan.blockers.join('; ')}`);
  // The items the preview showed, with the options it was made with.
  const request: RestoreRequest = { ...(plan.request ?? { siteId: plan.siteId }), siteId: plan.siteId, items: plan.items.map((i) => i.id) };
  return await withSiteLock(dataDir, site.id, { op: 'restore', jobId: ctx.jobId, planId: plan.id }, () => runRestore(plan, request, deps, ctx));
}

async function runRestore(plan: RestorePlan, request: RestoreRequest, deps: RestoreDeps, ctx: JobContext): Promise<RestoreResult> {
  const { site, dataDir } = deps;
  const now = (): Date => deps.now?.() ?? new Date();
  const fresh = await ctx.step('Check the plan', () => resolve(request, deps, ctx));
  assertSamePlan(plan, fresh.plan);
  if (fresh.plan.blockers.length > 0) throw new NavetteError('SYNC_BLOCKED', `Restore blocked: ${fresh.plan.blockers.join('; ')}`);

  const { local, docroot } = fresh;
  /** keepAdded, or T177: the files archive of the entry undone left out (without removeAddedWithoutArchive). */
  const keepAdded = fresh.keepAdded;
  const started = now();
  const historyId = newId('restore');
  const tmp = path.join(dataDir, 'tmp', historyId);
  const backupDir = backupsDir(dataDir, site.slug);
  const pre: SyncBackup[] = [];
  const restored: RestoreResult['restored'] = {};
  const warnings: string[] = [...plan.warnings];
  const counts = { add: 0, update: 0, delete: 0, dirsAdded: 0, dirsDeleted: 0 };
  let addedList: string | undefined;
  /** The applying step running now: when it fails, what it wrote may be partly there (T172). */
  let interrupted: RestoreStep | undefined;
  let failure: unknown;
  try {
    // 1. Back up the current local state ------------------------------------------------------
    const { stamp, created } = await ctx.step('Back up the current local state', async () => {
      const { ts, taken } = await freeStamp(now(), local, backupDir, ctx);
      if (fresh.plan.db) {
        const name = `navette-${fileTimestamp(ts)}-pre-restore`;
        let made: string;
        try {
          made = await local.snapshot(name, ctx);
        } catch (err) {
          // Like the pull's pre-pull snapshot (T170): a partial one is removed, best effort, never one that
          // had that name before (T172); its own error is reported.
          await removeFailedSnapshot(local, name, taken);
          throw err;
        }
        pre.push({ kind: 'local-db-snapshot', name: made, description: 'Local database before the restore' });
      }
      // T174: one pass: the members there now are saved, those not there yet are what the extraction creates
      // (listed afterwards, so undoing the restore removes them). T177: checked again right before the
      // extraction: a file that appears in between stops it, a folder is no longer counted as created.
      const notThere = fresh.plan.files ? await notYetThere(docroot, fresh.members) : { files: [], dirs: [] };
      const absent = new Set(notThere.files);
      const save: string[] = fresh.plan.files ? fresh.members.filter((m) => !absent.has(m)) : [];
      if (!keepAdded) for (const a of fresh.remove) if ((await addedState(docroot, a)) === 'same') save.push(a.path);
      if (save.length > 0) {
        const file = path.join(backupDir, `${backupBaseName(ts, 'local', 'pre-restore')}-files.tar.gz`);
        try {
          await createTarGz(docroot, [...new Set(save)], file, tmp, ctx);
        } catch (err) {
          // Like the engine's backups (T167): a half-written archive never sits in the backups folder.
          await rm(file, { force: true }).catch(() => undefined);
          throw err;
        }
        pre.push({ kind: 'local-files', path: file, description: `${new Set(save).size} local file(s) that the restore overwrites or removes` });
      }
      if (pre.length === 0) ctx.info('Nothing local is overwritten: no backup needed');
      for (const b of pre) ctx.info(`Backup: ${b.path ?? b.name ?? ''} (${b.description})`);
      return { stamp: ts, created: notThere };
    });

    // 1b. T174: the plan and its backups (snapshot and archive identity, every list) again, right before the
    //     first write: what changed while the backup ran is SYNC_PLAN_STALE, nothing restored, the backup named.
    await ctx.step('Check the plan again', async () => {
      const again = await resolve(request, deps, ctx);
      assertSamePlan(plan, again.plan, true);
      if (again.plan.blockers.length > 0) throw new NavetteError('SYNC_BLOCKED', `Restore blocked: ${again.plan.blockers.join('; ')}. Nothing was restored`);
    });

    // 2. Database ---------------------------------------------------------------------------------
    const snapshot = fresh.plan.db?.snapshot;
    if (snapshot !== undefined) {
      interrupted = 'db';
      await ctx.step('Restore the database', () => local.restoreSnapshot(snapshot, ctx));
      interrupted = undefined;
      restored.db = snapshot;
    }

    // 3. Files ------------------------------------------------------------------------------------
    const previewed = fresh.plan.files;
    const archive = previewed?.archive;
    if (previewed && archive !== undefined) {
      /** T178: set once beforeWrite passed: before that, the extraction only read the archive (nothing written). */
      let checked = false;
      /**
       * Right before tar writes: T174, the archive is the one previewed and checked (bytes, file time, every
       * member); T177, no file appeared since the backup step where a member was not there then (it is in no
       * backup: never overwritten, never listed as created; SYNC_PLAN_STALE), and a folder that appeared is
       * no longer counted as created by the restore.
       */
      const beforeWrite = async (all: readonly TarMember[]): Promise<void> => {
        const st = await lstat(archive).catch(() => undefined);
        if (!st || st.size !== previewed.sizeBytes || st.mtime.toISOString() !== previewed.modifiedAt || listDigest(restorableMembers(all)) !== previewed.digest) {
          throw new NavetteError('SYNC_PLAN_STALE', `${archive} changed after the preview: no file was written from it, preview again`);
        }
        const current = await notYetThere(docroot, fresh.members);
        const stillAbsent = new Set(current.files);
        const appeared = created.files.filter((f) => !stillAbsent.has(f));
        if (appeared.length > 0) {
          const shown = appeared.slice(0, 5).join(', ') + (appeared.length > 5 ? ` and ${appeared.length - 5} more` : '');
          throw new NavetteError(
            'SYNC_PLAN_STALE',
            `${appeared.length} file(s) appeared since the backup where ${path.basename(archive)} writes (${shown}): they are in no backup, so no file was written from it, preview again`,
            { details: { appeared: appeared.slice(0, RESTORE_LIST_MAX) } },
          );
        }
        const dirsAbsent = new Set(current.dirs);
        created.dirs = created.dirs.filter((d) => dirsAbsent.has(d));
        checked = true;
      };
      /** Lists what the extraction created that is there now: undoing the restore removes it (also after a failure midway). */
      const recordCreated = async (): Promise<void> => {
        const files = await present(docroot, created.files);
        const dirs = await present(docroot, created.dirs);
        counts.add = files.length;
        counts.dirsAdded = dirs.length;
        if (files.length + dirs.length === 0) return;
        const file = path.join(backupDir, `${backupBaseName(stamp, 'local', 'pre-restore')}-added.json.gz`);
        try {
          if ((await writeAddedList(file, docroot, [...dirs.map((d) => `${d}/`), ...files])) > 0) addedList = file;
        } catch (err) {
          // counts.add stays > 0: undoing it says the files it put back stay in place
          warnings.push(`Could not list the files the restore put back (${firstLine(err)}): undoing it leaves them in place`);
        }
      };
      interrupted = 'files';
      try {
        await ctx.step('Restore files', () => extractTarGz(archive, docroot, ctx, { check: beforeWrite }));
      } catch (err) {
        // An unsafe or changed archive is refused before anything is written; any other failure may be midway.
        // T178: one before the pre-write check passed (the archive unreadable) wrote nothing either: nothing recorded.
        const code = (err as { code?: unknown }).code;
        if (code === 'BACKUP_ARCHIVE_UNSAFE' || code === 'SYNC_PLAN_STALE' || !checked) interrupted = undefined;
        else await recordCreated();
        throw err;
      }
      interrupted = undefined;
      restored.files = fresh.members.length;
      counts.update = fresh.members.length - created.files.length;
      await recordCreated();
    }

    // 4. Files the pull added (T174: its folders only alongside them, as previewed) --------------------------
    if (!keepAdded && fresh.remove.length > 0) {
      const done = { files: 0, dirs: 0, changed: 0 };
      interrupted = 'removed';
      try {
        await ctx.step('Remove files the pull added', () => removeAdded(docroot, fresh.remove, fresh.dirs, ctx, done));
        interrupted = undefined;
      } finally {
        if (interrupted !== undefined && done.files + done.dirs === 0) interrupted = undefined; // stopped before removing anything
        if (fresh.remove.length > 0 && (interrupted === undefined || done.files > 0)) restored.removed = done.files;
        counts.delete = done.files;
        counts.dirsDeleted = done.dirs;
      }
      if (done.changed > 0) warnings.push(`${done.changed} file(s) the pull added changed during the restore: left in place`);
    }
    ctx.info(`Restored ${describeRestored(restored) || 'nothing'}`);
  } catch (err) {
    const partly = partlyApplied(restored, interrupted);
    const code = (err as { code?: unknown }).code;
    if (!partly && err instanceof NavetteError && (code === 'SYNC_PLAN_STALE' || code === 'SYNC_BLOCKED')) {
      // T174: found once the backup was taken, before any write: its own code, the backup named
      failure = nothingRestored(err, pre, historyId);
      throw failure;
    }
    if (partly) warnings.push(`The restore stopped${interrupted ? ` ${STEP_TEXT[interrupted]}` : ''}: ${partly}`);
    failure = restoreFailed(err, pre, restored, { interrupted, historyId, addedList });
    throw failure;
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    const ended = now();
    const entry: SyncHistoryEntry = {
      id: historyId,
      planId: plan.id,
      jobId: ctx.jobId,
      siteId: site.id,
      siteSlug: site.slug,
      envId: fresh.env.id,
      envName: fresh.env.name,
      direction: 'pull',
      status: failure === undefined ? 'succeeded' : ctx.signal.aborted ? 'cancelled' : 'failed',
      startedAt: started.toISOString(),
      endedAt: ended.toISOString(),
      durationMs: ended.getTime() - started.getTime(),
      backups: pre,
      warnings,
      kind: 'restore',
    };
    if (fresh.plan.files || restored.removed !== undefined || counts.delete > 0 || counts.dirsDeleted > 0) {
      entry.files = { paths: [], delete: counts.delete > 0, counts, ...(addedList ? { addedList } : {}) };
    }
    if (failure !== undefined) {
      const e = serializeError(failure);
      entry.error = { message: e.message, ...(e.code ? { code: e.code } : {}) };
    }
    await appendSyncHistory(dataDir, entry).catch((e: unknown) => ctx.warn(`Could not write the sync history: ${String(e)}`));
  }
  return { planId: plan.id, preRestoreBackups: pre, restored, historyId };
}

/** What a plan restores, for job titles: "database + files", "files", "database". */
export function describeRestoreScope(plan: Pick<RestorePlan, 'db' | 'files' | 'added'>): string {
  const files = plan.files !== undefined || (plan.added !== undefined && !('unknown' in plan.added) && plan.added.count > 0 && plan.added.kept === undefined);
  return [plan.db ? 'database' : '', files ? 'files' : ''].filter(Boolean).join(' + ') || 'nothing';
}

/** Queue executeBackupRestore on a JobManager (kind `backup.restore`, the site's exclusive key: never beside a sync). */
export function enqueueBackupRestore(jobs: JobManager, plan: RestorePlan, deps: RestoreDeps): Job<RestoreResult> {
  return jobs.enqueue(BACKUP_RESTORE_JOB_KIND, (ctx) => executeBackupRestore(plan, deps, ctx), {
    title: `Restore ${describeRestoreScope(plan)} of ${deps.site.name}`,
    exclusiveKey: siteJobKey(deps.site.id),
    meta: { siteId: deps.site.id, planId: plan.id },
  });
}
