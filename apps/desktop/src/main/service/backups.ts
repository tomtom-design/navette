/*
 * T141: a sync's backups as the renderer gets them, and where Reveal in Finder may look. Core records each backup of a
 * pull or push in its history entry (SyncHistoryEntry.backups): a file or folder under `<dataDir>/backups/<site>`, a
 * DDEV snapshot's name or a WP Engine backup point's id. The renderer names one by history entry id and index; main
 * reads the path from the history and reveals it only when its realpath is inside the realpath of `<dataDir>/backups`
 * (so neither `..` nor a symbolic link leads out, while a backups folder moved elsewhere behind a link still works).
 * T142: the Backups sheet names an item of core's inventory by its id; main finds it in a fresh inventory and reveals
 * it through the same guard, and Show Backups Folder shows `<dataDir>/backups/<slug>` through it too (nothing created).
 */
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { backupsDir, NavetteError } from '@navette/core';
import type { BackupItem, SyncHistoryEntry } from '@navette/core';
import { z } from 'zod';
import type { SyncBackupItem } from '../../shared/types.js';

export const BACKUP_NOT_FOUND = 'BACKUP_NOT_FOUND';
export const BACKUP_NOT_A_FILE = 'BACKUP_NOT_A_FILE';
export const BACKUP_MISSING = 'BACKUP_MISSING';
export const BACKUP_OUTSIDE_BACKUPS = 'BACKUP_OUTSIDE_BACKUPS';
/** T142: the site has no backups folder yet (Show Backups Folder creates none). */
export const BACKUP_FOLDER_MISSING = 'BACKUP_FOLDER_MISSING';

/** Upper bound of a backup index over IPC (core makes at most a handful per sync). */
export const BACKUP_INDEX_MAX = 63;

/** Longest backup description that crosses the bridge (a longer one is cut, T168). */
const DESCRIPTION_MAX = 2000;

/** What crosses the bridge for one backup (strict: core's fields and main's state, nothing else). */
export const SyncBackupItemSchema = z
  .object({
    kind: z.string().min(1).max(64),
    description: z.string().max(DESCRIPTION_MAX),
    path: z.string().min(1).max(4096).optional(),
    name: z.string().min(1).max(512).optional(),
    state: z.enum(['present', 'missing', 'elsewhere']).optional(),
  })
  .strict();

/** `<dataDir>/backups`: every site's backups folder is in it (core's backupsDir). */
export function backupsRoot(dataDir: string): string {
  return path.join(dataDir, 'backups');
}

/** `child` is strictly inside `parent` (both absolute and resolved): never `parent` itself. */
function strictlyInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

const realOrUndefined = (p: string): Promise<string | undefined> => realpath(p).catch(() => undefined);

export type BackupLocation = { state: 'present'; real: string } | { state: 'missing' } | { state: 'elsewhere' };

/**
 * Where a backup's recorded path is: `present` (its realpath inside the realpath of the backups folder), `missing`
 * (nothing there any more; the path itself points into the backups folder), or `elsewhere` (a relative path, or one
 * that is, or resolves, outside it).
 */
export async function locateBackup(dataDir: string, recorded: string): Promise<BackupLocation> {
  if (!path.isAbsolute(recorded)) return { state: 'elsewhere' };
  const root = path.resolve(backupsRoot(dataDir));
  const resolved = path.resolve(recorded);
  const [rootReal, real] = await Promise.all([realOrUndefined(root), realOrUndefined(resolved)]);
  if (real === undefined) {
    const inside = strictlyInside(resolved, root) || (rootReal !== undefined && strictlyInside(resolved, rootReal));
    return inside ? { state: 'missing' } : { state: 'elsewhere' };
  }
  return rootReal !== undefined && strictlyInside(real, rootReal) ? { state: 'present', real } : { state: 'elsewhere' };
}

/**
 * T168: a backup outside the bounds above (a hand-edited history, a kind or description from a later core) keeps its
 * place, since Reveal names backups by their index in core's array, as text only: its kind when valid (else `unknown`),
 * its description cut to the bound, no path or name. One odd backup never fails its site's whole history.
 */
function neutralised(b: SyncHistoryEntry['backups'][number]): SyncBackupItem {
  const kind = SyncBackupItemSchema.shape.kind.safeParse(b.kind).success ? b.kind : 'unknown';
  return { kind, description: String(b.description).slice(0, DESCRIPTION_MAX) };
}

/** An entry's backups for its history row, in core's order, each file or folder checked (absent when there are none). */
export async function backupItems(dataDir: string, backups: SyncHistoryEntry['backups']): Promise<SyncBackupItem[] | undefined> {
  if (backups.length === 0) return undefined;
  return Promise.all(
    backups.map(async (b) => {
      const item = {
        kind: b.kind,
        description: b.description,
        ...(b.path !== undefined ? { path: b.path, state: (await locateBackup(dataDir, b.path)).state } : {}),
        ...(b.name !== undefined ? { name: b.name } : {}),
      };
      const parsed = SyncBackupItemSchema.safeParse(item);
      return parsed.success ? parsed.data : neutralised(b);
    }),
  );
}

/** The real path Reveal in Finder may show for backup `index` of `entry`, or the reason it may not. */
export async function revealableBackup(dataDir: string, entry: SyncHistoryEntry | undefined, index: number): Promise<string> {
  const backup = entry?.backups[index];
  if (!backup) throw new NavetteError(BACKUP_NOT_FOUND, 'This backup is no longer in the sync history.');
  if (backup.path === undefined) {
    throw new NavetteError(BACKUP_NOT_A_FILE, `${backup.description} is not a file: there is nothing to show in Finder.`);
  }
  const where = await locateBackup(dataDir, backup.path);
  if (where.state === 'missing') throw new NavetteError(BACKUP_MISSING, `${path.basename(backup.path)} is no longer in Navette’s backups folder.`);
  if (where.state === 'elsewhere') {
    throw new NavetteError(BACKUP_OUTSIDE_BACKUPS, `${path.basename(backup.path)} is not in Navette’s backups folder: it is not shown in Finder.`);
  }
  return where.real;
}

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f]/;

/** Longest item id over IPC: core's ids are a name in the site's backups folder, or `snapshot:<name>`. */
export const BACKUP_ITEM_ID_MAX = 1024;

/**
 * T142: an item id from `backups.list` (core's BackupItem.id): never a path. An absolute path, a `..` part, an empty
 * string or a control character is refused at the boundary; main then looks the id up in a fresh inventory.
 */
export const BackupItemIdSchema = z
  .string()
  .min(1)
  .max(BACKUP_ITEM_ID_MAX)
  .refine((v) => !CONTROL_RE.test(v) && !path.isAbsolute(v) && !v.split('/').includes('..'), 'must be a backup id from backups.list, never a path');

/**
 * T142: the real path Reveal in Finder may show for an item of a fresh inventory (core's), or the reason it may not:
 * a file or folder core lists as there, whose realpath is inside the realpath of `<dataDir>/backups` (T141's guard).
 */
export async function revealableItem(dataDir: string, item: BackupItem | undefined): Promise<string> {
  if (!item) throw new NavetteError(BACKUP_NOT_FOUND, 'This backup is no longer in the site’s backups.');
  const label = item.path !== undefined ? path.basename(item.path) : (item.name ?? item.id);
  if (item.path === undefined) {
    throw new NavetteError(BACKUP_NOT_A_FILE, `${label} is a database snapshot of the site: there is nothing to show in Finder.`);
  }
  if (item.state !== 'present') throw new NavetteError(BACKUP_MISSING, `${label} is no longer in Navette’s backups folder.`);
  const where = await locateBackup(dataDir, item.path);
  if (where.state === 'missing') throw new NavetteError(BACKUP_MISSING, `${label} is no longer in Navette’s backups folder.`);
  if (where.state === 'elsewhere') throw new NavetteError(BACKUP_OUTSIDE_BACKUPS, `${label} is not in Navette’s backups folder: it is not shown in Finder.`);
  return where.real;
}

/**
 * T142: the real path of the site's backups folder (`<dataDir>/backups/<slug>`, core's backupsDir) for Show Backups
 * Folder, through T141's guard (a folder that is a link out of the backups folder is refused). Creates nothing.
 */
export async function siteBackupsFolder(dataDir: string, slug: string): Promise<string> {
  const where = await locateBackup(dataDir, path.resolve(backupsDir(dataDir, slug)));
  if (where.state === 'present') return where.real;
  if (where.state === 'missing') {
    throw new NavetteError(BACKUP_FOLDER_MISSING, 'This site has no backups folder yet: Navette makes it at the first pull or push that backs something up.');
  }
  throw new NavetteError(BACKUP_OUTSIDE_BACKUPS, 'This site’s backups folder is not in Navette’s backups folder: it is not shown in Finder.');
}
