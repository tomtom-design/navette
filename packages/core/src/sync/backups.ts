/*
 * Backups inventory (contract backups-inventory, T131): what a site's backups folder and its local
 * database snapshots hold, matched with the sync history entries that wrote them.
 */
import { lstat, readdir } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { DbSnapshotInfo, RuntimeProvider } from '../runtime/types.js';
import type { Site } from '../types/index.js';
import { isNotFound, treeBytes } from '../util/fs.js';
import { isPathInside } from '../util/paths.js';
import { backupsDir, historyFile, readSyncHistory, readSyncHistoryFile } from './history.js';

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
  /** Bytes on disk (a folder: recursive sum); absent when missing or unknown. */
  sizeBytes: z.number().int().nonnegative().optional(),
  state: z.enum(['present', 'missing']),
  /**
   * True when a sync history entry of this site names the item (its path, or its snapshot name);
   * missing items always are. False ("name only"): only its name says it is a backup of this site: a
   * leftover of an older run or a hard kill, a lost history line, or a snapshot taken outside a sync
   * (`navette db snapshot`, a runtime change). Restore and cleanup must ask before using a name-only item.
   */
  verified: z.boolean(),
  /** SyncHistoryEntry.id when matched. */
  historyEntryId: z.string().optional(),
  /** From the history entry. */
  description: z.string().optional(),
});
export type BackupItem = z.infer<typeof BackupItemSchema>;

export const BackupInventorySchema = z.object({
  siteId: z.string(),
  /** Sum of `sizeBytes` of the present items. */
  totalBytes: z.number().int().nonnegative(),
  /** Newest first. */
  items: z.array(BackupItemSchema),
  warnings: z.array(z.string()).optional(),
});
export type BackupInventory = z.infer<typeof BackupInventorySchema>;

/** Every snapshot Navette takes starts with this: pre-pull, runtime change, `navette db snapshot`'s default name. */
export const NAVETTE_SNAPSHOT_PREFIX = 'navette-';

export interface ListSiteBackupsOptions {
  /** Lists the local DB snapshots (`localTarget(site).listSnapshots()`). Without it: no snapshot items, one warning. */
  runtime?: Pick<RuntimeProvider, 'localTarget'>;
}

/** How the sync engine names what it writes in the backups folder (`backupBaseName` + suffix). */
const FILE_RULES: readonly { suffix: string; folder: boolean; kind: BackupItemKind; direction: 'pull' | 'push' }[] = [
  { suffix: '-pre-pull-files.tar.gz', folder: false, kind: 'local-files', direction: 'pull' },
  { suffix: '-pre-push.sql.gz', folder: false, kind: 'remote-db', direction: 'push' },
  { suffix: '-pre-push-files', folder: true, kind: 'remote-files', direction: 'push' },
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

function classify(name: string, folder: boolean): { kind: BackupItemKind; direction: 'pull' | 'push'; at?: string; envName?: string } | undefined {
  const rule = FILE_RULES.find((r) => r.folder === folder && name.endsWith(r.suffix) && name.length > r.suffix.length);
  if (!rule) return undefined;
  const m = STAMPED_PREFIX.exec(name.slice(0, -rule.suffix.length));
  const at = m ? compactUtc(m[1]!) : undefined;
  return { kind: rule.kind, direction: rule.direction, ...(at ? { at } : {}), ...(m ? { envName: m[2]! } : {}) };
}

const isItemKind = (k: string): k is BackupItemKind => (BACKUP_ITEM_KINDS as readonly string[]).includes(k);
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split('\n')[0] ?? '';

/** What a history entry says about one of its backups. */
interface HistoryRef {
  at: string;
  envName: string;
  envId: string;
  direction: 'pull' | 'push';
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
    verified: ref !== undefined,
    ...(ref ? { historyEntryId: ref.historyEntryId, description: ref.description } : {}),
  };
}

/**
 * Absolute backup paths named by the sync history of every other site id: each `<dataDir>/history/*.jsonl`
 * but this site's, read like readSyncHistory (corrupt lines skipped).
 */
async function otherSitesBackupPaths(dataDir: string, siteId: string): Promise<Set<string>> {
  const own = path.resolve(historyFile(dataDir, siteId));
  const dir = path.dirname(own);
  const paths = new Set<string>();
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if (isNotFound(err)) return paths;
    throw err;
  }
  for (const n of names.sort()) {
    const file = path.join(dir, n);
    if (!n.endsWith('.jsonl') || file === own) continue;
    for (const entry of await readSyncHistoryFile(file)) {
      if (entry.siteId === siteId) continue;
      for (const b of entry.backups) if (b.path) paths.add(path.resolve(b.path));
    }
  }
  return paths;
}

/** Size of a backup the history names but the folder scan did not list: missing when gone, size unknown when unreadable. */
async function probe(p: string): Promise<{ state: 'present' | 'missing'; sizeBytes?: number }> {
  try {
    return { state: 'present', sizeBytes: await treeBytes(p) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? { state: 'missing' } : { state: 'present' };
  }
}

/**
 * A site's backups, newest first: the files the sync engine wrote in backupsDir(dataDir, site.slug)
 * (pre-pull files archive, pre-push SQL dump, pre-push files folder) and Navette's own local DB
 * snapshots (`navette-*`), each matched with the sync history entry that names it. A backup the
 * history names whose file or snapshot is gone is `missing`; a file or snapshot with no history entry
 * is listed name-only (`verified: false`, no `historyEntryId`), unless another site id's history names
 * that file (a removed site whose slug was reused): then it is left out, with one warning. Snapshots
 * are listed only through `opts.runtime` (never starts the site); without one, or when listing fails
 * (e.g. the site folder is gone), there are no snapshot items and one warning. Read-only.
 */
export async function listSiteBackups(dataDir: string, site: Site, opts: ListSiteBackupsOptions = {}): Promise<BackupInventory> {
  const root = path.resolve(backupsDir(dataDir, site.slug));
  const warnings: string[] = [];
  const items = new Map<string, BackupItem>();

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

  // 2. What the sync history says it backed up (newest entry first: the newest one naming a backup wins)
  const history = await readSyncHistory(dataDir, site.id);
  const snapshotRefs = new Map<string, HistoryRef>();
  const matched = new Set<string>();
  let outside = 0;
  for (const entry of history) {
    for (const b of entry.backups) {
      if (!isItemKind(b.kind)) continue;
      const ref: HistoryRef = {
        at: entry.startedAt,
        envName: entry.envName,
        envId: entry.envId,
        direction: entry.direction,
        historyEntryId: entry.id,
        description: b.description,
        kind: b.kind,
      };
      if (b.kind === 'local-db-snapshot') {
        if (b.name && !snapshotRefs.has(b.name)) snapshotRefs.set(b.name, ref);
        continue;
      }
      if (!b.path) continue;
      const abs = path.resolve(b.path);
      const id = path.relative(root, abs);
      if (id === '' || !isPathInside(abs, root)) {
        outside++;
        continue;
      }
      if (matched.has(id)) continue;
      matched.add(id);
      const found = items.get(id);
      if (found) {
        items.set(id, item(found, ref));
      } else {
        const p = await probe(abs);
        items.set(id, item({ id, kind: ref.kind, at: ref.at, path: abs, ...p }, ref));
      }
    }
  }
  if (outside > 0) warnings.push(`${outside} backup(s) named in the sync history are outside ${root}: not listed`);

  // 2b. The folder is keyed by slug, the history by site id: a file this site's history does not name
  //     but another site id's does belongs to that site (removed, its slug reused). Not this site's.
  const unmatched = [...items.values()].filter((i) => !i.verified && i.path !== undefined);
  if (unmatched.length > 0) {
    let foreign: Set<string> | undefined;
    try {
      foreign = await otherSitesBackupPaths(dataDir, site.id);
    } catch (err) {
      warnings.push(`Could not read the other sites' sync history: ${errText(err)}`);
    }
    let left = 0;
    for (const i of unmatched) {
      if (!foreign?.has(i.path!)) continue;
      items.delete(i.id);
      left++;
    }
    if (left > 0) warnings.push(`${left} backup(s) in ${root} belong to another site (removed, same slug): not listed`);
  }

  // 3. Navette's local database snapshots
  if (!opts.runtime) {
    warnings.push('Local database snapshots are not listed: no runtime to list them');
  } else {
    let listed: DbSnapshotInfo[] | undefined;
    try {
      listed = await opts.runtime.localTarget(site).listSnapshots();
    } catch (err) {
      warnings.push(`Local database snapshots could not be listed: ${errText(err)}`);
    }
    if (listed) {
      const names = new Set(listed.map((s) => s.name));
      for (const s of listed) {
        if (!s.name.startsWith(NAVETTE_SNAPSHOT_PREFIX)) continue;
        const at = s.at ?? compactUtc(s.name) ?? new Date(0).toISOString();
        const id = `snapshot:${s.name}`;
        items.set(id, item({ id, kind: 'local-db-snapshot', at, name: s.name, sizeBytes: s.sizeBytes, state: 'present' }, snapshotRefs.get(s.name)));
      }
      for (const [name, ref] of snapshotRefs) {
        if (names.has(name) || !name.startsWith(NAVETTE_SNAPSHOT_PREFIX)) continue;
        const id = `snapshot:${name}`;
        items.set(id, item({ id, kind: 'local-db-snapshot', at: ref.at, name, state: 'missing' }, ref));
      }
    }
  }

  const list = [...items.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const totalBytes = list.reduce((sum, i) => sum + (i.state === 'present' ? (i.sizeBytes ?? 0) : 0), 0);
  return BackupInventorySchema.parse({ siteId: site.id, totalBytes, items: list, ...(warnings.length ? { warnings } : {}) });
}
