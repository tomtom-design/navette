/*
 * The files a pull (or a restore) added to the local docroot (contract backups-restore, T133): a gzipped
 * JSON sidecar in the backups folder, `[{ path, size, mtimeMs }]`, named by the history entry's
 * `files.addedList`. A later restore removes each one whose size and mtime still match.
 */
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { z } from 'zod';
import { atomicWriteFile } from '../util/fs.js';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export const AddedFileSchema = z.object({
  /** Docroot-relative; a folder ends with `/` (removed only when it is empty). */
  path: z.string(),
  /** Bytes as written locally (0 for a folder). */
  size: z.number().nonnegative(),
  /** lstat mtimeMs as written locally. */
  mtimeMs: z.number(),
});
export type AddedFile = z.infer<typeof AddedFileSchema>;

export const AddedFileListSchema = z.array(AddedFileSchema);

/**
 * lstat each of `relPaths` under `root` and write what exists as the sidecar `file` (gzipped JSON).
 * Paths that are gone are left out; a folder keeps (or gets) its trailing `/`. Returns how many were written.
 */
export async function writeAddedList(file: string, root: string, relPaths: readonly string[]): Promise<number> {
  const out: AddedFile[] = [];
  for (const rel of relPaths) {
    const clean = rel.replace(/\/+$/, '');
    if (clean === '') continue;
    try {
      const st = await lstat(path.join(root, clean));
      if (st.isDirectory()) out.push({ path: `${clean}/`, size: 0, mtimeMs: st.mtimeMs });
      else out.push({ path: clean, size: st.size, mtimeMs: st.mtimeMs });
    } catch {
      // gone already: nothing to remove later
    }
  }
  await atomicWriteFile(file, await gzipAsync(JSON.stringify(out)), { mode: 0o600 });
  return out.length;
}

/** The sidecar's entries (zod-checked). Throws when it cannot be read or is not such a list. */
export async function readAddedList(file: string): Promise<AddedFile[]> {
  const raw = await gunzipAsync(await readFile(file));
  return AddedFileListSchema.parse(JSON.parse(raw.toString('utf8')));
}
