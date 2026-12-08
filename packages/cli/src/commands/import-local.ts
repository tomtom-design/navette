import type { Command } from 'commander';
import { applyLocalImportPlan, defaultLocalDataDir, defaultLocalLogsDir, planLocalImport, tildify } from '@navette/core';
import type { LocalImportPlan, LocalImportPlanItem, PlannedEnvironment, WpeInstall } from '@navette/core';
import { table } from '../format.js';
import type { CliIO } from '../io.js';
import { registryFrom, verboseFrom } from '../context.js';
import { formatWpeSuggestion, wpeClientFromEnv } from './wpe.js';

interface ImportLocalOptions {
  dryRun?: boolean;
  json?: boolean;
  localDir?: string;
  logsDir?: string;
  logs: boolean;
  scanDumps?: boolean;
}

export function registerImportCommands(program: Command, io: CliIO): void {
  const imp = program.command('import').description('Import sites from other tools');

  imp
    .command('local')
    .description("Import sites from Local (reads Local's data read-only; writes only to the Navette registry)")
    .option('--dry-run', 'show the import plan without writing anything')
    .option('--json', 'print JSON')
    .option('--local-dir <dir>', "Local's data dir (default: $NAVETTE_LOCAL_DIR or ~/Library/Application Support/Local)")
    .option('--logs-dir <dir>', "dir with Local's local-lightning*.log (default: $NAVETTE_LOCAL_LOGS_DIR or ~/Library/Logs)")
    .option('--no-logs', "do not scan Local's logs for WP Engine install names")
    .option('--scan-dumps', 'also scan <docroot>/_wpeprivate/autoload.sql for install hints (slow)')
    .action(async (opts: ImportLocalOptions, cmd: Command) => {
      const registry = registryFrom(cmd, io);
      const verbose = verboseFrom(cmd);
      const wpe = await wpeInstallsFromEnv(io);
      const plan = await planLocalImport({
        localDir: opts.localDir ?? defaultLocalDataDir(io.env),
        logsDir: opts.logs ? (opts.logsDir ?? defaultLocalLogsDir(io.env)) : false,
        scanDumps: opts.scanDumps ?? false,
        existingSites: await registry.listSites(),
        ...(wpe.installs ? { wpeInstalls: wpe.installs } : {}),
      });
      if (wpe.warning) plan.warnings.push(wpe.warning);

      if (opts.dryRun) {
        if (opts.json) io.out(JSON.stringify(plan, null, 2));
        else printPlan(plan, io, { verbose, dryRun: true, registryPath: registry.filePath });
        return;
      }

      const result = await applyLocalImportPlan(plan, registry);
      if (opts.json) {
        io.out(
          JSON.stringify(
            {
              registry: registry.filePath,
              created: result.created,
              skipped: result.skipped.map((s) => ({ localSiteId: s.item.localSiteId, slug: s.item.site.slug, reason: s.reason })),
              summary: plan.summary,
            },
            null,
            2,
          ),
        );
        return;
      }
      printPlan(plan, io, { verbose, dryRun: false, registryPath: registry.filePath });
      io.out(`\nImported ${result.created.length} site(s) into ${registry.filePath}; skipped ${result.skipped.length}.`);
    });
}

/**
 * The WP Engine API's installs when NAVETTE_WPE_API_* are set (one call), for environment suggestions.
 * Any failure (settings or API) is a plan warning: the import itself never needs the API.
 */
async function wpeInstallsFromEnv(io: CliIO): Promise<{ installs?: WpeInstall[]; warning?: string }> {
  const why = (err: unknown) => (err instanceof Error ? err.message : String(err));
  let client;
  try {
    client = wpeClientFromEnv(io.env);
  } catch (err) {
    return { warning: `WP Engine API not used, no environment suggestions: ${why(err)}` };
  }
  if (!client) return {};
  try {
    return { installs: await client.listInstalls() };
  } catch (err) {
    return { warning: `WP Engine API: could not list installs, no environment suggestions (${why(err)})` };
  }
}

function envLabel(e: PlannedEnvironment): string {
  return `${e.name}=${e.install ?? '?'}`;
}

function printPlan(
  plan: LocalImportPlan,
  io: CliIO,
  opts: { verbose: boolean; dryRun: boolean; registryPath: string },
): void {
  const s = plan.summary;
  io.out(`Source (read-only): ${tildify(plan.source.sitesJson)}`);
  io.out(
    `  ${plan.source.connectEventFiles} connect-events file(s), ${plan.source.logFiles} Local log file(s)` +
      (plan.source.logsDir ? ` in ${tildify(plan.source.logsDir)}` : ' (log scan disabled)') +
      (plan.source.dumpsScanned ? `, ${plan.source.dumpsScanned} DB dump(s) scanned` : ''),
  );
  io.out(`Target: ${tildify(opts.registryPath)}${opts.dryRun ? ' (dry run: nothing written)' : ''}\n`);

  io.out(
    table(
      ['SLUG', 'NAME', 'PHP', 'DB', 'WEB', 'ENVIRONMENTS (env=install)', 'ACTION'],
      plan.items.map((i) => [
        i.site.slug,
        truncate(i.localName, 28),
        i.site.runtime.php,
        `${i.site.runtime.database.type} ${i.site.runtime.database.version}`,
        i.site.runtime.webserver.replace('-fpm', ''),
        i.environments.length ? i.environments.map(envLabel).join(', ') : '-',
        i.action + (i.warnings.length ? ` (${i.warnings.length} warning${i.warnings.length > 1 ? 's' : ''})` : ''),
      ]),
    ),
  );

  io.out(
    `\n${s.sites} site(s): ${s.create} to create, ${s.skip} skipped, ${s.conflict} conflict(s), ${s.error} error(s). ` +
      `${s.environments} WP Engine environment(s): ${s.resolvedInstalls} install(s) resolved, ${s.needsInstall} needsInstall.`,
  );

  if (plan.warnings.length) {
    io.out('\nGlobal warnings:');
    for (const w of plan.warnings) io.out(`  - ${w}`);
  }
  const withMessages = plan.items.filter(
    (i) =>
      i.warnings.length ||
      i.reason ||
      i.wpeSuggestions?.length ||
      (opts.verbose && (i.notes.length || i.environments.length)),
  );
  if (withMessages.length) {
    io.out('\nPer-site details:');
    for (const i of withMessages) printItemDetails(i, io, opts.verbose);
  }
  io.out('\n? = WP Engine install unknown (needsInstall): set it later (UI or WP Engine API) before any push/pull.');
}

function printItemDetails(i: LocalImportPlanItem, io: CliIO, verbose: boolean): void {
  io.out(`  ${i.site.slug} (${tildify(i.site.root)})`);
  if (i.reason) io.out(`    ${i.action}: ${i.reason}`);
  for (const w of i.warnings) io.out(`    ! ${w}`);
  if (verbose) {
    for (const n of i.notes) io.out(`    - ${n}`);
    for (const e of i.environments) {
      const bits = [
        e.install ? `install ${e.install} (${e.installSource})` : 'install unknown',
        e.urlHint ? `url hint ${e.urlHint}` : undefined,
        e.lastEvent ? `last ${e.lastEvent.direction} ${e.lastEvent.at.slice(0, 10)}` : undefined,
        `from ${e.origin}`,
      ].filter(Boolean);
      io.out(`    ${e.name}: ${bits.join('; ')}`);
      for (const c of e.candidates) io.out(`      candidate ${c.install} [${c.source}] ${c.detail}`);
    }
  }
  if (i.wpeSuggestions?.length) {
    io.out('    Suggested environments, from WP Engine API (not added):');
    i.wpeSuggestions.forEach((s, n) => io.out(formatWpeSuggestion(s, `${n + 1}. `, '      ')));
  }
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + '…';
}
