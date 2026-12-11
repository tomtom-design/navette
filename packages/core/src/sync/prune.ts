/*
 * Backup retention and cleanup (contract backups-prune, T134): delete one backup, or prune a site's
 * backups by rule (keep the newest N per kind and environment, and/or older than D days). A plan first
 * (planBackupPrune: what would be deleted and the space freed; nothing deleted), then a job
 * (executeBackupPrune, kind `backup.prune`, under the site's job key and cross-process lock) that
 * re-checks each item, and re-applies the rule (T175), before deleting it. Only what the inventory lists
 * is ever deleted: files directly in the site's backups folder (path checked) and Navette's own local DB
 * snapshots (by the names it writes or by the history, see snapshotNameOrigin), through
 * `LocalTarget.removeSnapshot`. Snapshots the user made are never touched: DDEV's and other names are never
 * listed, the user's `navette db snapshot` ones are listed `userMade`. Each removal is recorded in the
 * folder's `.navette-removed.jsonl`: the sync history keeps its record and the inventory reports the
 * backup as removed.
 */
import { randomBytes } from 'node:crypto';
import { chmod, lstat, readdir, realpath, rename, rm, unlink } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { NavetteError } from '../errors.js';
import type { Job, JobContext, JobManager } from '../jobs/index.js';
import { SiteRegistry } from '../registry/index.js';
import type { DbSnapshotInfo, LocalTarget, RuntimeProvider } from '../runtime/types.js';
import type { Site } from '../types/index.js';
import { isNotFound, treeBytes } from '../util/fs.js';
import { newId } from '../util/ids.js';
import { isPathInside } from '../util/paths.js';
import { backupEntryKind, BackupItemSchema, listSiteBackups, snapshotNameOrigin } from './backups.js';
import type { BackupInventory, BackupItem, BackupTarget } from './backups.js';
import { backupsDir, siteJobKey, withSiteLock } from './history.js';
import { appendRemovedLog } from './removed-log.js';
import { unverifiedNote } from './restore.js';

/** Job kind of executeBackupPrune and deleteBackup (enqueueBackupPrune, enqueueBackupDelete). */
export const BACKUP_PRUNE_JOB_KIND = 'backup.prune';

const DAY_MS = 86_400_000;
const SNAPSHOT_ID_PREFIX = 'snapshot:';

/**
 * T175: a pre-push files folder is renamed `.navette-removing-<hex>-<id>` in the same backups folder before
 * it is deleted. From then on it is no backup (a dot name: the inventory never lists it), even when the
 * deletion stops midway. A leftover is removed by the next prune or delete, and counted by listBackupFolders.
 * T178: only a name of that exact shape is a leftover (see isLeftover); anything else is left alone.
 */
const REMOVING_PREFIX = '.navette-removing-';
/** T178: what removingName writes: the prefix, 8 lower-case hex, then a backup id (`s`: any character in the id). */
const LEFTOVER_NAME = /^\.navette-removing-[0-9a-f]{8}-(.+)$/s;
/** The suffix of a pre-push files folder (the only kind renamed): kept when a long id is shortened. */
const PRE_PUSH_FILES_SUFFIX = '-pre-push-files';
/** A name length every macOS disk takes, in UTF-8 bytes (NAME_MAX is 255), with room to spare. */
const MAX_NAME_BYTES = 200;

/** A name as a default macOS disk compares it: case and Unicode form folded (as the inventory's). */
const fold = (s: string): string => s.normalize('NFC').toLowerCase();

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/** Retention settings, stored by the app (core only defines them). */
export const BackupRetentionSettingsSchema = z.object({
  /** Automatic pruning. Off by default: nothing is pruned automatically until it is enabled (when it runs is the app's call). */
  enabled: z.boolean(),
  /** Keep the newest N backups of each kind per environment. */
  keep: z.number().int().min(1),
  /** Prune only backups older than this many days. */
  olderThanDays: z.number().int().nonnegative(),
});
export type BackupRetentionSettings = z.infer<typeof BackupRetentionSettingsSchema>;

export const DEFAULT_BACKUP_RETENTION: Readonly<BackupRetentionSettings> = Object.freeze({ enabled: false, keep: 5, olderThanDays: 30 });

// ---------------------------------------------------------------------------
// Rule, plan, result
// ---------------------------------------------------------------------------

export const PruneRuleSchema = z
  .object({
    /** Keep the newest N per kind and environment. */
    keep: z.number().int().min(1).optional(),
    /** Delete only backups older than this many days. With `keep`, an item is deleted only if both select it. */
    olderThanDays: z.number().nonnegative().optional(),
    /**
     * Every backup of the target, verified and name-only alike, for a site being deleted (opt-in, alone):
     * no newest-kept guard. Never files another site id's history names (the inventory leaves them out).
     */
    all: z.literal(true).optional(),
  })
  .refine((r) => (r.all === true ? r.keep === undefined && r.olderThanDays === undefined : r.keep !== undefined || r.olderThanDays !== undefined), {
    message: 'give keep and/or olderThanDays, or all alone',
  });
export type PruneRule = z.infer<typeof PruneRuleSchema>;

export const PrunePlanSchema = z.object({
  id: z.string(),
  slug: z.string(),
  /** The registry site; absent for a removed site's backups (by slug). */
  siteId: z.string().optional(),
  rule: PruneRuleSchema,
  /** What is deleted, newest first. */
  delete: z.array(BackupItemSchema),
  /** Verified, present backups the rule keeps (with `all`: 0). */
  keepCount: z.number().int().nonnegative(),
  /** Sum of the sizes of `delete` (unknown sizes count for nothing). */
  freedBytes: z.number().int().nonnegative(),
  /** Never pruned by rule: name-only items, `missing` ones (not those Navette removed), `unknown` snapshots. */
  skipped: z.object({ nameOnly: z.number().int().nonnegative(), missing: z.number().int().nonnegative(), unknown: z.number().int().nonnegative() }),
  warnings: z.array(z.string()),
  /**
   * T178: what an earlier removal left in the backups folder (no longer backups, not in `delete` nor
   * `freedBytes`); absent when there is none. Execute removes them first, so a plan with nothing to
   * delete but leftovers is still work to run.
   */
  leftovers: z.object({ count: z.number().int().nonnegative(), bytes: z.number().int().nonnegative() }).optional(),
});
export type PrunePlan = z.infer<typeof PrunePlanSchema>;

/** T178: a folder (or file) an earlier removal left: the backup id it was, where it is, its size. */
const PruneLeftoverSchema = z.object({ id: z.string(), path: z.string(), bytes: z.number().int().nonnegative() });
type PruneLeftover = z.infer<typeof PruneLeftoverSchema>;

export const PruneResultSchema = z.object({
  /** BackupItem ids deleted. */
  deleted: z.array(z.string()),
  /** Bytes the deletion of `deleted` freed (not those of `swept`). */
  freedBytes: z.number().int().nonnegative(),
  /** Items whose deletion failed (re-check skips are warnings in the job log, not failures). */
  failed: z.array(z.object({ id: z.string(), message: z.string() })),
  /** T178: what an earlier removal left, removed first by this run (bytes: freed); absent when none. */
  swept: z.array(PruneLeftoverSchema).optional(),
  /**
   * T178: still on disk, not freed: a folder in `deleted` whose deletion failed after its rename (bytes: not
   * freed), and a leftover the sweep could not remove. No longer backups; the next prune or delete retries
   * them. Absent when none. Never a failure: the exit code is unchanged.
   */
  leftovers: z.array(PruneLeftoverSchema).optional(),
});
export type PruneResult = z.infer<typeof PruneResultSchema>;

/** The rule automatic pruning applies, or undefined while it is off (the default). */
export function autoPruneRule(settings: BackupRetentionSettings = DEFAULT_BACKUP_RETENTION): PruneRule | undefined {
  const s = BackupRetentionSettingsSchema.parse(settings);
  return s.enabled ? { keep: s.keep, olderThanDays: s.olderThanDays } : undefined;
}

const isSite = (t: BackupTarget): t is Site => 'id' in t;

/** The JobManager exclusive key of a target's backups: the site's job key; `backups:<slug>` for a removed site. */
export function backupsJobKey(target: BackupTarget): string {
  return isSite(target) ? siteJobKey(target.id) : `backups:${target.slug}`;
}

/** The cross-process lock id: the site's own; for a removed site, one per slug. */
const lockId = (target: BackupTarget): string => (isSite(target) ? target.id : `backups:${target.slug}`);

const firstLine = (err: unknown): string => ((err instanceof Error ? err.message : String(err)).split('\n')[0] ?? '').trim();

function parseRule(rule: unknown): PruneRule {
  const r = PruneRuleSchema.safeParse(rule);
  if (!r.success) throw new NavetteError('SYNC_BAD_REQUEST', `Bad prune rule: ${r.error.issues.map((i) => i.message).join('; ')}`);
  return r.data;
}

/** Kind and environment: `envId` when the history gave one, else the environment's name. */
const groupKey = (i: BackupItem): string => `${i.kind}\u0000${i.envId ? `id:${i.envId}` : `name:${i.envName ?? ''}`}`;
const time = (i: BackupItem): number => Date.parse(i.at) || 0;
const newestFirst = (items: readonly BackupItem[]): BackupItem[] => [...items].sort((a, b) => time(b) - time(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
/** Rule candidates: verified and present (never the user's own snapshot: T175). */
const candidate = (i: BackupItem): boolean => i.state === 'present' && i.verified && i.userMade !== true;

/** Ids of the newest item of each kind per environment. */
function newestPerGroup(items: readonly BackupItem[]): Set<string> {
  const seen = new Set<string>();
  const out = new Set<string>();
  for (const i of newestFirst(items)) {
    const k = groupKey(i);
    if (seen.has(k)) continue;
    seen.add(k);
    out.add(i.id);
  }
  return out;
}

function select(inv: BackupInventory, rule: PruneRule, now: Date): Pick<PrunePlan, 'delete' | 'keepCount' | 'skipped'> {
  const present = inv.items.filter((i) => i.state === 'present');
  // T175: the user's own snapshots are never swept, not even by `all` (name-only: counted there)
  const sweepable = present.filter((i) => i.userMade !== true);
  const skipped = {
    nameOnly: rule.all ? present.length - sweepable.length : present.filter((i) => !i.verified).length,
    // what Navette removed is not skipped: it is gone on purpose
    missing: inv.items.filter((i) => i.state === 'missing' && i.removedAt === undefined).length,
    unknown: inv.items.filter((i) => i.state === 'unknown').length,
  };
  if (rule.all) return { delete: sweepable, keepCount: 0, skipped };
  const candidates = inv.items.filter(candidate);
  const cutoff = rule.olderThanDays !== undefined ? now.getTime() - rule.olderThanDays * DAY_MS : undefined;
  const rank = new Map<string, number>();
  const chosen = new Set<string>();
  for (const i of newestFirst(candidates)) {
    const k = groupKey(i);
    const n = rank.get(k) ?? 0;
    rank.set(k, n + 1);
    if (n === 0) continue; // the newest of its kind in this environment: always kept
    if (rule.keep !== undefined && n < rule.keep) continue;
    if (cutoff !== undefined && !(Date.parse(i.at) < cutoff)) continue;
    chosen.add(i.id);
  }
  const del = candidates.filter((i) => chosen.has(i.id)); // inventory order: newest first
  return { delete: del, keepCount: candidates.length - del.length, skipped };
}

const bytesOf = (items: readonly BackupItem[]): number => items.reduce((sum, i) => sum + (i.sizeBytes ?? 0), 0);

/**
 * T175: the registry site whose backups folder `backupsDir(dataDir, slug)` is: the same folder name with
 * case and Unicode form folded (a default macOS disk does not tell them apart), or the same folder by
 * realpath (a symbolic link). Undefined when no registry site owns it: a removed site's folder.
 */
export async function backupsFolderOwner(dataDir: string, slug: string): Promise<Site | undefined> {
  const sites = await new SiteRegistry({ dataDir }).listSites();
  const folder = backupsDir(dataDir, slug);
  const name = fold(path.basename(folder));
  const same = sites.find((s) => fold(path.basename(backupsDir(dataDir, s.slug))) === name);
  if (same) return same;
  const real = await realpath(folder).catch(() => undefined);
  if (real === undefined) return undefined;
  for (const s of sites) {
    const r = await realpath(backupsDir(dataDir, s.slug)).catch(() => undefined);
    if (r !== undefined && fold(r) === fold(real)) return s;
  }
  return undefined;
}

/**
 * T175: a `{ slug }` target is a removed site's backups folder. Refused (SYNC_BAD_REQUEST) when a registry
 * site owns that folder (it is pruned as that site: its lock and job key), and when the slug is no folder
 * name. Checked at plan, then again under the lock at execute and delete (a site created since the plan).
 */
async function assertRemovedSite(dataDir: string, target: BackupTarget): Promise<void> {
  if (isSite(target)) return;
  if (target.slug === '' || target.slug.startsWith('.')) {
    throw new NavetteError('SYNC_BAD_REQUEST', `"${target.slug}" is not the name of a backups folder`, { details: { slug: target.slug } });
  }
  const owner = await backupsFolderOwner(dataDir, target.slug);
  if (owner) {
    throw new NavetteError(
      'SYNC_BAD_REQUEST',
      `The backups of "${target.slug}" are those of the site ${owner.slug}: work on them as that site (its lock and job key), not as a removed site`,
      { details: { slug: target.slug, siteId: owner.id } },
    );
  }
}

/**
 * T178: the backup id a leftover named `name` was, when `name` has the exact shape removingName writes
 * (`.navette-removing-<8 hex>-<id>`, the id one backupEntryKind recognises for a folder, or for a file when
 * `folder` is false); else undefined.
 */
function leftoverId(name: string, folder: boolean): string | undefined {
  const id = LEFTOVER_NAME.exec(name)?.[1];
  return id !== undefined && backupEntryKind(id, folder) !== undefined ? id : undefined;
}

/** T178: why an entry with the prefix is not removed. */
const notALeftover = (p: string): string =>
  `${p} starts with ${REMOVING_PREFIX} but is not what Navette leaves when it removes a backup: left alone`;

/**
 * T175: what an earlier folder removal left directly in `folder`, and its size. T178: only a real folder
 * or a regular file (lstat: never through a symbolic link) whose name has the exact shape removingName
 * writes; anything else with the prefix is `foreign` (left alone, reported).
 */
async function leftovers(folder: string): Promise<{ found: PruneLeftover[]; foreign: string[] }> {
  const out = { found: [] as PruneLeftover[], foreign: [] as string[] };
  let names: string[];
  try {
    names = await readdir(folder);
  } catch {
    return out;
  }
  for (const name of names.sort()) {
    if (!name.startsWith(REMOVING_PREFIX)) continue;
    const p = path.join(folder, name);
    const st = await lstat(p).catch(() => undefined);
    if (!st) continue; // removed meanwhile
    const id = st.isDirectory() || st.isFile() ? leftoverId(name, st.isDirectory()) : undefined;
    if (id === undefined) {
      out.foreign.push(p);
      continue;
    }
    out.found.push({ id, path: p, bytes: st.isDirectory() ? await treeBytes(p).catch(() => 0) : st.size });
  }
  return out;
}

export interface PlanBackupPruneOptions {
  /** Lists (and so lets prune) the local DB snapshots of a registry site. Without it: files only. */
  runtime?: Pick<RuntimeProvider, 'localTarget'>;
  now?: () => Date;
}

/**
 * Plan a prune (contract backups-prune): what `rule` deletes among the target's backups and the space
 * it frees. Only verified, present items are candidates; the newest of each kind per environment is
 * always kept; name-only, missing and unknown items are counted in `skipped`. With `rule.all` (a site
 * being deleted): every present item the inventory lists. `target` is a registry site, or `{ slug }`
 * for a removed site's backups (T175: refused when a registry site owns that folder, in any letter case or
 * through a link). Refuses a rule that selects nothing (SYNC_BAD_REQUEST). Deletes nothing.
 */
export async function planBackupPrune(dataDir: string, target: BackupTarget, rule: PruneRule, opts: PlanBackupPruneOptions = {}): Promise<PrunePlan> {
  const r = parseRule(rule);
  await assertRemovedSite(dataDir, target);
  const now = opts.now?.() ?? new Date();
  const inv = await listSiteBackups(dataDir, target, { runtime: opts.runtime });
  const sel = select(inv, r, now);
  const left = await leftovers(path.resolve(backupsDir(dataDir, target.slug)));
  const warnings = [...(inv.warnings ?? [])];
  const leftBytes = left.found.reduce((n, l) => n + l.bytes, 0);
  if (left.found.length > 0) {
    // T178: execute removes them first, also when the rule deletes nothing (the plan's `leftovers`)
    warnings.push(
      `${left.found.length} folder(s) left by an earlier removal (${leftBytes} bytes, ${left.found.map((l) => l.path).join(', ')}): no longer backups; the prune removes them first`,
    );
  }
  warnings.push(...left.foreign.map(notALeftover));
  return PrunePlanSchema.parse({
    id: newId('prune'),
    slug: target.slug,
    ...(isSite(target) ? { siteId: target.id } : {}),
    rule: r,
    delete: sel.delete,
    keepCount: sel.keepCount,
    freedBytes: bytesOf(sel.delete),
    skipped: sel.skipped,
    warnings,
    ...(left.found.length > 0 ? { leftovers: { count: left.found.length, bytes: leftBytes } } : {}),
  });
}

// ---------------------------------------------------------------------------
// Deletion
// ---------------------------------------------------------------------------

export interface PruneDeps {
  dataDir: string;
  /** The registry site the plan is for (`plan.siteId`); absent for a removed site's plan. */
  site?: Site;
  /** Lists and removes the snapshots (`localTarget(site)`). Without it, a plan's snapshots fail (not deleted). */
  runtime?: Pick<RuntimeProvider, 'localTarget'>;
  now?: () => Date;
}

/** Give the owner rwx on `dir` and every folder under it, never through a symbolic link. Best effort. */
async function ownerWritable(dir: string): Promise<void> {
  const st = await lstat(dir).catch(() => undefined);
  if (!st?.isDirectory()) return;
  await chmod(dir, (st.mode & 0o7777) | 0o700).catch(() => undefined);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [] as Dirent[]);
  for (const e of entries) if (e.isDirectory()) await ownerWritable(path.join(dir, e.name));
}

/** `rm -r`; on EACCES/EPERM (a read-only folder, its permissions kept from the remote), once more after ownerWritable. */
async function removeTree(p: string): Promise<void> {
  try {
    await rm(p, { recursive: true });
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EACCES' && code !== 'EPERM') throw err;
  }
  await ownerWritable(p);
  await rm(p, { recursive: true });
}

/**
 * T175: remove what an earlier folder removal left in `root` (under the lock); a failure is a warning.
 * T178: only what `leftovers` recognises (anything else with the prefix: a warning, left alone). Returns
 * what it removed (`swept`) and what is still there (`left`, its bytes now).
 */
async function sweepLeftovers(root: string, ctx: JobContext): Promise<{ swept: PruneLeftover[]; left: PruneLeftover[] }> {
  const out = { swept: [] as PruneLeftover[], left: [] as PruneLeftover[] };
  const { found, foreign } = await leftovers(root);
  for (const p of foreign) ctx.warn(notALeftover(p));
  for (const l of found) {
    try {
      await removeTree(l.path);
      out.swept.push(l);
      ctx.info(`Removed ${l.path}, left by an earlier removal`);
    } catch (err) {
      out.left.push({ ...l, bytes: await treeBytes(l.path).catch(() => 0) });
      ctx.warn(`Could not remove ${l.path}, left by an earlier removal (${firstLine(err)})`);
    }
  }
  return out;
}

/** The sweep's and the deletions' leftovers on a result, only when there are any. */
function withLeftovers(result: PruneResult, swept: readonly PruneLeftover[], left: readonly PruneLeftover[]): PruneResult {
  return { ...result, ...(swept.length > 0 ? { swept: [...swept] } : {}), ...(left.length > 0 ? { leftovers: [...left] } : {}) };
}

/**
 * T178: the hidden name of a folder being removed: `.navette-removing-<8 hex>-<id>`, the shape the sweep
 * recognises. An id too long for that name is shortened, its kind's suffix kept: still a backup id.
 */
function removingName(id: string): string {
  const head = `${REMOVING_PREFIX}${randomBytes(4).toString('hex')}-`;
  if (Buffer.byteLength(head + id) <= MAX_NAME_BYTES) return head + id;
  const room = MAX_NAME_BYTES - Buffer.byteLength(head + PRE_PUSH_FILES_SUFFIX);
  let short = '';
  for (const ch of id) {
    if (Buffer.byteLength(short + ch) > room) break;
    short += ch;
  }
  return head + short + PRE_PUSH_FILES_SUFFIX;
}

/**
 * Delete one item the inventory lists; `gone(bytes)` runs once it is no longer a backup (the removal is
 * recorded there). Files: only a regular file (a folder for `remote-files`), never a symbolic link, directly
 * in `root` (the site's backups folder), named as its kind. A folder is first renamed to a hidden name in
 * `root` (T175): a deletion that stops midway leaves no backup, only a leftover the next prune or delete
 * removes (a warning, and `leftover` (T178); only the bytes really freed count). Snapshots: only Navette's
 * (by the names it writes or by the history; never the user's own), through the runtime, then checked gone.
 * Returns the bytes freed.
 */
async function removeItem(
  root: string,
  item: BackupItem,
  local: LocalTarget | undefined,
  ctx: JobContext,
  gone: (bytes: number) => Promise<void>,
): Promise<{ bytes: number; leftover?: PruneLeftover }> {
  const bytes = item.sizeBytes ?? 0;
  if (item.kind === 'local-db-snapshot') {
    const name = item.name ?? '';
    const navettes = item.verified || snapshotNameOrigin(name) === 'navette';
    if (!navettes || item.userMade === true || item.id !== `${SNAPSHOT_ID_PREFIX}${name}`) {
      throw new Error(`${item.id} is not one of Navette's snapshots: not deleted`);
    }
    if (!local) throw new Error(`No runtime to remove the database snapshot ${name}: not deleted`);
    await local.removeSnapshot(name, ctx);
    // T175: removed once removeSnapshot resolves; a listing that fails now does not undo that
    let after: DbSnapshotInfo[] | undefined;
    try {
      after = await local.listSnapshots(ctx);
    } catch (err) {
      ctx.warn(`Removed the database snapshot ${name}, but the snapshots could not be listed to check it is gone (${firstLine(err)})`);
    }
    if (after?.some((s) => s.name === name)) throw new Error(`The database snapshot ${name} is still there after its removal`);
    await gone(bytes);
    return { bytes };
  }
  const abs = path.resolve(item.path ?? '');
  if (abs === root || !isPathInside(abs, root) || path.dirname(abs) !== root || path.basename(abs) !== item.id) {
    throw new Error(`${abs} is not in the backups folder ${root}: not deleted`);
  }
  const st = await lstat(abs);
  const folder = item.kind === 'remote-files';
  if (st.isSymbolicLink() || (folder ? !st.isDirectory() : !st.isFile()) || backupEntryKind(item.id, folder) !== item.kind) {
    throw new Error(`${item.id} is not a regular ${item.kind} backup: not deleted`);
  }
  if (!folder) {
    await unlink(abs);
    await gone(bytes);
    return { bytes };
  }
  // T175: renamed first, in the same folder (atomic): from here on it is no backup, whatever the deletion does
  const hidden = path.join(root, removingName(item.id));
  await rename(abs, hidden);
  await gone(bytes);
  try {
    await removeTree(hidden);
    return { bytes };
  } catch (err) {
    const left = await treeBytes(hidden).catch(() => 0);
    ctx.warn(
      `${item.id} is removed as a backup, but ${hidden} could not be deleted completely (${firstLine(err)}): ${left} bytes not freed; the next prune or delete removes it`,
    );
    return { bytes: Math.max(0, bytes - left), leftover: { id: item.id, path: hidden, bytes: left } };
  }
}

/** Record a removal (the inventory then reports it `removedAt`); a failure to record is a warning. */
async function recordRemoval(root: string, id: string, bytes: number, now: Date, ctx: JobContext): Promise<void> {
  await appendRemovedLog(root, { id, removedAt: now.toISOString(), bytes }).catch((err: unknown) =>
    ctx.warn(`Could not record the removal of ${id} (${firstLine(err)}): the backups list shows it missing, not removed`),
  );
}

function targetOf(plan: PrunePlan, deps: PruneDeps): BackupTarget {
  if (plan.siteId !== undefined) {
    if (!deps.site || deps.site.id !== plan.siteId || deps.site.slug !== plan.slug) {
      throw new NavetteError('SYNC_BAD_REQUEST', `Plan is for site ${plan.siteId} (${plan.slug}), not ${deps.site ? `${deps.site.id} (${deps.site.slug})` : 'no site'}`);
    }
    return deps.site;
  }
  if (deps.site) throw new NavetteError('SYNC_BAD_REQUEST', `Plan is for the backups of a removed site (${plan.slug}), not for site ${deps.site.id}`);
  return { slug: plan.slug };
}

/** Why a planned item is not deleted now (`skip`: a warning; `fail`: in `failed`), or nothing when it may be. */
function recheck(
  planned: BackupItem,
  fresh: BackupInventory,
  current: BackupItem | undefined,
  rule: PruneRule,
  newest: ReadonlySet<string>,
  still: ReadonlySet<string>,
): { skip: string } | { fail: string } | undefined {
  const id = planned.id;
  if (planned.kind === 'local-db-snapshot' && fresh.snapshots !== 'listed') {
    return { fail: `The local database snapshots could not be listed (${fresh.snapshots}): snapshot ${planned.name ?? id} not deleted` };
  }
  if (!current) return { skip: `${id} is no longer listed: skipped` };
  if (current.state !== 'present') return { skip: `${id} is no longer there: skipped` };
  if (current.kind !== planned.kind || current.path !== planned.path || current.name !== planned.name) return { skip: `${id} changed since the plan: skipped` };
  if (current.sizeBytes !== planned.sizeBytes) return { skip: `${id} changed size since the plan: skipped` };
  if (!rule.all && !current.verified) return { skip: `${id} is no longer named in the sync history: skipped` };
  if (newest.has(id)) return { skip: `${id} is now the newest ${current.kind} backup of ${current.envName ?? 'its environment'}: kept` };
  // T175: the rule re-applied to the backups as they are now (a stale plan never leaves fewer than `keep`)
  if (!still.has(id)) return { skip: `${id} is no longer selected by the rule (the backups changed since the plan): kept` };
  return undefined;
}

/**
 * Run a prune plan (job kind `backup.prune`; see enqueueBackupPrune) under the site's cross-process lock
 * (op `prune`; a removed site: one lock per slug, refused when a registry site owns the folder, T175).
 * What an earlier folder removal left is removed first. Each item is re-checked against a fresh inventory
 * (same id, kind, path, size, still present, still verified, not now the newest of its kind per
 * environment, and still selected by the rule re-applied to that inventory (T175): otherwise skipped with a
 * warning), then deleted (see removeItem) and recorded. Only the intersection of the plan and the fresh
 * selection is deleted. A plan for another site is refused (SYNC_BAD_REQUEST); a deletion that fails is in `failed`.
 */
export async function executeBackupPrune(input: PrunePlan, deps: PruneDeps, ctx: JobContext): Promise<PruneResult> {
  const plan = PrunePlanSchema.parse(input);
  const rule = parseRule(plan.rule);
  const target = targetOf(plan, deps);
  return await withSiteLock(deps.dataDir, lockId(target), { op: 'prune', jobId: ctx.jobId, planId: plan.id }, async () => {
    await assertRemovedSite(deps.dataDir, target);
    const root = path.resolve(backupsDir(deps.dataDir, target.slug));
    const sweep = await sweepLeftovers(root, ctx);
    const left = [...sweep.left];
    const fresh = await ctx.step('Check the backups', () => listSiteBackups(deps.dataDir, target, { runtime: deps.runtime }));
    const byId = new Map(fresh.items.map((i) => [i.id, i]));
    const newest = rule.all ? new Set<string>() : newestPerGroup(fresh.items.filter(candidate));
    const still = new Set(select(fresh, rule, deps.now?.() ?? new Date()).delete.map((i) => i.id));
    const local = deps.runtime && isSite(target) && fresh.snapshots === 'listed' ? deps.runtime.localTarget(target) : undefined;
    const result: PruneResult = { deleted: [], freedBytes: 0, failed: [] };
    await ctx.step(`Delete ${plan.delete.length} backup(s)`, async () => {
      for (const planned of plan.delete) {
        ctx.throwIfCancelled();
        const current = byId.get(planned.id);
        const why = recheck(planned, fresh, current, rule, newest, still);
        if (why && 'skip' in why) {
          ctx.warn(why.skip);
          continue;
        }
        if (why) {
          result.failed.push({ id: planned.id, message: why.fail });
          continue;
        }
        try {
          const removed = await removeItem(root, current!, local, ctx, (b) => recordRemoval(root, planned.id, b, deps.now?.() ?? new Date(), ctx));
          result.deleted.push(planned.id);
          result.freedBytes += removed.bytes;
          if (removed.leftover) left.push(removed.leftover);
          ctx.info(`Deleted ${planned.id}`);
        } catch (err) {
          result.failed.push({ id: planned.id, message: firstLine(err) });
          ctx.warn(`Could not delete ${planned.id}: ${firstLine(err)}`);
        }
      }
    });
    ctx.info(`Deleted ${result.deleted.length} backup(s), ${result.freedBytes} bytes freed${result.failed.length ? `, ${result.failed.length} failed` : ''}`);
    return withLeftovers(result, sweep.swept, left);
  });
}

/** Queue executeBackupPrune on a JobManager (kind `backup.prune`, the site's job key: never beside a sync or a restore). */
export function enqueueBackupPrune(jobs: JobManager, plan: PrunePlan, deps: PruneDeps): Job<PruneResult> {
  return jobs.enqueue(BACKUP_PRUNE_JOB_KIND, (ctx) => executeBackupPrune(plan, deps, ctx), {
    title:
      plan.delete.length === 0 && plan.leftovers !== undefined
        ? `Remove what an earlier removal left in the backups of ${deps.site?.name ?? plan.slug}`
        : `Delete ${plan.delete.length} backup(s) of ${deps.site?.name ?? plan.slug}`,
    exclusiveKey: plan.siteId !== undefined ? siteJobKey(plan.siteId) : backupsJobKey({ slug: plan.slug }),
    meta: { ...(plan.siteId !== undefined ? { siteId: plan.siteId } : {}), slug: plan.slug, planId: plan.id },
  });
}

export interface DeleteBackupOptions {
  /** Lists and removes a registry site's snapshots. */
  runtime?: Pick<RuntimeProvider, 'localTarget'>;
  /** Allow an item the site's sync history does not name (BACKUP_UNVERIFIED otherwise). */
  allowUnverified?: boolean;
  now?: () => Date;
}

/**
 * The item `id` of an inventory, if it may be deleted on request: present (BACKUP_MISSING when absent,
 * gone, unknown, a snapshot that is not Navette's, or one the user took: `userMade`), verified unless `allowUnverified`
 * (BACKUP_UNVERIFIED, restore's wording). The newest of its kind may be.
 */
export function findDeletableBackup(inv: BackupInventory, id: string, opts: { slug: string; allowUnverified?: boolean }): BackupItem {
  const item = inv.items.find((i) => i.id === id);
  if (!item) {
    if (id.startsWith(SNAPSHOT_ID_PREFIX) && snapshotNameOrigin(id.slice(SNAPSHOT_ID_PREFIX.length)) === undefined) {
      throw new NavetteError('BACKUP_MISSING', `${id} is not one of Navette's snapshots: Navette never deletes a snapshot it did not take`, { details: { id } });
    }
    throw new NavetteError('BACKUP_MISSING', `No backup "${id}" for ${opts.slug} (navette backups list ${opts.slug} shows them)`, { details: { id } });
  }
  // T175: a snapshot the user asked for (`navette db snapshot`) is the user's own
  if (item.userMade === true) {
    throw new NavetteError('BACKUP_MISSING', `${id} is a snapshot you took (navette db snapshot): Navette never deletes a snapshot the user made`, {
      details: { id, userMade: true },
    });
  }
  if (item.state !== 'present') {
    throw new NavetteError(
      'BACKUP_MISSING',
      item.state === 'unknown'
        ? `${id} could not be checked (its listing failed): it is not deleted`
        : item.removedAt !== undefined
          ? `${id} was already removed (${item.removedAt})`
          : `${id} is named in the sync history but is no longer on disk`,
      { details: { id, state: item.state } },
    );
  }
  if (!item.verified && !opts.allowUnverified) {
    throw new NavetteError('BACKUP_UNVERIFIED', `${unverifiedNote(id)}. Delete it only if you know where it came from`, { details: { id } });
  }
  return item;
}

/**
 * Delete one backup on explicit request (contract backups-prune), the newest of its kind included,
 * under the target's cross-process lock (op `prune`). Refuses what findDeletableBackup refuses, and (T175)
 * a `{ slug }` target whose folder a registry site owns. A deletion that fails is in `failed`; a removal
 * is recorded as by a prune. What an earlier folder removal left is removed too.
 */
export async function deleteBackup(dataDir: string, target: BackupTarget, itemId: string, opts: DeleteBackupOptions, ctx: JobContext): Promise<PruneResult> {
  return await withSiteLock(dataDir, lockId(target), { op: 'prune', jobId: ctx.jobId, backup: itemId }, async () => {
    await assertRemovedSite(dataDir, target);
    const root = path.resolve(backupsDir(dataDir, target.slug));
    const inv = await listSiteBackups(dataDir, target, { runtime: opts.runtime });
    const item = findDeletableBackup(inv, itemId, { slug: target.slug, allowUnverified: opts.allowUnverified });
    const sweep = await sweepLeftovers(root, ctx);
    const local = opts.runtime && isSite(target) && inv.snapshots === 'listed' ? opts.runtime.localTarget(target) : undefined;
    let removed: Awaited<ReturnType<typeof removeItem>>;
    try {
      removed = await removeItem(root, item, local, ctx, (b) => recordRemoval(root, itemId, b, opts.now?.() ?? new Date(), ctx));
    } catch (err) {
      ctx.warn(`Could not delete ${itemId}: ${firstLine(err)}`);
      return withLeftovers({ deleted: [], freedBytes: 0, failed: [{ id: itemId, message: firstLine(err) }] }, sweep.swept, sweep.left);
    }
    ctx.info(`Deleted ${itemId}`);
    return withLeftovers({ deleted: [itemId], freedBytes: removed.bytes, failed: [] }, sweep.swept, [
      ...sweep.left,
      ...(removed.leftover ? [removed.leftover] : []),
    ]);
  });
}

/** Queue deleteBackup on a JobManager (kind `backup.prune`, the target's job key). */
export function enqueueBackupDelete(jobs: JobManager, dataDir: string, target: BackupTarget, itemId: string, opts: DeleteBackupOptions = {}): Job<PruneResult> {
  return jobs.enqueue(BACKUP_PRUNE_JOB_KIND, (ctx) => deleteBackup(dataDir, target, itemId, opts, ctx), {
    title: `Delete backup ${itemId} of ${isSite(target) ? target.name : target.slug}`,
    exclusiveKey: backupsJobKey(target),
    meta: { ...(isSite(target) ? { siteId: target.id } : {}), slug: target.slug, backup: itemId },
  });
}

// ---------------------------------------------------------------------------
// Every backups folder
// ---------------------------------------------------------------------------

export const BackupFolderSchema = z.object({
  /** The folder name under `backups/`: the site's slug. */
  slug: z.string(),
  /** The registry site whose backups folder it is (T175: in any letter case); absent for a removed site. */
  siteId: z.string().optional(),
  /** Backups in the folder (files and pre-push folders, classified as the inventory does; no snapshots). */
  count: z.number().int().nonnegative(),
  /** Their size, and (T175) what an earlier folder removal left there (not a backup, not in `count`). */
  totalBytes: z.number().int().nonnegative(),
});
export type BackupFolder = z.infer<typeof BackupFolderSchema>;

/**
 * Every folder under `<dataDir>/backups/`, registry site or not, by slug: its backups counted (files only,
 * no runtime so no snapshots, the inventory's classification, verified or not) and their total size, with
 * what an earlier folder removal left there. Read-only.
 */
export async function listBackupFolders(dataDir: string): Promise<BackupFolder[]> {
  const root = path.join(dataDir, 'backups');
  let dirs: Dirent[];
  try {
    dirs = await readdir(root, { withFileTypes: true });
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  }
  const sites = await new SiteRegistry({ dataDir }).listSites();
  const out: BackupFolder[] = [];
  for (const d of dirs) {
    if (!d.isDirectory() || d.name.startsWith('.')) continue;
    const folder = path.join(root, d.name);
    let entries: Dirent[] = [];
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch {
      // unreadable: listed empty
    }
    let count = 0;
    let totalBytes = 0;
    // T175: still on disk, not backups; T178: the same leftovers as the sweep removes
    for (const l of (await leftovers(folder)).found) totalBytes += l.bytes;
    for (const e of entries) {
      const full = path.join(folder, e.name);
      if (!(e.isFile() || e.isDirectory()) || backupEntryKind(e.name, e.isDirectory()) === undefined) continue;
      const bytes = e.isDirectory()
        ? await treeBytes(full).catch(() => undefined)
        : await lstat(full).then(
            (s) => s.size,
            () => undefined,
          );
      if (bytes === undefined) continue; // removed while listing
      count++;
      totalBytes += bytes;
    }
    const site = sites.find((s) => fold(path.basename(backupsDir(dataDir, s.slug))) === fold(d.name));
    out.push({ slug: d.name, ...(site ? { siteId: site.id } : {}), count, totalBytes });
  }
  return out.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}
