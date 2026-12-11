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
} from '@navette/core';
import type { BackupInventory, BackupItem, RestorePlan, RestoreResult, RestoreRuntime, SiteRegistry, SyncBackup, SyncHistoryEntry } from '@navette/core';
import { registryFrom, verboseFrom } from '../context.js';
import { table } from '../format.js';
import type { CliIO } from '../io.js';
import { JobFailedError, runJob } from '../job-runner.js';
import { ttyPrompt } from './sync.js';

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
  if (i.state === 'missing' || i.state === 'unknown') return i.state;
  return i.sizeBytes !== undefined ? formatBytes(i.sizeBytes) : '?';
}

/** The environment's name; one read from the file name (sanitised, never matched to an environment) says so. */
function envLabel(i: BackupItem): string {
  if (i.envName === undefined) return '-';
  return i.envNameSource === 'file-name' ? `${i.envName} (file name)` : i.envName;
}

function itemRow(i: BackupItem): string[] {
  return [whenLabel(i.at), i.kind, envLabel(i), sizeLabel(i), i.verified ? 'yes' : 'name only', i.path ?? i.name ?? ''];
}

const NAME_ONLY_LEGEND = 'name only: no sync history entry names it; restore and cleanup ask before using it';

/** Unknown items (not listable now) are neither. */
const present = (inv: BackupInventory): number => inv.items.filter((i) => i.state === 'present').length;
const missing = (inv: BackupInventory): number => inv.items.filter((i) => i.state === 'missing').length;

export function registerBackupsCommands(program: Command, io: CliIO): void {
  const backups = program.command('backups').description("Local backups of pushes and pulls (Navette's backups folder) and Navette's database snapshots");
  backups
    .command('list [slug]')
    .description(
      "List a site's backups: pre-pull files, pre-push database dumps and files, Navette's local database snapshots (--all: a total per site)",
    )
    .option('--all', 'every site: number of backups and total size per site')
    .option('--json', 'print JSON')
    .action(async (slug: string | undefined, opts: { all?: boolean; json?: boolean }, cmd: Command) => {
      if (opts.all && slug) throw new Error('give either a site slug or --all, not both');
      if (!opts.all && !slug) throw new Error('give a site slug, or --all for every site');
      const registry = registryFrom(cmd, io);
      // Snapshots are read from each project's .ddev/db_snapshots folder: no site is started.
      const runtime = new DdevRuntime({ listSites: () => registry.listSites() });

      if (opts.all) {
        const sites = await registry.listSites();
        const all = [];
        for (const site of sites) all.push({ slug: site.slug, inventory: await listSiteBackups(registry.dataDir, site, { runtime }) });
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
            all.map((s) => [s.slug, String(present(s.inventory)), String(missing(s.inventory)), formatBytes(s.inventory.totalBytes)]),
          ),
        );
        const count = all.reduce((sum, s) => sum + present(s.inventory), 0);
        io.out(`\nTotal: ${formatBytes(totalBytes)} in ${count} backup(s) across ${all.length} site(s)`);
        return;
      }

      const site = await registry.requireSite(slug!);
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
      if (inv.items.some((i) => !i.verified)) io.out(NAME_ONLY_LEGEND);
      const gone = missing(inv);
      io.out(`\nTotal: ${formatBytes(inv.totalBytes)} in ${present(inv)} backup(s)${gone ? `, ${gone} missing (named in the sync history, no longer on disk)` : ''}`);
    });

  registerRestoreCommand(backups, io);
}

const PRINT_LIMIT = 40;

/** A history entry a restore undoes: a pull, or a restore. */
const undoable = (e: SyncHistoryEntry): boolean => historyEntryKind(e) === 'restore' || (historyEntryKind(e) === 'sync' && e.direction === 'pull');

/**
 * Item ids: as given, or a sync history entry id = every local backup of that pull (or restore), and the
 * entry itself (`historyEntryId`, T172): the files it added are removed too, also when it has no files
 * archive (a pull that only added files, a restore that only put files back).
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
    const local = inv.items.filter((i) => i.historyEntryId === ref && (i.kind === 'local-db-snapshot' || i.kind === 'local-files'));
    const adds = undoable(entry) && entry.files?.addedList !== undefined;
    if (local.length === 0 && !adds) {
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
    const keep = plan.request?.keepAdded === true;
    if (a.count > 0) {
      lines.push('', `Files the pull added: ${a.count} ${keep ? 'KEPT (--keep-added)' : 'REMOVED'}`);
      lines.push(...listLines(a.remove, keep ? '=' : '-', a.count));
    }
    if (a.changed.length > 0) {
      lines.push('', 'Files the pull added and changed since: left in place');
      lines.push(...listLines(a.changed, '!', a.changed.length));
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
  unverified?: boolean;
}

/** `navette backups restore <slug> <backup...>` (contract backups-restore). */
function registerRestoreCommand(backups: Command, io: CliIO): void {
  backups
    .command('restore <slug> <backup...>')
    .description(
      'Restore local backups onto the local site: item ids from `backups list --json` (snapshot:<name>, a files archive), or a sync history id (every local backup of that pull, and the files it added are removed). A database snapshot alone never removes files. Backs up the current state first',
    )
    .option('--dry-run', 'show what would be overwritten and removed, change nothing')
    .option('-y, --yes', 'do not ask before restoring')
    .option('--json', 'print JSON (the plan with --dry-run, else { plan, result })')
    .option('--keep-added', 'leave the files the pull added in place')
    .option(
      '--unverified',
      "allow backups this site's sync history does not name (they may belong to another site that used the same name, or be incomplete)",
    )
    .action(async (slug: string, refs: string[], opts: RestoreCliOptions, cmd: Command) => {
      const registry = registryFrom(cmd, io);
      const site = await registry.requireSite(slug);
      const runtime = restoreRuntime(registry);
      const verbose = verboseFrom(cmd);
      const prompt = backupsCliDeps.prompt ?? (process.stdin.isTTY && process.stderr.isTTY ? ttyPrompt : undefined);
      const deps = { dataDir: registry.dataDir, site, runtime };

      const inv = await listSiteBackups(registry.dataDir, site, { runtime });
      const history = await readSyncHistory(registry.dataDir, site.id);
      const request = {
        siteId: site.id,
        ...restoreRefs(refs, inv, history),
        ...(opts.keepAdded ? { keepAdded: true } : {}),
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
      if (plan.blockers.length > 0) throw new Error(`restore blocked: ${plan.blockers.join('; ')}`);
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
