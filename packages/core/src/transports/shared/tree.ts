/*
 * File trees for the SFTP and FTP transports: manifest walk (rsync filter rules applied while walking), diff
 * (rsync quick check: size + mtime in whole seconds) and apply (temp file + rename, deletes last).
 *
 * Both sides implement TreeFs, so the same code pushes (local → SFTP/FTP), pulls (SFTP/FTP → local) and is
 * unit-tested local → local. Paths are relative to the tree root, `/`-separated, no leading `/`.
 *
 * The diff can compare names on a folding key (a case/normalization-insensitive local disk, see
 * local-names.ts): changes then carry the destination's spelling. restrictDiff keeps only the changes of a
 * previewed plan, so an apply never deletes or overwrites what the preview (and the backup) did not have.
 */
import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { Dirent } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readlink, rename, rmdir, symlink, unlink, utimes } from 'node:fs/promises';
import path from 'node:path';
import { NavetteError } from '../../errors.js';
import type { FileAction, FileChange, FileChangeCounts, FilterRule, PlannedFileChanges, SkippedFileChange } from '../types.js';
import { compileFilters } from './filter.js';
import { markOwnError, reportsFileAside } from './step-timeout.js';

export type EntryKind = 'file' | 'dir' | 'symlink' | 'other';

export interface TreeEntry {
  kind: EntryKind;
  /** Bytes (regular files; 0 otherwise). */
  size: number;
  /** Modification time, whole seconds since the epoch. */
  mtime: number;
  /** Permission bits (`mode & 0o7777`). */
  mode: number;
  /** Symlink target. */
  target?: string;
}

export interface ListedEntry extends TreeEntry {
  name: string;
}

/** Path → entry (directories without a trailing `/`). */
export type Manifest = Map<string, TreeEntry>;

export interface WriteAttrs {
  mode: number;
  mtime: number;
}

export interface TreeFs {
  readonly label: string;
  /** Entries of a directory (`''` = root). Throws if it does not exist. */
  list(rel: string): Promise<ListedEntry[]>;
  readlink(rel: string): Promise<string>;
  /** File contents in order. */
  read(rel: string, signal: AbortSignal): AsyncIterable<Buffer>;
  /**
   * Write `data` to a temp file next to `rel`, set mode + mtime, rename it over `rel`. The temp file is
   * removed on any failure (cancel included). Returns non-fatal warnings (e.g. chmod refused).
   */
  writeAtomic(rel: string, data: AsyncIterable<Buffer>, attrs: WriteAttrs, signal: AbortSignal, onBytes: (n: number) => void): Promise<string[]>;
  mkdir(rel: string, mode: number): Promise<void>;
  /** Create (or replace) a symlink. */
  symlink(rel: string, target: string): Promise<void>;
  /** Remove a file/symlink/other (unlink) or an empty directory (rmdir). Missing entries are ignored. */
  remove(rel: string, kind: EntryKind): Promise<void>;
}

/** Errors meaning "the path does not exist" for node fs, SFTP (status 2) and FTP (FtpSession marks them ENOENT). */
export function isMissingError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { code?: unknown }).code;
  return code === 'ENOENT' || code === 2;
}

/**
 * Temp name next to the target: hidden, and the target's own extensions are neutralised (`a.php` gives
 * `.a_php.navette-<hex>.tmp`): servers that map handlers by any extension of a name (Apache's mod_mime
 * on `a.php.tmp`) never execute a partial upload.
 */
export function tempNameFor(rel: string): string {
  const dir = path.posix.dirname(rel);
  const base = path.posix.basename(rel).slice(0, 180).replace(/\./g, '_');
  const name = `.${base}.navette-${randomBytes(4).toString('hex')}.tmp`;
  return dir === '.' ? name : `${dir}/${name}`;
}

/** True for names that are safe as one path component coming from a (possibly hostile) listing. */
export function isSafeName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\0');
}

export function kindFromMode(mode: number): EntryKind {
  switch (mode & 0o170000) {
    case 0o040000:
      return 'dir';
    case 0o100000:
      return 'file';
    case 0o120000:
      return 'symlink';
    default:
      return 'other';
  }
}

// ---------------------------------------------------------------------------
// Walk
// ---------------------------------------------------------------------------

export interface WalkOptions {
  signal?: AbortSignal;
  /** Directories listed in parallel (default 8). */
  concurrency?: number;
  /** Called after each directory is listed (progress). */
  onDir?: (dir: string) => void;
}

/** An entry the filter rules excluded while walking (nothing below it was listed). */
export interface ExcludedEntry {
  path: string;
  kind: EntryKind;
}

/**
 * Recursive listing with rsync filter semantics: excluded entries are skipped, excluded dirs not descended.
 * `excluded` lists what the rules left out (the topmost entries only), e.g. to keep another spelling of an
 * excluded name out on a name-insensitive local disk (see BridgedTransport).
 */
export async function walkTree(
  fs: TreeFs,
  rules: readonly FilterRule[],
  opts: WalkOptions = {},
): Promise<{ manifest: Manifest; excluded: ExcludedEntry[]; warnings: string[] }> {
  const matcher = compileFilters(rules);
  const manifest: Manifest = new Map();
  const excluded: ExcludedEntry[] = [];
  const warnings: string[] = [];
  const queue: string[] = [''];
  const concurrency = Math.max(1, opts.concurrency ?? 8);

  const visit = async (dir: string): Promise<void> => {
    if (opts.signal?.aborted) throw abortError(opts.signal);
    let entries: ListedEntry[];
    try {
      entries = await fs.list(dir);
      opts.onDir?.(dir);
    } catch (err) {
      // A directory that vanished (or became unreadable) mid-walk is skipped like rsync does (exit 23/24).
      if (dir !== '' && isMissingError(err)) {
        warnings.push(`${fs.label}: ${dir}/ vanished during the scan`);
        return;
      }
      throw err;
    }
    for (const e of entries) {
      if (!isSafeName(e.name)) {
        warnings.push(`${fs.label}: skipped unsupported file name ${JSON.stringify(e.name)} in ${dir || '.'}`);
        continue;
      }
      const rel = dir ? `${dir}/${e.name}` : e.name;
      const isDir = e.kind === 'dir';
      if (matcher.excluded(rel, isDir)) {
        excluded.push({ path: rel, kind: e.kind });
        continue;
      }
      const entry: TreeEntry = { kind: e.kind, size: e.kind === 'file' ? e.size : 0, mtime: e.mtime, mode: e.mode };
      if (e.kind === 'symlink') {
        try {
          entry.target = e.target ?? (await fs.readlink(rel));
        } catch (err) {
          if (!isMissingError(err)) throw err;
          continue;
        }
      }
      manifest.set(rel, entry);
      if (isDir) queue.push(rel);
    }
  };

  await new Promise<void>((resolve, reject) => {
    let active = 0;
    let failed = false;
    const pump = (): void => {
      if (failed) return;
      if (queue.length === 0 && active === 0) {
        resolve();
        return;
      }
      while (active < concurrency && queue.length > 0) {
        const dir = queue.shift()!;
        active++;
        visit(dir).then(
          () => {
            active--;
            pump();
          },
          (err: unknown) => {
            failed = true;
            reject(err instanceof Error ? err : new Error(String(err)));
          },
        );
      }
    };
    pump();
  });
  return { manifest, excluded, warnings };
}

/** Remove each path and everything under it from the manifests (nothing there is compared or touched). */
export function leaveOut(paths: Iterable<string>, ...manifests: Manifest[]): void {
  const out = new Set(paths);
  if (out.size === 0) return;
  for (const m of manifests) {
    for (const k of [...m.keys()]) {
      for (let q = k; q !== ''; q = parentOf(q)) {
        if (out.has(q)) {
          m.delete(k);
          break;
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

export interface TreeDiff {
  /** What a dry run reports (rsync itemize equivalent). Paths are destination paths. */
  changes: FileChange[];
  /** Destination entries removed first to make way for an entry of another type (deepest first). */
  makeWay: Array<{ path: string; kind: EntryKind }>;
  /** Directories to create (parents first). */
  mkdirs: string[];
  /** Regular files to send (added or updated). */
  files: Array<{ path: string; action: 'add' | 'update' }>;
  symlinks: Array<{ path: string; action: 'add' | 'update' }>;
  /** Extraneous destination entries (only with `delete`), deepest first. */
  deletes: Array<{ path: string; kind: EntryKind }>;
  /**
   * Destination path → source path, where they differ (a folding key matched names that differ by case or
   * normalization: the destination keeps its spelling, the content comes from the source's).
   */
  sourceOf: Map<string, string>;
  /** With `delete`: source directories listed empty whose destination files are deleted (`path` ends with `/`; `''` = root). */
  emptySourceDirs: Array<{ path: string; deletes: number }>;
  warnings: string[];
}

const depth = (p: string): number => p.split('/').length;
const byPath = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const deepestFirst = (a: { path: string }, b: { path: string }): number => depth(b.path) - depth(a.path) || byPath(a.path, b.path);
const parentOf = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf('/')));

function changePath(p: string, kind: EntryKind): string {
  return kind === 'dir' ? `${p}/` : p;
}

export interface DiffOptions {
  delete: boolean;
  /**
   * Name key of a case/normalization-insensitive local side (see local-names.ts): source and destination
   * names with the same key are the same entry. Both manifests must be free of collisions under it.
   */
  fold?: ((p: string) => string) | undefined;
}

/** Compare a source and a destination manifest like `rsync -rlpt [--delete]` (quick check: size + mtime). */
export function diffTrees(src: Manifest, dst: Manifest, opts: DiffOptions): TreeDiff {
  const diff: TreeDiff = { changes: [], makeWay: [], mkdirs: [], files: [], symlinks: [], deletes: [], sourceOf: new Map(), emptySourceDirs: [], warnings: [] };
  const fold = opts.fold;
  const removed = new Set<string>();
  const dstPaths = [...dst.keys()].sort(byPath);
  const under = (p: string): string[] => dstPaths.filter((d) => d.startsWith(`${p}/`));
  const removeChange = (p: string, kind: EntryKind): FileChange => ({ path: changePath(p, kind), action: 'delete', kind, bytes: 0 });

  // Folded names: a source path goes to the destination entry with its key, else under its parent's
  // destination path (so `Images/new.png` lands in an existing `images/`).
  const dstByKey = new Map<string, string>();
  if (fold) for (const p of dstPaths) if (!dstByKey.has(fold(p))) dstByKey.set(fold(p), p);
  const destOf = new Map<string, string>();
  const destPath = (p: string): string => {
    if (!fold) return p;
    let out = destOf.get(p);
    if (out === undefined) {
      const i = p.lastIndexOf('/');
      out = dstByKey.get(fold(p)) ?? (i < 0 ? p : `${destPath(p.slice(0, i))}${p.slice(i)}`);
      destOf.set(p, out);
    }
    return out;
  };
  const srcKeys = new Set<string>();
  const inSource = (p: string): boolean => src.has(p) || (fold !== undefined && srcKeys.has(fold(p)));

  for (const sp of [...src.keys()].sort(byPath)) {
    const s = src.get(sp)!;
    if (fold) srcKeys.add(fold(sp));
    if (s.kind === 'other') continue; // rsync -rlpt skips devices, sockets, fifos
    const p = destPath(sp);
    if (p !== sp) diff.sourceOf.set(p, sp);
    const d = dst.get(p);
    let action: 'add' | 'update' | undefined;
    if (!d) {
      action = 'add';
    } else if (d.kind !== s.kind) {
      if (d.kind === 'dir') {
        // A directory is in the way of a file/symlink: replace it when empty, or when deleting.
        const inside = under(p);
        if (inside.length > 0 && !opts.delete) {
          diff.warnings.push(`Skipped ${p}: a directory with that name exists on the destination (use delete to replace it)`);
          continue;
        }
        for (const q of inside.map((x) => ({ path: x, kind: dst.get(x)!.kind })).sort(deepestFirst)) {
          diff.makeWay.push(q);
          diff.changes.push(removeChange(q.path, q.kind));
          removed.add(q.path);
        }
      }
      diff.makeWay.push({ path: p, kind: d.kind });
      diff.changes.push(removeChange(p, d.kind));
      removed.add(p);
      action = 'add';
    } else if (s.kind === 'file') {
      if (s.size !== d.size || s.mtime !== d.mtime) action = 'update';
    } else if (s.kind === 'symlink') {
      if (s.target !== d.target) action = 'update';
    }
    if (!action) continue;
    if (s.kind === 'dir') {
      diff.mkdirs.push(p);
      diff.changes.push({ path: `${p}/`, action: 'add', kind: 'dir', bytes: 0 });
    } else if (s.kind === 'file') {
      diff.files.push({ path: p, action });
      diff.changes.push({ path: p, action, kind: 'file', bytes: s.size });
    } else {
      diff.symlinks.push({ path: p, action });
      diff.changes.push({ path: p, action, kind: 'symlink', bytes: 0 });
    }
  }

  if (opts.delete) {
    const extra = dstPaths
      .filter((p) => !inSource(p) && !removed.has(p))
      .map((p) => ({ path: p, kind: dst.get(p)!.kind }))
      .sort(deepestFirst);
    for (const e of extra) {
      diff.deletes.push(e);
      diff.changes.push(removeChange(e.path, e.kind));
    }
    diff.emptySourceDirs = emptySourceDirs(src, diff.deletes, destPath);
  }
  return diff;
}

/**
 * Source directories listed empty (and the root, when the source listed nothing) with the number of
 * destination files and symlinks the deletes remove under them. Each delete counts once: under its
 * nearest ancestor that the source has, which is empty or not.
 */
function emptySourceDirs(src: Manifest, deletes: TreeDiff['deletes'], destPath: (p: string) => string): TreeDiff['emptySourceDirs'] {
  const parents = new Set<string>();
  for (const p of src.keys()) parents.add(parentOf(p));
  const empty = new Map<string, number>();
  for (const [p, e] of src) if (e.kind === 'dir' && !parents.has(p)) empty.set(destPath(p), 0);
  if (src.size === 0) empty.set('', 0);
  if (empty.size === 0) return [];
  for (const d of deletes) {
    if (d.kind === 'dir') continue;
    for (let q = d.path; q !== ''; ) {
      q = parentOf(q);
      const n = empty.get(q);
      if (n !== undefined) {
        empty.set(q, n + 1);
        break;
      }
    }
  }
  return [...empty]
    .filter(([, n]) => n > 0)
    .map(([p, n]) => ({ path: p === '' ? '' : `${p}/`, deletes: n }))
    .sort((a, b) => byPath(a.path, b.path));
}

/** Every proper ancestor directory of the given paths. */
function ancestorsOf(paths: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const p of paths) for (let q = parentOf(p); q !== '' && !out.has(q); q = parentOf(q)) out.add(q);
  return out;
}

/**
 * Keep only the changes of a diff that `allowed` (the previewed plan) has, with the same action; list the
 * others. A destination entry an unplanned removal would have replaced stays, and so does everything
 * the plan meant to write at or under it (`exists`); a directory is still created when a planned change
 * needs it as a parent.
 */
export function restrictDiff(diff: TreeDiff, allowed: PlannedFileChanges): { diff: TreeDiff; skipped: SkippedFileChange[] } {
  const skipped: SkippedFileChange[] = [];
  const skip = (path: string, action: FileAction, kind: EntryKind, reason: SkippedFileChange['reason']): void => {
    skipped.push({ path, action, kind, reason });
  };

  // Replacements: an unplanned removal blocks its path and every removal above it.
  const blocked = new Set(diff.makeWay.filter((r) => !allowed.delete.has(changePath(r.path, r.kind))).map((r) => r.path));
  const aboveBlocked = ancestorsOf(blocked);
  const makeWay = diff.makeWay.filter((r) => {
    const planned = allowed.delete.has(changePath(r.path, r.kind));
    if (planned && !blocked.has(r.path) && !aboveBlocked.has(r.path)) return true;
    blocked.add(r.path);
    skip(changePath(r.path, r.kind), 'delete', r.kind, planned ? 'exists' : 'unplanned');
    return false;
  });
  const underBlocked = (p: string): boolean => {
    for (let q = p; q !== ''; q = parentOf(q)) if (blocked.has(q)) return true;
    return false;
  };

  const keepWrite = (e: { path: string; action: 'add' | 'update' }, kind: EntryKind): boolean => {
    if (underBlocked(e.path)) skip(e.path, e.action, kind, 'exists');
    else if (e.action === 'add' ? allowed.add.has(e.path) : allowed.update.has(e.path)) return true;
    else skip(e.path, e.action, kind, e.action === 'update' && allowed.add.has(e.path) ? 'exists' : 'unplanned');
    return false;
  };
  const files = diff.files.filter((f) => keepWrite(f, 'file'));
  const symlinks = diff.symlinks.filter((l) => keepWrite(l, 'symlink'));

  const plannedDirs = diff.mkdirs.filter((d) => !underBlocked(d) && allowed.add.has(`${d}/`));
  const needed = ancestorsOf([...files.map((f) => f.path), ...symlinks.map((l) => l.path), ...plannedDirs]);
  const mkdirs = diff.mkdirs.filter((d) => {
    if (!underBlocked(d) && (allowed.add.has(`${d}/`) || needed.has(d))) return true;
    skip(`${d}/`, 'add', 'dir', underBlocked(d) ? 'exists' : 'unplanned');
    return false;
  });

  // Deletes run deepest first: a directory that keeps an unplanned entry is not removed either.
  const aboveKept = new Set<string>();
  const deletes = diff.deletes.filter((d) => {
    const cp = changePath(d.path, d.kind);
    const planned = allowed.delete.has(cp);
    if (planned && !aboveKept.has(d.path)) return true;
    for (let q = parentOf(d.path); q !== '' && !aboveKept.has(q); q = parentOf(q)) aboveKept.add(q);
    skip(cp, 'delete', d.kind, planned ? 'exists' : 'unplanned');
    return false;
  });

  const out = new Set(skipped.map((s) => `${s.action} ${s.path}`));
  return {
    diff: { ...diff, changes: diff.changes.filter((c) => !out.has(`${c.action} ${c.path}`)), makeWay, mkdirs, files, symlinks, deletes },
    skipped,
  };
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

export interface ApplyOptions {
  signal: AbortSignal;
  /** Files transferred in parallel (default 4). */
  concurrency?: number;
  /** Called with the running total of transferred bytes. */
  onProgress?: (bytes: number) => void;
  /** One line per change (capped by the caller). */
  onChange?: (change: FileChange) => void;
}

export interface ApplyResult {
  counts: FileChangeCounts;
  bytes: number;
  warnings: string[];
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new NavetteError('CANCELLED', 'Cancelled');
}

/** Run a diff: make-way removals, mkdirs, files (parallel), symlinks, then deletions. */
export async function applyDiff(diff: TreeDiff, src: Manifest, from: TreeFs, to: TreeFs, opts: ApplyOptions): Promise<ApplyResult> {
  const counts: FileChangeCounts = { add: 0, update: 0, delete: 0, dirsAdded: 0, dirsDeleted: 0 };
  const warnings: string[] = [...diff.warnings];
  let bytes = 0;
  const check = (): void => {
    if (opts.signal.aborted) throw abortError(opts.signal);
  };
  const countDelete = (kind: EntryKind): void => {
    if (kind === 'dir') counts.dirsDeleted++;
    else counts.delete++;
  };
  const note = (c: FileChange): void => opts.onChange?.(c);
  /** The source path of a destination path (they differ when names were folded). */
  const srcPath = (p: string): string => diff.sourceOf.get(p) ?? p;

  const skipped = new Set<string>();
  for (const r of diff.makeWay) {
    check();
    try {
      await to.remove(r.path, r.kind);
      countDelete(r.kind);
      note({ path: changePath(r.path, r.kind), action: 'delete', kind: r.kind, bytes: 0 });
    } catch (err) {
      warnings.push(`Could not replace ${r.path} on ${to.label}: ${errMessage(err)}`);
      skipped.add(r.path);
    }
  }

  for (const d of diff.mkdirs) {
    check();
    if (skipped.has(d)) continue;
    await to.mkdir(d, src.get(srcPath(d))?.mode ?? 0o755);
    counts.dirsAdded++;
    note({ path: `${d}/`, action: 'add', kind: 'dir', bytes: 0 });
  }

  // Files: a small worker pool; the first error stops the others (they finish their current file and
  // clean up its temp file) before it is rethrown. That first error is the transfer's own failure, even
  // when the signal aborts (a step timeout) while the others wind down. Once stopped, a failure that
  // reports a destination file left aside (reportsFileAside) is what is thrown: it must reach the user.
  const queue = diff.files.filter((f) => !skipped.has(f.path));
  const stop = new AbortController();
  const onAbort = (): void => stop.abort(opts.signal.reason);
  opts.signal.addEventListener('abort', onAbort, { once: true });
  let firstError: unknown;
  let asideError: unknown;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (stop.signal.aborted) return;
      const f = queue.shift();
      if (!f) return;
      const entry = src.get(srcPath(f.path))!;
      try {
        const w = await to.writeAtomic(
          f.path,
          from.read(srcPath(f.path), stop.signal),
          { mode: entry.mode, mtime: entry.mtime },
          stop.signal,
          (n) => {
            bytes += n;
            opts.onProgress?.(bytes);
          },
        );
        warnings.push(...w);
        counts[f.action]++;
        note({ path: f.path, action: f.action, kind: 'file', bytes: entry.size });
      } catch (err) {
        if (!stop.signal.aborted && isMissingError(err) && (err as { side?: string }).side !== 'dest') {
          warnings.push(`${f.path} vanished from ${from.label} during the transfer`);
          continue;
        }
        if (reportsFileAside(err)) asideError ??= err;
        if (!stop.signal.aborted) {
          firstError = err;
          stop.abort(err);
        }
        return;
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, opts.concurrency ?? 4) }, () => worker()));
  } finally {
    opts.signal.removeEventListener('abort', onAbort);
  }
  if (asideError !== undefined) throw asideError as Error; // reportsFileAside: a NavetteError with details
  if (firstError !== undefined) {
    const own = firstError instanceof Error ? firstError : new Error(errMessage(firstError));
    throw opts.signal.aborted ? markOwnError(own) : own;
  }
  if (opts.signal.aborted) throw abortError(opts.signal);

  for (const l of diff.symlinks) {
    check();
    if (skipped.has(l.path)) continue;
    await to.symlink(l.path, src.get(srcPath(l.path))!.target ?? '');
    counts[l.action]++;
    note({ path: l.path, action: l.action, kind: 'symlink', bytes: 0 });
  }

  for (const d of diff.deletes) {
    check();
    try {
      await to.remove(d.path, d.kind);
      countDelete(d.kind);
      note({ path: changePath(d.path, d.kind), action: 'delete', kind: d.kind, bytes: 0 });
    } catch (err) {
      // Typically a directory that still holds excluded (protected) files.
      warnings.push(`Could not delete ${changePath(d.path, d.kind)} on ${to.label}: ${errMessage(err)}`);
    }
  }
  return { counts, bytes, warnings };
}

export function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Local tree
// ---------------------------------------------------------------------------

/** Mark errors raised while writing the destination, so a missing parent is not taken for a vanished source. */
function destError(err: unknown): unknown {
  if (err && typeof err === 'object') (err as { side?: string }).side = 'dest';
  return err;
}

export class LocalTreeFs implements TreeFs {
  readonly label: string;
  constructor(readonly root: string) {
    this.label = 'local';
  }

  abs(rel: string): string {
    if (rel === '') return this.root;
    if (rel.startsWith('/') || rel.split('/').some((s) => s === '..' || s === '.' || s === '')) {
      throw new NavetteError('SYNC_BAD_PATH', `Unsafe relative path ${JSON.stringify(rel)}`);
    }
    return path.join(this.root, ...rel.split('/'));
  }

  async list(rel: string): Promise<ListedEntry[]> {
    const dir = this.abs(rel);
    const dirents: Dirent[] = await readdir(dir, { withFileTypes: true });
    const out: ListedEntry[] = [];
    await Promise.all(
      dirents.map(async (d) => {
        try {
          const st = await lstat(path.join(dir, d.name));
          const kind = kindFromMode(st.mode);
          out.push({ name: d.name, kind, size: kind === 'file' ? st.size : 0, mtime: Math.floor(st.mtimeMs / 1000), mode: st.mode & 0o7777 });
        } catch (err) {
          if (!isMissingError(err)) throw err;
        }
      }),
    );
    return out;
  }

  readlink(rel: string): Promise<string> {
    return readlink(this.abs(rel));
  }

  async *read(rel: string, signal: AbortSignal): AsyncIterable<Buffer> {
    const stream = createReadStream(this.abs(rel), { highWaterMark: 256 * 1024, signal });
    for await (const chunk of stream) yield chunk as Buffer;
  }

  async writeAtomic(rel: string, data: AsyncIterable<Buffer>, attrs: WriteAttrs, signal: AbortSignal, onBytes: (n: number) => void): Promise<string[]> {
    const target = this.abs(rel);
    const tmp = this.abs(tempNameFor(rel));
    const fh = await open(tmp, 'wx', 0o600).catch((err: unknown) => {
      throw destError(err);
    });
    let done = false;
    try {
      for await (const chunk of data) {
        if (signal.aborted) throw abortError(signal);
        await fh.write(chunk);
        onBytes(chunk.length);
      }
      if (signal.aborted) throw abortError(signal);
      await fh.close();
      await chmod(tmp, attrs.mode & 0o7777 || 0o644);
      await utimes(tmp, attrs.mtime, attrs.mtime);
      await rename(tmp, target);
      done = true;
    } finally {
      if (!done) {
        await fh.close().catch(() => undefined);
        await unlink(tmp).catch(() => undefined);
      }
    }
    return [];
  }

  async mkdir(rel: string, mode: number): Promise<void> {
    try {
      await mkdir(this.abs(rel), { mode: (mode & 0o777) | 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST' && (await lstat(this.abs(rel))).isDirectory()) return;
      throw err;
    }
  }

  async symlink(rel: string, target: string): Promise<void> {
    await unlink(this.abs(rel)).catch((err: unknown) => {
      if (!isMissingError(err)) throw err;
    });
    await symlink(target, this.abs(rel));
  }

  async remove(rel: string, kind: EntryKind): Promise<void> {
    try {
      if (kind === 'dir') await rmdir(this.abs(rel));
      else await unlink(this.abs(rel));
    } catch (err) {
      if (!isMissingError(err)) throw err;
    }
  }
}

/** Summarize a set of changes (counts + bytes) the way FileChangeSet expects. */
export function countChanges(changes: readonly FileChange[]): { counts: FileChangeCounts; bytes: number } {
  const counts: FileChangeCounts = { add: 0, update: 0, delete: 0, dirsAdded: 0, dirsDeleted: 0 };
  let bytes = 0;
  for (const c of changes) {
    bytes += c.bytes;
    if (c.kind === 'dir') {
      if (c.action === 'add') counts.dirsAdded++;
      else if (c.action === 'delete') counts.dirsDeleted++;
    } else {
      counts[c.action]++;
    }
  }
  return { counts, bytes };
}
