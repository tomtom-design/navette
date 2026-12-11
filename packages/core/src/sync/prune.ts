/*
 * Backup retention and cleanup (contract backups-prune, T134): delete one backup, or prune a site's
 * backups by rule (keep the newest N per kind and environment, and/or older than D days). A plan first
 * (planBackupPrune: what would be deleted and the space freed; nothing deleted), then a job
 * (executeBackupPrune, kind `backup.prune`, under the site's job key and cross-process lock) that
 * re-checks each item before deleting it. Only what the inventory lists is ever deleted: files directly
 * in the site's backups folder (path checked) and Navette's own (`navette-*`) local DB snapshots, through
 * `LocalTarget.removeSnapshot`. Snapshots the user made are never listed, so never touched. Each removal
 * is recorded in the folder's `.navette-removed.jsonl`: the sync history keeps its record and the
 * inventory reports the backup as removed.
 */
import { lstat, readdir, rm, unlink } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { NavetteError } from '../errors.js';
import type { Job, JobContext, JobManager } from '../jobs/index.js';
import { SiteRegistry } from '../registry/index.js';
import type { LocalTarget, RuntimeProvider } from '../runtime/types.js';
import type { Site } from '../types/index.js';
import { isNotFound, treeBytes } from '../util/fs.js';
import { newId } from '../util/ids.js';
import { isPathInside } from '../util/paths.js';
import { backupEntryKind, BackupItemSchema, listSiteBackups, NAVETTE_SNAPSHOT_PREFIX } from './backups.js';
import type { BackupInventory, BackupItem, BackupTarget } from './backups.js';
import { backupsDir, siteJobKey, withSiteLock } from './history.js';
import { appendRemovedLog } from './removed-log.js';
import { unverifiedNote } from './restore.js';

/** Job kind of executeBackupPrune and deleteBackup (enqueueBackupPrune, enqueueBackupDelete). */
export const BACKUP_PRUNE_JOB_KIND = 'backup.prune';

const DAY_MS = 86_400_000;
const SNAPSHOT_ID_PREFIX = 'snapshot:';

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
});
export type PrunePlan = z.infer<typeof PrunePlanSchema>;

export const PruneResultSchema = z.object({
  /** BackupItem ids deleted. */
  deleted: z.array(z.string()),
  freedBytes: z.number().int().nonnegative(),
  /** Items whose deletion failed (re-check skips are warnings in the job log, not failures). */
  failed: z.array(z.object({ id: z.string(), message: z.string() })),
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
/** Rule candidates: verified and present. */
const candidate = (i: BackupItem): boolean => i.state === 'present' && i.verified;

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
  const skipped = {
    nameOnly: rule.all ? 0 : present.filter((i) => !i.verified).length,
    // what Navette removed is not skipped: it is gone on purpose
    missing: inv.items.filter((i) => i.state === 'missing' && i.removedAt === undefined).length,
    unknown: inv.items.filter((i) => i.state === 'unknown').length,
  };
  if (rule.all) return { delete: present, keepCount: 0, skipped };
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
 * for a removed site's backups. Refuses a rule that selects nothing (SYNC_BAD_REQUEST). Deletes nothing.
 */
export async function planBackupPrune(dataDir: string, target: BackupTarget, rule: PruneRule, opts: PlanBackupPruneOptions = {}): Promise<PrunePlan> {
  const r = parseRule(rule);
  const now = opts.now?.() ?? new Date();
  const inv = await listSiteBackups(dataDir, target, { runtime: opts.runtime });
  const sel = select(inv, r, now);
  return PrunePlanSchema.parse({
    id: newId('prune'),
    slug: target.slug,
    ...(isSite(target) ? { siteId: target.id } : {}),
    rule: r,
    delete: sel.delete,
    keepCount: sel.keepCount,
    freedBytes: bytesOf(sel.delete),
    skipped: sel.skipped,
    warnings: inv.warnings ?? [],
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

/**
 * Delete one item the inventory lists. Files: only a regular file (a folder for `remote-files`), never a
 * symbolic link, directly in `root` (the site's backups folder), named as its kind. Snapshots: only
 * `navette-*`, through the runtime, then checked gone. Returns the bytes freed.
 */
async function removeItem(root: string, item: BackupItem, local: LocalTarget | undefined, ctx: JobContext): Promise<number> {
  if (item.kind === 'local-db-snapshot') {
    const name = item.name ?? '';
    if (!name.startsWith(NAVETTE_SNAPSHOT_PREFIX) || item.id !== `${SNAPSHOT_ID_PREFIX}${name}`) {
      throw new Error(`${item.id} is not one of Navette's snapshots: not deleted`);
    }
    if (!local) throw new Error(`No runtime to remove the database snapshot ${name}: not deleted`);
    await local.removeSnapshot(name, ctx);
    if ((await local.listSnapshots(ctx)).some((s) => s.name === name)) throw new Error(`The database snapshot ${name} is still there after its removal`);
    return item.sizeBytes ?? 0;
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
  if (folder) await rm(abs, { recursive: true });
  else await unlink(abs);
  return item.sizeBytes ?? 0;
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
function recheck(planned: BackupItem, fresh: BackupInventory, current: BackupItem | undefined, rule: PruneRule, newest: ReadonlySet<string>): { skip: string } | { fail: string } | undefined {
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
  return undefined;
}

/**
 * Run a prune plan (job kind `backup.prune`; see enqueueBackupPrune) under the site's cross-process lock
 * (op `prune`; a removed site: one lock per slug). Each item is re-checked against a fresh inventory
 * (same id, kind, path, size, still present, still verified, not now the newest of its kind per
 * environment: otherwise skipped with a warning), then deleted (see removeItem) and recorded. A plan for
 * another site is refused (SYNC_BAD_REQUEST); a deletion that fails is in `failed`.
 */
export async function executeBackupPrune(input: PrunePlan, deps: PruneDeps, ctx: JobContext): Promise<PruneResult> {
  const plan = PrunePlanSchema.parse(input);
  const rule = parseRule(plan.rule);
  const target = targetOf(plan, deps);
  return await withSiteLock(deps.dataDir, lockId(target), { op: 'prune', jobId: ctx.jobId, planId: plan.id }, async () => {
    const root = path.resolve(backupsDir(deps.dataDir, target.slug));
    const fresh = await ctx.step('Check the backups', () => listSiteBackups(deps.dataDir, target, { runtime: deps.runtime }));
    const byId = new Map(fresh.items.map((i) => [i.id, i]));
    const newest = rule.all ? new Set<string>() : newestPerGroup(fresh.items.filter(candidate));
    const local = deps.runtime && isSite(target) && fresh.snapshots === 'listed' ? deps.runtime.localTarget(target) : undefined;
    const result: PruneResult = { deleted: [], freedBytes: 0, failed: [] };
    await ctx.step(`Delete ${plan.delete.length} backup(s)`, async () => {
      for (const planned of plan.delete) {
        ctx.throwIfCancelled();
        const current = byId.get(planned.id);
        const why = recheck(planned, fresh, current, rule, newest);
        if (why && 'skip' in why) {
          ctx.warn(why.skip);
          continue;
        }
        if (why) {
          result.failed.push({ id: planned.id, message: why.fail });
          continue;
        }
        try {
          const bytes = await removeItem(root, current!, local, ctx);
          result.deleted.push(planned.id);
          result.freedBytes += bytes;
          ctx.info(`Deleted ${planned.id}`);
          await recordRemoval(root, planned.id, bytes, deps.now?.() ?? new Date(), ctx);
        } catch (err) {
          result.failed.push({ id: planned.id, message: firstLine(err) });
          ctx.warn(`Could not delete ${planned.id}: ${firstLine(err)}`);
        }
      }
    });
    ctx.info(`Deleted ${result.deleted.length} backup(s), ${result.freedBytes} bytes freed${result.failed.length ? `, ${result.failed.length} failed` : ''}`);
    return result;
  });
}

/** Queue executeBackupPrune on a JobManager (kind `backup.prune`, the site's job key: never beside a sync or a restore). */
export function enqueueBackupPrune(jobs: JobManager, plan: PrunePlan, deps: PruneDeps): Job<PruneResult> {
  return jobs.enqueue(BACKUP_PRUNE_JOB_KIND, (ctx) => executeBackupPrune(plan, deps, ctx), {
    title: `Delete ${plan.delete.length} backup(s) of ${deps.site?.name ?? plan.slug}`,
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
 * gone, unknown, or a snapshot that is not Navette's), verified unless `allowUnverified`
 * (BACKUP_UNVERIFIED, restore's wording). The newest of its kind may be.
 */
export function findDeletableBackup(inv: BackupInventory, id: string, opts: { slug: string; allowUnverified?: boolean }): BackupItem {
  const item = inv.items.find((i) => i.id === id);
  if (!item) {
    if (id.startsWith(SNAPSHOT_ID_PREFIX) && !id.slice(SNAPSHOT_ID_PREFIX.length).startsWith(NAVETTE_SNAPSHOT_PREFIX)) {
      throw new NavetteError('BACKUP_MISSING', `${id} is not one of Navette's snapshots: Navette never deletes a snapshot it did not take`, { details: { id } });
    }
    throw new NavetteError('BACKUP_MISSING', `No backup "${id}" for ${opts.slug} (navette backups list ${opts.slug} shows them)`, { details: { id } });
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
 * under the target's cross-process lock (op `prune`). Refuses what findDeletableBackup refuses. A
 * deletion that fails is in `failed`; a removal is recorded as by a prune.
 */
export async function deleteBackup(dataDir: string, target: BackupTarget, itemId: string, opts: DeleteBackupOptions, ctx: JobContext): Promise<PruneResult> {
  return await withSiteLock(dataDir, lockId(target), { op: 'prune', jobId: ctx.jobId, backup: itemId }, async () => {
    const root = path.resolve(backupsDir(dataDir, target.slug));
    const inv = await listSiteBackups(dataDir, target, { runtime: opts.runtime });
    const item = findDeletableBackup(inv, itemId, { slug: target.slug, allowUnverified: opts.allowUnverified });
    const local = opts.runtime && isSite(target) && inv.snapshots === 'listed' ? opts.runtime.localTarget(target) : undefined;
    let bytes: number;
    try {
      bytes = await removeItem(root, item, local, ctx);
    } catch (err) {
      ctx.warn(`Could not delete ${itemId}: ${firstLine(err)}`);
      return { deleted: [], freedBytes: 0, failed: [{ id: itemId, message: firstLine(err) }] };
    }
    ctx.info(`Deleted ${itemId}`);
    await recordRemoval(root, itemId, bytes, opts.now?.() ?? new Date(), ctx);
    return { deleted: [itemId], freedBytes: bytes, failed: [] };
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
  /** The registry site with that slug; absent for a removed site. */
  siteId: z.string().optional(),
  /** Backups in the folder (files and pre-push folders, classified as the inventory does; no snapshots). */
  count: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
});
export type BackupFolder = z.infer<typeof BackupFolderSchema>;

/**
 * Every folder under `<dataDir>/backups/`, registry site or not, by slug: its backups counted (files only,
 * no runtime so no snapshots, the inventory's classification, verified or not) and their total size.
 * Read-only.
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
    for (const e of entries) {
      if (!(e.isFile() || e.isDirectory()) || backupEntryKind(e.name, e.isDirectory()) === undefined) continue;
      const full = path.join(folder, e.name);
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
    const site = sites.find((s) => path.basename(backupsDir(dataDir, s.slug)) === d.name);
    out.push({ slug: d.name, ...(site ? { siteId: site.id } : {}), count, totalBytes });
  }
  return out.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}
