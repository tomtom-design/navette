/*
 * Display helpers over core's SyncPlan / SyncResult (pure, type-only imports: safe in the renderer).
 */
import type { DbTableInfo, FileChange, SyncDirection, SyncPlan, SyncResult } from '@navette/core';
import { deployNoun } from './deploy.js';
import { ftpProblem, PLAIN_FTP_WARNING } from './ftp.js';
import { homeHostBlockerText, sftpProblem } from './sftp.js';
import type { SftpProblem } from './sftp.js';

/**
 * Core's error when a plan with nothing to do is run (CONTRACTS.md#sync-empty-plan): thrown before any
 * backup, cache flush or purge, and no history entry is written. An outcome, not a failure.
 */
export const SYNC_NOTHING_TO_DO = 'SYNC_NOTHING_TO_DO';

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
  const empty = plan.planEmpty === true;
  // An empty plan overwrites nothing (its own empty state says so: emptyPlanView).
  if (plan.direction === 'push' && plan.env.protected && !empty) {
    const what = [plan.files && 'files', plan.db && 'database'].filter(Boolean).join(' and ');
    out.push({ level: 'danger', message: `This overwrites ${plan.env.name}${what ? ` (${what})` : ''}. Visitors see the result immediately.` });
  }
  // Pushes to a git-deployed environment list the excluded code in their own section (codeDeployedView).
  const folded = codeDeployedView(plan) ? (m: string) => /^Code deployed through git \(.*\) is excluded from this push/.test(m) : () => false;
  for (const message of plan.warnings) {
    if (folded(message)) continue;
    // Core's "Nothing to push: <env> already matches": the empty state's title already says it.
    if (empty && /^Nothing to (push|pull)\b/.test(message)) continue;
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

export interface SyncProblem extends SftpProblem {
  /** An outcome, not an error (SYNC_NOTHING_TO_DO): shown without failure styling. */
  neutral?: boolean;
}

/** What names the outcome of a sync job: its direction and environment, when known. */
export interface SyncProblemContext {
  direction?: SyncDirection | undefined;
  envName?: string | undefined;
}

/**
 * Title and fix of a failed preview or sync over SFTP or FTP (SFTP_*, FTP_*, BRIDGE_*, SECRET_*), or of a
 * sync that had nothing to do (SYNC_NOTHING_TO_DO: neutral, worded from `context`); undefined for other
 * codes. `hostType`: the environment's (names the protocol in the bridge fixes).
 */
export function syncProblem(code: string | undefined, hostType?: string, context: SyncProblemContext = {}): SyncProblem | undefined {
  if (code === SYNC_NOTHING_TO_DO) {
    return { title: nothingToSyncText(context.direction, context.envName), fix: 'Nothing was copied, backed up or changed. Build a new preview after you change something.', neutral: true };
  }
  return hostType === 'ftp' ? ftpProblem(code) : (sftpProblem(code) ?? ftpProblem(code));
}

/** A finished job or saved log that ended on SYNC_NOTHING_TO_DO: the destination already matched, nothing ran. */
export function isNothingToDo(job: { status?: string | undefined; error?: { code?: string | undefined } | undefined }): boolean {
  return job.status === 'failed' && job.error?.code === SYNC_NOTHING_TO_DO;
}

/** `sync.push` → push, `sync.pull` → pull; undefined for any other job kind. */
export function syncDirectionOf(kind: string | undefined): SyncDirection | undefined {
  return kind === 'sync.push' ? 'push' : kind === 'sync.pull' ? 'pull' : undefined;
}

/** The file paths a preview compares, in words: "the whole site", "wp-content", "a and b", "a, b and 2 more paths". */
export function scopeWords(paths: readonly string[]): string {
  if (paths.length === 0) return 'the whole site';
  if (paths.length <= 3) return paths.length === 1 ? paths[0]! : `${paths.slice(0, -1).join(', ')} and ${paths.at(-1)!}`;
  return `${paths.slice(0, 2).join(', ')} and ${paths.length - 2} more paths`;
}

/**
 * The one sentence of a sync with nothing to do (core's "Nothing to push: <env> already matches", plus the
 * scope when known): "Nothing to push: staging already matches for wp-content", "Nothing to pull: Local
 * already matches staging for the whole site".
 */
export function nothingToSyncText(direction: SyncDirection | undefined, envName: string | undefined, scope?: string): string {
  const s = scope ? ` for ${scope}` : '';
  if (direction === 'push') return `Nothing to push: ${envName ?? 'the destination'} already matches${s}`;
  if (direction === 'pull') return `Nothing to pull: Local already matches ${envName ?? 'the environment'}${s}`;
  return `Nothing to sync: the destination already matches${s}`;
}

/** One line of what an empty preview compared. */
export interface ComparedLine {
  label: 'Files' | 'Database';
  /** "wp-content", "Whole site", "Not included". */
  value: string;
  detail?: string;
}

/** The preview of a plan with nothing to do (`plan.planEmpty`), instead of its change list. */
export interface EmptyPlanView {
  /** "Nothing to push: staging already matches for wp-content". */
  title: string;
  /** What that means: nothing to back up or copy, and how to get something else. */
  detail: string;
  /** What was compared: the files (scope, delete on or off) and the database (never part of an empty plan). */
  compared: ComparedLine[];
  /** Code paths GitHub deploys, left out of this push (codeDeployedView): "Theme files are deployed by GitHub". */
  leftOut?: { paths: string[]; text: string; repo: string; branch: string };
  /** Why Push / Pull is disabled (its tooltip): "Nothing to push: staging already matches". */
  reason: string;
}

/** The empty state of a preview core found nothing to do for; undefined when the plan has changes. */
export function emptyPlanView(plan: SyncPlan): EmptyPlanView | undefined {
  if (plan.planEmpty !== true) return undefined;
  const push = plan.direction === 'push';
  const env = plan.env.name;
  const dest = push ? env : 'your Mac';
  const f = plan.files;
  const compared: ComparedLine[] = [];
  if (f) {
    compared.push({
      label: 'Files',
      value: f.paths.length ? f.paths.join(', ') : 'Whole site',
      detail: f.delete ? `Delete extraneous files is on: no file found only on ${dest}` : `Delete extraneous files is off: files only on ${dest} stay as they are`,
    });
  }
  // Core never calls a plan with a database step empty.
  if (!plan.db) compared.push({ label: 'Database', value: 'Not included' });
  const code = codeDeployedView(plan);
  return {
    title: nothingToSyncText(plan.direction, env, f ? scopeWords(f.paths) : undefined),
    detail: `The dry run found no file to add, change or delete on ${dest}, so there is nothing to back up or ${push ? 'upload' : 'download'}. Go back to pick other files or include the database.`,
    compared,
    ...(code ? { leftOut: { paths: code.paths, text: `${deployNoun(code.paths)} files are deployed by GitHub`, repo: code.repo, branch: code.branch } } : {}),
    reason: nothingToSyncText(plan.direction, env),
  };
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
