import type { Command } from 'commander';
import {
  adoptLocalSite,
  applyRuntimeChange,
  BACKUP_RESTORE_JOB_KIND,
  DdevRuntime,
  DEFAULT_SITES_ROOT,
  describeRuntimeChange,
  executeBackupRestore,
  formatBytes,
  planAdoptLocalSite,
  planBackupRestore,
  planRuntimeChange,
  revertRuntimeChange,
  revertSteps,
  runtimeChoices,
  RUNTIME_JOB_KIND,
} from '@navette/core';
import type { AdoptPlan, LocalDbSource, RestoreResult, RuntimeChange, RuntimeChangePlan, RuntimeSiteStatus, Site } from '@navette/core';
import { registryFrom, verboseFrom } from '../context.js';
import { table } from '../format.js';
import type { CliIO } from '../io.js';
import { runJob } from '../job-runner.js';
import { formatRestorePlan, goBackHint, restoreRuntime, whenLabel } from './backups.js';

/** Overridable dependency (tests inject a mocked DDEV runtime instead of the real DDEV/Docker). */
export const runtimeCliDeps: { runtime?: () => DdevRuntime } = {};

function setup(cmd: Command, io: CliIO) {
  const registry = registryFrom(cmd, io);
  const runtime = runtimeCliDeps.runtime?.() ?? new DdevRuntime({ listSites: () => registry.listSites() });
  return { registry, runtime, site: (slug: string): Promise<Site> => registry.requireSite(slug), verbose: verboseFrom(cmd) };
}

function describeStatus(s: RuntimeSiteStatus): string {
  return [s.state, s.url, s.dbHostPort ? `db:127.0.0.1:${s.dbHostPort}` : undefined].filter(Boolean).join('  ');
}

export function registerRuntimeCommands(program: Command, io: CliIO): void {
  program
    .command('health')
    .description('Check DDEV, Docker, router ports and the mkcert CA')
    .option('--json', 'print JSON')
    .action(async (opts: { json?: boolean }, cmd: Command) => {
      const { runtime } = setup(cmd, io);
      const h = await runtime.health();
      if (opts.json) io.out(JSON.stringify(h, null, 2));
      else {
        io.out(`DDEV:    ${h.providerInstalled ? (h.providerVersion ?? 'installed') : 'NOT INSTALLED'}`);
        io.out(`Docker:  ${h.dockerRunning ? 'running' : 'NOT RUNNING'}`);
        if (h.routerPorts) io.out(`Router:  http ${h.routerPorts.http}, https ${h.routerPorts.https}`);
        for (const p of h.problems) io.out(`\n! ${p.message}${p.fix ? `\n  fix: ${p.fix}` : ''}`);
        io.out(h.ok ? '\nAll good.' : `\n${h.problems.length} problem(s) found.`);
      }
      if (!h.ok) throw new Error('runtime health check failed');
    });

  for (const action of ['start', 'restart'] as const) {
    program
      .command(`${action} <slug>`)
      .description(`${action === 'start' ? 'Start' : 'Restart'} a site's DDEV project`)
      .action(async (slug: string, _o: unknown, cmd: Command) => {
        const { runtime, site, verbose } = setup(cmd, io);
        const s = await site(slug);
        const st = await runJob(io, `site.${action}`, `${action} ${slug}`, (ctx) => runtime[action](s, ctx), verbose);
        io.out(describeStatus(st));
      });
  }

  program
    .command('stop <slug>')
    .description("Stop a site's DDEV project")
    .action(async (slug: string, _o: unknown, cmd: Command) => {
      const { runtime, site, verbose } = setup(cmd, io);
      const s = await site(slug);
      await runJob(io, 'site.stop', `stop ${slug}`, (ctx) => runtime.stop(s, ctx), verbose);
      io.out(`${slug}: stopped`);
    });

  program
    .command('status [slug]')
    .description('Runtime status of one site, or of every site with --all')
    .option('--all', 'all Navette projects known to DDEV')
    .option('--json', 'print JSON')
    .action(async (slug: string | undefined, opts: { all?: boolean; json?: boolean }, cmd: Command) => {
      const { runtime, registry, site } = setup(cmd, io);
      if (opts.all || !slug) {
        const map = await runtime.statusAll();
        const sites = await registry.listSites();
        const rows = sites.map((s) => [s.slug, describeStatus(map.get(s.id) ?? { state: 'stopped' })]);
        if (opts.json) io.out(JSON.stringify(Object.fromEntries(map), null, 2));
        else io.out(rows.length ? table(['SLUG', 'STATUS'], rows) : 'No sites.');
        return;
      }
      const st = await runtime.status(await site(slug));
      io.out(opts.json ? JSON.stringify(st, null, 2) : `${slug}: ${describeStatus(st)}`);
    });

  program
    .command('wp <slug> [args...]')
    .description('Run WP-CLI in the site container: navette wp <slug> -- option get home')
    .allowUnknownOption()
    .action(async (slug: string, args: string[], _o: unknown, cmd: Command) => {
      const { runtime, site, verbose } = setup(cmd, io);
      const s = await site(slug);
      const res = await runJob(io, 'site.wp', `wp ${args.join(' ')}`, (ctx) => runtime.localTarget(s).wp(args, ctx), verbose);
      // Not verbose: the job log hid the command's own stdout (raw output); this command's whole point is
      // that output, so print it as the result instead of as job noise. Verbose already streamed it.
      if (!verbose && res.stdout.trim()) io.out(res.stdout.replace(/\n+$/, ''));
    });

  const db = program.command('db').description('Database operations on the local (DDEV) copy of a site');
  db.command('export <slug> <file>')
    .description('Export the local database (.sql, or .sql.gz with --gzip)')
    .option('--gzip', 'gzip the output')
    .option('--tables <list>', 'comma-separated table names')
    .action(async (slug: string, file: string, opts: { gzip?: boolean; tables?: string }, cmd: Command) => {
      const { runtime, site, verbose } = setup(cmd, io);
      const s = await site(slug);
      await runJob(
        io,
        'db.export',
        `export ${slug}`,
        (ctx) =>
          runtime.localTarget(s).dbExport(file, ctx, {
            gzip: opts.gzip ?? file.endsWith('.gz'),
            ...(opts.tables ? { tables: opts.tables.split(',').map((t) => t.trim()).filter(Boolean) } : {}),
          }),
        verbose,
      );
      io.out(`exported to ${file}`);
    });
  db.command('import <slug> <file>')
    .description('Import a .sql / .sql.gz file into the local database (its tables replace the same tables; other tables stay)')
    .action(async (slug: string, file: string, _o: unknown, cmd: Command) => {
      const { runtime, site, verbose } = setup(cmd, io);
      const s = await site(slug);
      await runJob(io, 'db.import', `import ${slug}`, (ctx) => runtime.localTarget(s).dbImport(file, ctx), verbose);
      io.out(`imported ${file}`);
    });
  db.command('snapshot <slug> [name]')
    .description('Take a fast restorable snapshot of the local database')
    .action(async (slug: string, name: string | undefined, _o: unknown, cmd: Command) => {
      const { runtime, site, verbose } = setup(cmd, io);
      const s = await site(slug);
      const snapName = name ?? `navette-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`;
      const made = await runJob(io, 'db.snapshot', `snapshot ${slug}`, (ctx) => runtime.localTarget(s).snapshot(snapName, ctx), verbose);
      io.out(`snapshot: ${made}`);
    });
  db.command('restore <slug> <snapshot>')
    .description(
      "Replace the local database with a snapshot (any name `db snapshots` lists, Navette's or not), after a pre-restore snapshot of the current one",
    )
    .option('--dry-run', 'show the plan (what is replaced, what is backed up first), change nothing')
    .option('--json', 'print the result as JSON (the plan with --dry-run)')
    .action(async (slug: string, snapshot: string, opts: { dryRun?: boolean; json?: boolean }, cmd: Command) => {
      const { registry, site, verbose } = setup(cmd, io);
      const s = await site(slug);
      const name = snapshot.startsWith('snapshot:') ? snapshot.slice('snapshot:'.length) : snapshot;
      const runtime = restoreRuntime(registry);
      const deps = { dataDir: registry.dataDir, site: s, runtime };
      // Any named snapshot, also one the sync history does not name (`navette db snapshot`, DDEV's own).
      // The database only: a snapshot alone never removes files (T172), keepAdded says so as well.
      const request = { siteId: s.id, items: [`snapshot:${name}`], allowUnverified: true, keepAdded: true };
      const plan = await runJob(io, `${BACKUP_RESTORE_JOB_KIND}.plan`, `Plan restore ${slug} ${name}`, (ctx) => planBackupRestore(request, deps, ctx), verbose);
      if (opts.dryRun) {
        if (opts.json) io.out(JSON.stringify(plan, null, 2));
        else io.out(`${formatRestorePlan(plan, s.slug, runtime.localTarget(s).docroot)}\n\nDry run: nothing changed.`);
        return;
      }
      // T172: what the restore does and why the snapshot may not be trusted, before it runs (no confirmation, like `db import`)
      for (const w of plan.warnings) io.err(`! ${w}`);
      if (plan.blockers.length) throw new Error(`restore blocked: ${plan.blockers.join('; ')}`);
      let r: RestoreResult;
      try {
        r = await runJob(io, BACKUP_RESTORE_JOB_KIND, `restore ${slug} ${name}`, (ctx) => executeBackupRestore(plan, deps, ctx), verbose);
      } catch (err) {
        const hint = goBackHint(err, s.slug);
        if (hint) io.err(hint);
        throw err;
      }
      if (opts.json) {
        io.out(JSON.stringify(r, null, 2));
        return;
      }
      const before = r.preRestoreBackups.find((b) => b.kind === 'local-db-snapshot')?.name;
      io.out(`restored snapshot ${name}${before ? ` (the database before: snapshot ${before}; to undo: navette db restore ${slug} ${before})` : ''}`);
    });
  db.command('snapshots <slug>')
    .description("List the local database's snapshots, newest first (all of them, not only Navette's); never starts the site")
    .option('--json', 'print JSON')
    .action(async (slug: string, opts: { json?: boolean }, cmd: Command) => {
      const { runtime, site } = setup(cmd, io);
      const s = await site(slug);
      const list = await runtime.localTarget(s).listSnapshots();
      if (opts.json) {
        io.out(JSON.stringify(list, null, 2));
        return;
      }
      if (list.length === 0) {
        io.out(`No database snapshots for ${s.slug}.`);
        return;
      }
      io.out(
        table(
          ['NAME', 'WHEN', 'SIZE'],
          list.map((x) => [x.name, x.at ? whenLabel(x.at) : '?', x.sizeBytes !== undefined ? formatBytes(x.sizeBytes) : '?']),
        ),
      );
    });

  program
    .command('runtime [slug]')
    .description(
      "Change a set-up site's PHP version (+ web server), database or local hostname: snapshot first, then reconfigure, restart and verify",
    )
    .option('--php <version>', 'PHP version, e.g. 8.3')
    .option('--webserver <type>', 'nginx-fpm | apache-fpm (alone or with --php)')
    .option('--db <type:version>', 'database, e.g. mysql:8.4 or mariadb:11.4')
    .option('--hostname <host>', 'local hostname, e.g. acme.ddev.site, or acme.test (asks for the macOS administrator password)')
    .option('--choices', 'list the PHP versions, web servers and databases this DDEV supports')
    .option('--dry-run', 'print the plan (read-only: changes nothing)')
    .option('--json', 'print JSON (the plan with --dry-run, the choices with --choices)')
    .option('--revert <snapshot>', 'undo a failed change: the same flags as the failed run plus the snapshot it reported')
    .action(
      async (
        slug: string | undefined,
        opts: { php?: string; webserver?: string; db?: string; hostname?: string; choices?: boolean; dryRun?: boolean; json?: boolean; revert?: string },
        cmd: Command,
      ) => {
        const { registry, runtime, site, verbose } = setup(cmd, io);
        if (opts.choices) {
          const c = await runtimeChoices(runtime);
          if (opts.json) io.out(JSON.stringify(c, null, 2));
          else {
            io.out(`PHP:        ${c.php.join(', ')}`);
            io.out(`Web server: ${c.webservers.join(', ')}`);
            for (const d of c.databases) io.out(`${d.type === 'mysql' ? 'MySQL:     ' : 'MariaDB:   '} ${d.versions.join(', ')}`);
          }
          return;
        }
        if (!slug) throw new Error('give the site: navette runtime <slug> --php <x.y> | --db <type:version> | --hostname <host>');
        const s = await site(slug);
        const change = runtimeChangeFromFlags(s, opts);
        const plan = await planRuntimeChange(s, change, { runtime });
        if (opts.dryRun) {
          io.out(opts.json ? JSON.stringify(plan, null, 2) : formatRuntimePlan(plan));
          return;
        }
        if (opts.revert) {
          const snapshot = opts.revert;
          await runJob(io, RUNTIME_JOB_KIND, `revert ${slug}`, (ctx) => revertRuntimeChange(plan, snapshot, ctx, { runtime, registry, dataDir: registry.dataDir }), verbose);
          io.out(`${slug}: back to ${describeRuntimeChange({ change: plan.change, from: plan.to, to: plan.from }).split(' → ')[1]} (snapshot ${snapshot} restored)`);
          return;
        }
        if (plan.blockers.length) throw new Error(`refused:\n${plan.blockers.map((b) => `  x ${b}`).join('\n')}`);
        for (const w of plan.warnings) io.err(`! ${w}`);
        try {
          const r = await runJob(io, RUNTIME_JOB_KIND, `runtime ${slug}`, (ctx) => applyRuntimeChange(plan, ctx, { runtime, registry, dataDir: registry.dataDir }), verbose);
          io.out(`${slug}: ${describeRuntimeChange(plan)} done, at ${r.url} (snapshot before the change: ${r.snapshot})`);
        } catch (err) {
          const snap = /snapshot "([^"]+)"/.exec(err instanceof Error ? err.message : '')?.[1];
          if (snap) io.err(`to undo: navette runtime ${slug} ${changeFlags(change)} --revert ${snap}`);
          throw err;
        }
      },
    );

  program
    .command('adopt <slug>')
    .description(
      "Run a Local-imported site in DDEV: copy Local's database (read-only) and its app/ folder into the sites root, start, rewrite URLs, verify",
    )
    .option('--db-source <source>', 'auto | socket | datadir | dump', 'auto')
    .option('--local-dir <dir>', "Local's data dir (default: $NAVETTE_LOCAL_DIR or ~/Library/Application Support/Local)")
    .option('--sites-root <dir>', `where the copy goes (default: $NAVETTE_SITES_ROOT or ${DEFAULT_SITES_ROOT})`)
    .option('--folder <name>', 'folder name of the copy under the sites root (default: the slug)')
    .option('--dry-run', 'print what adopt would do (read-only: writes nothing, starts nothing)')
    .option('--json', 'with --dry-run: print the plan as JSON')
    .option('--reimport', "adopt a site that is already set up (replaces the tables that are in Local's database; other tables stay)")
    .action(
      async (
        slug: string,
        opts: {
          dbSource: string;
          localDir?: string;
          sitesRoot?: string;
          folder?: string;
          dryRun?: boolean;
          json?: boolean;
          reimport?: boolean;
        },
        cmd: Command,
      ) => {
        if (!['auto', 'socket', 'datadir', 'dump'].includes(opts.dbSource)) {
          throw new Error(`--db-source must be auto, socket, datadir or dump (got "${opts.dbSource}")`);
        }
        const { registry, runtime, site, verbose } = setup(cmd, io);
        const s = await site(slug);
        const localDir = opts.localDir ?? io.env.NAVETTE_LOCAL_DIR;
        const sitesRoot = opts.sitesRoot ?? io.env.NAVETTE_SITES_ROOT ?? DEFAULT_SITES_ROOT;
        const common = {
          runtime,
          dbSource: opts.dbSource as LocalDbSource,
          sitesRoot,
          ...(opts.folder ? { folderName: opts.folder } : {}),
          ...(localDir ? { localDir } : {}),
        };
        if (opts.dryRun) {
          const plan = await planAdoptLocalSite(s, common);
          io.out(opts.json ? JSON.stringify(plan, null, 2) : formatAdoptPlan(plan));
          return;
        }
        const r = await runJob(
          io,
          'site.adopt',
          `adopt ${slug}`,
          (ctx) => adoptLocalSite(s, ctx, { ...common, registry, dataDir: registry.dataDir, ...(opts.reimport ? { reimport: true } : {}) }),
          verbose,
        );
        io.out(`${slug}: running at ${r.url} from ${r.root} (database via ${r.extraction.method}, HTTP ${r.httpStatus ?? 'unchecked'})`);
      },
    );
}

/** One change per run: --php/--webserver, --db or --hostname. */
export function runtimeChangeFromFlags(site: Site, o: { php?: string; webserver?: string; db?: string; hostname?: string }): RuntimeChange {
  const kinds = [o.php !== undefined || o.webserver !== undefined, o.db !== undefined, o.hostname !== undefined].filter(Boolean).length;
  if (kinds === 0) throw new Error('give a change: --php <x.y> [--webserver <type>], --db <type:version> or --hostname <host> (or --choices)');
  if (kinds > 1) throw new Error('one change at a time: --php/--webserver, --db or --hostname');
  if (o.db !== undefined) {
    const m = /^(mysql|mariadb):(\d+\.\d+)$/.exec(o.db.trim().toLowerCase());
    if (!m) throw new Error(`--db must be mysql:<x.y> or mariadb:<x.y> (got "${o.db}")`);
    return { kind: 'database', type: m[1] as 'mysql' | 'mariadb', version: m[2]! };
  }
  if (o.hostname !== undefined) return { kind: 'localUrl', hostname: o.hostname };
  if (o.webserver !== undefined && o.webserver !== 'nginx-fpm' && o.webserver !== 'apache-fpm') {
    throw new Error(`--webserver must be nginx-fpm or apache-fpm (got "${o.webserver}")`);
  }
  const php = o.php ?? site.runtime.php;
  if (!/^\d+\.\d+$/.test(php)) throw new Error(`--php must be major.minor, e.g. 8.3 (got "${php}")`);
  return { kind: 'php', php, ...(o.webserver ? { webserver: o.webserver } : {}) };
}

function changeFlags(c: RuntimeChange): string {
  switch (c.kind) {
    case 'php':
      return `--php ${c.php}${c.webserver ? ` --webserver ${c.webserver}` : ''}`;
    case 'database':
      return `--db ${c.type}:${c.version}`;
    case 'localUrl':
      return `--hostname ${c.hostname}`;
  }
}

/** Human-readable `runtime --dry-run` output. */
export function formatRuntimePlan(p: RuntimeChangePlan): string {
  const out: string[] = [];
  out.push(`${p.site.slug}: runtime change plan (dry run: nothing was changed)`);
  out.push(`Change:    ${describeRuntimeChange(p)}`);
  out.push(`From:      PHP ${p.from.php} (${p.from.webserver}), ${p.from.database.type} ${p.from.database.version}, ${p.from.localUrl}`);
  out.push(`To:        PHP ${p.to.php} (${p.to.webserver}), ${p.to.database.type} ${p.to.database.version}, ${p.to.localUrl}`);
  if (p.method) out.push(`Method:    ${p.method}`);
  out.push(`Admin:     ${p.requiresAdmin ? 'yes (macOS administrator password, to add the hostname to /etc/hosts)' : 'no'}`);
  if (p.searchReplace?.length) {
    out.push('', 'Search-replace (live database):');
    for (const r of p.searchReplace) out.push(`  ${r.from} -> ${r.to}${r.boundary ? ` (${r.boundary} boundary)` : ''}`);
  }
  out.push('', 'Steps:');
  p.steps.forEach((s, i) => out.push(`  ${i + 1}. ${s.title}`));
  out.push(`  (revert after a failure: ${revertSteps(p).map((s) => s.title.toLowerCase()).join(', ')})`);
  if (p.warnings.length) {
    out.push('', 'Warnings:');
    for (const w of p.warnings) out.push(`  ! ${w}`);
  }
  out.push('', p.blockers.length ? 'Blocked:' : 'Ready: nothing blocks this change.');
  for (const b of p.blockers) out.push(`  x ${b}`);
  return out.join('\n');
}

const fmtSize = (n: number): string => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GiB` : `${(n / 1024 ** 2).toFixed(1)} MiB`);

/** Human-readable `adopt --dry-run` output. */
export function formatAdoptPlan(p: AdoptPlan): string {
  const out: string[] = [];
  out.push(`${p.slug}: adopt plan (dry run: nothing was written or started)`);
  out.push(`Setup:     ${p.setup}${p.setup === 'set-up' ? ' (adopting again needs --reimport)' : ''}`);
  if (p.copy) {
    const c = p.copy;
    out.push('', 'Copy (Local\'s folder is never written):');
    out.push(`  from:    ${c.source}`);
    out.push(`  to:      ${c.destination}/app${c.destinationExists ? `  ALREADY EXISTS${c.suggestedFolderName ? ` (try --folder ${c.suggestedFolderName})` : ''}` : ''}`);
    out.push(`  size:    ${c.files} files, ${fmtSize(c.bytes)}`);
    out.push(
      `  method:  ${c.method === 'clone' ? 'APFS clone (near-instant, no extra space until files change)' : 'full copy'}; ${fmtSize(c.freeBytes)} free${c.enoughSpace ? '' : ' (NOT ENOUGH)'}`,
    );
    for (const e of c.excluded) out.push(`  skip:    ${e}`);
    for (const n of c.notes) out.push(`  note:    ${n}`);
  } else {
    out.push('Copy:      none (reimport into the existing copy)');
  }
  out.push('', `Site root: ${p.approot}`);
  out.push(`Docroot:   ${p.docroot}`);
  out.push(`URL:       ${p.localDomain} -> ${p.targetUrl}`);
  out.push('', 'Writes:');
  for (const w of p.writes) out.push(`  ${w}`);
  out.push('  (DDEV adds its own generated files under .ddev/ when the project starts)');
  out.push('', `Database:  ${p.dbSource} -> ${p.dbMethod ?? 'NOTHING USABLE'}`);
  for (const s of p.dbSources) {
    out.push(`  [${s.available ? 'x' : ' '}] ${s.method.padEnd(8)} ${s.detail}`);
    if (s.warning) out.push(`               ! ${s.warning}`);
  }
  out.push('', 'Replacements:');
  for (const r of p.replacements) out.push(`  ${r.from} -> ${r.to}`);
  out.push('', 'Steps:');
  p.steps.forEach((s, i) => out.push(`  ${i + 1}. ${s.title}`));
  if (p.warnings.length) {
    out.push('', 'Warnings:');
    for (const w of p.warnings) out.push(`  ! ${w}`);
  }
  out.push('', p.blockers.length ? 'Blocked:' : 'Ready: nothing blocks this adopt.');
  for (const b of p.blockers) out.push(`  x ${b}`);
  return out.join('\n');
}
