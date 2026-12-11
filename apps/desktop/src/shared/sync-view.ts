/*
 * Display helpers over core's SyncPlan / SyncResult (pure, type-only imports: safe in the renderer).
 */
import type { DbTableInfo, Environment, EnvironmentPatch, FileChange, SyncDirection, SyncPlan, SyncResult } from '@navette/core';
import { deployNoun } from './deploy.js';
import { ftpProblem } from './ftp.js';
import { NAVETTE_IGNORE_FILE } from './ignore-list.js';
import { homeHostBlockerText, isDeletesRefused, sftpProblem } from './sftp.js';
import type { SftpProblem } from './sftp.js';
import type { BridgeLeftoversView } from './types.js';
import {
  backupFailedPath,
  isLeftOutWarning,
  isListedEmptyWarning,
  leftOutNotListed,
  leftOutNotListedText,
  nameCollisionDetails,
  sameTimeLeftOut,
  skippedCount,
  skipOptions,
  SYNC_BACKUP_FAILED,
  SYNC_NAME_COLLISION,
  syncSkippedGroups,
  unusableSkipHint,
  unusableSkipOptions,
} from './sync-safety.js';
import type { SkipOption, UnusableSkipHint } from './sync-safety.js';
import { DB_IMPORT_FAILED, dbImportInterruptedProblem, stepTimeoutProblem, SYNC_STEP_TIMEOUT, WPE_BACKUP_TIMEOUT, wpeBackupTimeoutProblem } from './transport-errors.js';

/**
 * Core's error when a plan with nothing to do is run (CONTRACTS.md#sync-empty-plan): thrown before any
 * backup, cache flush or purge, and no history entry is written. An outcome, not a failure.
 */
export const SYNC_NOTHING_TO_DO = 'SYNC_NOTHING_TO_DO';

/** Core's (and main's) refusal of a plan with blockers; at run time, core's re-check of the live environment. */
export const SYNC_BLOCKED = 'SYNC_BLOCKED';

export type WarningLevel = 'info' | 'warn' | 'danger';

export interface PlanWarning {
  level: WarningLevel;
  message: string;
}

export interface ChangeTotals {
  count: number;
  bytes: number;
}

/**
 * Warnings to show above a preview, most severe first (blockers excluded: see planBlockers). `publicUrl`: the
 * preview's own box for the site the DB bridge found (publicUrlView), whose warnings are not repeated here.
 */
export function planWarnings(plan: SyncPlan, publicUrl?: PublicUrlView): PlanWarning[] {
  const out: PlanWarning[] = [];
  const empty = plan.planEmpty === true;
  const keptCollisions = (plan.files?.nameCollisions?.groups.length ?? 0) > 0;
  // T129: core's tie lines stay listed (T127).
  const tieLines = keptCollisions && sameTimeLeftOut(plan.warnings).size > 0;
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
    // Plain FTP: the sheet shows its own red line (core's securityWarnings, T121: plainFtpShown in ./ftp.ts).
    if (/^Plain FTP\b/.test(message)) continue;
    // A source folder the server listed empty: the callout at the top of the preview (listedEmptyView, T81).
    if (isListedEmptyWarning(message)) continue;
    // A keep-newest pull's "Left out …" lines (one per file): the preview's own section lists them (T123). Core's
    // "…and N more" in plain words after the tie lines listed here (T129), else nothing is listed here to add to.
    if (keptCollisions && isLeftOutWarning(message)) {
      const more = leftOutNotListed([message]);
      if (more > 0 && tieLines) out.push({ level: 'info', message: leftOutNotListedText(more) });
      continue;
    }
    // A files-only plan's site check (T106): the mismatch box shows it with both URLs; else in plain words.
    const site = homeHostBlockerText(message);
    if (site !== undefined) {
      if (publicUrl?.relation !== 'mismatch') out.push({ level: 'warn', message: site });
      continue;
    }
    // Core's "Configured URL … differs from the remote home URL …" when that home is the one the box shows (the
    // www alias, whose Use also sets the Site URL; another site's, whose box leads to Edit Environment).
    const configuredHome = configuredUrlHome(message);
    if (publicUrl && configuredHome !== undefined && configuredHome === hostnameOf(publicUrl.relation === 'www-alias' ? publicUrl.url : publicUrl.detectedUrl)) continue;
    out.push({ level: /DELETED|REPLACED|DROPPED|will be overwritten/.test(message) ? 'warn' : 'info', message });
  }
  const rank = { danger: 0, warn: 1, info: 2 } as const;
  return out.sort((a, b) => rank[a.level] - rank[b.level]);
}

/** A plan blocker as the sheet shows it: core's SFTP / FTP "home host differs" in plain words, any other as it is. */
export function blockerText(blocker: string): string {
  return homeHostBlockerText(blocker) ?? blocker;
}

/**
 * The plan's blockers as the preview lists them (blockerText), without the site check's when the mismatch box
 * (`publicUrl`, publicUrlView) shows it with both URLs. Push / Pull stays disabled on `plan.blockers` either way.
 */
export function planBlockers(plan: SyncPlan, publicUrl?: PublicUrlView): string[] {
  const shown = publicUrl?.relation === 'mismatch' ? plan.blockers.filter((b) => homeHostBlockerText(b) === undefined) : plan.blockers;
  return shown.map(blockerText);
}

// ---------------------------------------------------------------------------
// The site the DB bridge found (SFTP / FTP, CONTRACTS.md#sync-public-url-alias)
// ---------------------------------------------------------------------------

/** The preview's box for `plan.detectedPublicUrl`, by relation. */
export type PublicUrlView =
  | {
      /** The same site with and without www: nothing is blocked, one click aligns the environment. */
      relation: 'www-alias';
      /** What "Use" saves as the Public URL: the address the site answers at (path kept). The Site URL: the patch's. */
      url: string;
      /** The environment's Public URL now. */
      publicUrl: string;
      /** "This site answers at https://www.example.com". */
      title: string;
      detail: string;
      /** "Use https://www.example.com". */
      action: string;
      /** The environment update "Use" sends (sites.update): useAnsweringUrlPatch. */
      patch: EnvironmentPatch;
    }
  | {
      /** Another site (or no telling): never a one-click fix, since the root may be another site's. */
      relation: 'mismatch';
      /** The plan has a database step: core made it a blocker. Files only: a warning. */
      blocks: boolean;
      publicUrl: string;
      /** What the server reports: the origin of the remote home URL. */
      detectedUrl: string;
      title: string;
      detail: string;
      action: 'Edit Environment';
      /**
       * Engine T116: core refused this files-only push because it deletes, on an unprotected environment, where the
       * same push without deletes only warns: the sheet previews again with Delete extraneous files off.
       */
      withoutDeleting?: 'Push Without Deleting';
    };

function parseUrl(u: string): URL | undefined {
  try {
    return new URL(u);
  } catch {
    return undefined;
  }
}

function hostnameOf(u: string): string | undefined {
  return parseUrl(u)?.hostname.toLowerCase();
}

const isHttp = (u: URL) => u.protocol === 'http:' || u.protocol === 'https:';

/** Hostnames that differ only by one leading `www.`, either way (core's alias rule, publicUrlRelation). */
function isWwwPair(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x === `www.${y}` || y === `www.${x}`;
}

/** The remote home host of core's "Configured URL <url> differs from the remote home URL <home>; using <home>". */
function configuredUrlHome(message: string): string | undefined {
  const m = /^Configured URL \S+ differs from the remote home URL (\S+); using /.exec(message);
  return m ? hostnameOf(m[1]!) : undefined;
}

/** The public URL the DB bridge is reached through (SFTP / FTP environments only). */
function bridgedPublicUrl(env: Environment): string | undefined {
  return env.host.type === 'sftp' || env.host.type === 'ftp' ? env.host.publicUrl : undefined;
}

/**
 * The address "Use" saves: the environment's public URL on the scheme, host and port the site answers at
 * (`detected`, core's origin of the remote home URL), its path kept (WordPress in a subfolder), no trailing slash.
 * Undefined unless both are still the same site with and without www (the environment may have changed since the
 * preview was built).
 */
export function aliasPublicUrl(publicUrl: string, detected: string): string | undefined {
  const pub = parseUrl(publicUrl);
  const at = parseUrl(detected);
  if (!pub || !at || !isHttp(pub) || !isHttp(at) || pub.port !== at.port || !isWwwPair(pub.hostname, at.hostname)) return undefined;
  return `${at.origin}${pub.pathname.replace(/\/+$/, '')}`;
}

/**
 * The Site URL "Use" saves (T117): the remote home as the server's WordPress reports it (`plan.remote.url`, what
 * core compares the Site URL with), no trailing slash; its own path, never the public URL's (WordPress in its own
 * directory has a public URL with a path and a home without). Undefined unless it is an http(s) URL on the host the
 * site answers at (`alias`, aliasPublicUrl's): no telling otherwise, and the Site URL is then left as it is.
 */
export function answeringSiteUrl(home: string, alias: string): string | undefined {
  const at = parseUrl(home);
  const to = parseUrl(alias);
  if (!at || !to || !isHttp(at) || at.hostname !== to.hostname) return undefined;
  return home.trim().replace(/\/+$/, '');
}

/**
 * The environment update of "Use <url>": `publicUrl` becomes the host's public URL (the DB bridge's), `siteUrl` (the
 * remote home, answeringSiteUrl) the Site URL. Sending `url` makes it an explicit choice (the registry drops a
 * sync's `urlSource`, T56); without `siteUrl` the Site URL is not touched. SFTP / FTP only.
 */
export function useAnsweringUrlPatch(env: Environment, publicUrl: string, siteUrl?: string): EnvironmentPatch | undefined {
  if (env.host.type !== 'sftp' && env.host.type !== 'ftp') return undefined;
  return { host: { ...env.host, publicUrl }, ...(siteUrl ? { url: siteUrl } : {}) };
}

/**
 * What the preview shows for `plan.detectedPublicUrl` (T107), given the environment as it is now:
 * - `www-alias`: a neutral row "This site answers at <url>" and "Use <url>" (updates the Public URL to <url> and the
 *   Site URL to the remote home, then the preview is built again). Gone once the environment already uses that address.
 * - `mismatch`: both URLs side by side and Edit Environment, never a one-click fix (the root may point at another
 *   site, and the click would silence the database blocker). A blocker with a database step, else a warning.
 * Undefined without a detected URL, for another environment, or one that is not SFTP / FTP.
 */
export function publicUrlView(plan: SyncPlan, env: Environment | undefined): PublicUrlView | undefined {
  const d = plan.detectedPublicUrl;
  const publicUrl = env && env.id === plan.env.id ? bridgedPublicUrl(env) : undefined;
  if (!d || !env || !publicUrl) return undefined;
  if (d.relation === 'www-alias') {
    const url = aliasPublicUrl(publicUrl, d.url);
    const siteUrl = url ? answeringSiteUrl(plan.remote.url, url) : undefined;
    const patch = url ? useAnsweringUrlPatch(env, url, siteUrl) : undefined;
    if (!url || !patch) return undefined;
    const www = hostnameOf(url)?.startsWith('www.') ? 'without' : 'with';
    return {
      relation: 'www-alias',
      url,
      publicUrl,
      title: `This site answers at ${url}`,
      detail: `Same site as its Public URL ${publicUrl} (${www} www). Using it updates the environment’s Public URL${siteUrl ? ' and Site URL' : ''} and builds the preview again.`,
      action: `Use ${url}`,
      patch,
    };
  }
  const isSiteCheck = (m: string) => homeHostBlockerText(m) !== undefined;
  const blocks = plan.blockers.some(isSiteCheck) || (!plan.warnings.some(isSiteCheck) && !!plan.db);
  // Engine T116: a files-only push that deletes is refused on any environment; unprotected, it can run without deleting.
  const deletes = !plan.db && plan.blockers.some((b) => isSiteCheck(b) && isDeletesRefused(b));
  const withoutDeleting = deletes && !plan.env.protected;
  const check = 'check the server folder, then edit the environment so both point at the same site.';
  const why = !blocks
    ? 'These files may be another site’s.'
    : plan.db
      ? 'Navette won’t touch a database that may be another site’s.'
      : withoutDeleting
        ? 'Navette won’t delete files in a folder that may be another site’s.'
        : deletes
          ? 'Navette won’t write or delete files on a protected environment whose folder may be another site’s.'
          : 'Navette won’t write files to a protected environment whose folder may be another site’s.';
  return {
    relation: 'mismatch',
    blocks,
    publicUrl,
    detectedUrl: d.url,
    title: `${blocks ? 'Cannot run: the' : 'The'} WordPress in this folder answers at another address`,
    detail: `${why} ${withoutDeleting ? `Push without deleting, or ${check}` : capitalize(check)}`,
    action: 'Edit Environment',
    ...(withoutDeleting ? { withoutDeleting: 'Push Without Deleting' as const } : {}),
  };
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** SFTP and FTP previews that include the database: how it travels (core's temporary PHP bridge, always deleted). */
export function bridgeLine(plan: SyncPlan): string | undefined {
  const kind = plan.transport.kind;
  if ((kind !== 'sftp' && kind !== 'ftp') || !plan.db) return undefined;
  return `The database goes through a temporary PHP file that Navette uploads to the WordPress root on ${plan.env.name} for this ${plan.direction} and always deletes afterwards, even after an error or a cancel.`;
}

/** A preview to or from a plain-FTP environment: the warning line (the password and files travel unencrypted). */
/** Remote paths a BridgeLeftoversView carries at most (the card's tooltip). */
export const BRIDGE_LEFTOVER_PATHS_MAX = 20;

/**
 * A DB bridge's path as core's log lines show it: its folder and the first four characters of its random name
 * (`/public_html/3f9a….php`). The full name is what reaches the bridge: it never leaves main.
 */
export function redactedBridgePath(p: string): string {
  const cut = p.lastIndexOf('/') + 1;
  return `${p.slice(0, cut)}${p.slice(cut).replace(/\.php$/, '').slice(0, 4)}….php`;
}

/** The card's view of core's pendingBridgeLeftovers (T109; oldest first, paths redacted); undefined when there are none. */
export function bridgeLeftoversView(list: ReadonlyArray<{ path: string; recordedAt: string }>): BridgeLeftoversView | undefined {
  if (list.length === 0) return undefined;
  const since = list.map((b) => b.recordedAt).sort()[0]!;
  return { count: list.length, paths: list.slice(0, BRIDGE_LEFTOVER_PATHS_MAX).map((b) => redactedBridgePath(b.path)), since };
}

/** The environment card's line (T109): "2 leftover DB bridges on the server: removed at the next connection". */
export function bridgeLeftoversLine(count: number): string {
  return `${count.toLocaleString('en-US')} leftover DB ${count === 1 ? 'bridge' : 'bridges'} on the server: removed at the next connection`;
}

export interface SyncProblem extends SftpProblem {
  /** An outcome, not an error (SYNC_NOTHING_TO_DO): shown without failure styling. */
  neutral?: boolean;
  /** SYNC_NAME_COLLISION: the groups of names this Mac's disk would merge (core's `details.paths`), listed under the fix. */
  collisions?: string[][];
  /** SYNC_NAME_COLLISION (T123): what the sheet's Skip a Folder… lists (folders of file groups, a folder group's names). */
  skipOptions?: SkipOption[];
  /** SYNC_NAME_COLLISION (T127): the folders Skip a Folder… can't list (a name core can't write), in plain words. */
  skipHint?: UnusableSkipHint;
  /** SYNC_NAME_COLLISION (T123): a pull of files only, which Keep the Newest of Each resolves. */
  resolvable?: true;
  /** SYNC_BACKUP_FAILED: the file that could not be backed up (core's `details.path`), shown under the fix. */
  file?: string;
  /** A shorter title without addresses (SYNC_STEP_TIMEOUT: no endpoint), for notifications. */
  short?: string;
  /** The preview is out of date (PLAN_EXPIRED, PLAN_NOT_FOUND, SYNC_PLAN_STALE): the answer is a new preview. */
  previewAgain?: true;
}

/** What names the outcome of a sync job: its direction and environment, when known. */
export interface SyncProblemContext {
  direction?: SyncDirection | undefined;
  envName?: string | undefined;
  /** The error's details (SYNC_NAME_COLLISION's colliding names, SYNC_BACKUP_FAILED's file, SYNC_STEP_TIMEOUT's step, FTP_DATA_UNREACHABLE's security). */
  details?: Record<string, unknown> | undefined;
  /** Core's message (SYNC_STEP_TIMEOUT of a step this app has no words for: shown as the title). */
  message?: string | undefined;
}

/**
 * Title and fix of a failed preview or sync over SFTP or FTP (SFTP_*, FTP_*, BRIDGE_*, SECRET_*), of a step that
 * timed out on any transport (SYNC_STEP_TIMEOUT, T109; WPE_BACKUP_TIMEOUT of older entries), of a sync core
 * refused for its safety (SYNC_NAME_COLLISION, SYNC_BACKUP_FAILED: nothing was changed; SYNC_BLOCKED by the site
 * check at run time, engine T116), of a remote import interrupted once started (DB_IMPORT_FAILED with
 * `importStarted`, engine T116), or of a sync that had nothing to do (SYNC_NOTHING_TO_DO: neutral, worded from
 * `context`); undefined for other codes.
 * `hostType`: the environment's (names the protocol in the bridge fixes).
 */
export function syncProblem(code: string | undefined, hostType?: string, context: SyncProblemContext = {}): SyncProblem | undefined {
  if (code === SYNC_NOTHING_TO_DO) {
    return { title: nothingToSyncText(context.direction, context.envName), fix: 'Nothing was copied, backed up or changed. Build a new preview after you change something.', neutral: true };
  }
  if (code === SYNC_NAME_COLLISION) return nameCollisionProblem(context);
  if (code === SYNC_BACKUP_FAILED) return backupFailedProblem(context);
  if (code === SYNC_STEP_TIMEOUT) return stepTimeoutProblem({ code, message: context.message, details: context.details });
  if (code === WPE_BACKUP_TIMEOUT) return wpeBackupTimeoutProblem();
  // Engine T116: a remote import that ended once started reads like the import timeout (core's message stays shown).
  const interrupted = code === DB_IMPORT_FAILED ? dbImportInterruptedProblem({ code, message: context.message, details: context.details }) : undefined;
  if (interrupted) return interrupted;
  // Engine T116: the run re-checks the site the DB bridge finds (a push that deletes into another site's folder, a
  // protected environment): refused before any change; the site check in plain words.
  const site = code === SYNC_BLOCKED && context.message ? homeHostBlockerText(context.message) : undefined;
  if (site) return { title: 'Stopped before changing anything: the WordPress in this folder answers at another address', fix: site, replacesMessage: true };
  if (isPlanOutOfDate(code)) {
    // Core's (or main's) message says what changed: it stays on screen.
    return {
      title: 'This preview is out of date',
      fix: 'Something changed since the preview (see below). Preview again, check the new preview, then run it.',
      previewAgain: true,
    };
  }
  const extra = { details: context.details };
  return hostType === 'ftp' ? ftpProblem(code, undefined, extra) : (sftpProblem(code) ?? ftpProblem(code, undefined, extra));
}

/**
 * A preview that can no longer run as it is (T109, CONTRACTS.md#ftp-real-host-followups): main's PLAN_EXPIRED and
 * PLAN_NOT_FOUND, and core's SYNC_PLAN_STALE (home URL, public URL, WP Engine backup point or file list changed since
 * the plan). The sync sheet treats them all alike: it previews again.
 */
export const PLAN_OUT_OF_DATE_CODES: readonly string[] = ['PLAN_EXPIRED', 'PLAN_NOT_FOUND', 'SYNC_PLAN_STALE'];

export function isPlanOutOfDate(code: string | undefined): boolean {
  return code !== undefined && PLAN_OUT_OF_DATE_CODES.includes(code);
}

/**
 * The sync sheet's note over the new preview it built because running the old one was refused as out of date.
 * SYNC_PLAN_STALE says what changed (core's reason, without its "plan again").
 */
export function planOutOfDateNote(code: string | undefined, message: string | undefined): string {
  const reason = code === 'SYNC_PLAN_STALE' ? message?.replace(/[:.;]?\s*(?:plan|preview) again\.?\s*$/i, '').trim() : undefined;
  return `That preview was out of date${reason ? ` (${reason})` : ''}, so nothing ran. Navette built a new one: check it before you run it.`;
}

/** The cause, in one sentence (T123): the names, and why they are one file here. */
export const NAME_COLLISION_CAUSE = 'These names differ only by upper/lower case or accents, and this Mac’s disk stores each set as one file.';

/**
 * SYNC_NAME_COLLISION (T81, T123): the cause in one sentence, that nothing changed (on the server neither), and
 * what resolves it: keep the newest of each (a pull of files only, `resolvable`) or skip a folder for the site, else
 * rename on the server. The groups, folders and `resolvable` when core sent them.
 */
function nameCollisionProblem(context: SyncProblemContext): SyncProblem {
  const d = nameCollisionDetails({ code: SYNC_NAME_COLLISION, details: context.details });
  const resolvable = d?.resolvable === true;
  // T127: folders whose name core can't write are not offered; the sheet says which, and how to skip them.
  const skipHint = d ? unusableSkipHint(unusableSkipOptions(d)) : undefined;
  const what = resolvable
    ? 'Keep the newest of each, or skip their folder for this site: either way, nothing on the server changes.'
    : 'Skip their folder for this site (nothing on the server changes), or rename one of each set on the server, then preview again.';
  return {
    title: 'Some names would overwrite each other on this Mac',
    fix: `${NAME_COLLISION_CAUSE} Nothing was changed. ${what}`,
    ...(d ? { collisions: d.groups } : {}),
    ...(d && skipOptions(d).length ? { skipOptions: skipOptions(d) } : {}),
    ...(skipHint ? { skipHint } : {}),
    ...(resolvable ? { resolvable: true as const } : {}),
  };
}

/** SYNC_BACKUP_FAILED (T81): the file that could not be backed up, and that nothing was written. */
function backupFailedProblem(context: SyncProblemContext): SyncProblem {
  const file = backupFailedPath({ code: SYNC_BACKUP_FAILED, details: context.details });
  if (!file) {
    return {
      title: 'The backup before the sync failed, so nothing was written',
      fix: 'Navette stops before changing anything when it can’t back up the destination first. See why in the log, then run the sync again.',
    };
  }
  const name = file.slice(file.lastIndexOf('/') + 1) || file;
  const where = context.direction === 'push' ? `on ${context.envName ?? 'the server'}` : context.direction === 'pull' ? 'on this Mac' : 'on the destination';
  return {
    title: `Couldn’t back up ${name}, so nothing was written`,
    fix: `Navette backs up every file it overwrites or deletes before changing anything, and couldn’t read this one ${where}. Check that it can be read (permissions, or an app still writing it), then run the sync again.`,
    file,
  };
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

/**
 * The preview's "Always excluded" patterns (T123): every exclude but the site's own ignore list (`.navette-ignore`,
 * listed and edited apart under it).
 */
export function alwaysExcludedPatterns(files: NonNullable<SyncPlan['files']>): string[] {
  return files.filters.filter((r) => r.type === 'exclude' && r.source !== NAVETTE_IGNORE_FILE).map((r) => r.pattern);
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
  // Changes left out because they were not (or no longer) what the preview showed (T81); updates already up to date are no news.
  const groups = syncSkippedGroups(r);
  const skipped = skippedCount(groups.filter((g) => g.reason !== 'unchanged' && g.reason !== 'name-collision'));
  // A keep-newest pull's left-out names (T123): chosen in the preview, said apart.
  const leftOut = skippedCount(groups.filter((g) => g.reason === 'name-collision'));
  const skippedNotice =
    (skipped ? ` · ${skipped.toLocaleString('en-US')} ${skipped === 1 ? 'change' : 'changes'} skipped` : '') +
    (leftOut ? ` · ${leftOut.toLocaleString('en-US')} ${leftOut === 1 ? 'file' : 'files'} left out (same name on this Mac)` : '');
  const demoNotice = r.demo ? ' · Demo backend: nothing was copied/changed' : '';
  return `${pull ? 'Pulled' : 'Pushed'} ${parts.join(', ') || 'nothing'}${where}${r.verification.ok ? '' : ' · verification failed'}${skippedNotice}${demoNotice}`;
}

export function isSyncResult(v: unknown): v is SyncResult & { demo?: boolean } {
  return typeof v === 'object' && v !== null && 'historyId' in v && 'verification' in v;
}
