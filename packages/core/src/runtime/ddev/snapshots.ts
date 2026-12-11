import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { isNotFound, treeBytes } from '../../util/fs.js';
import type { DbSnapshotInfo } from '../types.js';

/** Where DDEV keeps a project's database snapshots (relative to the project root). */
export const DDEV_SNAPSHOTS_DIR_REL = path.join('.ddev', 'db_snapshots');

export interface DdevSnapshotFile {
  /** The snapshot name (`ddev snapshot --name`, `ddev snapshot restore <name>`). */
  name: string;
  dbType: string;
  dbVersion: string;
  compression: 'zstd' | 'gzip';
}

/**
 * `<name>-<db type>_<db version>.<zst|gz>`: one file per snapshot (DDEV v1.25 writes `.zst`, older
 * releases `.gz`). Names hold only letters, digits, `-`, `.` and `_` (DDEV refuses others), so the
 * db suffix is read from the right: `x-mysql_5.7-mariadb_10.11.zst` is snapshot `x-mysql_5.7`.
 */
const SNAPSHOT_FILE = /^(.+)-(mariadb|mysql|postgres)_(\d+(?:\.\d+)*)\.(zst|gz)$/;

/** Parse a snapshot file name from `.ddev/db_snapshots`; undefined when it is not one. */
export function parseDdevSnapshotFileName(fileName: string): DdevSnapshotFile | undefined {
  if (fileName.startsWith('.')) return undefined;
  const m = SNAPSHOT_FILE.exec(fileName);
  if (!m) return undefined;
  return { name: m[1]!, dbType: m[2]!, dbVersion: m[3]!, compression: m[4] === 'zst' ? 'zstd' : 'gzip' };
}

/**
 * The snapshots in a DDEV project's `db_snapshots` folder, newest first: snapshot files (see
 * parseDdevSnapshotFileName) and old-style snapshot folders (DDEV before v1.19 wrote one folder per
 * snapshot, named after it). `at` is the file's modification time, `sizeBytes` its size (a folder's
 * recursive sum), `dbType` / `dbVersion` the database of a snapshot file's suffix (none for a folder).
 * An absent folder is an empty list; other files are ignored. Reads the host only.
 */
export async function listDdevSnapshots(dir: string): Promise<DbSnapshotInfo[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (isNotFound(err) || (err as NodeJS.ErrnoException).code === 'ENOTDIR') return [];
    throw err;
  }
  const out: DbSnapshotInfo[] = [];
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    let name: string | undefined;
    let db: { dbType: string; dbVersion: string } | undefined;
    if (e.isFile()) {
      const parsed = parseDdevSnapshotFileName(e.name);
      name = parsed?.name;
      if (parsed) db = { dbType: parsed.dbType, dbVersion: parsed.dbVersion };
    } else if (e.isDirectory()) name = e.name;
    if (name === undefined) continue;
    try {
      const st = await stat(full);
      out.push({ name, at: st.mtime.toISOString(), sizeBytes: e.isDirectory() ? await treeBytes(full) : st.size, ...(db ?? {}) });
    } catch (err) {
      if (!isNotFound(err)) throw err; // removed while listing
    }
  }
  return out.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? '') || a.name.localeCompare(b.name));
}
