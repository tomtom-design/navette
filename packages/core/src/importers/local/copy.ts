import { constants as fsConstants } from 'node:fs';
import { chmod, cp, lstat, mkdir, readdir, stat, statfs, utimes } from 'node:fs/promises';
import path from 'node:path';
import { CancelledError } from '../../jobs/job.js';
import { exec } from '../../util/exec.js';
import type { ExecOptions, ExecResult } from '../../util/exec.js';
import { isPathInside } from '../../util/paths.js';

/*
 * Copy of a Local site's `app/` folder into the Navette sites root (adopt's `copy` step).
 *
 *   clone  same APFS volume: `/bin/cp -c` (clonefile(2)): near-instant, no space used until a
 *          file is modified. Node's fs.cp/copyFile with COPYFILE_FICLONE does NOT clone on macOS
 *          (libuv falls back to a byte copy; measured on this machine), hence cp -c.
 *   copy   anything else: Node fs.cp (per-file progress), after a free-space check.
 *
 * Both keep symlinks as symlinks (targets verbatim, never followed), file modes and mtimes, and
 * skip `.teams/.state/` at any depth (tmux run state keyed by the folder name: a copy would
 * re-attach to the original's sessions) plus sockets/FIFOs/devices.
 */

/** Default parent folder for adopted sites (callers pass their own setting; core never stores it). */
export const DEFAULT_SITES_ROOT = '~/LocalSites/_wordpress';

/** Valid adopt destination folder name. */
export const FOLDER_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;

/** Headroom kept free on top of the copied bytes for a non-clone copy. */
export const COPY_HEADROOM_BYTES = 256 * 1024 * 1024;

export type CopyMethod = 'clone' | 'copy';

type RunFn = (cmd: string, args?: readonly string[], opts?: ExecOptions) => Promise<ExecResult>;

/** `.teams/.state` (dir or file), at any depth: never copied. */
export function isExcludedFromCopy(p: string): boolean {
  return path.basename(p) === '.state' && path.basename(path.dirname(p)) === '.teams';
}

export interface AppTreeScan {
  /** Absolute source folder (Local's `<root>/app`). */
  source: string;
  /** Regular files + symlinks that will be copied. */
  files: number;
  /** Sum of the regular files' sizes. */
  bytes: number;
  /** Absolute `.teams/.state` paths left out. */
  excluded: string[];
  /** Absolute sockets / FIFOs / devices left out. */
  specials: string[];
  /** Absolute folders holding a `.git` (repo or worktree/submodule link). */
  gitRepos: string[];
  /** Absolute folders holding a `.teams` config. */
  teamsConfigs: string[];
  /** Files (recursive) under each copied directory, for progress. */
  filesUnder: Map<string, number>;
}

/** Read-only walk of the folder to copy (lstat only: symlinks are never followed). */
export async function scanAppTree(source: string): Promise<AppTreeScan> {
  const scan: AppTreeScan = {
    source: path.resolve(source),
    files: 0,
    bytes: 0,
    excluded: [],
    specials: [],
    gitRepos: [],
    teamsConfigs: [],
    filesUnder: new Map(),
  };
  const walk = async (dir: string): Promise<number> => {
    const entries = await readdir(dir, { withFileTypes: true });
    let count = 0;
    if (entries.some((e) => e.name === '.git')) scan.gitRepos.push(dir);
    if (entries.some((e) => e.name === '.teams' && e.isDirectory())) scan.teamsConfigs.push(dir);
    await Promise.all(
      entries.map(async (e) => {
        const p = path.join(dir, e.name);
        if (isExcludedFromCopy(p)) {
          scan.excluded.push(p);
        } else if (e.isDirectory()) {
          const n = await walk(p);
          count += n;
        } else if (e.isFile()) {
          const st = await lstat(p);
          scan.bytes += st.size;
          scan.files++;
          count++;
        } else if (e.isSymbolicLink()) {
          scan.files++;
          count++;
        } else {
          scan.specials.push(p);
        }
      }),
    );
    scan.filesUnder.set(dir, count);
    return count;
  };
  await walk(scan.source);
  for (const list of [scan.excluded, scan.specials, scan.gitRepos, scan.teamsConfigs]) list.sort();
  return scan;
}

/** Closest existing ancestor (or the path itself). */
export async function nearestExisting(p: string): Promise<string> {
  let cur = path.resolve(p);
  for (;;) {
    try {
      await stat(cur);
      return cur;
    } catch {
      const up = path.dirname(cur);
      if (up === cur) return cur;
      cur = up;
    }
  }
}

/**
 * `clone` when source and destination are on the same APFS volume, else `copy`; plus the free
 * space where the destination will be created. Read-only.
 */
export async function copyMethodFor(source: string, destination: string): Promise<{ method: CopyMethod; freeBytes: number }> {
  const anchor = await nearestExisting(destination);
  const [src, dst, fsInfo] = await Promise.all([stat(source), stat(anchor), statfs(anchor)]);
  let method: CopyMethod = 'copy';
  if (process.platform === 'darwin' && src.dev === dst.dev) {
    // macOS (10.15+) boots only from APFS: a volume with the root volume's fs type is APFS.
    const root = await statfs('/');
    if (fsInfo.type === root.type) method = 'clone';
  }
  return { method, freeBytes: fsInfo.bavail * fsInfo.bsize };
}

export interface CopyAppOptions {
  method: CopyMethod;
  /** Process runner for `/bin/cp -c` (tests). */
  exec?: RunFn;
  signal?: AbortSignal;
  /** Called with files copied so far (and the total) as the copy advances. */
  onProgress?: (done: number, total: number) => void;
}

const CP_BATCH = 200;

/**
 * Copy `scan.source` to `destApp` (which must not exist; its parent must). Throws on the first
 * error or on abort; the caller removes the partial destination.
 */
export async function copyAppTree(scan: AppTreeScan, destApp: string, opts: CopyAppOptions): Promise<void> {
  const total = scan.files;
  let done = 0;
  const report = (): void => opts.onProgress?.(done, total);
  const checkAbort = (): void => {
    if (opts.signal?.aborted) {
      const reason: unknown = opts.signal.reason;
      throw reason instanceof Error ? reason : new CancelledError();
    }
  };
  const skip = new Set([...scan.excluded, ...scan.specials]);
  report();

  if (opts.method === 'copy') {
    let last = 0;
    await cp(scan.source, destApp, {
      recursive: true,
      errorOnExist: true,
      force: false,
      verbatimSymlinks: true,
      preserveTimestamps: true,
      mode: fsConstants.COPYFILE_FICLONE,
      filter: (src) => {
        checkAbort();
        if (skip.has(src)) return false;
        if (!scan.filesUnder.has(src)) {
          done++;
          const now = Date.now();
          if (now - last > 250) {
            last = now;
            report();
          }
        }
        return true;
      },
    });
    done = total;
    report();
    return;
  }

  // clone: whole subtrees with `cp -c -R -p`; only folders that contain something to skip are walked.
  const run = opts.exec ?? exec;
  const walkInto = new Set<string>();
  for (const p of skip) {
    for (let d = path.dirname(p); isPathInside(d, scan.source); d = path.dirname(d)) {
      walkInto.add(d);
      if (d === scan.source) break;
    }
  }
  const cpClone = async (sources: string[], dest: string): Promise<void> => {
    checkAbort();
    await run('/bin/cp', ['-c', '-R', '-P', '-p', ...sources, dest], {
      ...(opts.signal ? { signal: opts.signal } : {}),
      timeoutMs: 6 * 60 * 60_000,
      logCommand: false,
    });
  };
  const copyDirMeta = async (src: string, dest: string): Promise<void> => {
    const st = await stat(src);
    await chmod(dest, st.mode & 0o7777);
    await utimes(dest, st.atime, st.mtime);
  };
  const cloneDir = async (srcDir: string, destDir: string): Promise<void> => {
    let batch: string[] = [];
    let batchFiles = 0;
    const flush = async (): Promise<void> => {
      if (batch.length === 0) return;
      await cpClone(batch, destDir);
      done += batchFiles;
      report();
      batch = [];
      batchFiles = 0;
    };
    for (const e of await readdir(srcDir, { withFileTypes: true })) {
      const p = path.join(srcDir, e.name);
      if (skip.has(p)) continue;
      if (e.isDirectory() && walkInto.has(p)) {
        await mkdir(path.join(destDir, e.name));
        await cloneDir(p, path.join(destDir, e.name));
        await copyDirMeta(p, path.join(destDir, e.name));
        continue;
      }
      batch.push(p);
      batchFiles += e.isDirectory() ? (scan.filesUnder.get(p) ?? 0) : 1;
      if (batch.length >= CP_BATCH) await flush();
    }
    await flush();
  };

  if (!walkInto.has(scan.source)) {
    await cpClone([scan.source], destApp); // destApp does not exist: cp creates it as the copy
    done = total;
    report();
    return;
  }
  await mkdir(destApp);
  await cloneDir(scan.source, destApp);
  await copyDirMeta(scan.source, destApp);
  done = total;
  report();
}
