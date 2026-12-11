import type { Command } from 'commander';
import { DdevRuntime, formatBytes, listSiteBackups } from '@navette/core';
import type { BackupInventory, BackupItem } from '@navette/core';
import { registryFrom } from '../context.js';
import { table } from '../format.js';
import type { CliIO } from '../io.js';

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
}
