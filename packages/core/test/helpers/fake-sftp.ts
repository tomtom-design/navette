/*
 * A fake SftpSession over a local directory (`fsRoot` is served as `/`), complete enough for
 * SftpTransport's file trees: readdir/lstat/stat, positional reads and writes through handles, rename,
 * mkdir/rmdir/unlink, symlinks. Missing paths fail with ENOENT (isMissingError). Hooks:
 *   - `listName` shows an entry of a listing under another name (e.g. two names that differ only by case,
 *     which a case-insensitive test disk cannot hold);
 *   - `failRead` makes opening a file for reading fail (EACCES).
 */
import { lstat, mkdir, open, readdir, readlink, rename, rmdir, stat, symlink, unlink, chmod, utimes, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import path from 'node:path';
import type { SftpSession } from '../../src/index.js';

export interface FakeSftpHooks {
  /** Name shown for `name` in the listing of `dir` (absolute server path). */
  listName?: (dir: string, name: string) => string;
  /** Opening this server path for reading fails. */
  failRead?: (p: string) => boolean;
}

function statsOf(st: Stats) {
  return {
    mode: st.mode,
    size: st.size,
    atime: Math.floor(st.atimeMs / 1000),
    mtime: Math.floor(st.mtimeMs / 1000),
    isDirectory: () => st.isDirectory(),
    isFile: () => st.isFile(),
    isSymbolicLink: () => st.isSymbolicLink(),
  };
}

export function fakeSftpSession(fsRoot: string, hooks: FakeSftpHooks = {}): SftpSession {
  let alive = true;
  let nextHandle = 1;
  const handles = new Map<string, FileHandle>();
  const local = (p: string): string => {
    const clean = path.posix.normalize(`/${p}`);
    return path.join(fsRoot, ...clean.split('/').filter(Boolean));
  };
  const handleOf = (h: Buffer): FileHandle => {
    const fh = handles.get(h.toString('hex'));
    if (!fh) throw new Error('bad handle');
    return fh;
  };
  const session = {
    get alive() {
      return alive;
    },
    maxReadLen: 32768,
    maxWriteLen: 32768,
    async readdir(p: string) {
      const names = await readdir(local(p));
      const out = [];
      for (const n of names) {
        const st = await lstat(path.join(local(p), n)).catch(() => undefined);
        if (st) out.push({ filename: hooks.listName ? hooks.listName(p, n) : n, attrs: statsOf(st) });
      }
      return out;
    },
    lstat: async (p: string) => statsOf(await lstat(local(p))),
    stat: async (p: string) => statsOf(await stat(local(p))),
    lstatMaybe: async (p: string) => lstat(local(p)).then(statsOf, () => undefined),
    readlink: (p: string) => readlink(local(p)),
    symlink: (target: string, linkPath: string) => symlink(target, local(linkPath)),
    async mkdir(p: string, attrs: { mode?: number } = {}) {
      await mkdir(local(p), attrs.mode !== undefined ? { mode: attrs.mode } : {});
    },
    rmdir: (p: string) => rmdir(local(p)),
    unlink: (p: string) => unlink(local(p)),
    async unlinkMaybe(p: string) {
      try {
        await unlink(local(p));
        return true;
      } catch {
        return false;
      }
    },
    async setstat(p: string, attrs: { mode?: number; atime?: number; mtime?: number }) {
      if (attrs.mode !== undefined) await chmod(local(p), attrs.mode);
      if (attrs.mtime !== undefined) await utimes(local(p), attrs.atime ?? attrs.mtime, attrs.mtime);
    },
    async open(p: string, flags: string, attrs: { mode?: number } = {}) {
      if (flags === 'r' && hooks.failRead?.(p)) throw Object.assign(new Error(`Permission denied (fake): ${p}`), { code: 'EACCES' });
      const fh = await open(local(p), flags, attrs.mode ?? 0o644);
      const id = Buffer.alloc(4);
      id.writeUInt32BE(nextHandle++);
      handles.set(id.toString('hex'), fh);
      return id;
    },
    async close(h: Buffer) {
      const fh = handleOf(h);
      handles.delete(h.toString('hex'));
      await fh.close();
    },
    async fsetstat(h: Buffer, attrs: { mode?: number; atime?: number; mtime?: number }) {
      const fh = handleOf(h);
      if (attrs.mode !== undefined) await fh.chmod(attrs.mode);
      if (attrs.mtime !== undefined) await fh.utimes(attrs.atime ?? attrs.mtime, attrs.mtime);
    },
    async writeAt(h: Buffer, buf: Buffer, off: number, len: number, pos: number) {
      await handleOf(h).write(buf, off, len, pos);
    },
    async readAt(h: Buffer, pos: number, len: number) {
      const buf = Buffer.alloc(len);
      const { bytesRead } = await handleOf(h).read(buf, 0, len, pos);
      return buf.subarray(0, bytesRead);
    },
    renameOver: (from: string, to: string) => rename(local(from), local(to)),
    async writeFileAtomic(p: string, data: Buffer, mode: number, opts: { temp?: string } = {}) {
      const target = opts.temp ?? `${p}.tmp`;
      await writeFile(local(target), data, { mode });
      await rename(local(target), local(p));
    },
    end() {
      alive = false;
      for (const fh of handles.values()) void fh.close().catch(() => undefined);
      handles.clear();
      return Promise.resolve();
    },
  };
  return session as unknown as SftpSession;
}
