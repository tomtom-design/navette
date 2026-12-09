/*
 * SSH apply of a previewed plan (T69), the rsync counterpart of tree.ts restrictDiff:
 *
 * - right before the apply, every planned path is checked again on both sides (cheap: lstat locally, one
 *   remote helper call for the remote side), and a change that no longer applies is skipped and reported
 *   (SkippedFileChange): a planned add whose destination now exists, an update whose source vanished...
 * - deletions are made from the explicit list, never by `rsync --delete`: locally with fs calls, remotely
 *   with REMOTE_PATHS_PHP (WP-CLI `eval-file -`, the paths travel on stdin as data);
 * - writes go through `rsync --files-from` with exactly the remaining paths (see ssh-transport.ts).
 *
 * A path is only touched when every parent directory on that side is a real directory (not a symlink, not
 * a file): nothing outside the root is reached, and rsync never replaces a symlinked folder.
 *
 * Pulls onto a case/normalization-insensitive local disk (APFS default) also get T62's name rules
 * (foldPullChanges): remote names that would merge locally refuse the sync, and a remote/local pair that is
 * one local file is an update in place (never an add plus a delete), shown with the local spelling.
 */
import { lstat, readdir, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { NavetteError } from '../../errors.js';
import type { FileAction, FileChange, FileKind, PlannedFileChanges, SkippedFileChange } from '../types.js';
import { assertNoNameCollisions } from '../shared/local-names.js';
import type { Manifest } from '../shared/tree.js';

/** What a side has at a path: `unsafe` = a parent is not a real directory (symlink or file). */
export type PathState = 'none' | 'file' | 'dir' | 'symlink' | 'other' | 'unsafe';

/** Outcome of one planned deletion: `none` = already gone, `kind` = another kind of entry is there now. */
export type DeleteOutcome = 'deleted' | 'none' | 'unsafe' | 'kind' | 'notempty' | 'invalid' | `error:${string}`;

export const stripSlash = (p: string): string => (p.endsWith('/') ? p.slice(0, -1) : p);
const depth = (p: string): number => stripSlash(p).split('/').length;
const byPath = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** Deletion order: deepest first, so a folder comes after everything planned inside it. */
export const deepestFirst = (a: string, b: string): number => depth(b) - depth(a) || byPath(a, b);

/** A relative path made of plain segments (no empty, `.` or `..` one, no NUL, not absolute). */
export function isPlainRelative(bare: string): boolean {
  return bare !== '' && !bare.startsWith('/') && !bare.includes('\0') && bare.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

function kindOfStats(st: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): Exclude<PathState, 'none' | 'unsafe'> {
  if (st.isSymbolicLink()) return 'symlink';
  if (st.isDirectory()) return 'dir';
  return st.isFile() ? 'file' : 'other';
}

/** Local lstat with the parent check (see the header), memoized per directory. */
export class LocalPaths {
  private readonly dirs = new Map<string, Promise<PathState>>();
  constructor(readonly root: string) {}

  private async kind(bare: string): Promise<PathState> {
    try {
      return kindOfStats(await lstat(path.join(this.root, bare)));
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT' || (err as { code?: string }).code === 'ENOTDIR') return 'none';
      throw err;
    }
  }

  /** `ok` when every parent of `bare` is a real directory, `none` when one is missing, else `unsafe`. */
  private async parents(bare: string): Promise<'ok' | 'none' | 'unsafe'> {
    const parts = bare.split('/');
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      let k = this.dirs.get(dir);
      if (!k) {
        k = this.kind(dir);
        this.dirs.set(dir, k);
      }
      const st = await k;
      if (st !== 'dir') return st === 'none' ? 'none' : 'unsafe';
    }
    return 'ok';
  }

  async state(p: string): Promise<PathState> {
    const bare = stripSlash(p);
    if (!isPlainRelative(bare)) return 'unsafe';
    const par = await this.parents(bare);
    return par === 'ok' ? this.kind(bare) : par;
  }

  /** Delete planned paths in the given order (deepest first): files unlinked, folders only when empty. */
  async delete(paths: readonly string[], signal: AbortSignal): Promise<DeleteOutcome[]> {
    const out: DeleteOutcome[] = [];
    for (const p of paths) {
      signal.throwIfAborted();
      const wantDir = p.endsWith('/');
      const bare = stripSlash(p);
      if (!isPlainRelative(bare)) {
        out.push('invalid');
        continue;
      }
      const par = await this.parents(bare);
      if (par !== 'ok') {
        out.push(par);
        continue;
      }
      const k = await this.kind(bare);
      if (k === 'none') {
        out.push('none');
        continue;
      }
      if (wantDir !== (k === 'dir')) {
        out.push('kind');
        continue;
      }
      try {
        await (wantDir ? rmdir : unlink)(path.join(this.root, bare));
        out.push('deleted');
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === 'ENOTEMPTY' || code === 'EEXIST') out.push('notempty');
        else if (code === 'ENOENT') out.push('none');
        else out.push(`error:${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return out;
  }
}

/**
 * PHP run on the remote with `wp eval-file - --skip-wordpress` in the site root: `stat` prints the
 * PathState of each path, `delete` the DeleteOutcome of each (in order; a `dir/` path is removed only when
 * empty, anything else is unlinked). The NUL-separated paths are base64 inside the payload (stdin): data
 * only, never a shell word or PHP code. One JSON array after the NAVETTE_JSON: marker.
 */
export function remotePathsPhp(op: 'stat' | 'delete', paths: readonly string[]): string {
  const data = Buffer.from(paths.join('\0'), 'utf8').toString('base64');
  return `<?php
// Navette (SSH sync): ${op} exact paths under the current directory (the site root).
$nv_op = '${op}';
$nv_paths = explode("\\0", base64_decode('${data}'));
function nv_kind($p) {
  clearstatcache();
  $s = @lstat($p);
  if ($s === false) return 'none';
  $t = $s['mode'] & 0170000;
  if ($t === 0100000) return 'file';
  if ($t === 0040000) return 'dir';
  if ($t === 0120000) return 'symlink';
  return 'other';
}
function nv_parents($p) {
  static $dirs = array();
  $parts = explode('/', $p);
  array_pop($parts);
  $cur = '';
  foreach ($parts as $part) {
    $cur = $cur === '' ? $part : $cur . '/' . $part;
    if (!isset($dirs[$cur])) $dirs[$cur] = nv_kind($cur);
    if ($dirs[$cur] !== 'dir') return $dirs[$cur] === 'none' ? 'none' : 'unsafe';
  }
  return 'ok';
}
function nv_plain($p) {
  if ($p === '' || $p[0] === '/' || strpos($p, "\\0") !== false) return false;
  foreach (explode('/', $p) as $s) if ($s === '' || $s === '.' || $s === '..') return false;
  return true;
}
$nv_out = array();
foreach ($nv_paths as $nv_p) {
  $nv_dir = substr($nv_p, -1) === '/';
  $nv_bare = $nv_dir ? substr($nv_p, 0, -1) : $nv_p;
  if (!nv_plain($nv_bare)) { $nv_out[] = $nv_op === 'stat' ? 'unsafe' : 'invalid'; continue; }
  $nv_par = nv_parents($nv_bare);
  if ($nv_par !== 'ok') { $nv_out[] = $nv_par; continue; }
  $nv_k = nv_kind($nv_bare);
  if ($nv_op === 'stat' || $nv_k === 'none') { $nv_out[] = $nv_k; continue; }
  if ($nv_dir !== ($nv_k === 'dir')) { $nv_out[] = 'kind'; continue; }
  if ($nv_dir ? @rmdir($nv_bare) : @unlink($nv_bare)) { $nv_out[] = 'deleted'; continue; }
  $nv_left = $nv_dir ? @scandir($nv_bare) : false;
  if (is_array($nv_left) && count($nv_left) > 2) { $nv_out[] = 'notempty'; continue; }
  $nv_e = error_get_last();
  $nv_out[] = 'error:' . ($nv_e ? $nv_e['message'] : 'failed');
}
echo "\\nNAVETTE_JSON:" . json_encode($nv_out, JSON_INVALID_UTF8_SUBSTITUTE) . "\\n";
`;
}

const PATH_STATES: ReadonlySet<string> = new Set(['none', 'file', 'dir', 'symlink', 'other', 'unsafe']);
const DELETE_OUTCOMES: ReadonlySet<string> = new Set(['deleted', 'none', 'unsafe', 'kind', 'notempty', 'invalid']);

/** The JSON array REMOTE_PATHS_PHP printed, checked (one valid answer per path), else REMOTE_HELPER_FAILED. */
export function parseRemotePathsOutput(stdout: string, op: 'stat', count: number): PathState[];
export function parseRemotePathsOutput(stdout: string, op: 'delete', count: number): DeleteOutcome[];
export function parseRemotePathsOutput(stdout: string, op: 'stat' | 'delete', count: number): string[] {
  const line = stdout
    .split(/\r?\n/)
    .reverse()
    .find((l) => l.startsWith('NAVETTE_JSON:'));
  let parsed: unknown;
  try {
    parsed = line ? JSON.parse(line.slice('NAVETTE_JSON:'.length)) : undefined;
  } catch {
    parsed = undefined;
  }
  const ok = (v: unknown): v is string =>
    typeof v === 'string' && (op === 'stat' ? PATH_STATES.has(v) : DELETE_OUTCOMES.has(v) || v.startsWith('error:'));
  if (!Array.isArray(parsed) || parsed.length !== count || !parsed.every(ok)) {
    throw new NavetteError('REMOTE_HELPER_FAILED', `Unexpected answer from the remote file ${op} helper (wp eval-file)`);
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Decisions (pure)
// ---------------------------------------------------------------------------

const isKind = (st: PathState, dir: boolean): boolean => (dir ? st === 'dir' : st === 'file' || st === 'symlink' || st === 'other');
const kindOf = (p: string, ...states: PathState[]): FileKind => {
  if (p.endsWith('/')) return 'dir';
  const k = states.find((s) => s === 'file' || s === 'symlink' || s === 'other');
  return (k as FileKind | undefined) ?? 'file';
};

/** Path states of both sides, by FileChange path (dest spelling; `source` is asked the source spelling). */
export interface PlannedStates {
  source(p: string): PathState;
  dest(p: string): PathState;
}

/**
 * The planned deletions that still apply (deepest first): the destination still has that kind of entry
 * there, every parent a real directory, and the source still lacks it.
 */
export function decideDeletes(allowed: PlannedFileChanges, st: PlannedStates): { deletes: string[]; skipped: SkippedFileChange[] } {
  const deletes: string[] = [];
  const skipped: SkippedFileChange[] = [];
  for (const p of allowed.delete) {
    const d = st.dest(p);
    const skip = (reason: SkippedFileChange['reason'], s: PathState = 'none'): void => {
      skipped.push({ path: p, action: 'delete', kind: kindOf(p, d, s), reason });
    };
    if (d === 'none') skip('gone');
    else if (d === 'unsafe' || !isKind(d, p.endsWith('/'))) skip('exists');
    else {
      const s = st.source(p);
      if (s !== 'none' && s !== 'unsafe') skip('changed', s);
      else deletes.push(p);
    }
  }
  return { deletes: deletes.sort(deepestFirst), skipped };
}

/** Outcomes of the deletions (DeleteOutcome by path) as skipped changes; `deleted` paths are not listed. */
export function deleteOutcomesSkipped(paths: readonly string[], outcomes: readonly DeleteOutcome[]): { deleted: string[]; skipped: SkippedFileChange[]; errors: string[] } {
  const deleted: string[] = [];
  const skipped: SkippedFileChange[] = [];
  const errors: string[] = [];
  paths.forEach((p, i) => {
    const o = outcomes[i] ?? 'error:no answer';
    const kind: FileKind = p.endsWith('/') ? 'dir' : 'file';
    if (o === 'deleted') deleted.push(p);
    else if (o === 'none') skipped.push({ path: p, action: 'delete', kind, reason: 'gone' });
    else if (o === 'unsafe' || o === 'kind' || o === 'notempty' || o === 'invalid') skipped.push({ path: p, action: 'delete', kind, reason: 'exists' });
    else errors.push(`Could not delete ${p}: ${o.slice('error:'.length)}`);
  });
  return { deleted, skipped, errors };
}

/**
 * The planned adds and updates that still apply. Add: the source still has that kind of entry, the
 * destination has nothing there (or only what the deletions just removed). Update: both sides still have
 * that kind of entry. `deleted`: destination paths the deletions removed.
 */
export function decideWrites(
  allowed: PlannedFileChanges,
  st: PlannedStates,
  deleted: ReadonlySet<string> = new Set(),
): { adds: string[]; updates: string[]; skipped: SkippedFileChange[] } {
  const removed = new Set([...deleted].map(stripSlash));
  const cleared = (p: string): boolean => {
    const parts = stripSlash(p).split('/');
    for (let i = parts.length; i > 0; i--) if (removed.has(parts.slice(0, i).join('/'))) return true;
    return false;
  };
  const adds: string[] = [];
  const updates: string[] = [];
  const skipped: SkippedFileChange[] = [];
  const check = (p: string, action: Exclude<FileAction, 'delete'>): boolean => {
    const dir = p.endsWith('/');
    const s = st.source(p);
    let d = st.dest(p);
    if (d !== 'none' && cleared(p)) d = 'none';
    const skip = (reason: SkippedFileChange['reason']): false => {
      skipped.push({ path: p, action, kind: kindOf(p, s, d), reason });
      return false;
    };
    if (s === 'none' || s === 'unsafe') return skip('gone');
    if (!isKind(s, dir)) return skip('changed');
    if (action === 'add') return d === 'none' ? true : skip('exists');
    if (d === 'none') return skip('gone');
    return d === 'unsafe' || !isKind(d, dir) ? skip('changed') : true;
  };
  for (const p of allowed.add) if (check(p, 'add')) adds.push(p);
  for (const p of allowed.update) if (check(p, 'update')) updates.push(p);
  return { adds: adds.sort(byPath), updates: updates.sort(byPath), skipped };
}

// ---------------------------------------------------------------------------
// Pulls onto an insensitive local disk (T62's name rules)
// ---------------------------------------------------------------------------

/** Resolves a relative path to the spelling the local disk already has, component by component. */
export function localSpelling(root: string, fold: (p: string) => string): (rel: string) => Promise<string> {
  const dirs = new Map<string, Promise<{ exact: Set<string>; folded: Map<string, string> } | undefined>>();
  const list = (dir: string): Promise<{ exact: Set<string>; folded: Map<string, string> } | undefined> => {
    let p = dirs.get(dir);
    if (!p) {
      p = readdir(path.join(root, dir)).then(
        (names) => {
          const folded = new Map<string, string>();
          for (const n of names.sort()) if (!folded.has(fold(n))) folded.set(fold(n), n);
          return { exact: new Set(names), folded };
        },
        () => undefined,
      );
      dirs.set(dir, p);
    }
    return p;
  };
  return async (rel) => {
    const parts = rel.split('/');
    const out: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      const names = await list(out.join('/'));
      const name = names?.exact.has(part) ? part : names?.folded.get(fold(part));
      if (name === undefined) return [...out, ...parts.slice(i)].join('/');
      out.push(name);
    }
    return out.join('/');
  };
}

/**
 * A pull's rsync plan (`-ii`: `sourceEntries` lists every remote entry) under the local disk's name rules:
 * SYNC_NAME_COLLISION when remote names would merge into one local file; a deletion of a local entry that
 * folds to a remote name is dropped (it is that remote entry's local file: rsync writes it in place); adds
 * and updates carry the local spelling of what exists locally. `sourceOf`: local spelling -> remote
 * spelling (bare paths), where they differ.
 */
export async function foldPullChanges(
  changes: readonly FileChange[],
  sourceEntries: ReadonlyArray<{ path: string; kind: FileKind }>,
  fold: (p: string) => string,
  spelling: (rel: string) => Promise<string>,
  label: string,
): Promise<{ changes: FileChange[]; sourceOf: Map<string, string> }> {
  const manifest: Manifest = new Map();
  for (const e of sourceEntries) {
    const bare = stripSlash(e.path);
    if (bare && bare !== '.') manifest.set(bare, { kind: e.kind, size: 0, mtime: 0, mode: 0 });
  }
  assertNoNameCollisions([{ manifest, label }], fold);
  const remoteKeys = new Set([...manifest.keys()].map(fold));
  const out: FileChange[] = [];
  const sourceOf = new Map<string, string>();
  for (const c of changes) {
    const bare = stripSlash(c.path);
    if (c.action === 'delete') {
      if (!remoteKeys.has(fold(bare))) out.push(c);
      continue;
    }
    const local = await spelling(bare);
    if (local === bare) {
      out.push(c);
      continue;
    }
    sourceOf.set(local, bare);
    out.push({ ...c, path: c.path.endsWith('/') ? `${local}/` : local });
  }
  return { changes: out, sourceOf };
}
