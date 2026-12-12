import type { Command } from 'commander';
import {
  BACKUP_RESTORE_JOB_KIND,
  DdevRuntime,
  describeBackup,
  executeBackupRestore,
  formatBytes,
  historyEntryKind,
  isVerifiedBackup,
  listSiteBackups,
  planBackupRestore,
  readSyncHistory,
  removalDay,
} from '@navette/core';
import type { BackupInventory, BackupItem, RestorePlan, RestoreResult, RestoreRuntime, SiteRegistry, SyncBackup, SyncHistoryEntry } from '@navette/core';
import { registryFrom, verboseFrom } from '../context.js';
import { table } from '../format.js';
import type { CliIO } from '../io.js';
import { JobFailedError, runJob } from '../job-runner.js';
import { ttyPrompt } from './sync.js';
import { runRemoteRestore } from './backups-remote.js';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import {
  BACKUP_PRUNE_JOB_KIND,
  backupsDir,
  backupsFolderOwner,
  DEFAULT_BACKUP_RETENTION,
  deleteBackup,
  executeBackupPrune,
  findDeletableBackup,
  listBackupFolders,
  planBackupPrune,
} from '@navette/core';
import type { BackupTarget, PrunePlan, PruneResult, PruneRule } from '@navette/core';

/** Overridable dependencies (tests inject a runtime with a fake local target, and a prompt). */
export const backupsCliDeps: {
  /** The runtime restores go through (default: DDEV). */
  runtime?: (registry: SiteRegistry) => RestoreRuntime;
  /** Ask a question on the terminal; undefined when not interactive. */
  prompt?: (question: string) => Promise<string>;
} = {};

/** The runtime of `backupsCliDeps`, else DDEV (snapshots are listed from each project's folder: no site is started). */
export function restoreRuntime(registry: SiteRegistry): RestoreRuntime {
  return backupsCliDeps.runtime?.(registry) ?? new DdevRuntime({ listSites: () => registry.listSites() });
}

/** An ISO time as `2026-12-07 12:59:58` (UTC, like `sync history`). */
export function whenLabel(iso: string): string {
  return iso.replace('T', ' ').slice(0, 19);
}

function sizeLabel(i: BackupItem): string {
  // unknown: a snapshot the history names while the snapshots could not be listed (the site folder is gone)
  if (i.state === 'missing' && i.removedAt !== undefined) return 'removed'; // T134: deleted by Navette
  if (i.state === 'missing' || i.state === 'unknown') return i.state;
  return i.sizeBytes !== undefined ? formatBytes(i.sizeBytes) : '?';
}

/** The environment's name; one read from the file name (sanitised, never matched to an environment) says so. */
function envLabel(i: BackupItem): string {
  if (i.envName === undefined) return '-';
  return i.envNameSource === 'file-name' ? `${i.envName} (file name)` : i.envName;
}

function itemRow(i: BackupItem): string[] {
  // T175: a snapshot the user took (`navette db snapshot`) is the user's own
  return [whenLabel(i.at), i.kind, envLabel(i), sizeLabel(i), i.verified ? 'yes' : i.userMade ? 'yours' : 'name only', i.path ?? i.name ?? ''];
}

const NAME_ONLY_LEGEND = 'name only: no sync history entry names it; restore and cleanup ask before using it';
const YOURS_LEGEND = 'yours: a snapshot you took (navette db snapshot); restore asks before using it, cleanup never deletes it';

/** The legends of the VERIFIED column the rows use. */
function legends(items: readonly BackupItem[]): string[] {
  return [
    ...(items.some((i) => !i.verified && !i.userMade) ? [NAME_ONLY_LEGEND] : []),
    ...(items.some((i) => !i.verified && i.userMade) ? [YOURS_LEGEND] : []),
  ];
}

/** Unknown items (not listable now) are neither. */
const present = (inv: BackupInventory): number => inv.items.filter((i) => i.state === 'present').length;
const missing = (inv: BackupInventory): number => inv.items.filter((i) => i.state === 'missing' && i.removedAt === undefined).length;
/** T134: named in the sync history, deleted by Navette (prune or delete). */
const removedCount = (inv: BackupInventory): number => inv.items.filter((i) => i.state === 'missing' && i.removedAt !== undefined).length;

export function registerBackupsCommands(program: Command, io: CliIO): void {
  const backups = program.command('backups').description("Local backups of pushes and pulls (Navette's backups folder) and Navette's database snapshots");
  backups
    .command('list [slug]')
    .description(
      "List a site's backups: pre-pull files, pre-push database dumps and files, Navette's local database snapshots (--all: a total per site)",
    )
    .option('--all', 'every site, and every removed site that still has a backups folder: number of backups and total size per site')
    .option('--json', 'print JSON')
    .action(async (slug: string | undefined, opts: { all?: boolean; json?: boolean }, cmd: Command) => {
      if (opts.all && slug) throw new Error('give either a site slug or --all, not both');
      if (!opts.all && !slug) throw new Error('give a site slug, or --all for every site');
      const registry = registryFrom(cmd, io);
      // Snapshots are read from each project's .ddev/db_snapshots folder: no site is started.
      const runtime = new DdevRuntime({ listSites: () => registry.listSites() });

      if (opts.all) {
        // T175: the backups folders of removed sites too (by slug), marked `removed`
        const all: Array<{ slug: string; removed?: true; inventory: BackupInventory }> = [];
        for (const target of await allBackupTargets(registry)) {
          const removed = 'id' in target ? {} : { removed: true as const };
          all.push({ slug: target.slug, ...removed, inventory: await listSiteBackups(registry.dataDir, target, { runtime }) });
        }
        const totalBytes = all.reduce((sum, s) => sum + s.inventory.totalBytes, 0);
        if (opts.json) {
          io.out(JSON.stringify({ totalBytes, sites: all }, null, 2));
          return;
        }
        for (const s of all) for (const w of s.inventory.warnings ?? []) io.err(`! ${s.slug}: ${w}`);
        if (all.length === 0) {
          io.out('No sites.');
          return;
        }
        io.out(
          table(
            ['SITE', 'BACKUPS', 'MISSING', 'SIZE'],
            all.map((s) => [
              s.removed ? `${s.slug} (removed)` : s.slug,
              String(present(s.inventory)),
              String(missing(s.inventory)),
              formatBytes(s.inventory.totalBytes),
            ]),
          ),
        );
        const count = all.reduce((sum, s) => sum + present(s.inventory), 0);
        const gone = all.filter((s) => s.removed).length;
        io.out(
          `\nTotal: ${formatBytes(totalBytes)} in ${count} backup(s) across ${all.length} site(s)${gone ? ` (${gone} removed from Navette, their backups kept)` : ''}`,
        );
        return;
      }

      const site = await backupsTarget(registry, slug!); // T134: a removed site's backups too, by slug
      const inv = await listSiteBackups(registry.dataDir, site, { runtime });
      if (opts.json) {
        io.out(JSON.stringify(inv, null, 2));
        return;
      }
      for (const w of inv.warnings ?? []) io.err(`! ${w}`);
      if (inv.items.length === 0) {
        io.out(`No backups for ${site.slug}.`);
        return;
      }
      io.out(table(['WHEN', 'KIND', 'ENV', 'SIZE', 'VERIFIED', 'PATH'], inv.items.map(itemRow)));
      for (const l of legends(inv.items)) io.out(l);
      const gone = missing(inv);
      const removed = removedCount(inv);
      io.out(
        `\nTotal: ${formatBytes(inv.totalBytes)} in ${present(inv)} backup(s)${gone ? `, ${gone} missing (named in the sync history, no longer on disk)` : ''}${removed ? `, ${removed} removed by Navette` : ''}`,
      );
    });

  registerRestoreCommand(backups, io);
  registerPruneCommands(backups, io);
}

const PRINT_LIMIT = 40;

/** A history entry a restore undoes locally: a pull, or a local restore (a remote restore is direction push: --remote). */
const undoable = (e: SyncHistoryEntry): boolean => e.direction === 'pull' && (historyEntryKind(e) === 'restore' || historyEntryKind(e) === 'sync');

/**
 * Item ids: as given, or a sync history entry id = every local backup of that pull (or restore) still on
 * disk (T174: the plan warns about one left out), and the entry itself (`historyEntryId`, T172): the files
 * it added are removed too, also when it has no files archive (a pull that only added files, a restore
 * that only put files back). T177: when the files archive it made is left out, they are kept unless
 * --remove-added.
 */
function restoreRefs(refs: readonly string[], inv: BackupInventory, history: readonly SyncHistoryEntry[]): { items: string[]; historyEntryId?: string } {
  const out: string[] = [];
  let historyEntryId: string | undefined;
  for (const ref of refs) {
    const entry = history.find((h) => h.id === ref);
    if (inv.items.some((i) => i.id === ref) || !entry) {
      out.push(ref);
      continue;
    }
    // T174: a backup of the entry gone from disk (missing, e.g. pruned) is left out: the plan says what it held is NOT put back
    const local = inv.items.filter(
      (i) => i.historyEntryId === ref && (i.kind === 'local-db-snapshot' || i.kind === 'local-files') && i.state !== 'missing',
    );
    const adds = undoable(entry) && entry.files?.addedList !== undefined;
    if (local.length === 0 && !adds) {
      // T178: local backups Navette removed say so, and when (T180: neutral, prune or delete; the local day)
      const cleaned = inv.items.filter(
        (i) => i.historyEntryId === ref && (i.kind === 'local-db-snapshot' || i.kind === 'local-files') && i.state === 'missing' && i.removedAt !== undefined,
      );
      const days = [...new Set(cleaned.map((i) => removalDay(i.removedAt!)))].sort();
      if (days.length > 0) throw new Error(`sync history entry ${ref}: its backup(s) were removed by Navette on ${days.join(', ')}: nothing to restore`);
      throw new Error(`sync history entry ${ref} has no local backup to restore (a database snapshot or a files archive) and no list of the files it added`);
    }
    if (undoable(entry)) {
      if (historyEntryId !== undefined && historyEntryId !== ref) throw new Error('give one sync history entry at a time');
      historyEntryId = ref;
    }
    out.push(...local.map((i) => i.id));
  }
  return { items: [...new Set(out)], ...(historyEntryId !== undefined ? { historyEntryId } : {}) };
}

/** `paths`: the plan's list (capped at RESTORE_LIST_MAX); `total`: how many there are. */
function listLines(paths: readonly string[], symbol: string, total: number): string[] {
  const lines = paths.slice(0, PRINT_LIMIT).map((p) => `  ${symbol} ${p}`);
  if (total > lines.length) {
    lines.push(
      total > paths.length
        ? `  ... and ${total - lines.length} more (--json lists the first ${paths.length})`
        : `  ... and ${total - lines.length} more (use --json for the list)`,
    );
  }
  return lines;
}

/** Human-readable restore preview. */
export function formatRestorePlan(plan: RestorePlan, slug: string, docroot: string): string {
  const lines: string[] = [`Restore onto ${slug} (${docroot})`];
  if (plan.db) lines.push('', `Database: REPLACED by snapshot ${plan.db.snapshot} (taken ${whenLabel(plan.db.at)} UTC)`);
  if (plan.files) {
    const f = plan.files;
    lines.push('', `Files: ${f.count} written over the docroot (or put back) from ${f.archive}`);
    lines.push(...listLines(f.overwrite, '~', f.count));
  }
  const a = plan.added;
  if (a && 'unknown' in a) {
    lines.push('', 'Files the pull added: not recorded (pulled before Navette listed them): they stay in place');
  } else if (a) {
    // T177: kept as asked (--keep-added), or because the entry's files archive is not part of the restore
    const kept = a.kept ?? (plan.request?.keepAdded === true ? 'keepAdded' : undefined);
    const keep = kept !== undefined;
    const keptLabel =
      kept === 'archiveLeftOut' ? 'KEPT (its files archive is not part of this restore; --remove-added removes them)' : 'KEPT (--keep-added)';
    if (a.count > 0) {
      lines.push('', `Files the pull added: ${a.count} ${keep ? keptLabel : 'REMOVED'}`);
      lines.push(...listLines(a.remove, keep ? '=' : '-', a.count));
    }
    if (a.changed.length > 0) {
      lines.push('', 'Files the pull added and changed since: left in place');
      lines.push(...listLines(a.changed, '!', a.changed.length));
    }
    // T174: the folders it added go only alongside those files, once empty
    const dirs = a.dirs ?? [];
    const dirCount = a.dirCount ?? dirs.length;
    if (dirCount > 0) {
      lines.push('', `Folders the pull added: ${dirCount} ${keep ? keptLabel : 'removed if left empty'}`);
      lines.push(
        ...listLines(
          dirs.map((d) => `${d}/`),
          keep ? '=' : '-',
          dirCount,
        ),
      );
    }
  }
  const pre = [
    plan.preRestore.db ? 'a snapshot of the database' : '',
    plan.preRestore.files ? 'an archive of the current files it overwrites or removes' : '',
  ].filter(Boolean);
  lines.push('', `Before the restore: ${pre.length ? pre.join(', ') : 'nothing to back up (nothing local is overwritten)'}`);
  if (plan.warnings.length) {
    lines.push('', 'Warnings:');
    for (const w of plan.warnings) lines.push(`  ! ${w}`);
  }
  if (plan.blockers.length) {
    lines.push('', 'Blocked:');
    for (const b of plan.blockers) lines.push(`  x ${b}`);
  }
  return lines.join('\n');
}

/**
 * `undoable`: the restore's history entry holds something to go back with (pre-restore backups, or the
 * list of the files it put back), so `navette backups restore <slug> <historyId>` undoes it.
 */
function formatRestoreResult(result: RestoreResult, slug: string, undoable: boolean): string {
  const r = result.restored;
  const done = [
    r.db !== undefined ? `database from snapshot ${r.db}` : '',
    r.files !== undefined ? `${r.files} file(s)` : '',
    r.removed !== undefined ? `${r.removed} added file(s) removed` : '',
  ].filter(Boolean);
  const lines = ['', `Restored: ${done.join(', ') || 'nothing'}`];
  if (result.preRestoreBackups.length > 0) lines.push(`Before the restore: ${result.preRestoreBackups.map(describeBackup).join(', ')}`);
  if (undoable) lines.push(`To undo: navette backups restore ${slug} ${result.historyId}`);
  return lines.join('\n');
}

/**
 * After a failed restore (BACKUP_RESTORE_FAILED): the way back when anything may be applied (a step
 * done, or one stopped midway, T172) and its history entry holds something to go back with.
 */
export function goBackHint(err: unknown, slug: string): string | undefined {
  const d = err instanceof JobFailedError ? err.details : undefined;
  if (!d) return undefined;
  const pre = Array.isArray(d.preRestoreBackups) ? (d.preRestoreBackups as SyncBackup[]) : [];
  const restored = d.restored;
  const applied = (typeof restored === 'object' && restored !== null && Object.keys(restored).length > 0) || typeof d.interrupted === 'string';
  const undoable = pre.length > 0 || typeof d.addedList === 'string';
  if (!applied || !undoable || typeof d.historyId !== 'string') return undefined;
  return `To go back: navette backups restore ${slug} ${d.historyId}`;
}

/** Whether the restore's history entry holds something to undo it with. */
async function restoreUndoable(dataDir: string, siteId: string, result: RestoreResult): Promise<boolean> {
  if (result.preRestoreBackups.length > 0) return true;
  const entry = (await readSyncHistory(dataDir, siteId).catch(() => [])).find((h) => h.id === result.historyId);
  return entry?.files?.addedList !== undefined;
}

interface RestoreCliOptions {
  dryRun?: boolean;
  yes?: boolean;
  json?: boolean;
  keepAdded?: boolean;
  removeAdded?: boolean;
  unverified?: boolean;
  /** T136: restore a push's backups on its environment (backups-remote.ts). */
  remote?: boolean;
  confirm?: string;
}

/** `navette backups restore <slug> <backup...>` (contract backups-restore). */
function registerRestoreCommand(backups: Command, io: CliIO): void {
  backups
    .command('restore <slug> <backup...>')
    .description(
      'Restore local backups onto the local site: item ids from `backups list --json` (snapshot:<name>, a files archive), or a sync history id (every local backup of that pull, and the files it added are removed; kept when its files archive is gone, unless --remove-added). A database snapshot alone never removes files. Backs up the current state first. With --remote: a push\'s backups (its history id, or its remote-db / remote-files items) put back on the environment it went to, the files it added removed',
    )
    .option('--dry-run', 'show what would be overwritten and removed, change nothing')
    .option('-y, --yes', 'do not ask before restoring')
    .option('--remote', "put a push's backups of the remote back on its environment (the remote is backed up first)")
    .option('--confirm <phrase>', 'with --remote: confirmation phrase for a protected environment (install name / site slug)')
    .option('--json', 'print JSON (the plan with --dry-run, else { plan, result })')
    .option('--keep-added', 'leave the files the pull added in place')
    .option(
      '--remove-added',
      'with a sync history id whose files archive is gone (pruned, missing): remove the files it added anyway (what it overwrote is NOT put back)',
    )
    .option(
      '--unverified',
      "allow backups this site's sync history does not name (they may belong to another site that used the same name, or be incomplete)",
    )
    .action(async (slug: string, refs: string[], opts: RestoreCliOptions, cmd: Command) => {
      if (opts.remote) {
        if (opts.keepAdded || opts.removeAdded) throw new Error('--keep-added and --remove-added are for local restores (a remote restore always removes the files the push added)');
        return runRemoteRestore(slug, refs, opts, cmd, io, backupsCliDeps.prompt);
      }
      if (opts.confirm !== undefined) throw new Error('--confirm is for --remote (a local restore asks with --yes)');
      if (opts.keepAdded && opts.removeAdded) throw new Error('--keep-added and --remove-added cannot be used together');
      const registry = registryFrom(cmd, io);
      const site = await registry.requireSite(slug);
      const runtime = restoreRuntime(registry);
      const verbose = verboseFrom(cmd);
      const prompt = backupsCliDeps.prompt ?? (process.stdin.isTTY && process.stderr.isTTY ? ttyPrompt : undefined);
      const deps = { dataDir: registry.dataDir, site, runtime };

      const inv = await listSiteBackups(registry.dataDir, site, { runtime });
      // T174: e.g. a backup the history names that is no longer a regular file (then not part of the restore)
      for (const w of inv.warnings ?? []) io.err(`! ${w}`);
      const history = await readSyncHistory(registry.dataDir, site.id);
      const request = {
        siteId: site.id,
        ...restoreRefs(refs, inv, history),
        ...(opts.keepAdded ? { keepAdded: true } : {}),
        // T177: only when asked, never implied by --yes
        ...(opts.removeAdded ? { removeAddedWithoutArchive: true } : {}),
        ...(opts.unverified ? { allowUnverified: true } : {}),
      };
      const plan = await runJob(io, `${BACKUP_RESTORE_JOB_KIND}.plan`, `Plan restore ${site.slug}`, (ctx) => planBackupRestore(request, deps, ctx), verbose).catch(
        (err: unknown) => {
          // The way past the refusal, on the command line.
          if (err instanceof JobFailedError && err.code === 'BACKUP_UNVERIFIED') throw new Error(`${err.message} (--unverified)`);
          throw err;
        },
      );
      const unverified = plan.items.filter((i) => !isVerifiedBackup(i)).length;
      const docroot = runtime.localTarget(site).docroot;
      if (opts.dryRun) {
        if (opts.json) io.out(JSON.stringify(plan, null, 2));
        else io.out(`${formatRestorePlan(plan, site.slug, docroot)}\n\nDry run: nothing changed.`);
        return;
      }
      if (!opts.json) io.out(formatRestorePlan(plan, site.slug, docroot));
      if (plan.blockers.length > 0) {
        const a = plan.added;
        // T178: only on the blocker --remove-added lifts (core's "Nothing to restore ... its files archive is not"): no database, no files part
        const lifts = !plan.db && !plan.files && a !== undefined && !('unknown' in a) && a.kept === 'archiveLeftOut' && a.count > 0;
        const hint = lifts ? ' (--remove-added removes the files it added anyway)' : '';
        throw new Error(`restore blocked: ${plan.blockers.join('; ')}${hint}`);
      }
      if (!opts.yes) {
        if (opts.json) throw new Error('--json: pass --yes to restore (or --dry-run to preview)');
        if (!prompt) throw new Error('not interactive: pass --yes to restore');
        const question =
          unverified > 0
            ? `\n${unverified} of these backups ${unverified === 1 ? 'is' : 'are'} not named in ${site.slug}'s sync history: ${unverified === 1 ? 'it' : 'they'} may belong to another site that used the same name, or be incomplete. Restore anyway onto ${site.slug}? [y/N] `
            : `\nRestore these backups onto ${site.slug}? [y/N] `;
        const ok = (await prompt(question)).trim().toLowerCase();
        if (ok !== 'y' && ok !== 'yes') {
          io.out('Nothing done.');
          return;
        }
      }
      let result: RestoreResult;
      try {
        result = await runJob(io, BACKUP_RESTORE_JOB_KIND, `Restore ${site.slug}`, (ctx) => executeBackupRestore(plan, deps, ctx), verbose);
      } catch (err) {
        const hint = goBackHint(err, site.slug);
        if (hint) io.err(hint);
        throw err;
      }
      if (opts.json) io.out(JSON.stringify({ plan, result }, null, 2));
      else io.out(formatRestoreResult(result, site.slug, await restoreUndoable(registry.dataDir, site.id, result)));
    });
}

// ---------------------------------------------------------------------------
// T134: prune and delete (contract backups-prune)
// ---------------------------------------------------------------------------

/**
 * A registry site (by slug or id), else a removed site whose backups folder is still there (by slug: a
 * folder of exactly that name under `backups/`); else the registry's usual "no such site" error. T175: a
 * slug that names a registry site's backups folder another way (letter case, a link) is refused.
 */
export async function backupsTarget(registry: SiteRegistry, slug: string): Promise<BackupTarget> {
  const site = await registry.getSite(slug);
  if (site) return site;
  const owner = await backupsFolderOwner(registry.dataDir, slug);
  if (owner) throw new Error(`No site "${slug}" (did you mean ${owner.slug}? its backups are in that folder)`);
  const entries = await readdir(path.join(registry.dataDir, 'backups'), { withFileTypes: true }).catch(() => []);
  if (!slug.startsWith('.') && entries.some((e) => e.name === slug && e.isDirectory())) return { slug };
  return registry.requireSite(slug);
}

/** The rule in words. */
export function describePruneRule(rule: PruneRule): string {
  if (rule.all) return 'every backup';
  const parts: string[] = [];
  if (rule.keep !== undefined) parts.push(`keep the newest ${rule.keep} of each kind per environment`);
  if (rule.olderThanDays !== undefined) parts.push(`${rule.keep !== undefined ? 'delete only' : 'delete'} what is older than ${rule.olderThanDays} days`);
  return `${parts.join(', ')} (the newest of each kind per environment is always kept)`;
}

const ITEM_HEADERS = ['WHEN', 'KIND', 'ENV', 'SIZE', 'VERIFIED', 'PATH'];

/** Human-readable prune preview. */
export function formatPrunePlan(plan: PrunePlan): string {
  const lines = [`Prune ${plan.slug}: ${describePruneRule(plan.rule)}`];
  // T178: what an earlier removal left is removed first, also when no backup is deleted
  if (plan.delete.length === 0) lines.push(plan.leftovers ? 'No backup to delete.' : 'Nothing to delete.');
  else {
    lines.push(`Delete ${plan.delete.length} backup(s), freeing ${formatBytes(plan.freedBytes)}:`);
    lines.push(table(ITEM_HEADERS, plan.delete.map(itemRow)));
  }
  if (plan.leftovers) {
    lines.push(`Remove ${plan.leftovers.count} folder(s) left by an earlier removal (no longer backups), freeing ${formatBytes(plan.leftovers.bytes)}.`);
  }
  const never = [
    plan.skipped.nameOnly ? `${plan.skipped.nameOnly} name only` : '',
    plan.skipped.missing ? `${plan.skipped.missing} missing` : '',
    plan.skipped.unknown ? `${plan.skipped.unknown} unknown (snapshots that could not be listed)` : '',
  ].filter(Boolean);
  lines.push(`Keep ${plan.keepCount} backup(s).${never.length ? ` Never pruned: ${never.join(', ')}.` : ''}`);
  for (const w of plan.warnings) lines.push(`  ! ${w}`);
  return lines.join('\n');
}

function pruneRuleFrom(opts: { keep?: string; olderThan?: string }): PruneRule {
  const rule: PruneRule = {};
  if (opts.keep !== undefined) {
    if (!/^\d+$/.test(opts.keep.trim()) || Number(opts.keep) < 1) throw new Error(`--keep must be a whole number of 1 or more (got "${opts.keep}")`);
    rule.keep = Number(opts.keep);
  }
  if (opts.olderThan !== undefined) {
    const m = /^(\d+(?:\.\d+)?)d?$/.exec(opts.olderThan.trim());
    if (!m) throw new Error(`--older-than must be a number of days (got "${opts.olderThan}")`);
    rule.olderThanDays = Number(m[1]);
  }
  // Neither: the default retention (automatic pruning stays off; this is an explicit run).
  return rule.keep === undefined && rule.olderThanDays === undefined
    ? { keep: DEFAULT_BACKUP_RETENTION.keep, olderThanDays: DEFAULT_BACKUP_RETENTION.olderThanDays }
    : rule;
}

/** Every registry site and every removed site with a backups folder, by slug. */
async function allBackupTargets(registry: SiteRegistry): Promise<BackupTarget[]> {
  const sites = await registry.listSites();
  const known = new Set(sites.map((s) => path.basename(backupsDir(registry.dataDir, s.slug))));
  const removed = (await listBackupFolders(registry.dataDir)).filter((f) => f.siteId === undefined && !known.has(f.slug)).map((f) => ({ slug: f.slug }));
  return [...sites, ...removed].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}

const EMPTY_RESULT: PruneResult = { deleted: [], freedBytes: 0, failed: [] };

/** T178: a plan to run: backups to delete, or what an earlier removal left. */
const hasWork = (plan: PrunePlan): boolean => plan.delete.length > 0 || plan.leftovers !== undefined;

/** An error as `{ code?, message }` (its first line). */
function errorEntry(err: unknown): { code?: string; message: string } {
  const code = (err as { code?: unknown }).code;
  const message = ((err instanceof Error ? err.message : String(err)).split('\n')[0] ?? '').trim();
  return { ...(typeof code === 'string' ? { code } : {}), message };
}

/** T178: the question before a prune: the backups it deletes, and what an earlier removal left. */
function pruneQuestion(backups: number, leftovers: number, where: { slug: string } | { sites: number }): string {
  const rest = leftovers > 0 ? ` (and remove ${leftovers} folder(s) left by an earlier removal)` : '';
  if (backups > 0) return `\nDelete these ${backups} backup(s) ${'slug' in where ? `of ${where.slug}` : `across ${where.sites} site(s)`}${rest}? [y/N] `;
  return `\nRemove ${leftovers} folder(s) left by an earlier removal ${'slug' in where ? `in ${where.slug}'s backups` : `across ${where.sites} site(s)`}? [y/N] `;
}

/**
 * T178: what a run removed that an earlier removal left (stdout, after `lead`: "Removed", "Also removed"),
 * and what it could not free yet (stderr).
 */
function leftoverLines(io: CliIO, result: PruneResult, lead: string): void {
  const swept = result.swept ?? [];
  if (swept.length > 0) {
    io.out(`${lead} ${swept.length} folder(s) left by an earlier removal, freed ${formatBytes(swept.reduce((n, l) => n + l.bytes, 0))}:`);
    for (const l of swept) io.out(`  - ${l.path}`);
  }
  for (const l of result.leftovers ?? []) {
    io.err(`! ${l.id} removed as a backup, ${formatBytes(l.bytes)} not freed yet (${l.path}): the next prune or delete removes it`);
  }
}

interface PruneCliOptions {
  all?: boolean;
  keep?: string;
  olderThan?: string;
  dryRun?: boolean;
  yes?: boolean;
  json?: boolean;
}

interface DeleteCliOptions {
  unverified?: boolean;
  yes?: boolean;
  json?: boolean;
}

/** `navette backups prune` and `navette backups delete` (contract backups-prune). */
function registerPruneCommands(backups: Command, io: CliIO): void {
  backups
    .command('prune [slug]')
    .description(
      'Delete old backups by rule: keep the newest N of each kind per environment (--keep) and/or delete those older than D days (--older-than); neither: the default retention (keep 5, older than 30 days). The newest of each kind per environment is always kept, and only backups named in the sync history are pruned. Works on removed sites by slug',
    )
    .option('--all', 'every site, and every removed site that still has a backups folder')
    .option('--keep <n>', 'keep the newest N backups of each kind per environment')
    .option('--older-than <days>', 'delete only backups older than this many days')
    .option('--dry-run', 'show what would be deleted and the space freed, delete nothing')
    .option('-y, --yes', 'do not ask before deleting')
    .option(
      '--json',
      'print JSON (the plan with --dry-run, else { plan, result }; with --all: { plans, errors? } or { sites: [{ slug, plan, result, error? }] }, a site that could not be pruned carrying its error, plan null when its plan failed)',
    )
    .action(async (slug: string | undefined, opts: PruneCliOptions, cmd: Command) => {
      if (opts.all && slug) throw new Error('give either a site slug or --all, not both');
      if (!opts.all && !slug) throw new Error('give a site slug, or --all for every site');
      const rule = pruneRuleFrom(opts);
      const registry = registryFrom(cmd, io);
      const runtime = restoreRuntime(registry);
      const verbose = verboseFrom(cmd);
      const prompt = backupsCliDeps.prompt ?? (process.stdin.isTTY && process.stderr.isTTY ? ttyPrompt : undefined);
      const targets = opts.all ? await allBackupTargets(registry) : [await backupsTarget(registry, slug!)];
      /**
       * T175 (--all): why a site was not pruned: its plan (T178) or its job failed, or it was not reached
       * after an interrupt. By index in `runs`.
       */
      const errors = new Map<number, { code?: string; message: string }>();
      /** `plan` undefined: its plan failed (--all only; one site throws, as before). */
      const runs: Array<{ target: BackupTarget; plan?: PrunePlan }> = [];
      for (const [i, target] of targets.entries()) {
        try {
          runs.push({ target, plan: await planBackupPrune(registry.dataDir, target, rule, { runtime }) });
        } catch (err) {
          if (!opts.all) throw err;
          // T178: --all goes on with the next site, and the site carries its error
          errors.set(i, errorEntry(err));
          runs.push({ target });
          if (!opts.json) io.err(`! ${target.slug}: ${errors.get(i)!.message}`);
        }
      }
      const planned = runs.filter((r): r is { target: BackupTarget; plan: PrunePlan } => r.plan !== undefined);
      const total = planned.reduce((n, r) => n + r.plan.delete.length, 0);
      const leftoverCount = planned.reduce((n, r) => n + (r.plan.leftovers?.count ?? 0), 0);
      /** T178: a plan that failed (--all) makes the exit code non-zero, whatever else happens. */
      const planFailures = (): void => {
        if (errors.size > 0) throw new Error(`${errors.size} site(s) not pruned`);
      };

      if (opts.dryRun) {
        if (opts.json) {
          const failedPlans = [...errors].map(([i, e]) => ({ slug: runs[i]!.target.slug, ...e }));
          io.out(JSON.stringify(opts.all ? { plans: planned.map((r) => r.plan), ...(failedPlans.length ? { errors: failedPlans } : {}) } : planned[0]!.plan, null, 2));
        } else io.out(`${planned.map((r) => formatPrunePlan(r.plan)).join('\n\n')}\n\nDry run: nothing deleted.`);
        planFailures();
        return;
      }
      const output = (results: readonly PruneResult[]): void => {
        if (!opts.json) return;
        const sites = runs.map((r, i) => ({
          ...(opts.all ? { slug: r.target.slug } : {}),
          plan: r.plan ?? null,
          result: results[i] ?? EMPTY_RESULT,
          ...(errors.has(i) ? { error: errors.get(i) } : {}),
        }));
        io.out(JSON.stringify(opts.all ? { sites } : sites[0], null, 2));
      };
      if (!opts.json) io.out(planned.map((r) => formatPrunePlan(r.plan)).join('\n\n'));
      if (total === 0 && leftoverCount === 0) {
        output([]);
        planFailures();
        return;
      }
      if (!opts.yes) {
        if (opts.json) throw new Error('--json: pass --yes to delete (or --dry-run to preview)');
        if (!prompt) throw new Error('not interactive: pass --yes to delete');
        const sitesWithWork = planned.filter((r) => hasWork(r.plan)).length;
        const question = pruneQuestion(total, leftoverCount, opts.all ? { sites: sitesWithWork } : { slug: planned[0]!.plan.slug });
        const ok = (await prompt(question)).trim().toLowerCase();
        if (ok !== 'y' && ok !== 'yes') {
          io.out('Nothing done.');
          planFailures();
          return;
        }
      }
      const results: PruneResult[] = [];
      // T175 (--all): an interrupt (Ctrl-C) cancels the running site's job and stops the loop; every site is still reported
      let interrupted = false;
      const onSigint = (): void => {
        interrupted = true;
      };
      if (opts.all) process.on('SIGINT', onSigint);
      try {
        for (const [i, { target, plan }] of runs.entries()) {
          // T178: a site whose plan failed carries its error already
          if (!plan) {
            results.push(EMPTY_RESULT);
            continue;
          }
          if (interrupted) {
            errors.set(i, { code: 'CANCELLED', message: 'Not pruned: the prune was interrupted' });
            results.push(EMPTY_RESULT);
            continue;
          }
          // T178: a plan whose only work is what an earlier removal left still runs (it removes them first)
          if (!hasWork(plan)) {
            results.push(EMPTY_RESULT);
            continue;
          }
          const deps = { dataDir: registry.dataDir, ...('id' in target ? { site: target } : {}), runtime };
          let result: PruneResult;
          try {
            result = await runJob(io, BACKUP_PRUNE_JOB_KIND, `Prune backups of ${plan.slug}`, (ctx) => executeBackupPrune(plan, deps, ctx), verbose);
          } catch (err) {
            if (!opts.all) throw err; // one site: its own error, as before
            // T175: --all goes on with the next site, and the site carries its error
            const error = errorEntry(err);
            errors.set(i, error);
            results.push(EMPTY_RESULT);
            if (!opts.json) io.err(`! ${plan.slug}: ${error.message}`);
            if (error.code === 'CANCELLED') interrupted = true;
            continue;
          }
          results.push(result);
          if (!opts.json) {
            io.out('');
            if (plan.delete.length > 0) io.out(`${plan.slug}: Deleted ${result.deleted.length} backup(s), freed ${formatBytes(result.freedBytes)}`);
            for (const f of result.failed) io.err(`! could not delete ${f.id}: ${f.message}`);
            leftoverLines(io, result, `${plan.slug}: Removed`);
          }
        }
      } finally {
        process.off('SIGINT', onSigint);
      }
      output(results);
      const failed = results.reduce((n, r) => n + r.failed.length, 0);
      const problems = [errors.size ? `${errors.size} site(s) not pruned` : '', failed ? `${failed} backup(s) could not be deleted` : ''].filter(Boolean);
      if (problems.length > 0) throw new Error(`${interrupted ? 'interrupted: ' : ''}${problems.join(', ')}`);
    });

  backups
    .command('delete <slug> <backup>')
    .description(
      "Delete one backup: an item id from `backups list --json` (a file in the backups folder, or snapshot:<name> for one of Navette's snapshots), even the newest of its kind. Snapshots the user made are never deleted",
    )
    .option(
      '--unverified',
      "allow a backup this site's sync history does not name (it may belong to another site that used the same name, or be incomplete)",
    )
    .option('-y, --yes', 'do not ask before deleting')
    .option('--json', 'print JSON (the result)')
    .action(async (slug: string, id: string, opts: DeleteCliOptions, cmd: Command) => {
      const registry = registryFrom(cmd, io);
      const target = await backupsTarget(registry, slug);
      const runtime = restoreRuntime(registry);
      const verbose = verboseFrom(cmd);
      const prompt = backupsCliDeps.prompt ?? (process.stdin.isTTY && process.stderr.isTTY ? ttyPrompt : undefined);
      const allowUnverified = opts.unverified === true;
      /** The way past the refusal, on the command line. */
      const withHint = (err: unknown): never => {
        if ((err as { code?: unknown }).code === 'BACKUP_UNVERIFIED' && err instanceof Error) throw new Error(`${err.message} (--unverified)`);
        throw err;
      };

      const inv = await listSiteBackups(registry.dataDir, target, { runtime });
      let item: BackupItem;
      try {
        item = findDeletableBackup(inv, id, { slug: target.slug, allowUnverified });
      } catch (err) {
        return withHint(err);
      }
      if (!opts.json) {
        io.out(`Delete from ${target.slug}:`);
        io.out(table(ITEM_HEADERS, [itemRow(item)]));
        const env = (i: BackupItem): string | undefined => i.envId ?? i.envName;
        const newest = inv.items.find((i) => i.state === 'present' && i.kind === item.kind && env(i) === env(item));
        if (newest?.id === item.id) io.out(`This is the newest ${item.kind} backup${item.envName ? ` of ${item.envName}` : ''}.`);
        if (!item.verified) io.out(NAME_ONLY_LEGEND);
      }
      if (!opts.yes) {
        if (opts.json) throw new Error('--json: pass --yes to delete');
        if (!prompt) throw new Error('not interactive: pass --yes to delete');
        const ok = (await prompt(`\nDelete ${id} from ${target.slug}? [y/N] `)).trim().toLowerCase();
        if (ok !== 'y' && ok !== 'yes') {
          io.out('Nothing done.');
          return;
        }
      }
      const result = await runJob(
        io,
        BACKUP_PRUNE_JOB_KIND,
        `Delete backup ${id} of ${target.slug}`,
        (ctx) => deleteBackup(registry.dataDir, target, id, { runtime, allowUnverified }, ctx),
        verbose,
      ).catch(withHint);
      if (opts.json) io.out(JSON.stringify(result, null, 2));
      else {
        if (result.deleted.length > 0) io.out(`Deleted ${id}, freed ${formatBytes(result.freedBytes)}`);
        // T178: what the sweep removed, and what is not freed yet
        leftoverLines(io, result, 'Also removed');
      }
      const failure = result.failed[0];
      if (failure) throw new Error(`could not delete ${failure.id}: ${failure.message}`);
    });
}
