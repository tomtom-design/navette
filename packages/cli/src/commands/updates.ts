import type { Command } from 'commander';
import { countUpdates, DdevRuntime, readUpdatesReport, UPDATES_JOB_KIND, updatesReport } from '@navette/core';
import type { Environment, RuntimeProvider, Site, SiteRegistry, TransportOptions, UpdatesLocation, UpdatesRemote, UpdatesReport } from '@navette/core';
import { dataDirFrom, registryFrom, verboseFrom } from '../context.js';
import { table } from '../format.js';
import type { CliIO } from '../io.js';
import { runJob } from '../job-runner.js';
import { cliTransportOptions } from './ssh.js';

/** Overridable dependencies (tests: a fake runtime and remotes; never a real host). */
export interface UpdatesCliDeps {
  /** Default: a DdevRuntime over the registry (only `status` and `localTarget` are used: nothing is started). */
  runtime?: (registry: SiteRegistry) => Pick<RuntimeProvider, 'status' | 'localTarget'>;
  transportOptions?: TransportOptions;
  /** Replace the SSH transport of an environment (unit tests). */
  remote?: (env: Environment) => UpdatesRemote;
  now?: () => Date;
}

interface UpdatesCliOptions {
  all?: boolean;
  json?: boolean;
  cached?: boolean;
  timeout?: string;
}

type SiteOutcome = { site: Site; report: UpdatesReport | undefined } | { site: Site; error: string };

export function registerUpdatesCommand(program: Command, io: CliIO, deps: UpdatesCliDeps = {}): void {
  program
    .command('updates [slug]')
    .description('Report available WordPress core, plugin and theme updates, local and on each environment (read-only: never updates anything)')
    .option('--all', 'every registered site')
    .option('--json', 'print JSON')
    .option('--cached', 'print the last report instead of checking again')
    .option('--timeout <seconds>', 'give up on a location after this many seconds (default 60)')
    .action(async (slug: string | undefined, opts: UpdatesCliOptions, cmd: Command) => {
      if (!slug && !opts.all) throw new Error('give a site slug, or --all for every site');
      if (slug && opts.all) throw new Error('give a site slug or --all, not both');
      const timeoutMs = parseTimeout(opts.timeout);
      const registry = registryFrom(cmd, io);
      const sites = opts.all ? await registry.listSites() : [await registry.requireSite(slug!)];
      if (sites.length === 0) {
        io.out(opts.json ? '[]' : 'No sites.');
        return;
      }
      const runtime = deps.runtime?.(registry) ?? new DdevRuntime({ listSites: () => registry.listSites() });
      const transportOptions = cliTransportOptions(io, deps.transportOptions, dataDirFrom(cmd, io));
      const verbose = verboseFrom(cmd);

      const outcomes: SiteOutcome[] = [];
      for (const site of sites) {
        if (opts.cached) {
          outcomes.push({ site, report: await readUpdatesReport(registry.dataDir, site.id) });
          continue;
        }
        try {
          const report = await runJob(
            io,
            UPDATES_JOB_KIND,
            `Check for updates: ${site.slug}`,
            (ctx) =>
              updatesReport(
                site,
                {
                  dataDir: registry.dataDir,
                  runtime,
                  transportOptions,
                  ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                  ...(deps.remote ? { remote: deps.remote } : {}),
                  ...(deps.now ? { now: deps.now } : {}),
                },
                ctx,
              ),
            verbose,
          );
          outcomes.push({ site, report });
        } catch (err) {
          if ((err as { code?: unknown }).code === 'CANCELLED' || !opts.all) throw err;
          outcomes.push({ site, error: err instanceof Error ? err.message : String(err) });
        }
      }

      if (opts.json) {
        if (!opts.all) {
          const only = outcomes[0]!;
          io.out(JSON.stringify('report' in only ? (only.report ?? null) : null, null, 2));
        } else {
          io.out(JSON.stringify(outcomes.map((o) => ({ site: o.site.slug, siteId: o.site.id, ...('report' in o ? { report: o.report ?? null } : { error: o.error }) })), null, 2));
        }
      } else {
        io.out(outcomes.map((o) => formatOutcome(o)).join('\n\n'));
        if (opts.all) io.out(`\n${allSitesSummary(outcomes)}`);
      }
      const failed = outcomes.filter((o) => 'error' in o).length;
      if (failed > 0) throw new Error(`${failed} site(s) could not be checked`);
    });
}

function parseTimeout(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const s = Number(value);
  if (!Number.isFinite(s) || s <= 0) throw new Error(`--timeout: expected a number of seconds, got "${value}"`);
  return Math.round(s * 1000);
}

function formatOutcome(o: SiteOutcome): string {
  if ('error' in o) return `${o.site.slug}: could not be checked: ${o.error}`;
  if (!o.report) return `${o.site.slug}: no updates report yet (run: navette updates ${o.site.slug})`;
  return formatUpdatesReport(o.site.slug, o.report);
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function locationLabel(l: UpdatesLocation): string {
  return l.location === 'local' ? 'local' : l.location.envName;
}

/**
 * A site's report as text: per location, core (version → update), then the plugins and themes that have
 * an update (installed → available, status); a summary line with counts at the end.
 */
export function formatUpdatesReport(slug: string, report: UpdatesReport): string {
  const lines: string[] = [`${slug}: updates checked ${report.generatedAt.replace('T', ' ').slice(0, 19)} UTC`];
  for (const l of report.locations) {
    lines.push('');
    const head = `${locationLabel(l)} (${l.status})`;
    if (l.status !== 'ok' && !l.core) {
      lines.push(`${head}: ${l.error?.message ?? l.status}`);
      continue;
    }
    lines.push(l.error ? `${head}: ${l.error.message}` : head);
    if (l.core) lines.push(`  WordPress ${l.core.update ? `${l.core.version} → ${l.core.update}` : `${l.core.version} (up to date)`}`);
    const rows = [
      ...(l.plugins ?? []).filter((p) => p.update).map((p) => ['plugin', p.name, p.version || '-', p.update!, p.status]),
      ...(l.themes ?? []).filter((t) => t.update).map((t) => ['theme', t.name, t.version || '-', t.update!, t.status]),
    ];
    if (rows.length > 0) {
      lines.push(...table(['TYPE', 'NAME', 'INSTALLED', 'AVAILABLE', 'STATUS'], rows).split('\n').map((r) => `  ${r}`));
    } else if (l.plugins && l.themes) {
      lines.push(`  Plugins and themes up to date (${plural(l.plugins.length, 'plugin')}, ${plural(l.themes.length, 'theme')})`);
    }
  }
  lines.push('', `Summary: ${summary(report)}`);
  return lines.join('\n');
}

function summary(report: UpdatesReport): string {
  const by = new Map<string, number>();
  for (const l of report.locations) by.set(l.status, (by.get(l.status) ?? 0) + 1);
  const statuses = (['ok', 'unavailable', 'error', 'timeout'] as const).flatMap((s) => (by.get(s) ? [`${by.get(s)} ${s}`] : [])).join(', ');
  const n = countUpdates(report);
  return `${plural(report.locations.length, 'location')} (${statuses}); updates: ${n.core} core, ${plural(n.plugins, 'plugin')}, ${plural(n.themes, 'theme')}`;
}

function allSitesSummary(outcomes: readonly SiteOutcome[]): string {
  const total = { core: 0, plugins: 0, themes: 0 };
  let checked = 0;
  for (const o of outcomes) {
    if (!('report' in o) || !o.report) continue;
    checked++;
    const n = countUpdates(o.report);
    total.core += n.core;
    total.plugins += n.plugins;
    total.themes += n.themes;
  }
  return `All sites: ${checked}/${plural(outcomes.length, 'site')} reported; updates: ${total.core} core, ${plural(total.plugins, 'plugin')}, ${plural(total.themes, 'theme')}`;
}
