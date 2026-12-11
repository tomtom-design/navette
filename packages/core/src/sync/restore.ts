/*
 * Restore local backups onto the local site (contract backups-restore, T133): a pull's DB snapshot and/or
 * its pre-pull files archive (or a restore's own pre-restore backups, to undo it). A plan/preview first
 * (planBackupRestore: what is overwritten and removed, nothing written), then a job (executeBackupRestore,
 * kind `backup.restore`, under the site's job key and cross-process lock): re-check the plan, back up the
 * current local state, restore the DB, extract the files, remove the files the pull added.
 */
import { lstat, rm, rmdir, stat, unlink } from 'node:fs/promises';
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
  /** BackupItem ids (listSiteBackups): at most one `local-db-snapshot` and one `local-files`. `snapshot:<name>` may name any snapshot the runtime lists. */
  items: z.array(z.string().min(1)).min(1),
  /** Leave the files the pull added in place. */
  keepAdded: z.boolean().optional(),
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
});

export const RestorePlanSchema = z.object({
  id: z.string(),
  siteId: z.string(),
  createdAt: z.string(),
  items: z.array(BackupItemSchema),
  /** The local DB is replaced by this snapshot. */
  db: z.object({ snapshot: z.string(), at: z.string() }).optional(),
  /** Archive members written over (or back into) the docroot (sorted, capped at RESTORE_LIST_MAX). */
  files: z
    .object({ archive: z.string(), overwrite: z.array(z.string()), count: z.number().int().nonnegative(), truncated: z.boolean() })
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

/** A history entry whose added files a restore can remove: a pull, or a restore (what it put back). */
function recordsAdds(entry: SyncHistoryEntry): boolean {
  const kind = historyEntryKind(entry);
  return entry.files !== undefined && (kind === 'restore' || (kind === 'sync' && entry.direction === 'pull'));
}

interface AddedResolution {
  added?: RestorePlan['added'];
  /** Every removable file (the plan lists at most RESTORE_LIST_MAX). */
  remove: AddedFile[];
  /** Folders it added: removed once empty. */
  dirs: string[];
}

async function addedFromEntry(
  entry: SyncHistoryEntry,
  docroot: string,
  backupDir: string,
  restoredPaths: ReadonlySet<string>,
  keepAdded: boolean,
  warnings: string[],
): Promise<AddedResolution> {
  const what = historyEntryKind(entry) === 'restore' ? 'the restore' : 'the pull';
  const unknown = (warning: string): AddedResolution => {
    warnings.push(warning);
    return { added: { unknown: true }, remove: [], dirs: [] };
  };
  const list = entry.files?.addedList;
  if (!list) {
    const c = entry.files?.counts;
    if (c && c.add === 0 && c.dirsAdded === 0) return { remove: [], dirs: [] };
    return unknown(`${what === 'the pull' ? 'This pull' : 'This restore'} was recorded before Navette listed the files it adds: the files it added stay in place`);
  }
  if (!isPathInside(list, backupDir)) return unknown(`The list of files ${what} added is outside the backups folder (${list}): they stay in place`);
  let entries: AddedFile[];
  try {
    entries = await readAddedList(list);
  } catch (err) {
    return unknown(
      isNotFound(err)
        ? `The list of files ${what} added is gone (${list}): they stay in place`
        : `Could not read the list of files ${what} added (${firstLine(err)}): they stay in place`,
    );
  }
  const remove: AddedFile[] = [];
  const changed: string[] = [];
  const dirs: string[] = [];
  let unsafe = 0;
  for (const a of entries) {
    if (!safeRelative(a.path)) {
      unsafe++;
      continue;
    }
    const rel = memberPath(a.path);
    if (a.path.endsWith('/')) {
      dirs.push(rel);
      continue;
    }
    if (restoredPaths.has(rel)) continue; // the archive writes it back instead
    const s = await addedState(docroot, a);
    if (s === 'same') remove.push({ ...a, path: rel });
    else if (s === 'changed') changed.push(rel);
  }
  remove.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  changed.sort();
  if (unsafe > 0) warnings.push(`${unsafe} entry(ies) of the list of files ${what} added are not docroot paths: ignored`);
  if (remove.length > 0) {
    warnings.push(keepAdded ? `Keeping the ${remove.length} file(s) ${what} added` : `${remove.length} file(s) ${what} added are REMOVED`);
  }
  if (changed.length > 0) warnings.push(`${changed.length} file(s) ${what} added were changed since: left in place`);
  return {
    added: {
      remove: remove.slice(0, RESTORE_LIST_MAX).map((a) => a.path),
      changed: changed.slice(0, RESTORE_LIST_MAX),
      count: remove.length,
      truncated: remove.length > RESTORE_LIST_MAX || changed.length > RESTORE_LIST_MAX,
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
  /** The environment recorded on the restore's history entry. */
  env: { id: string; name: string };
}

async function resolve(input: RestoreRequest, deps: RestoreDeps, ctx: JobContext): Promise<Resolved> {
  const request = RestoreRequestSchema.parse(input);
  const { site, dataDir, runtime } = deps;
  if (request.siteId !== site.id) throw new NavetteError('SYNC_BAD_REQUEST', `Request is for site ${request.siteId}, not ${site.id}`);
  const local = runtime.localTarget(site);
  const now = deps.now?.() ?? new Date();
  const backupDir = backupsDir(dataDir, site.slug);
  const inventory = await listSiteBackups(dataDir, site, { runtime });
  const history = await readSyncHistory(dataDir, site.id);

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
        item.state === 'missing'
          ? `${id} is named in the sync history but is no longer on disk`
          : `${id} could not be checked (its listing failed): it is not restored`,
        { details: { id, state: item.state } },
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
  const warnings: string[] = unverified.map(unverifiedNote);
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
    db = { snapshot: name, at: dbItem.at };
    const st = await runtime.status(site).catch(() => ({ state: 'unknown' as const }));
    if (st.state !== 'running') {
      blockers.push(`Start the site first: restoring the database needs ${site.slug} running (it is ${st.state}; Navette does not start it for a restore)`);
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
    if (!isPathInside(archive, backupDir)) blockers.push(`${archive} is not in the backups folder ${backupDir}`);
    else {
      try {
        all = await readTarGzMembers(archive);
      } catch (err) {
        blockers.push(`Could not read ${archive}: ${firstLine(err)}`);
      }
    }
    if (!docrootOk) blockers.push(`The local docroot ${docroot} does not exist`);
    const problems = [...archiveProblems(all), ...(docrootOk ? await targetProblems(docroot, all) : [])];
    if (problems.length > 0) blockers.push(`${path.basename(archive)} cannot be restored safely: ${describeProblems(problems)}`);
    members = [...new Set(restorableFiles(all).map((m) => memberPath(m.name)))].sort();
    if (problems.length === 0 && docrootOk) {
      for (const m of members) if (await exists(path.join(docroot, m))) existing.push(m);
    }
    files = { archive, overwrite: members.slice(0, RESTORE_LIST_MAX), count: members.length, truncated: members.length > RESTORE_LIST_MAX };
    if (members.length > 0) {
      warnings.push(`${members.length} file(s) of the docroot are OVERWRITTEN with (or put back from) their copy in ${path.basename(archive)}`);
    }
  }

  // 4. Files the pull (or restore) added: for the entry whose files are restored, or whose only local
  //    backup of files there is none of (a pull that only added files), not for a database-only pick.
  const entryOf = (i: BackupItem | undefined): SyncHistoryEntry | undefined =>
    i?.historyEntryId ? history.find((h) => h.id === i.historyEntryId) : undefined;
  let source: SyncHistoryEntry | undefined;
  if (filesItem) source = entryOf(filesItem);
  else {
    const e = entryOf(dbItem);
    if (e && !e.backups.some((b) => b.kind === 'local-files')) source = e;
  }
  const keepAdded = request.keepAdded === true;
  const addedRes: AddedResolution =
    source && recordsAdds(source) && docrootOk
      ? await addedFromEntry(source, docroot, backupDir, new Set(members), keepAdded, warnings)
      : { remove: [], dirs: [] };

  const envItem = [filesItem, dbItem].find((i) => i?.envName !== undefined);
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
    env: envItem ? { id: envItem.envId ?? '', name: envItem.envName! } : { id: '', name: 'local' },
  };
}

/**
 * Preview a restore of local backups (contract backups-restore): the snapshot that replaces the local
 * DB, the archive members written over (or back into) the docroot, the files the pull added (removed
 * unless keepAdded; `changed` ones left in place; `{ unknown: true }` for pulls recorded before T133),
 * what is backed up first, warnings and blockers ("Start the site first" for a DB restore of a stopped
 * site, an archive that is unsafe to extract). Refuses remote kinds (BACKUP_RESTORE_UNSUPPORTED), gone
 * or unknown items (BACKUP_MISSING) and items the history does not name without allowUnverified
 * (BACKUP_UNVERIFIED). Writes nothing.
 */
export async function planBackupRestore(request: RestoreRequest, deps: RestoreDeps, ctx: JobContext): Promise<RestorePlan> {
  return (await resolve(request, deps, ctx)).plan;
}

const sameList = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean =>
  (a ?? []).length === (b ?? []).length && (a ?? []).every((v, i) => v === b?.[i]);

function sameAdded(a: RestorePlan['added'], b: RestorePlan['added']): boolean {
  if (!a || !b) return !a && !b;
  if ('unknown' in a || 'unknown' in b) return 'unknown' in a && 'unknown' in b;
  return a.count === b.count && sameList(a.remove, b.remove) && sameList(a.changed, b.changed);
}

/** SYNC_PLAN_STALE unless the fresh plan restores and removes what the preview showed. */
function assertSamePlan(given: RestorePlan, fresh: RestorePlan): void {
  const stale = (what: string): NavetteError =>
    new NavetteError('SYNC_PLAN_STALE', `${what} changed since the preview: nothing was changed, preview again`);
  if (given.db?.snapshot !== fresh.db?.snapshot) throw stale('The database snapshot to restore');
  if (given.files?.archive !== fresh.files?.archive || given.files?.count !== fresh.files?.count || !sameList(given.files?.overwrite, fresh.files?.overwrite)) {
    throw stale(`The files of ${fresh.files?.archive ?? given.files?.archive ?? 'the archive'}`);
  }
  if (!sameAdded(given.added, fresh.added)) throw stale('The files the pull added');
}

/** The first second from `start` whose pre-restore names (snapshot, archive, added list) are all free. */
async function freeStamp(start: Date, local: LocalTarget, backupDir: string, ctx: JobContext): Promise<Date> {
  const taken = new Set((await local.listSnapshots(ctx).catch(() => [])).map((s) => s.name));
  let t = Math.floor(start.getTime() / 1000) * 1000;
  for (let i = 0; i < 300; i++, t += 1000) {
    const d = new Date(t);
    const base = path.join(backupDir, backupBaseName(d, 'local', 'pre-restore'));
    if (taken.has(`navette-${fileTimestamp(d)}-pre-restore`)) continue;
    if ((await exists(`${base}-files.tar.gz`)) || (await exists(`${base}-added.json.gz`))) continue;
    return d;
  }
  return new Date(t);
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

/** Remove the added files that are still as written (re-checked one by one), then their folders once empty. */
async function removeAdded(docroot: string, files: readonly AddedFile[], dirs: readonly string[], ctx: JobContext): Promise<{ files: number; dirs: number; changed: number }> {
  let removed = 0;
  let changed = 0;
  for (const a of files) {
    ctx.throwIfCancelled();
    const s = await addedState(docroot, a);
    if (s === 'changed') changed++;
    if (s !== 'same') continue;
    await unlink(path.join(docroot, memberPath(a.path)));
    removed++;
  }
  let dirsRemoved = 0;
  const deepestFirst = [...new Set(dirs)].sort((a, b) => b.split('/').length - a.split('/').length || (a < b ? 1 : a > b ? -1 : 0));
  for (const d of deepestFirst) {
    if (!(await realFolder(docroot, d))) continue;
    try {
      await rmdir(path.join(docroot, d));
      dirsRemoved++;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'ENOENT') throw err;
    }
  }
  return { files: removed, dirs: dirsRemoved, changed };
}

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

/** BACKUP_RESTORE_FAILED naming the pre-restore backups, with what was applied before the failure. */
function restoreFailed(err: unknown, pre: readonly SyncBackup[], restored: RestoreResult['restored']): NavetteError {
  const cause = firstLine(err) || 'unknown error';
  const applied = describeRestored(restored);
  const backedUp = pre.length
    ? `The local state from before the restore is backed up in ${pre.map(describeBackup).join(' and ')}`
    : 'Nothing had to be backed up first';
  const code = (err as { code?: unknown }).code;
  return new NavetteError('BACKUP_RESTORE_FAILED', `Restore failed${applied ? ` after restoring ${applied}` : ''}: ${cause}. ${backedUp}`, {
    cause: err,
    details: { preRestoreBackups: pre.map((b) => ({ ...b })), restored: { ...restored }, ...(typeof code === 'string' ? { causeCode: code } : {}) },
  });
}

/**
 * Run a restore plan (job kind `backup.restore`; see enqueueBackupRestore) under the site's
 * cross-process lock (op `restore`: SYNC_SITE_BUSY while a sync or another operation holds it).
 * Order: re-check the plan (SYNC_PLAN_STALE / SYNC_BLOCKED, nothing written, no history); back up the
 * current local state (snapshot `navette-<ts>-pre-restore`, archive `<ts>-local-pre-restore-files.tar.gz`
 * of every file it overwrites or removes); restore the DB; extract the archive (every member checked
 * first); remove the files the pull added (unless keepAdded). Appends a history entry (`kind: 'restore'`,
 * `backups` = the pre-restore backups; `files.addedList` lists the files it put back that did not exist,
 * so restoring its pre-restore backups removes them again). A failure from the backup on is
 * BACKUP_RESTORE_FAILED naming the pre-restore backups (`details.preRestoreBackups`, `details.restored`).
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
  const keepAdded = request.keepAdded === true;
  const started = now();
  const historyId = newId('restore');
  const tmp = path.join(dataDir, 'tmp', historyId);
  const backupDir = backupsDir(dataDir, site.slug);
  const pre: SyncBackup[] = [];
  const restored: RestoreResult['restored'] = {};
  const warnings: string[] = [...plan.warnings];
  const counts = { add: 0, update: 0, delete: 0, dirsAdded: 0, dirsDeleted: 0 };
  let addedList: string | undefined;
  let failure: unknown;
  try {
    // 1. Back up the current local state ------------------------------------------------------
    const stamp = await ctx.step('Back up the current local state', async () => {
      const ts = await freeStamp(now(), local, backupDir, ctx);
      if (fresh.plan.db) {
        const name = `navette-${fileTimestamp(ts)}-pre-restore`;
        let made: string;
        try {
          made = await local.snapshot(name, ctx);
        } catch (err) {
          // Like the pull's pre-pull snapshot (T170): a partial one is removed, best effort; its own error is reported.
          await Promise.resolve()
            .then(() => local.removeSnapshot(name))
            .catch(() => undefined);
          throw err;
        }
        pre.push({ kind: 'local-db-snapshot', name: made, description: 'Local database before the restore' });
      }
      const save: string[] = [];
      if (fresh.plan.files) for (const m of fresh.members) if (await exists(path.join(docroot, m))) save.push(m);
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
      return ts;
    });

    // 2. Database ---------------------------------------------------------------------------------
    const snapshot = fresh.plan.db?.snapshot;
    if (snapshot !== undefined) {
      await ctx.step('Restore the database', () => local.restoreSnapshot(snapshot, ctx));
      restored.db = snapshot;
    }

    // 3. Files ------------------------------------------------------------------------------------
    const archive = fresh.plan.files?.archive;
    if (archive !== undefined) {
      const created = await notYetThere(docroot, fresh.members);
      await ctx.step('Restore files', () => extractTarGz(archive, docroot, ctx));
      restored.files = fresh.members.length;
      counts.add = created.files.length;
      counts.update = fresh.members.length - created.files.length;
      counts.dirsAdded = created.dirs.length;
      if (created.files.length + created.dirs.length > 0) {
        const file = path.join(backupDir, `${backupBaseName(stamp, 'local', 'pre-restore')}-added.json.gz`);
        try {
          if ((await writeAddedList(file, docroot, [...created.dirs.map((d) => `${d}/`), ...created.files])) > 0) addedList = file;
        } catch (err) {
          warnings.push(`Could not list the files the restore put back (${firstLine(err)}): undoing it leaves them in place`);
        }
      }
    }

    // 4. Files the pull added -----------------------------------------------------------------------
    if (!keepAdded && (fresh.remove.length > 0 || fresh.dirs.length > 0)) {
      const r = await ctx.step('Remove files the pull added', () => removeAdded(docroot, fresh.remove, fresh.dirs, ctx));
      if (fresh.remove.length > 0) restored.removed = r.files;
      counts.delete = r.files;
      counts.dirsDeleted = r.dirs;
      if (r.changed > 0) warnings.push(`${r.changed} file(s) the pull added changed during the restore: left in place`);
    }
    ctx.info(`Restored ${describeRestored(restored) || 'nothing'}`);
  } catch (err) {
    failure = restoreFailed(err, pre, restored);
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
    if (fresh.plan.files || restored.removed !== undefined) {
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
  const files = plan.files !== undefined || (plan.added !== undefined && !('unknown' in plan.added) && plan.added.count > 0);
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
