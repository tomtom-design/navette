import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

export interface AtomicWriteOptions {
  /** File mode for the final file (default 0o600: registry data is private). */
  mode?: number;
  /** Mode for created parent directories (default 0o700). */
  dirMode?: number;
}

/**
 * Write a file atomically: write a temp file in the same directory, fsync it, rename over the
 * target, then fsync the directory (best effort). Readers never observe a partial file.
 */
export async function atomicWriteFile(
  filePath: string,
  data: string | Uint8Array,
  opts: AtomicWriteOptions = {},
): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: opts.dirMode ?? 0o700 });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const handle = await open(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, opts.mode ?? 0o600);
  let renamed = false;
  try {
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    await rename(tmp, filePath);
    renamed = true;
    await fsyncDir(dir);
  } finally {
    if (!renamed) {
      await handle.close().catch(() => undefined);
      await unlink(tmp).catch(() => undefined);
    }
  }
}

async function fsyncDir(dir: string): Promise<void> {
  try {
    const h = await open(dir, constants.O_RDONLY);
    try {
      await h.sync();
    } finally {
      await h.close();
    }
  } catch {
    // Not supported on every platform/filesystem; the rename itself is still atomic.
  }
}

/** True when the error is a Node "file not found" error. */
export function isNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === 'ENOENT';
}

/**
 * Bytes of a file, or of every regular file under a folder (recursive). Symbolic links are not
 * followed (a link inside the tree counts for nothing), and entries that vanish or can't be read
 * while walking are skipped. Throws only when `p` itself can't be read.
 */
export async function treeBytes(p: string): Promise<number> {
  const st = await lstat(p);
  if (st.isFile()) return st.size;
  if (!st.isDirectory()) return 0;
  let total = 0;
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const child = path.join(dir, e.name);
      if (e.isDirectory()) await walk(child);
      else if (e.isFile()) {
        const size = await lstat(child).then(
          (s) => s.size,
          () => 0,
        );
        total += size;
      }
    }
  };
  await walk(p);
  return total;
}
