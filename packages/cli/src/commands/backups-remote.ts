/*
 * `navette backups restore <slug> <pushHistoryId|item…> --remote` (contract backups-remote-restore, T136): a
 * push's backups of the remote (its database dump, its files folder) put back on the environment the push went
 * to, the files it added removed. Same safety as a push: preview first, typed confirmation for a protected
 * environment, the remote backed up before anything is written (all enforced in core).
 */
import type { Command } from 'commander';
import { BACKUP_REMOTE_RESTORE_JOB_KIND, describeBackup, executeRemoteRestore, listSiteBackups, planRemoteRestore, readSyncHistory } from '@navette/core';
import type { BackupInventory, RemoteRestoreDeps, RemoteRestorePlan, RemoteRestoreResult, SyncBackup, SyncHistoryEntry } from '@navette/core';
import { dataDirFrom, registryFrom, verboseFrom } from '../context.js';
import type { CliIO } from '../io.js';
import { JobFailedError, runJob } from '../job-runner.js';
import { cliTransportOptions } from './ssh.js';
import { syncCliDeps, ttyPrompt } from './sync.js';
import { wpeClientFromEnv } from './wpe.js';

export interface RemoteRestoreCliOptions {
  dryRun?: boolean;
  yes?: boolean;
  json?: boolean;
  confirm?: string;
  unverified?: boolean;
}

const PRINT_LIMIT = 40;

/**
 * The push the refs name: its history id (all its backups), or item ids of its remote backups
 * (`remote-db`, `remote-files` from `backups list --json`), all of one push.
 */
export function remoteRestoreRefs(
  refs: readonly string[],
  inv: BackupInventory,
  history: readonly SyncHistoryEntry[],
  slug: string,
): { historyEntryId: string; items?: string[] } {
  let entryId: string | undefined;
  let whole = false;
  const items: string[] = [];
  for (const ref of refs) {
    const item = inv.items.find((i) => i.id === ref);
    let id: string;
    if (!item && history.some((h) => h.id === ref)) {
      id = ref;
      whole = true;
    } else if (item) {
      if (item.kind !== 'remote-db' && item.kind !== 'remote-files') {
        throw new Error(`${ref} is a ${item.kind} backup: --remote puts back a push's backups of the remote (remote-db, remote-files)`);
      }
      if (item.historyEntryId === undefined) {
        throw new Error(`${ref} is not named in ${slug}'s sync history: --remote puts back only a push's backups (give the push's history id)`);
      }
      id = item.historyEntryId;
      items.push(item.id);
    } else {
      throw new Error(`no backup or sync history entry "${ref}" for ${slug} (navette backups list ${slug}, navette sync history ${slug})`);
    }
    if (entryId !== undefined && entryId !== id) throw new Error('give the backups of one push at a time');
    entryId = id;
  }
  if (entryId === undefined) throw new Error('name a push: its sync history id, or its backups');
  return { historyEntryId: entryId, ...(whole || items.length === 0 ? {} : { items: [...new Set(items)] }) };
}

function listLines(paths: readonly string[], symbol: string, total: number): string[] {
  const lines = paths.slice(0, PRINT_LIMIT).map((p) => `  ${symbol} ${p}`);
  if (total > lines.length) {
    lines.push(
      total > paths.length ? `  ... and ${total - lines.length} more (--json lists the first ${paths.length})` : `  ... and ${total - lines.length} more (use --json for the list)`,
    );
  }
  return lines;
}

/** Human-readable remote restore preview. */
export function formatRemoteRestorePlan(plan: RemoteRestorePlan, slug: string): string {
  const lines: string[] = [`Restore ${plan.envName} (${slug}) from the backups of ${plan.request.historyEntryId}${plan.protected ? '  [protected]' : ''}`];
  if (plan.db) {
    lines.push('', `Database: REPLACED by ${plan.db.file}${plan.db.home ? ` (home ${plan.db.home})` : ''}`);
    if (plan.db.dropTables?.length) lines.push(...listLines(plan.db.dropTables, 'x', plan.db.dropTables.length));
  }
  if (plan.files) {
    const f = plan.files;
    if (f.count.upload > 0) {
      lines.push('', `Files: ${f.count.upload} written on ${plan.envName} (overwritten or put back)${f.dir ? ` from ${f.dir}` : ''}`);
      lines.push(...listLines(f.upload, '~', f.count.upload));
    }
    if (f.count.remove > 0) {
      lines.push('', `Files the push added: ${f.count.remove} REMOVED`);
      lines.push(...listLines(f.remove, '-', f.count.remove));
    }
    if (f.changed?.length) {
      lines.push('', `Files the push added that changed on ${plan.envName} since: ${f.changed.length} left in place`);
      lines.push(...listLines(f.changed, '=', f.changed.length));
    }
  }
  lines.push('', `Before the restore: ${plan.preBackup}${plan.wpeBackupPoint ? ', then a WP Engine backup point' : ''}`);
  for (const s of plan.securityWarnings ?? []) lines.push(`  ! ${s.message}`);
  if (plan.warnings.length) {
    lines.push('', 'Warnings:');
    for (const w of plan.warnings) lines.push(`  ! ${w}`);
  }
  if (plan.problems.length) {
    lines.push('', 'Blocked:');
    for (const p of plan.problems) lines.push(`  x ${p}`);
  }
  return lines.join('\n');
}

function formatRemoteRestoreResult(result: RemoteRestoreResult, plan: RemoteRestorePlan, slug: string): string {
  const r = result.restored;
  const done = [r.db ? 'the database' : '', r.filesUploaded > 0 ? `${r.filesUploaded} file(s) written` : '', r.filesRemoved > 0 ? `${r.filesRemoved} added file(s) removed` : ''].filter(
    Boolean,
  );
  const lines = ['', `Restored on ${plan.envName}: ${done.join(', ') || 'nothing'}`];
  if (result.backups.length > 0) lines.push(`Before the restore: ${result.backups.map(describeBackup).join(', ')}`);
  for (const w of result.warnings) lines.push(`  ! ${w}`);
  if (result.backups.length > 0) lines.push(`To undo: navette backups restore ${slug} ${result.historyId} --remote`);
  return lines.join('\n');
}

/** After a failed remote restore: the way back when anything may be applied and the remote was backed up first. */
export function remoteGoBackHint(err: unknown, slug: string): string | undefined {
  const d = err instanceof JobFailedError ? err.details : undefined;
  if (!d || typeof d.historyId !== 'string') return undefined;
  const backups = Array.isArray(d.backups) ? (d.backups as SyncBackup[]) : [];
  const r = (d.restored ?? {}) as { db?: boolean; filesUploaded?: number; filesRemoved?: number };
  const applied = r.db === true || (r.filesUploaded ?? 0) + (r.filesRemoved ?? 0) > 0 || typeof d.interrupted === 'string';
  if (!applied || !backups.some((b) => b.kind === 'remote-db' || b.kind === 'remote-files')) return undefined;
  return `To go back: navette backups restore ${slug} ${d.historyId} --remote`;
}

/** The `--remote` branch of `navette backups restore`. */
export async function runRemoteRestore(slug: string, refs: string[], opts: RemoteRestoreCliOptions, cmd: Command, io: CliIO, ask?: (q: string) => Promise<string>): Promise<void> {
  const registry = registryFrom(cmd, io);
  const site = await registry.requireSite(slug);
  const verbose = verboseFrom(cmd);
  const prompt = ask ?? syncCliDeps.prompt ?? (process.stdin.isTTY && process.stderr.isTTY ? ttyPrompt : undefined);
  const history = await readSyncHistory(registry.dataDir, site.id);
  const inv = await listSiteBackups(registry.dataDir, site);
  const request = { siteId: site.id, ...remoteRestoreRefs(refs, inv, history, site.slug), ...(opts.unverified ? { allowUnverified: true } : {}) };
  const env = site.environments.find((e) => e.id === history.find((h) => h.id === request.historyEntryId)?.envId);
  const wpeApi = env?.host.type === 'wpengine' ? wpeClientFromEnv(io.env) : undefined;
  const deps: RemoteRestoreDeps = {
    dataDir: registry.dataDir,
    site,
    transportOptions: cliTransportOptions(io, syncCliDeps.transportOptions, dataDirFrom(cmd, io)),
    ...(env && syncCliDeps.transport ? { transport: syncCliDeps.transport(env) } : {}),
    ...(syncCliDeps.httpStatus ? { httpStatus: syncCliDeps.httpStatus } : {}),
    ...(wpeApi ? { wpeApi } : {}),
  };

  const plan = await runJob(io, `${BACKUP_REMOTE_RESTORE_JOB_KIND}.plan`, `Plan restore ${site.slug} ${env?.name ?? ''}`.trim(), (ctx) => planRemoteRestore(deps, request, ctx), verbose).catch(
    (err: unknown) => {
      if (err instanceof JobFailedError && err.code === 'BACKUP_UNVERIFIED') throw new Error(`${err.message} (--unverified)`);
      throw err;
    },
  );
  if (opts.dryRun) {
    if (opts.json) io.out(JSON.stringify(plan, null, 2));
    else io.out(`${formatRemoteRestorePlan(plan, site.slug)}\n\nDry run: nothing changed.`);
    return;
  }
  if (!opts.json) io.out(formatRemoteRestorePlan(plan, site.slug));
  if (plan.problems.length > 0) throw new Error(`restore blocked: ${plan.problems.join('; ')}`);

  let confirmation = opts.confirm;
  if (plan.requiresConfirmation && confirmation === undefined) {
    if (opts.json || !prompt) throw new Error(`"${plan.envName}" is protected: pass --confirm ${plan.confirmationPhrase ?? ''}`);
    confirmation = await prompt(`\n${plan.envName} is protected. Type "${plan.confirmationPhrase ?? ''}" to restore it: `);
  } else if (!plan.requiresConfirmation && !opts.yes) {
    if (opts.json) throw new Error('--json: pass --yes to restore (or --dry-run to preview)');
    if (!prompt) throw new Error('not interactive: pass --yes to restore');
    const ok = (await prompt(`\nRestore ${plan.envName} from these backups? [y/N] `)).trim().toLowerCase();
    if (ok !== 'y' && ok !== 'yes') {
      io.out('Nothing done.');
      return;
    }
  }
  const confirmed = confirmation;
  let result: RemoteRestoreResult;
  try {
    result = await runJob(
      io,
      BACKUP_REMOTE_RESTORE_JOB_KIND,
      `Restore ${site.slug} ${plan.envName}`,
      (ctx) => executeRemoteRestore(plan, deps, confirmed !== undefined ? { confirmation: confirmed } : {}, ctx),
      verbose,
    );
  } catch (err) {
    const hint = remoteGoBackHint(err, site.slug);
    if (hint) io.err(hint);
    throw err;
  }
  if (opts.json) io.out(JSON.stringify({ plan, result }, null, 2));
  else io.out(formatRemoteRestoreResult(result, plan, site.slug));
}
