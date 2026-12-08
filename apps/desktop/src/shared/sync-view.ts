/*
 * Display helpers over core's SyncPlan / SyncResult (pure, type-only imports: safe in the renderer).
 */
import type { DbTableInfo, FileChange, SyncPlan, SyncResult } from '@navette/core';
import { deployNoun } from './deploy.js';
import { ftpProblem, PLAIN_FTP_WARNING } from './ftp.js';
import { homeHostBlockerText, sftpProblem } from './sftp.js';
import type { SftpProblem } from './sftp.js';

export type WarningLevel = 'info' | 'warn' | 'danger';

export interface PlanWarning {
  level: WarningLevel;
  message: string;
}

export interface ChangeTotals {
  count: number;
  bytes: number;
}

/** Warnings to show above a preview, most severe first (blockers excluded: see `plan.blockers`). */
export function planWarnings(plan: SyncPlan): PlanWarning[] {
  const out: PlanWarning[] = [];
  if (plan.direction === 'push' && plan.env.protected) {
    const what = [plan.files && 'files', plan.db && 'database'].filter(Boolean).join(' and ');
    out.push({ level: 'danger', message: `This overwrites ${plan.env.name}${what ? ` (${what})` : ''}. Visitors see the result immediately.` });
  }
  // Pushes to a git-deployed environment list the excluded code in their own section (codeDeployedView).
  const folded = codeDeployedView(plan) ? (m: string) => /^Code deployed through git \(.*\) is excluded from this push/.test(m) : () => false;
  for (const message of plan.warnings) {
    if (folded(message)) continue;
    // Plain FTP: the sheet shows its own warning line (plainFtpLine).
    if (/^Plain FTP\b/.test(message)) continue;
    out.push({ level: /DELETED|REPLACED|DROPPED|will be overwritten/.test(message) ? 'warn' : 'info', message });
  }
  const rank = { danger: 0, warn: 1, info: 2 } as const;
  return out.sort((a, b) => rank[a.level] - rank[b.level]);
}

/** A plan blocker as the sheet shows it: core's SFTP / FTP "home host differs" in plain words, any other as it is. */
export function blockerText(blocker: string): string {
  return homeHostBlockerText(blocker) ?? blocker;
}

/** SFTP and FTP previews that include the database: how it travels (core's temporary PHP bridge, always deleted). */
export function bridgeLine(plan: SyncPlan): string | undefined {
  const kind = plan.transport.kind;
  if ((kind !== 'sftp' && kind !== 'ftp') || !plan.db) return undefined;
  return `The database goes through a temporary PHP file that Navette uploads to the WordPress root on ${plan.env.name} for this ${plan.direction} and always deletes afterwards, even after an error or a cancel.`;
}

/** A preview to or from a plain-FTP environment: the warning line (the password and files travel unencrypted). */
export function plainFtpLine(env: { host: { type: string; security?: unknown } } | undefined): string | undefined {
  return env?.host.type === 'ftp' && env.host.security === 'plain' ? PLAIN_FTP_WARNING : undefined;
}

/**
 * Title and fix of a failed preview or sync over SFTP or FTP (SFTP_*, FTP_*, BRIDGE_*, SECRET_*); undefined
 * for other codes. `hostType`: the environment's (names the protocol in the bridge fixes).
 */
export function syncProblem(code: string | undefined, hostType?: string): SftpProblem | undefined {
  return hostType === 'ftp' ? ftpProblem(code) : (sftpProblem(code) ?? ftpProblem(code));
}

export interface CodeDeployedView {
  /** "Theme files are deployed by GitHub (excluded from this push)". */
  title: string;
  repo: string;
  branch: string;
  paths: string[];
}

/** A push to an environment whose code GitHub deploys: the code paths left out of the push. */
export function codeDeployedView(plan: SyncPlan): CodeDeployedView | undefined {
  const c = plan.files?.codeDeployed;
  // No path: core found no checkout and warns that nothing is excluded.
  if (plan.direction !== 'push' || !c || c.paths.length === 0) return undefined;
  return { title: `${deployNoun(c.paths)} files are deployed by GitHub (excluded from this push)`, repo: c.repo, branch: c.branch, paths: c.paths };
}

/** Listed file changes without directory entries. */
export function listedFiles(files: NonNullable<SyncPlan['files']>): FileChange[] {
  return files.entries.filter((e) => e.kind !== 'dir');
}

/**
 * Count and bytes per action, exact from `counts` / `bytesByAction` (set by every engine plan).
 * Fallback for plans without `bytesByAction`: sum the listed entries (a lower bound when truncated).
 */
export function fileTotals(files: NonNullable<SyncPlan['files']>): Record<'add' | 'update' | 'delete', ChangeTotals> {
  const listed = listedFiles(files);
  const sum = (a: FileChange['action']) => listed.filter((e) => e.action === a).reduce((n, e) => n + e.bytes, 0);
  return {
    add: { count: files.counts.add, bytes: files.bytesByAction?.add ?? sum('add') },
    update: { count: files.counts.update, bytes: files.bytesByAction?.update ?? sum('update') },
    delete: { count: files.counts.delete, bytes: 0 },
  };
}

export function excludePatterns(files: NonNullable<SyncPlan['files']>): string[] {
  return files.filters.filter((r) => r.type === 'exclude').map((r) => r.pattern);
}

export function includedTables(db: NonNullable<SyncPlan['db']>): DbTableInfo[] {
  return db.tables.filter((t) => t.included).map((t) => ({ name: t.name, bytes: t.bytes }));
}

/** The safety net the engine takes before overwriting anything (mirrors core's "Back up destination" step). */
export function backupDescription(plan: SyncPlan): string {
  const parts: string[] = [];
  const touched = plan.files ? plan.files.counts.update + plan.files.counts.delete : 0;
  if (plan.direction === 'pull') {
    if (plan.db) parts.push('a snapshot of the local database');
    if (touched > 0) parts.push(`an archive of the ${touched} local file${touched === 1 ? '' : 's'} it overwrites or deletes`);
    return parts.length ? `Navette keeps ${parts.join(' and ')} before the pull.` : 'Nothing local is overwritten: no backup needed.';
  }
  if (plan.db) parts.push(`the ${plan.env.name} database`);
  if (touched > 0) parts.push(`the ${touched} remote file${touched === 1 ? '' : 's'} the push overwrites or deletes`);
  return parts.length
    ? `Downloads ${parts.join(' and ')} to backups/${plan.site.slug}/ before anything is uploaded.`
    : `Nothing on ${plan.env.name} is overwritten: no backup needed.`;
}

export interface WpeApiLine {
  /** `on`: a WP Engine backup point is taken; `partial`: cache purge only; `off`: neither. */
  state: 'on' | 'partial' | 'off';
  text: string;
  /** The missing piece is set in Settings › Hosting. */
  settings: boolean;
}

/** What the WP Engine API adds to a push (plan.wpeApi), as one line; undefined when it does not apply. */
export function wpeApiLine(plan: SyncPlan): WpeApiLine | undefined {
  const w = plan.wpeApi;
  if (!w) return undefined;
  const settings = !!w.reason && /credential|email/i.test(w.reason);
  if (w.backupPoint && w.purgeCache) {
    return { state: 'on', text: 'WP Engine backup point before anything is uploaded; object and page caches purged after the push.', settings: false };
  }
  if (w.backupPoint) return { state: 'on', text: 'WP Engine backup point before anything is uploaded.', settings: false };
  const why = w.reason ? ` (${w.reason})` : '';
  if (w.purgeCache) return { state: 'partial', text: `No WP Engine backup point${why}. Caches are purged after the push.`, settings };
  return { state: 'off', text: `No WP Engine backup point or cache purge${why}.`, settings };
}

/** One line for the Activity list ("Pulled 12 files, 20 tables from staging"). */
export function describeSyncResult(r: SyncResult & { demo?: boolean }, envName?: string): string {
  const parts: string[] = [];
  if (r.files) {
    const moved = r.files.counts.add + r.files.counts.update;
    parts.push(`${moved} file${moved === 1 ? '' : 's'}`);
    if (r.files.counts.delete) parts.push(`${r.files.counts.delete} deleted`);
  }
  if (r.db) parts.push(`${r.db.tables} table${r.db.tables === 1 ? '' : 's'}`);
  const dropped = r.db?.droppedTables?.length ?? 0;
  if (dropped) parts.push(`${dropped} local table${dropped === 1 ? '' : 's'} dropped`);
  const pull = r.direction === 'pull';
  const where = envName ? ` ${pull ? 'from' : 'to'} ${envName}` : '';
  const demoNotice = r.demo ? ' · Demo backend: nothing was copied/changed' : '';
  return `${pull ? 'Pulled' : 'Pushed'} ${parts.join(', ') || 'nothing'}${where}${r.verification.ok ? '' : ' · verification failed'}${demoNotice}`;
}

export function isSyncResult(v: unknown): v is SyncResult & { demo?: boolean } {
  return typeof v === 'object' && v !== null && 'historyId' in v && 'verification' in v;
}
