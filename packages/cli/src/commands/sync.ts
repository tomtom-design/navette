import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { Command } from 'commander';
import { DdevRuntime, formatBytes, historyEntryKind, Job, NAVETTE_IGNORE_FILE, readSyncHistory, SyncSession } from '@navette/core';
import type {
  Environment,
  JobContext,
  LocalTarget,
  Site,
  SyncDb,
  SyncDirection,
  SyncFiles,
  SyncHistoryEntry,
  SyncPlan,
  SyncRequest,
  SyncResult,
  Transport,
  TransportOptions,
} from '@navette/core';
import { dataDirFrom, registryFrom, verboseFrom } from '../context.js';
import { table } from '../format.js';
import type { CliIO } from '../io.js';
import { printJobEvent } from '../job-runner.js';
import { cliTransportOptions } from './ssh.js';
import { wpeClientFromEnv } from './wpe.js';

/** Overridable dependencies (tests inject a LocalTarget, a prompt and test-host transport options). */
export const syncCliDeps: {
  localTarget?: (site: Site) => LocalTarget;
  /** Ask a question on the terminal; undefined when not interactive. */
  prompt?: (question: string) => Promise<string>;
  transportOptions?: TransportOptions;
  /** Replace the transport entirely (unit tests). */
  transport?: (env: Environment) => Transport;
  /** The verify step's HTTP check of a push and a remote restore (unit tests: never a real request). */
  httpStatus?: (url: string, opts?: { signal?: AbortSignal }) => Promise<number>;
} = {};

interface SyncCliOptions {
  files?: boolean | string[];
  db?: boolean;
  tables?: string;
  excludeTables?: string;
  delete?: boolean;
  dryRun?: boolean;
  yes?: boolean;
  confirm?: string;
  json?: boolean;
  /** Pull only: remote names that are one file on this Mac (`refuse` or `keep-newest`). */
  collisions?: string;
}

const PLAN_PRINT_LIMIT = 40;
const COLLISION_MODES: readonly NonNullable<SyncFiles['collisions']>[] = ['refuse', 'keep-newest'];

export function registerSyncCommands(program: Command, io: CliIO): void {
  for (const direction of ['pull', 'push'] as const) {
    const command = program
      .command(`${direction} <slug> <env>`)
      .description(
        direction === 'pull'
          ? 'Pull files and/or database from an environment into the local site'
          : 'Push files and/or database from the local site to an environment',
      )
      .option('--files [paths...]', 'sync files (optionally only these paths, relative to the docroot)')
      .option('--db', 'sync the database')
      .option('--tables <list>', 'database: only these tables (comma-separated)')
      .option('--exclude-tables <list>', 'database: skip these tables (comma-separated)')
      .option('--delete', 'delete destination files that do not exist on the source');
    if (direction === 'pull') {
      command.option(
        '--collisions <mode>',
        'remote names that are one file on this Mac (CV.pdf / cv.pdf): refuse (default) or keep-newest (keep the newest of each, leave the others out)',
      );
    }
    command
      .option('--dry-run', 'show the plan and change nothing')
      .option('-y, --yes', 'do not ask before running (protected environments still need --confirm)')
      .option('--confirm <phrase>', 'confirmation phrase for protected environments (install name / site slug)')
      .option('--json', 'print the plan and result as JSON')
      .action(async (slug: string, envName: string, opts: SyncCliOptions, cmd: Command) => {
        await runSyncCommand(direction, slug, envName, opts, cmd, io);
      });
  }

  const sync = program.command('sync').description('Sync history');
  sync
    .command('history <slug>')
    .description('Show past pulls/pushes of a site')
    .option('-n, --limit <n>', 'number of entries', '20')
    .option('--json', 'print JSON')
    .action(async (slug: string, opts: { limit: string; json?: boolean }, cmd: Command) => {
      const registry = registryFrom(cmd, io);
      const site = await registry.requireSite(slug);
      const entries = await readSyncHistory(registry.dataDir, site.id, { limit: Number(opts.limit) || 20 });
      if (opts.json) {
        io.out(JSON.stringify(entries, null, 2));
        return;
      }
      if (entries.length === 0) {
        io.out(`No syncs recorded for ${site.slug}.`);
        return;
      }
      io.out(formatHistory(entries));
    });
}

async function runSyncCommand(
  direction: SyncDirection,
  slug: string,
  envName: string,
  opts: SyncCliOptions,
  cmd: Command,
  io: CliIO,
): Promise<void> {
  if (opts.collisions !== undefined && !(COLLISION_MODES as readonly string[]).includes(opts.collisions)) {
    throw new Error(`--collisions must be ${COLLISION_MODES.join(' or ')} (got "${opts.collisions}")`);
  }
  const registry = registryFrom(cmd, io);
  const site = await registry.requireSite(slug);
  const env = findEnv(site, envName);
  const local = syncCliDeps.localTarget?.(site) ?? new DdevRuntime({ listSites: () => registry.listSites() }).localTarget(site);
  const prompt = syncCliDeps.prompt ?? (process.stdin.isTTY && process.stderr.isTTY ? ttyPrompt : undefined);
  const verbose = verboseFrom(cmd);

  const explicit = opts.files !== undefined || opts.db === true || opts.tables !== undefined || opts.excludeTables !== undefined;
  if (!explicit && opts.yes && !opts.dryRun) {
    throw new Error('with --yes, choose what to sync: --files and/or --db');
  }
  const wantFiles = explicit ? opts.files !== undefined : true;
  const wantDb = explicit ? opts.db === true || opts.tables !== undefined || opts.excludeTables !== undefined : true;
  const request = buildRequest(site, env, direction, { files: wantFiles, db: wantDb }, opts);
  const wpeApi = env.host.type === 'wpengine' ? wpeClientFromEnv(io.env) : undefined;

  const session = new SyncSession({
    site,
    env,
    local,
    dataDir: registry.dataDir,
    registry,
    transportOptions: cliTransportOptions(io, syncCliDeps.transportOptions, dataDirFrom(cmd, io)),
    ...(syncCliDeps.transport ? { transport: syncCliDeps.transport(env) } : {}),
    ...(syncCliDeps.httpStatus ? { httpStatus: syncCliDeps.httpStatus } : {}),
    ...(wpeApi ? { wpeApi } : {}),
  });
  try {
    let plan = await runSyncJob(io, `${direction}.plan`, `Plan ${direction} ${site.slug} ${env.name}`, (ctx) => session.plan(request, ctx), verbose).catch(
      (err: unknown) => {
        throw withCollisionHints(err, site, direction);
      },
    );
    printPlan(plan, io, opts.json);
    if (opts.dryRun) {
      if (!opts.json) io.out('\nDry run: nothing changed.');
      return;
    }
    if (plan.blockers.length > 0) throw new Error(`sync blocked: ${plan.blockers.join('; ')}`);
    if (isEmpty(plan)) {
      io.out('\nNothing to do.');
      return;
    }

    if (!explicit) {
      if (!prompt) throw new Error('not interactive: choose what to sync with --files and/or --db (and --yes)');
      const answer = (await prompt(`\nWhat should be ${direction === 'pull' ? 'pulled' : 'pushed'}? [b]oth / [f]iles / [d]atabase / [N]othing: `))
        .trim()
        .toLowerCase();
      const choice = { b: { files: true, db: true }, f: { files: true, db: false }, d: { files: false, db: true } }[answer.slice(0, 1)];
      if (!choice) {
        io.out('Nothing done.');
        return;
      }
      if (!(choice.files && choice.db)) {
        const sub = buildRequest(site, env, direction, choice, opts);
        plan = await runSyncJob(io, `${direction}.plan`, `Plan ${direction}`, (ctx) => session.plan(sub, ctx), verbose).catch((err: unknown) => {
          throw withCollisionHints(err, site, direction);
        });
        if (plan.blockers.length > 0) throw new Error(`sync blocked: ${plan.blockers.join('; ')}`);
        if (isEmpty(plan)) {
          io.out('\nNothing to do.');
          return;
        }
      }
    }

    let confirmation = opts.confirm;
    if (plan.requiresConfirmation && confirmation === undefined) {
      if (!prompt) throw new Error(`"${env.name}" is protected: pass --confirm ${plan.confirmationPhrase ?? ''}`);
      confirmation = await prompt(`\n${env.name} is protected. Type "${plan.confirmationPhrase ?? ''}" to ${direction}: `);
    } else if (!plan.requiresConfirmation && !opts.yes && explicit) {
      if (!prompt) throw new Error('not interactive: pass --yes to run');
      const ok = (await prompt(`\nProceed with this ${direction}? [y/N] `)).trim().toLowerCase();
      if (ok !== 'y' && ok !== 'yes') {
        io.out('Nothing done.');
        return;
      }
    }

    const confirmed = confirmation;
    const result = await runSyncJob(
      io,
      `sync.${direction}`,
      `${direction} ${site.slug} ${env.name}`,
      (ctx) => session.execute(plan, ctx, confirmed !== undefined ? { confirmation: confirmed } : {}),
      verbose,
    );
    printResult(result, env.name, io, opts.json);
    if (!result.verification.ok) throw new Error('verification failed: check the site');
  } finally {
    await session.close();
  }
}

export function findEnv(site: Site, nameOrId: string): Environment {
  const env = site.environments.find((e) => e.id === nameOrId) ?? site.environments.find((e) => e.name === nameOrId);
  if (!env) {
    const known = site.environments.map((e) => e.name).join(', ') || 'none';
    throw new Error(`site "${site.slug}" has no environment "${nameOrId}" (known: ${known})`);
  }
  return env;
}

function splitList(s: string | undefined): string[] | undefined {
  const list = s
    ?.split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  return list?.length ? list : undefined;
}

function buildRequest(
  site: Site,
  env: Environment,
  direction: SyncDirection,
  what: { files: boolean; db: boolean },
  opts: SyncCliOptions,
): SyncRequest {
  const req: SyncRequest = { siteId: site.id, envId: env.id, direction };
  if (opts.dryRun) req.dryRun = true;
  if (what.files) {
    const paths = Array.isArray(opts.files) ? opts.files : [];
    const collisions = opts.collisions as SyncFiles['collisions'];
    req.files = { paths, ...(opts.delete ? { delete: true } : {}), ...(collisions ? { collisions } : {}) };
  }
  if (what.db) {
    const include = splitList(opts.tables);
    const exclude = splitList(opts.excludeTables);
    const db: SyncDb = include || exclude ? { mode: 'tables', ...(include ? { include } : {}), ...(exclude ? { exclude } : {}) } : { mode: 'full' };
    req.db = db;
  }
  return req;
}

function isEmpty(plan: SyncPlan): boolean {
  return plan.planEmpty === true;
}

/** Run a task as a Job: logs to stderr (raw job output only with --verbose), Ctrl-C cancels (kills rsync/ssh process groups). */
async function runSyncJob<R>(io: CliIO, kind: string, title: string, task: (ctx: JobContext) => Promise<R>, verbose: boolean): Promise<R> {
  const job = new Job<R>({ kind, title });
  let lastProgress = 0;
  job.subscribe((e) => {
    if (e.type === 'progress') {
      const now = Date.now();
      if (now - lastProgress < 2000 && !(e.total !== undefined && e.current >= e.total)) return;
      lastProgress = now;
      if (e.unit === 'bytes') {
        const pct = e.total ? ` (${Math.floor((e.current / e.total) * 100)}%)` : '';
        io.err(`    ${formatBytes(e.current)}${e.total ? ` / ${formatBytes(e.total)}` : ''}${pct}`);
      }
      return;
    }
    printJobEvent(e, { ...io, out: (t) => io.err(t) }, verbose);
  });
  const onSigint = (): void => job.cancel('Interrupted');
  process.once('SIGINT', onSigint);
  try {
    const snap = await job.run(task);
    if (snap.status === 'succeeded') return job.result as R;
    const err: Error & { code?: string; details?: Record<string, unknown> } = new Error(
      snap.status === 'cancelled' ? 'cancelled' : (snap.error?.message ?? `job ${snap.status}`),
    );
    err.name = snap.error?.name ?? 'Error';
    if (snap.error?.code) err.code = snap.error.code;
    if (snap.error?.details) err.details = snap.error.details;
    throw err;
  } finally {
    process.off('SIGINT', onSigint);
  }
}

/** Most paths a refused pull suggests ignoring. */
const HINT_FOLDERS = 5;

/** `s` as one POSIX shell word: as is when it holds only `[A-Za-z0-9_./-]`, else in single quotes. */
export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The `.navette-ignore` line that excludes `relPath` literally: `/<relPath>`, `* ? [ \` escaped with a backslash. */
function literalIgnoreLine(relPath: string): string {
  return `/${relPath.replace(/[\\*?[]/g, (c) => `\\${c}`).replace(/ +$/, (s) => '\\ '.repeat(s.length))}`;
}

/**
 * SYNC_NAME_COLLISION (contract sync-name-collisions, T126): the error with the CLI's ways out appended:
 * the pull flag when keep-newest can resolve it, and what to leave out with `navette ignore` (paths
 * shell-quoted). For a group of files, its folder, never a top-level one such as `wp-content` (nor the
 * docroot); for a group holding a folder (`kind` `folders` or `mixed`), each colliding member itself,
 * never its parent. A path holding `* ? [ \` (which `navette ignore` refuses) gets the line to add to the
 * site's .navette-ignore by hand instead. Any other error as is.
 */
function withCollisionHints(err: unknown, site: Pick<Site, 'slug' | 'docroot'>, direction: SyncDirection): unknown {
  const e = err as { code?: unknown; details?: { groups?: unknown; resolvable?: unknown } };
  if (!(err instanceof Error) || e.code !== 'SYNC_NAME_COLLISION') return err;
  const groups = Array.isArray(e.details?.groups) ? (e.details.groups as Array<{ paths?: unknown; kind?: unknown }>) : [];
  // What to leave out: `folder` (the folder holding a group of files) or `member` (a colliding name itself).
  const targets = new Map<string, 'folder' | 'member'>();
  for (const g of groups) {
    const paths = Array.isArray(g.paths) ? g.paths.filter((p): p is string => typeof p === 'string' && p !== '') : [];
    if (g.kind === 'folders' || g.kind === 'mixed') {
      // `mixed`: which member is the folder is not said, so no folder slash (the line matches either).
      for (const p of paths) {
        const target = g.kind === 'folders' ? `${p}/` : p;
        if (!targets.has(target)) targets.set(target, 'member');
      }
      continue;
    }
    const first = paths[0] ?? '';
    const parent = first.slice(0, Math.max(0, first.lastIndexOf('/')));
    if (parent.includes('/') && !targets.has(`${parent}/`)) targets.set(`${parent}/`, 'folder');
  }
  const ignoreFile = path.join(site.docroot, NAVETTE_IGNORE_FILE);
  const hints: string[] = [];
  if (direction === 'pull' && e.details?.resolvable === true) hints.push('  To keep the newest of each: pull again with --collisions keep-newest');
  const listed = [...targets];
  for (const [p, what] of listed.slice(0, HINT_FOLDERS)) {
    const how = what === 'folder' ? 'To exclude the folder' : 'To leave it out';
    hints.push(
      /[*?[\\]/.test(p) ? `  ${how}: add the line ${literalIgnoreLine(p)} to ${ignoreFile}` : `  ${how}: navette ignore ${shellQuote(site.slug)} add ${shellQuote(p)}`,
    );
  }
  if (listed.length > HINT_FOLDERS) hints.push(`  (and ${listed.length - HINT_FOLDERS} more)`);
  if (hints.length === 0) return err;
  const out: Error & { code?: unknown; details?: unknown } = new Error(`${err.message}\n${hints.join('\n')}`);
  out.name = err.name;
  out.code = e.code;
  out.details = e.details;
  return out;
}

export const ttyPrompt = async (question: string): Promise<string> => {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
};

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

const SYMBOL = { add: '+', update: '~', delete: '-' } as const;

export function formatPlan(plan: SyncPlan): string {
  const lines: string[] = [];
  const arrow = plan.direction === 'pull' ? `${plan.env.name} → local` : `local → ${plan.env.name}`;
  lines.push(`${plan.direction === 'pull' ? 'Pull' : 'Push'} ${arrow}  (${plan.site.slug})`);
  const remote = `${plan.env.label}  ${plan.remote.url}`;
  const local = `${plan.local.docroot}  ${plan.local.url}`;
  lines.push(`  from  ${plan.direction === 'pull' ? remote : local}`);
  lines.push(`  to    ${plan.direction === 'pull' ? local : remote}`);
  if (plan.env.protected) lines.push(`  ${plan.env.name} is PROTECTED`);
  // Contract T120: plain FTP is shown up front, apart from the ordinary warnings.
  for (const w of plan.securityWarnings ?? []) lines.push(`  SECURITY WARNING: ${w.message}`);

  const f = plan.files;
  if (f) {
    const scope = f.paths.length ? f.paths.join(', ') : 'whole site';
    lines.push('', `Files (${scope}${f.delete ? ', --delete' : ''})`);
    lines.push(
      `  ${f.counts.add} to add, ${f.counts.update} to update, ${f.counts.delete} to DELETE` +
        `${f.counts.dirsAdded || f.counts.dirsDeleted ? `, dirs +${f.counts.dirsAdded}/-${f.counts.dirsDeleted}` : ''}` +
        `, ${formatBytes(f.bytes)} to transfer`,
    );
    if (f.ignoreFiles.length) lines.push(`  ignore files: ${f.ignoreFiles.join(', ')}`);
    if (f.nameCollisions?.groups.length) {
      lines.push(
        `  ${f.nameCollisions.groups.length} set(s) of names that are one file on this Mac: the newest of each kept, ${f.skipped?.length ?? 0} file(s) left out (see the warnings)`,
      );
    }
    if (f.codeDeployed) {
      const cd = f.codeDeployed;
      const how = plan.direction === 'push' ? 'excluded from this push' : 'overwritten by this pull';
      lines.push(`  git deploy (${cd.repo}@${cd.branch}): ${cd.paths.length ? `${cd.paths.join(', ')} ${how}` : 'no local checkout found'}`);
    }
    const shown = f.entries.filter((e) => e.kind !== 'dir').slice(0, PLAN_PRINT_LIMIT);
    for (const e of shown) lines.push(`  ${SYMBOL[e.action]} ${e.path}${e.bytes ? `  (${formatBytes(e.bytes)})` : ''}`);
    const total = f.counts.add + f.counts.update + f.counts.delete;
    if (total > shown.length) lines.push(`  ... and ${total - shown.length} more (use --json for the full list)`);
    if (total === 0) lines.push('  (no file changes)');
  }

  const db = plan.db;
  if (db) {
    const included = db.tables.filter((t) => t.included);
    lines.push('', `Database (${db.mode === 'full' ? 'full' : 'selected tables'}: ${included.length} table(s), ${formatBytes(db.includedBytes)})`);
    if (db.mode === 'tables') lines.push(`  tables: ${included.map((t) => t.name).join(', ')}`);
    lines.push(`  search-replace (${db.searchReplace.length} pass(es), in order):`);
    for (const p of db.searchReplace) lines.push(`    ${p.from}  →  ${p.to}`);
  }

  if (plan.wpeApi) {
    const steps = [plan.wpeApi.backupPoint ? 'backup point first' : '', plan.wpeApi.purgeCache ? 'cache purge after' : ''].filter(Boolean).join(', ');
    lines.push('', `WP Engine API: ${steps || 'not used'}${plan.wpeApi.reason ? ` (${plan.wpeApi.reason})` : ''}`);
  }

  if (plan.warnings.length) {
    lines.push('', 'Warnings:');
    for (const w of plan.warnings) lines.push(`  ! ${w}`);
  }
  if (plan.blockers.length) {
    lines.push('', 'Blocked:');
    for (const b of plan.blockers) lines.push(`  x ${b}`);
  }
  if (plan.requiresConfirmation) lines.push('', `Confirmation required: type "${plan.confirmationPhrase ?? ''}"`);
  return lines.join('\n');
}

function printPlan(plan: SyncPlan, io: CliIO, json?: boolean): void {
  if (json) io.out(JSON.stringify(plan, null, 2));
  else io.out('\n' + formatPlan(plan));
}

/** `envName` names the environment in the "Stored … as the URL of …" line (default: its id). */
export function formatResult(result: SyncResult, envName: string = result.envId): string {
  const lines: string[] = ['', `${result.direction === 'pull' ? 'Pull' : 'Push'} done in ${(result.durationMs / 1000).toFixed(1)} s`];
  if (result.files) {
    const c = result.files.counts;
    lines.push(`  files: ${c.add} added, ${c.update} updated, ${c.delete} deleted, ${formatBytes(result.files.bytes)}`);
  }
  if (result.db) lines.push(`  database: ${result.db.tables} table(s), ${result.db.searchReplacePairs} search-replace pass(es)`);
  if (result.db?.droppedTables?.length) lines.push(`  dropped local tables not on the remote: ${result.db.droppedTables.join(', ')}`);
  for (const b of result.backups) lines.push(`  backup: ${b.path ?? b.name ?? ''}  (${b.description})`);
  for (const c of result.verification.checks) lines.push(`  ${c.ok ? 'ok' : 'FAILED'}  ${c.name}: ${c.detail}`);
  if (result.storedEnvUrl) lines.push(`  Stored ${result.storedEnvUrl} as the URL of ${envName}`);
  for (const w of result.warnings) lines.push(`  ! ${w}`);
  return lines.join('\n');
}

function printResult(result: SyncResult, envName: string, io: CliIO, json?: boolean): void {
  if (json) io.out(JSON.stringify(result, null, 2));
  else io.out(formatResult(result, envName));
}

/** The history table, each entry's backups (file path, snapshot or backup point name) on the lines under its row. */
export function formatHistory(entries: SyncHistoryEntry[]): string {
  const [header = '', rule = '', ...rows] = table(['WHEN', 'DIRECTION', 'ENV', 'SCOPE', 'STATUS', 'FILES', 'TIME', 'NOTE'], entries.map(historyRow)).split('\n');
  const out = [header, rule];
  entries.forEach((e, i) => {
    out.push(rows[i] ?? '');
    for (const b of e.backups) out.push(`    ${b.kind}: ${b.path ?? b.name ?? '?'}`);
  });
  return out.join('\n');
}

function historyRow(e: SyncHistoryEntry): string[] {
  const scope = [e.files ? `files${e.files.paths.length ? `(${e.files.paths.length})` : ''}${e.files.delete ? '+del' : ''}` : '', e.db ? 'db' : '']
    .filter(Boolean)
    .join('+');
  const c = e.files?.counts;
  const files = c ? `+${c.add} ~${c.update} -${c.delete}` : '-';
  const note = e.error?.message.split('\n')[0] ?? (e.warnings.length ? `${e.warnings.length} warning(s)` : '');
  // T133: a restore of local backups (recorded as direction 'pull') reads as one.
  const direction = historyEntryKind(e) === 'restore' ? 'restore' : e.direction;
  return [e.startedAt.replace('T', ' ').slice(0, 19), direction, e.envName, scope, e.status, files, `${(e.durationMs / 1000).toFixed(1)}s`, note];
}
