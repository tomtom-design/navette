/*
 * T142: a site's backups as the Backups sheet and the site page's card show them (pure: shared by the renderer and the
 * tests). Main sends core's inventory (CONTRACTS.md#backups-inventory: listSiteBackups, validated with
 * BackupInventorySchema): local database snapshots, archives of local files a pull or restore replaced, and copies of
 * the remote database and files a push replaced. Each row says when, the kind in plain words, the environment and
 * direction, the size and the state; what is not normal (name-only, the user's own snapshot, missing, removed by
 * cleanup, not checkable) is said as text. Reveal in Finder names an item by its id, never by a path.
 */
import type { BackupInventory, BackupItem, BackupItemKind } from '@navette/core';
import type { BackupIcon } from './sync-backups.js';

export const BACKUPS_BUTTON_LABEL = 'Backups…';
export const SHOW_BACKUPS_FOLDER_LABEL = 'Show Backups Folder';

/** Each kind in plain words. */
export const BACKUP_KIND_TITLES: Readonly<Record<BackupItemKind, string>> = {
  'local-db-snapshot': 'Local database snapshot',
  'local-files': 'Local files archive',
  'remote-db': 'Remote database copy',
  'remote-files': 'Remote files copy',
};

const KIND_ICONS: Readonly<Record<BackupItemKind, BackupIcon>> = {
  'local-db-snapshot': 'database',
  'local-files': 'archive',
  'remote-db': 'database',
  'remote-files': 'folder',
};

/** A name-only item (core's `verified: false`): only its name says it is a backup of this site. */
export const BACKUP_NAME_ONLY_LABEL = 'Not in this site’s sync history';
/** A snapshot the user took (core's `userMade`): cleanup never removes it. */
export const BACKUP_YOURS_LABEL = 'Yours';

export type BackupFlag = 'yours' | 'name-only' | 'missing' | 'removed' | 'unknown';

export interface BackupFlagView {
  flag: BackupFlag;
  label: string;
  /** Hover text: what it means. */
  hint: string;
}

/** How a row reads: `removed` is a missing item Navette's cleanup removed (core's `removedAt`). */
export type BackupRowState = 'present' | 'missing' | 'removed' | 'unknown';

export interface BackupListRow {
  /** Core's item id: what Reveal (and later Restore, Delete) send. */
  id: string;
  kind: BackupItemKind;
  icon: BackupIcon;
  /** The kind in plain words. */
  title: string;
  /** The environment and direction in words: "Before a pull from Staging", "Before a restore". */
  context: string;
  /** Hover text of the context: the history's description, or where the environment's name comes from. */
  contextHint?: string;
  /** The file or folder's name, or the snapshot's. */
  name?: string;
  /** Hover text of the name: the full path, or how to restore the snapshot by hand. */
  nameHint?: string;
  /** ISO time. */
  at: string;
  /** Bytes on disk; absent when it is not there or could not be read. */
  sizeBytes?: number;
  state: BackupRowState;
  removedAt?: string;
  /** What is not normal about it, as text (none for a backup of a sync that is there). */
  flags: BackupFlagView[];
  /** A file or folder that is there: Reveal in Finder (main checks it again). */
  reveal: boolean;
}

/** `Dec 1, 2026` (en-US, like the renderer's shortDate). */
function day(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? iso : new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

const capitalize = (s: string): string => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/** The last part of a path (a folder's trailing slash left out). */
function baseName(p: string): string {
  const trimmed = p.replace(/\/+$/, '');
  return trimmed.slice(trimmed.lastIndexOf('/') + 1) || trimmed;
}

/** The environment as shown: its current name when the history's id still names one, else the name recorded. */
function envLabel(item: BackupItem, envNames: Readonly<Record<string, string>>): string | undefined {
  const current = item.envId !== undefined ? envNames[item.envId] : undefined;
  if (current) return capitalize(current);
  if (item.envName === undefined) return undefined;
  // From the file name: the sanitised name as written (it may match no environment); never dressed up as one.
  return item.envNameSource === 'file-name' ? item.envName : capitalize(item.envName);
}

/** What the backup was taken before, from its direction, else from the name Navette gave it. */
function contextOf(item: BackupItem, env: string | undefined): string {
  if (item.direction === 'pull') return env ? `Before a pull from ${env}` : 'Before a pull';
  if (item.direction === 'push') return env ? `Before a push to ${env}` : 'Before a push';
  const name = item.name ?? item.id;
  if (/-pre-restore(?:-files\.tar\.gz)?$/.test(name)) return 'Before a restore';
  if (/-pre-import$/.test(name)) return 'Before a database import';
  if (/^navette-php-/.test(name)) return 'Before a PHP change';
  if (/^navette-database-/.test(name)) return 'Before a database change';
  if (/^navette-url-/.test(name)) return 'Before a local URL change';
  if (item.userMade) return 'Taken on request';
  return 'Not from a pull or push';
}

function flagsOf(item: BackupItem): BackupFlagView[] {
  const flags: BackupFlagView[] = [];
  const snapshot = item.kind === 'local-db-snapshot';
  if (item.state === 'missing' && item.removedAt !== undefined) {
    flags.push({ flag: 'removed', label: 'Removed', hint: `Removed by cleanup on ${day(item.removedAt)}. The sync history keeps its record.` });
  } else if (item.state === 'missing') {
    flags.push({
      flag: 'missing',
      label: 'Missing',
      hint: snapshot ? 'No longer among the site’s database snapshots: it was deleted.' : 'No longer in Navette’s backups folder: it was moved or deleted.',
    });
  } else if (item.state === 'unknown') {
    flags.push({ flag: 'unknown', label: 'Unknown', hint: 'Could not be checked: the site’s database snapshots could not be listed. It may still exist.' });
  }
  if (item.userMade) {
    flags.push({ flag: 'yours', label: BACKUP_YOURS_LABEL, hint: 'A snapshot you took (Take Snapshot or navette db snapshot): cleanup never removes it.' });
  } else if (!item.verified) {
    flags.push({
      flag: 'name-only',
      label: BACKUP_NAME_ONLY_LABEL,
      hint: 'Only its name says it’s a backup of this site: a leftover of an interrupted run, a lost history line, or a backup of an earlier site with the same name.',
    });
  }
  return flags;
}

function rowOf(item: BackupItem, envNames: Readonly<Record<string, string>>): BackupListRow {
  const env = envLabel(item, envNames);
  const contextHint =
    item.envNameSource === 'file-name'
      ? `The environment is read from the file name (${item.envName}): it may not be one of this site’s environments.`
      : item.description;
  const name = item.path !== undefined ? baseName(item.path) : item.name;
  const nameHint = item.path ?? (item.name !== undefined ? `DDEV snapshot: ddev snapshot restore ${item.name}` : undefined);
  const state: BackupRowState = item.state === 'missing' && item.removedAt !== undefined ? 'removed' : item.state;
  return {
    id: item.id,
    kind: item.kind,
    icon: KIND_ICONS[item.kind],
    title: BACKUP_KIND_TITLES[item.kind],
    context: contextOf(item, env),
    ...(contextHint !== undefined ? { contextHint } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(nameHint !== undefined ? { nameHint } : {}),
    at: item.at,
    ...(item.state === 'present' && item.sizeBytes !== undefined ? { sizeBytes: item.sizeBytes } : {}),
    state,
    ...(state === 'removed' && item.removedAt !== undefined ? { removedAt: item.removedAt } : {}),
    flags: flagsOf(item),
    reveal: item.state === 'present' && item.path !== undefined,
  };
}

const time = (iso: string): number => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
};

/** One row per item, newest first (core's order; kept whatever order arrives), with `envNames` (id → current name). */
export function backupListRows(inv: Pick<BackupInventory, 'items'>, envNames: Readonly<Record<string, string>> = {}): BackupListRow[] {
  return inv.items
    .map((item, i) => ({ item, i }))
    .sort((a, b) => time(b.item.at) - time(a.item.at) || (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : a.i - b.i))
    .map(({ item }) => rowOf(item, envNames));
}

/** What the card and the sheet's header say: how many, their total on this Mac, the newest, how many are missing. */
export function backupsSummary(inv: Pick<BackupInventory, 'items' | 'totalBytes'>): { count: number; totalBytes: number; newestAt?: string; missing: number } {
  const newest = inv.items.reduce<string | undefined>((max, i) => (max === undefined || time(i.at) > time(max) ? i.at : max), undefined);
  return {
    count: inv.items.length,
    totalBytes: inv.totalBytes,
    ...(newest !== undefined ? { newestAt: newest } : {}),
    // Gone unexpectedly: what Navette's cleanup removed is not counted (it reads "removed").
    missing: inv.items.filter((i) => i.state === 'missing' && i.removedAt === undefined).length,
  };
}

/** Core's warning when the snapshots could not be listed, or were not asked for: the note below says it in plain words. */
const SNAPSHOT_WARNING = /^Local database snapshots /;

/** Why the list may lack snapshots, in plain words (none when they were listed). */
export function snapshotsNote(inv: Pick<BackupInventory, 'snapshots' | 'snapshotsErrorCode'>): string | undefined {
  if (inv.snapshots === 'unreachable') {
    const why = inv.snapshotsErrorCode === 'SITE_ROOT_MISSING' ? ': the site folder was not found' : '';
    return `The local database snapshots could not be listed${why}. Those the sync history names are shown as Unknown: they may still exist.`;
  }
  if (inv.snapshots === 'not-listed') return 'The local database snapshots are not listed here.';
  return undefined;
}

/** Core's other warnings (what was left out of the list and why), the snapshot listing's own left to snapshotsNote. */
export function inventoryNotes(inv: Pick<BackupInventory, 'snapshots' | 'warnings'>): string[] {
  return (inv.warnings ?? []).filter((w) => inv.snapshots === 'listed' || !SNAPSHOT_WARNING.test(w));
}

/**
 * The jobs after which the site's list is read again (the renderer's job-finished handling): a pull or push (its
 * backups), a database export, import or snapshot (T147: a snapshot first), a runtime change (a snapshot first), and
 * the backups' own jobs (restore, cleanup: T133/T134).
 */
export function backupsRefreshAfter(kind: string): boolean {
  return kind === 'sync.pull' || kind === 'sync.push' || kind.startsWith('db.') || kind === 'site.runtime' || kind.startsWith('backup.');
}
