/*
 * Backups inventory (contract backups-inventory, T131): what a site's backups folder and its local
 * database snapshots hold, matched with the sync history entries that wrote them.
 */
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import type { Dirent, Stats } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { NavetteError } from '../errors.js';
import type { DbSnapshotInfo, RuntimeProvider } from '../runtime/types.js';
import type { Site } from '../types/index.js';
import { isNotFound, treeBytes } from '../util/fs.js';
import { isPathInside } from '../util/paths.js';
import { backupsDir, historyFile, readSyncHistory, readSyncHistoryBySlug } from './history.js';
import { readRemovedLog } from './removed-log.js';
import { SyncHistoryEntrySchema } from './types.js';
import type { SyncHistoryEntry } from './types.js';

/** The `SyncBackup` kinds that are inventory items (WP Engine backup points are not: they live on WP Engine). */
export const BACKUP_ITEM_KINDS = ['local-files', 'local-db-snapshot', 'remote-db', 'remote-files'] as const;
export type BackupItemKind = (typeof BACKUP_ITEM_KINDS)[number];

export const BackupItemSchema = z.object({
  /** Stable: the path relative to the site's backups folder, or `snapshot:<name>`. */
  id: z.string(),
  kind: z.enum(BACKUP_ITEM_KINDS),
  /** ISO time: the history entry's startedAt, else parsed from the file or snapshot name (else the listing / file time). */
  at: z.string(),
  /**
   * The environment's name, from the source `envNameSource` says. From the file name it is the sanitised
   * form (characters outside `A-Za-z0-9._-` became `_`): it may equal no current environment name, or
   * another one's. Only `envId` identifies an environment.
   */
  envName: z.string().optional(),
  /**
   * Present exactly when `envName` is: `history` (the name the sync history entry recorded) or
   * `file-name` (parsed from the backup's file name, sanitised; never resolved to an `envId`).
   */
  envNameSource: z.enum(['history', 'file-name']).optional(),
  /** From the history entry only: never guessed from a file name (names are not unique, environments are re-created). */
  envId: z.string().optional(),
  direction: z.enum(['pull', 'push']).optional(),
  /** Absolute, file kinds only; always inside backupsDir(dataDir, site.slug). */
  path: z.string().optional(),
  /** local-db-snapshot: the snapshot name. */
  name: z.string().optional(),
  /**
   * Bytes on disk (a folder: recursive sum). Absent when missing or unknown, when it can't be read, and
   * for what the history names that is not a regular backup file or folder (a symlink is never followed).
   */
  sizeBytes: z.number().int().nonnegative().optional(),
  /**
   * `present`: on disk. `missing`: the history names it, it is gone. `unknown` (T170): a snapshot the
   * history names while the snapshots could not be listed (inventory `snapshots: 'unreachable'`, e.g.
   * the site folder is gone): it may still exist; never in `totalBytes`, neither present nor missing.
   */
  state: z.enum(['present', 'missing', 'unknown']),
  /**
   * T134: a `missing` item Navette removed (prune or delete, recorded in the backups folder's
   * `.navette-removed.jsonl`): when. The history entry keeps its record; the item reads "removed".
   */
  removedAt: z.string().optional(),
  /**
   * True when a sync history entry of this site names the item and what is there is what the entry
   * says (T170): its snapshot name, or at its path, read without following a symlink, a regular file
   * (`local-files`, `remote-db`) or a folder (`remote-files`) directly in the backups folder, whose name
   * is that kind's. Missing and unknown items the history names always are. False ("name only"): only
   * its name says it is a backup of this site: a leftover of an older run or a hard kill, a lost history
   * line, a snapshot taken outside a sync (`navette db snapshot`, a runtime change), or a history path
   * that holds something else (then without any history field, and a warning). A name-only file may
   * also belong to an earlier site that had the same slug. Restore and cleanup must ask before using a
   * name-only item.
   */
  verified: z.boolean(),
  /**
   * T175: a snapshot the user asked for (`navette db snapshot`'s default name, the app's Take Snapshot:
   * `navette-<yyyymmddhhmmss>`), no history entry naming it. Listed (it can be restored) but the user's
   * own: never pruned, never swept by `PruneRule.all`, never deleted by `deleteBackup`.
   */
  userMade: z.literal(true).optional(),
  /** SyncHistoryEntry.id when matched. */
  historyEntryId: z.string().optional(),
  /** From the history entry. */
  description: z.string().optional(),
});
export type BackupItem = z.infer<typeof BackupItemSchema>;

export const BackupInventorySchema = z.object({
  siteId: z.string(),
  /** Sum of `sizeBytes` of the present items (missing and unknown ones count for nothing). */
  totalBytes: z.number().int().nonnegative(),
  /** Newest first. */
  items: z.array(BackupItemSchema),
  /**
   * The local database snapshots (T170): `listed` (read through the runtime), `not-listed` (no runtime
   * was given: no snapshot items), `unreachable` (listing failed, e.g. the site folder is gone: the
   * snapshots the history names are items with state `unknown`, with a warning).
   */
  snapshots: z.enum(['listed', 'not-listed', 'unreachable']),
  /** With `unreachable`: the NavetteError code of the failure when it has one (e.g. SITE_ROOT_MISSING). */
  snapshotsErrorCode: z.string().optional(),
  warnings: z.array(z.string()).optional(),
});
export type BackupInventory = z.infer<typeof BackupInventorySchema>;

/**
 * Every snapshot Navette takes starts with this: pre-pull, runtime change, `navette db snapshot`'s default name.
 * A prefix only (T175): DDEV names a project's own snapshots `<project>_<timestamp>`, so a site whose slug
 * starts with `navette-` has user snapshots with it too. Recognise Navette's with snapshotNameOrigin.
 */
export const NAVETTE_SNAPSHOT_PREFIX = 'navette-';

/** The snapshots Navette takes by itself, by the names it writes (T175). */
const AUTO_SNAPSHOT_NAMES: readonly RegExp[] = [
  /^navette-\d{8}T\d{6}Z-pre-(?:pull|restore)$/, // a pull's and a restore's backup of the database (sync engine, restore)
  /^navette-(?:php|database|url)-\d{14}-[0-9a-f]{4}$/, // a runtime change (runtime/ddev/edits)
  /^navette-\d{14}-pre-import$/, // the app's database import, first
];
/** `navette db snapshot`'s default name and the app's Take Snapshot: a snapshot the user asked for. */
const USER_SNAPSHOT_NAME = /^navette-\d{14}$/;

/**
 * T175: whose snapshot `name` is, by the names Navette writes: `navette` (taken by Navette itself: a pull's,
 * a restore's, a runtime change's, before an import), `user` (`navette db snapshot`'s default name, the app's
 * Take Snapshot), else undefined (DDEV's own, any other name). A snapshot a sync history entry names is
 * Navette's whatever its name.
 */
export function snapshotNameOrigin(name: string): 'navette' | 'user' | undefined {
  if (AUTO_SNAPSHOT_NAMES.some((re) => re.test(name))) return 'navette';
  return USER_SNAPSHOT_NAME.test(name) ? 'user' : undefined;
}

/**
 * Whose backups (T134): a registry site, or `{ slug }` for a site no longer in the registry (its backups
 * folder and the history entries that carry its slug remain).
 */
export type BackupTarget = Site | { slug: string };

export interface ListSiteBackupsOptions {
  /** Lists the local DB snapshots (`localTarget(site).listSnapshots()`). Without it: no snapshot items, one warning. */
  runtime?: Pick<RuntimeProvider, 'localTarget'>;
}

/** How the sync engine names what it writes in the backups folder (`backupBaseName` + suffix). */
const FILE_RULES: readonly { suffix: string; folder: boolean; kind: BackupItemKind; direction?: 'pull' | 'push' }[] = [
  { suffix: '-pre-pull-files.tar.gz', folder: false, kind: 'local-files', direction: 'pull' },
  // T133: a restore's backup of the local files it overwrites (`<ts>-local-pre-restore-files.tar.gz`): no direction, no environment
  { suffix: '-pre-restore-files.tar.gz', folder: false, kind: 'local-files' },
  { suffix: '-pre-push.sql.gz', folder: false, kind: 'remote-db', direction: 'push' },
  { suffix: '-pre-push-files', folder: true, kind: 'remote-files', direction: 'push' },
  // T136: a remote restore's backups of the remote (`<ts>-<env>-pre-restore.sql.gz`, `<ts>-<env>-pre-restore-files/`): no direction
  { suffix: '-pre-restore.sql.gz', folder: false, kind: 'remote-db' },
  { suffix: '-pre-restore-files', folder: true, kind: 'remote-files' },
];

/** `fileTimestamp` (20261207T125959Z) then the environment's safe name. */
const STAMPED_PREFIX = /^(\d{8}T\d{6}Z)-(.+)$/;

/** A compact UTC timestamp, 20261207T125959Z (fileTimestamp) or 20261207125959, as ISO; undefined when not a real time. */
function compactUtc(s: string): string | undefined {
  const m = /(?<!\d)(\d{4})(\d{2})(\d{2})T?(\d{2})(\d{2})(\d{2})Z?(?!\d)/.exec(s);
  if (!m) return undefined;
  const [y, mo, d, h, mi, se] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, se));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d || t.getUTCHours() !== h || t.getUTCMinutes() !== mi || t.getUTCSeconds() !== se) {
    return undefined;
  }
  return t.toISOString();
}

function classify(name: string, folder: boolean): { kind: BackupItemKind; direction?: 'pull' | 'push'; at?: string; envName?: string } | undefined {
  const rule = FILE_RULES.find((r) => r.folder === folder && name.endsWith(r.suffix) && name.length > r.suffix.length);
  if (!rule) return undefined;
  const m = STAMPED_PREFIX.exec(name.slice(0, -rule.suffix.length));
  const at = m ? compactUtc(m[1]!) : undefined;
  return { kind: rule.kind, ...(rule.direction ? { direction: rule.direction } : {}), ...(at ? { at } : {}), ...(m && rule.direction ? { envName: m[2]! } : {}) };
}

/**
 * T134: the kind of an entry directly in a backups folder, classified by name as the inventory does
 * (a dot name, and a name of no backup kind: undefined).
 */
export function backupEntryKind(name: string, folder: boolean): BackupItemKind | undefined {
  return name.startsWith('.') ? undefined : classify(name, folder)?.kind;
}

const isItemKind = (k: string): k is BackupItemKind => (BACKUP_ITEM_KINDS as readonly string[]).includes(k);
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split('\n')[0] ?? '';

/** What a history entry says about one of its backups. */
interface HistoryRef {
  at: string;
  envName: string;
  envId: string;
  /** Absent for a restore entry (T133): its pre-restore backups have no direction. */
  direction?: 'pull' | 'push';
  historyEntryId: string;
  description: string;
  kind: BackupItemKind;
}

/**
 * An item, its keys always in the same order (the JSON reads the same for every item). With a
 * history entry, its time, environment, direction and description win over the name's, and it is
 * verified; without one, the environment is the file name's (never resolved to an envId).
 */
function item(f: Omit<BackupItem, 'envId' | 'envNameSource' | 'verified' | 'historyEntryId' | 'description'>, ref?: HistoryRef): BackupItem {
  // T175: a snapshot the user asked for, unless a history entry names it
  const userMade = f.userMade === true && ref === undefined;
  const envName = ref ? ref.envName : f.envName;
  const direction = ref?.direction ?? f.direction;
  return {
    id: f.id,
    kind: ref?.kind ?? f.kind,
    at: ref?.at ?? f.at,
    ...(envName !== undefined ? { envName, envNameSource: ref ? ('history' as const) : ('file-name' as const) } : {}),
    ...(ref ? { envId: ref.envId } : {}),
    ...(direction !== undefined ? { direction } : {}),
    ...(f.path !== undefined ? { path: f.path } : {}),
    ...(f.name !== undefined ? { name: f.name } : {}),
    ...(f.sizeBytes !== undefined && f.state === 'present' ? { sizeBytes: f.sizeBytes } : {}),
    state: f.state,
    ...(f.removedAt !== undefined && f.state === 'missing' ? { removedAt: f.removedAt } : {}),
    verified: ref !== undefined,
    ...(userMade ? { userMade: true as const } : {}),
    ...(ref ? { historyEntryId: ref.historyEntryId, description: ref.description } : {}),
  };
}

/** A name as a default macOS disk compares it: case and Unicode form folded (in doubt, the same name). */
const fold = (s: string): string => s.normalize('NFC').toLowerCase();

/** Ids by their folded form. */
function byFold(ids: Iterable<string>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const id of ids) out.set(fold(id), [...(out.get(fold(id)) ?? []), id]);
  return out;
}

/** What the sync history of the other site ids says about this site's unmatched files. */
interface ForeignCheck {
  /** Named by another site id's history: that site's (removed, its slug reused). */
  foreign: Set<string>;
  /** Possibly named by a line that does not parse: in doubt, not this site's. */
  doubtful: Set<string>;
  /** A history file (or the history folder) could not be read: any unmatched file may be another site's. */
  unreadable: boolean;
}

/**
 * Which of `ids` (names directly in `root`, this slug's backups folder) the sync history of another site
 * id names: each `<dataDir>/history/*.jsonl` but this site's. A history path matches by its place in a
 * backups folder (`backups/<slug>/<name>`, names folded), never by the absolute path: another spelling of
 * the data folder (a symlink, another case) still matches. That can only leave out more, never verify
 * more. Only the lines that may name one of `ids` are parsed (a substring test first; a line with a JSON
 * escape always is), and reading stops once every id is found. Never throws: an unreadable file sets
 * `unreadable`, a line that may name an id but does not parse makes that id doubtful.
 */
async function otherSitesBackupNames(dataDir: string, owner: { siteId: string } | { slug: string }, root: string, ids: readonly string[]): Promise<ForeignCheck> {
  const out: ForeignCheck = { foreign: new Set(), doubtful: new Set(), unreadable: false };
  const wanted = byFold(ids);
  const slug = fold(path.basename(root));
  // T134: a removed site (by slug) owns every entry that carries its slug, in any history file.
  const isOwn = (e: SyncHistoryEntry): boolean => ('siteId' in owner ? e.siteId === owner.siteId : e.siteSlug === owner.slug);
  const dir = path.join(dataDir, 'history');
  const own = 'siteId' in owner ? path.resolve(historyFile(dataDir, owner.siteId)) : undefined;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if (!isNotFound(err)) out.unreadable = true;
    return out;
  }
  for (const n of names.sort()) {
    const file = path.resolve(dir, n);
    if (!n.endsWith('.jsonl') || file === own) continue;
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (err) {
      if (!isNotFound(err)) out.unreadable = true;
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const folded = fold(line);
      const named = [...wanted].filter(([name]) => folded.includes(name)).flatMap(([, same]) => same);
      if (named.length === 0 && !line.includes('\\')) continue;
      let entry: SyncHistoryEntry | undefined;
      try {
        const parsed = SyncHistoryEntrySchema.safeParse(JSON.parse(line));
        if (parsed.success) entry = parsed.data;
      } catch {
        // a corrupt line: below
      }
      if (!entry) {
        for (const id of named) out.doubtful.add(id);
        continue;
      }
      if (isOwn(entry)) continue;
      for (const b of entry.backups) {
        if (!b.path) continue;
        const abs = path.resolve(b.path);
        const parent = path.dirname(abs);
        if (fold(path.basename(parent)) !== slug || fold(path.basename(path.dirname(parent))) !== 'backups') continue;
        for (const id of wanted.get(fold(path.basename(abs))) ?? []) out.foreign.add(id);
      }
      if (out.foreign.size === ids.length) return out;
    }
  }
  return out;
}

/** The type on disk of a regular backup of `kind`: a folder for `remote-files`, a regular file for the others. */
const holdsKind = (st: Stats, kind: BackupItemKind): boolean => (kind === 'remote-files' ? st.isDirectory() : st.isFile());

/**
 * A site's backups, newest first: the files the sync engine wrote in backupsDir(dataDir, site.slug)
 * (pre-pull files archive, pre-push SQL dump, pre-push files folder) and Navette's own local DB
 * snapshots (T175: by the names Navette writes, see snapshotNameOrigin, or named by the history; the
 * user's `navette db snapshot` ones `userMade`), each matched with the sync history entry that names it. A backup the
 * history names whose file or snapshot is gone is `missing`; a file or snapshot with no history entry
 * is listed name-only (`verified: false`, no `historyEntryId`), unless another site id's history names
 * that file (a removed site whose slug was reused): then it is left out, with one warning; when another
 * site id's history can't be read, the unmatched files are left out too (one warning). A history path
 * that holds something else than the history says (a symlink, another type, not directly in the folder,
 * a name of another kind) is listed name-only, with one warning. Snapshots are listed only through
 * `opts.runtime` (never starts the site): without one there are no snapshot items (`snapshots:
 * 'not-listed'`); when listing fails (e.g. the site folder is gone) the snapshots the history names are
 * `unknown` (`snapshots: 'unreachable'`); one warning either way. Read-only.
 *
 * T134: `target` may be `{ slug }`, a site no longer in the registry: its items are verified by the
 * history entries (any history file) that carry that slug, `siteId` is the id the newest one carries,
 * and there are no snapshot items. A history-named item Navette removed is `missing` with `removedAt`.
 */
export async function listSiteBackups(dataDir: string, target: BackupTarget, opts: ListSiteBackupsOptions = {}): Promise<BackupInventory> {
  // T134: `{ slug }` is a removed site: its history is the entries that carry its slug, no snapshots.
  const site = 'id' in target ? target : undefined;
  const root = path.resolve(backupsDir(dataDir, target.slug));
  const warnings: string[] = [];
  const items = new Map<string, BackupItem>();
  const removed = await readRemovedLog(root);

  // 1. What the backups folder holds, classified by name
  let entries: Dirent[] = [];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (err) {
    if (!isNotFound(err)) warnings.push(`Could not read the backups folder ${root}: ${errText(err)}`);
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || !(e.isFile() || e.isDirectory())) continue;
    const c = classify(e.name, e.isDirectory());
    if (!c) continue;
    const full = path.join(root, e.name);
    let mtime: Date;
    let sizeBytes: number | undefined;
    try {
      const st = await lstat(full);
      mtime = st.mtime;
      sizeBytes = e.isDirectory() ? await treeBytes(full) : st.size;
    } catch (err) {
      if (isNotFound(err)) continue; // removed while listing: the history pass reports it if it names it
      mtime = new Date(0);
    }
    items.set(e.name, item({ id: e.name, kind: c.kind, at: c.at ?? mtime.toISOString(), envName: c.envName, direction: c.direction, path: full, sizeBytes, state: 'present' }));
  }
  const scanned = byFold(items.keys());
  /** The scanned entry that is the file at `id` spelled another way (case, Unicode form), on a disk that does not tell them apart. */
  const scannedTwin = async (id: string, st: Stats): Promise<BackupItem | undefined> => {
    for (const other of scanned.get(fold(id)) ?? []) {
      if (other === id) continue;
      const o = await lstat(path.join(root, other)).catch(() => undefined);
      if (o && o.ino === st.ino && o.dev === st.dev) return items.get(other);
    }
    return undefined;
  };

  // 2. What the sync history says it backed up (newest entry first: the newest one naming a backup wins)
  let history: SyncHistoryEntry[];
  if (site) history = await readSyncHistory(dataDir, site.id);
  else {
    const bySlug = await readSyncHistoryBySlug(dataDir, target.slug);
    history = bySlug.entries;
    if (bySlug.unreadable > 0) warnings.push(`${bySlug.unreadable} sync history file(s) could not be read: their backups are not verified`);
  }
  const snapshotRefs = new Map<string, HistoryRef>();
  /** Ids of the items this site's history names, whatever is there. */
  const matched = new Set<string>();
  let outside = 0;
  let notRegular = 0;
  // T172: the history may spell the data folder another way (a symlink, /tmp vs /private/tmp). Its folders
  // are compared by realpath (else as resolved); the file itself is never resolved, and every check below
  // (directly in the folder, its type, its name's kind) still decides `verified`.
  const realFolders = new Map<string, string>();
  const real = async (p: string): Promise<string> => {
    let r = realFolders.get(p);
    if (r === undefined) {
      r = await realpath(p).catch(() => p);
      realFolders.set(p, r);
    }
    return r;
  };
  const realRoot = await real(root);
  for (const entry of history) {
    for (const b of entry.backups) {
      if (!isItemKind(b.kind)) continue;
      const ref: HistoryRef = {
        at: entry.startedAt,
        envName: entry.envName,
        envId: entry.envId,
        ...(entry.kind === 'restore' ? {} : { direction: entry.direction }),
        historyEntryId: entry.id,
        description: b.description,
        kind: b.kind,
      };
      if (b.kind === 'local-db-snapshot') {
        if (b.name && !snapshotRefs.has(b.name)) snapshotRefs.set(b.name, ref);
        continue;
      }
      if (!b.path) continue;
      let abs = path.resolve(b.path);
      let id = path.relative(root, abs);
      if (id === '' || !isPathInside(abs, root)) {
        // Another spelling of this backups folder: the file named there, as this listing spells it.
        if (path.basename(abs) === '' || (await real(path.dirname(abs))) !== realRoot) {
          outside++;
          continue;
        }
        id = path.basename(abs);
        abs = path.join(root, id);
      }
      if (matched.has(id)) continue;
      matched.add(id);
      // The scan lists only regular files and folders directly in the folder, named as a backup kind.
      let target = items.get(id);
      let st: Stats | undefined;
      if (!target) {
        try {
          st = await lstat(abs); // a symlink is never followed
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT' || code === 'ENOTDIR') {
            items.set(id, item({ id, kind: ref.kind, at: ref.at, path: abs, state: 'missing', removedAt: removed.get(id) }, ref));
            continue;
          }
        }
        target = st && path.basename(id) === id ? await scannedTwin(id, st) : undefined;
        if (target) {
          if (matched.has(target.id)) continue; // a newer entry named it already
          matched.add(target.id);
        }
      }
      if (target) {
        if (target.kind === ref.kind) items.set(target.id, item(target, ref));
        else notRegular++;
        continue;
      }
      // Not in the scan (written since, or not a regular backup): the scan's checks, on the lstat.
      const base = path.basename(id);
      const c = classify(base, st?.isDirectory() ?? false);
      if (st && holdsKind(st, ref.kind) && base === id && c?.kind === ref.kind) {
        const sizeBytes = st.isDirectory() ? await treeBytes(abs).catch(() => undefined) : st.size;
        items.set(id, item({ id, kind: ref.kind, at: ref.at, path: abs, sizeBytes, state: 'present' }, ref));
        continue;
      }
      // Something else is there (or it can't be read): name-only, no history field, no size.
      notRegular++;
      const at = c?.at ?? compactUtc(base) ?? (st ? st.mtime : new Date(0)).toISOString();
      items.set(id, item({ id, kind: c?.kind ?? ref.kind, at, envName: c?.envName, direction: c?.direction, path: abs, state: 'present' }));
    }
  }
  if (outside > 0) warnings.push(`${outside} backup(s) named in the sync history are outside ${root}: not listed`);
  if (notRegular > 0) warnings.push(`${notRegular} backup(s) named in the sync history are not a regular backup file or folder: not verified`);

  // 2b. The folder is keyed by slug, the history by site id: a file this site's history does not name
  //     but another site id's does belongs to that site (removed, its slug reused). Not this site's.
  //     When the other histories can't all be read, an unmatched file may be another site's: not listed.
  const unmatched = [...items.values()].filter((i) => i.path !== undefined && !matched.has(i.id));
  if (unmatched.length > 0) {
    const check = await otherSitesBackupNames(
      dataDir,
      site ? { siteId: site.id } : { slug: target.slug },
      root,
      unmatched.map((i) => i.id),
    );
    let left = 0;
    let unsure = 0;
    for (const i of unmatched) {
      if (check.foreign.has(i.id)) left++;
      else if (check.unreadable || check.doubtful.has(i.id)) unsure++;
      else continue;
      items.delete(i.id);
    }
    if (left > 0) warnings.push(`${left} backup(s) in ${root} belong to another site (removed, same slug): not listed`);
    if (unsure > 0) warnings.push(`${unsure} unmatched backup(s) not listed: another site's sync history could not be read`);
  }

  // 3. Navette's local database snapshots
  let snapshots: BackupInventory['snapshots'] = 'not-listed';
  let snapshotsErrorCode: string | undefined;
  if (!site) {
    warnings.push(`Local database snapshots are not listed: ${target.slug} is not in the registry`);
  } else if (!opts.runtime) {
    warnings.push('Local database snapshots are not listed: no runtime to list them');
  } else {
    let listed: DbSnapshotInfo[] | undefined;
    try {
      listed = await opts.runtime.localTarget(site).listSnapshots();
      snapshots = 'listed';
    } catch (err) {
      snapshots = 'unreachable';
      if (err instanceof NavetteError) snapshotsErrorCode = err.code;
      warnings.push(`Local database snapshots could not be listed: ${errText(err)}`);
    }
    if (listed) {
      const names = new Set(listed.map((s) => s.name));
      for (const s of listed) {
        // T175: Navette's by the names it writes or by the history, never by the bare prefix
        const ref = snapshotRefs.get(s.name);
        const origin = ref ? 'navette' : snapshotNameOrigin(s.name);
        if (origin === undefined) continue;
        const at = s.at ?? compactUtc(s.name) ?? new Date(0).toISOString();
        const id = `snapshot:${s.name}`;
        const f = { id, kind: 'local-db-snapshot' as const, at, name: s.name, sizeBytes: s.sizeBytes, state: 'present' as const };
        items.set(id, item(origin === 'user' ? { ...f, userMade: true } : f, ref));
      }
      for (const [name, ref] of snapshotRefs) {
        if (names.has(name)) continue;
        const id = `snapshot:${name}`;
        items.set(id, item({ id, kind: 'local-db-snapshot', at: ref.at, name, state: 'missing', removedAt: removed.get(id) }, ref));
      }
    } else {
      // Not readable now (the site folder gone, maybe only moved): the snapshots the history names may still exist.
      for (const [name, ref] of snapshotRefs) {
        const id = `snapshot:${name}`;
        items.set(id, item({ id, kind: 'local-db-snapshot', at: ref.at, name, state: 'unknown' }, ref));
      }
    }
  }

  const list = [...items.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const totalBytes = list.reduce((sum, i) => sum + (i.state === 'present' ? (i.sizeBytes ?? 0) : 0), 0);
  return BackupInventorySchema.parse({
    // a removed site: the id its newest history entry carries ('' when none)
    siteId: site?.id ?? history[0]?.siteId ?? '',
    totalBytes,
    items: list,
    snapshots,
    ...(snapshotsErrorCode !== undefined ? { snapshotsErrorCode } : {}),
    ...(warnings.length ? { warnings } : {}),
  });
}
