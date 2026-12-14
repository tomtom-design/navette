/*
 * SSH apply of a previewed plan (T69), the rsync counterpart of tree.ts restrictDiff:
 *
 * - right before the apply, every planned path is checked again on both sides (cheap: lstat locally, one
 *   remote helper call for the remote side), and a change that no longer applies is skipped and reported
 *   (SkippedFileChange): a planned add whose destination now exists, an update whose source vanished...
 * - deletions are made from the explicit list, never by `rsync --delete`: locally with fs calls, remotely
 *   with the remote paths helper (remotePathsPhp: WP-CLI `eval-file -`, the paths travel on stdin as data);
 * - writes go through `rsync --files-from` with exactly the remaining paths (see ssh-transport.ts);
 * - order (planApply): all writes first, plain deletions last, so a failed write leaves no planned deletion
 *   applied; only the deletions a kind change needs (a file becoming a folder...) run early, right before
 *   the writes that replace them.
 *
 * A path is only touched when every parent directory on that side is a real directory (not a symlink, not
 * a file): nothing outside the root is reached, and rsync never replaces a symlinked folder.
 *
 * Pulls onto a case/normalization-insensitive local disk (APFS default) also get T62's name rules
 * (foldPullChanges): remote names that would merge locally refuse the sync (unless a `keep-newest` pull
 * resolves groups of files: the newest of each is kept, the others left out, T122), and a remote/local pair
 * that is one local file is an update in place (never an add plus a delete), shown with the local spelling.
 * Pushes from such a disk refuse a plan that touches remote names it would merge (assertPushNameRules).
 */
import { lstat, readdir, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { NavetteError } from '../../errors.js';
import type { CollisionFolder, FileAction, FileChange, FileKind, NameCollisionGroup, NameCollisionMode, PlannedFileChanges, SkippedFileChange } from '../types.js';
import { assertNoNameCollisions, collisionFolders, collisionsResolvable, keepNewest, nameCollisionError, nameCollisions } from '../shared/local-names.js';
import type { CollisionResolution } from '../shared/local-names.js';
import { isStepTimeout } from '../shared/step-timeout.js';
import type { FilterMatcher } from '../shared/filter.js';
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

  /**
   * Delete planned paths in the given order (deepest first): files unlinked, folders only when empty.
   * `onOutcome` gets each outcome as soon as it is known (a cancel keeps the ones already reported).
   */
  async delete(paths: readonly string[], signal: AbortSignal, onOutcome?: (p: string, o: DeleteOutcome) => void): Promise<DeleteOutcome[]> {
    const out: DeleteOutcome[] = [];
    for (const p of paths) {
      signal.throwIfAborted();
      const o = await this.deleteOne(p);
      out.push(o);
      onOutcome?.(p, o);
    }
    return out;
  }

  private async deleteOne(p: string): Promise<DeleteOutcome> {
    const wantDir = p.endsWith('/');
    const bare = stripSlash(p);
    if (!isPlainRelative(bare)) return 'invalid';
    const par = await this.parents(bare);
    if (par !== 'ok') return par;
    const k = await this.kind(bare);
    if (k === 'none') return 'none';
    if (wantDir !== (k === 'dir')) return 'kind';
    try {
      await (wantDir ? rmdir : unlink)(path.join(this.root, bare));
      return 'deleted';
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'ENOTEMPTY' || code === 'EEXIST') return 'notempty';
      if (code === 'ENOENT') return 'none';
      return `error:${err instanceof Error ? err.message : String(err)}`;
    }
  }
}

export type RemotePathsOp = 'stat' | 'delete' | 'list' | 'mtime' | 'mode';

/**
 * PHP run on the remote with `wp eval-file - --skip-wordpress` in the site root. Before anything, it checks
 * that realpath(getcwd()) is the realpath of the expected root, else it prints an `error` line and does
 * nothing. Then one JSON line per path as it goes (`{"nv":"r","i":<index>,"r":<answer>}`, flushed), and a
 * final `{"nv":"end"}` line: a helper that dies midway still told what it already did. Answers: `stat`
 * the PathState, `delete` the DeleteOutcome (a `dir/` path is removed only when empty, anything else is
 * unlinked), `list` the PathState of a folder (`''` = the root) and, for a folder, its names (`n`, folders
 * with a trailing `/`), `mtime` the PathState and, for a regular file, its modification time (`m`, whole
 * seconds, lstat), `mode` (T136) the PathState and, for a folder, its permission bits (`p`, `& 07777`,
 * lstat). The op, the root and the paths are base64 JSON inside the payload (stdin): data only,
 * never a shell word or PHP code.
 */
export function remotePathsPhp(op: RemotePathsOp, root: string, paths: readonly string[]): string {
  const data = Buffer.from(JSON.stringify({ op, root, paths }), 'utf8').toString('base64');
  return `<?php
// Navette (SSH sync): ${op} exact paths under the site root (the current directory, checked first).
$nv_in = json_decode(base64_decode('${data}'), true);
function nv_say($a) {
  echo json_encode($a, JSON_INVALID_UTF8_SUBSTITUTE | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE), "\\n";
  flush();
}
while (ob_get_level() > 0 && @ob_end_flush()) {}
echo "\\n";
if (!is_array($nv_in) || !isset($nv_in['op'], $nv_in['root'], $nv_in['paths']) || !is_string($nv_in['root']) || !is_array($nv_in['paths'])
    || !in_array($nv_in['op'], array('stat', 'delete', 'list', 'mtime', 'mode'), true)) {
  nv_say(array('nv' => 'error', 'reason' => 'input'));
  exit(3);
}
$nv_op = $nv_in['op'];
$nv_here = @getcwd() === false ? false : @realpath(getcwd());
$nv_root = @realpath($nv_in['root']);
if ($nv_here === false || $nv_root === false || $nv_here !== $nv_root) {
  nv_say(array('nv' => 'error', 'reason' => 'root', 'cwd' => $nv_here === false ? '' : $nv_here, 'root' => $nv_in['root']));
  exit(3);
}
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
function nv_answer($op, $p) {
  $dir = substr($p, -1) === '/';
  $bare = $dir ? substr($p, 0, -1) : $p;
  if ($op === 'list' && $bare === '') {
    $k = 'dir';
  } else {
    if (!nv_plain($bare)) return array('r' => $op === 'delete' ? 'invalid' : 'unsafe');
    $par = nv_parents($bare);
    if ($par !== 'ok') return array('r' => $par);
    $k = nv_kind($bare);
  }
  if ($op === 'stat' || $k === 'none' || ($op === 'mtime' && $k !== 'file') || ($op === 'mode' && $k !== 'dir')) return array('r' => $k);
  if ($op === 'mtime') {
    $s = @lstat($bare);
    return $s === false ? array('r' => 'none') : array('r' => 'file', 'm' => (int) $s['mtime']);
  }
  if ($op === 'mode') {
    $s = @lstat($bare);
    return $s === false ? array('r' => 'none') : array('r' => 'dir', 'p' => $s['mode'] & 07777);
  }
  if ($op === 'list') {
    if ($k !== 'dir') return array('r' => $k);
    $names = @scandir($bare === '' ? '.' : $bare);
    if ($names === false) { $e = error_get_last(); return array('r' => 'error:' . ($e ? $e['message'] : 'scandir failed')); }
    $n = array();
    foreach ($names as $name) {
      if ($name === '.' || $name === '..') continue;
      $n[] = nv_kind($bare === '' ? $name : $bare . '/' . $name) === 'dir' ? $name . '/' : $name;
    }
    return array('r' => 'dir', 'n' => $n);
  }
  if ($dir !== ($k === 'dir')) return array('r' => 'kind');
  if ($dir ? @rmdir($bare) : @unlink($bare)) return array('r' => 'deleted');
  $left = $dir ? @scandir($bare) : false;
  if (is_array($left) && count($left) > 2) return array('r' => 'notempty');
  $e = error_get_last();
  return array('r' => 'error:' . ($e ? $e['message'] : 'failed'));
}
foreach (array_values($nv_in['paths']) as $nv_i => $nv_p) {
  nv_say(array('nv' => 'r', 'i' => $nv_i) + nv_answer($nv_op, (string) $nv_p));
}
nv_say(array('nv' => 'end', 'n' => count($nv_in['paths'])));
`;
}

const PATH_STATES: ReadonlySet<string> = new Set(['none', 'file', 'dir', 'symlink', 'other', 'unsafe']);
const DELETE_OUTCOMES: ReadonlySet<string> = new Set(['deleted', 'none', 'unsafe', 'kind', 'notempty', 'invalid']);

/**
 * One answer of the remote paths helper: `r` the PathState / DeleteOutcome, `n` the names of a listed
 * folder, `m` the modification time of a file (`mtime`, whole seconds), `p` the permission bits of a
 * folder (`mode`).
 */
export interface RemotePathAnswer {
  i: number;
  r: string;
  n?: string[];
  m?: number;
  p?: number;
}

/**
 * Reads the remote paths helper's stdout line by line (as it arrives): valid answers are kept (and
 * returned by `push`), anything else is ignored (PHP notices...). `complete` once every path has an answer
 * and the end line came; `refusal` when the helper refused to run (wrong directory, bad input).
 */
export class RemotePathsReader {
  private readonly answers: Array<RemotePathAnswer | undefined>;
  private ended = false;
  refusal: { reason: string; cwd?: string; root?: string } | undefined;

  constructor(
    private readonly op: RemotePathsOp,
    count: number,
  ) {
    this.answers = new Array<RemotePathAnswer | undefined>(count).fill(undefined);
  }

  push(line: string): RemotePathAnswer | undefined {
    const t = line.trim();
    if (!t.startsWith('{"nv":')) return undefined;
    let v: unknown;
    try {
      v = JSON.parse(t);
    } catch {
      return undefined;
    }
    const o = v as { nv?: unknown; i?: unknown; r?: unknown; n?: unknown; m?: unknown; p?: unknown; reason?: unknown; cwd?: unknown; root?: unknown };
    if (o.nv === 'end') this.ended = true;
    if (o.nv === 'error') {
      this.refusal = {
        reason: typeof o.reason === 'string' ? o.reason : 'unknown',
        ...(typeof o.cwd === 'string' ? { cwd: o.cwd } : {}),
        ...(typeof o.root === 'string' ? { root: o.root } : {}),
      };
    }
    if (o.nv !== 'r' || typeof o.i !== 'number' || !Number.isInteger(o.i) || o.i < 0 || o.i >= this.answers.length || this.answers[o.i]) return undefined;
    if (typeof o.r !== 'string') return undefined;
    const r = o.r;
    const valid = r.startsWith('error:') ? this.op === 'delete' || this.op === 'list' : this.op === 'delete' ? DELETE_OUTCOMES.has(r) : PATH_STATES.has(r);
    if (!valid) return undefined;
    const a: RemotePathAnswer = { i: o.i, r };
    if (this.op === 'list' && r === 'dir') {
      if (!Array.isArray(o.n) || !o.n.every((x) => typeof x === 'string')) return undefined;
      a.n = o.n;
    }
    if (this.op === 'mtime' && r === 'file') {
      if (typeof o.m !== 'number' || !Number.isFinite(o.m)) return undefined;
      a.m = o.m;
    }
    if (this.op === 'mode' && r === 'dir') {
      if (typeof o.p !== 'number' || !Number.isInteger(o.p) || o.p < 0 || o.p > 0o7777) return undefined;
      a.p = o.p;
    }
    this.answers[o.i] = a;
    return a;
  }

  /** Indexes of the paths without an answer. */
  missing(): number[] {
    return this.answers.flatMap((a, i) => (a ? [] : [i]));
  }

  get complete(): boolean {
    return this.ended && this.missing().length === 0;
  }
}

/**
 * Runs `run` over `paths` in batches of `size`; `onAnswer` gets every answer as it arrives (in batch order).
 * A batch that fails (or answers only part of its paths) stops there with REMOTE_HELPER_FAILED: the answers
 * already given (this batch's and the earlier ones') stay given; `details.unknown` = this batch's paths
 * without an answer (done or not: unknown), `details.notTried` = the later batches' paths, `details.done` =
 * how many paths were answered. A call that timed out stops the same way but stays SYNC_STEP_TIMEOUT (its
 * message and details, plus this report); a cancel (`signal`) is rethrown as is.
 */
export async function runPathBatches<A>(o: {
  paths: readonly string[];
  size: number;
  /** Message prefix, e.g. `Could not delete files on <host>`. */
  what: string;
  run: (chunk: readonly string[], answer: (j: number, a: A) => void) => Promise<void>;
  onAnswer: (path: string, a: A) => void;
  signal?: AbortSignal;
}): Promise<void> {
  let done = 0;
  for (let i = 0; i < o.paths.length; i += o.size) {
    const chunk = o.paths.slice(i, i + o.size);
    const got = new Set<number>();
    let failure: unknown;
    try {
      await o.run(chunk, (j, a) => {
        if (j < 0 || j >= chunk.length || got.has(j)) return;
        got.add(j);
        done++;
        o.onAnswer(chunk[j]!, a);
      });
    } catch (err) {
      // A cancel: the job ends as cancelled.
      if (o.signal?.aborted) throw err;
      failure = err;
    }
    if (failure === undefined && got.size === chunk.length) continue;
    // A helper that refused to start (details.nothingDone: wrong directory...) did none of its paths.
    const nothingDone = failure instanceof NavetteError && failure.details?.nothingDone === true;
    const unanswered = chunk.filter((_, j) => !got.has(j));
    const unknown = nothingDone ? [] : unanswered;
    const notTried = [...(nothingDone ? unanswered : []), ...o.paths.slice(i + o.size)];
    const reason = failure === undefined ? 'the remote helper did not answer for every path' : failure instanceof Error ? failure.message : JSON.stringify(failure);
    const notes: string[] = [];
    if (done > 0 || !nothingDone) notes.push(`${done} path(s) done before it stopped`);
    if (unknown.length > 0) notes.push(`unknown state: ${unknown.slice(0, 10).join(', ')}${unknown.length > 10 ? `, ... (${unknown.length - 10} more)` : ''}`);
    if (notTried.length > 0) notes.push(`${notTried.length} path(s) not tried`);
    if (isStepTimeout(failure)) {
      // A call that timed out stays SYNC_STEP_TIMEOUT (its step), with the same report.
      throw new NavetteError('SYNC_STEP_TIMEOUT', `${failure.message}${notes.length > 0 ? `. ${notes.join('; ')}` : ''}`, {
        cause: failure,
        details: { ...failure.details, done, unknown, notTried },
      });
    }
    throw new NavetteError('REMOTE_HELPER_FAILED', `${o.what}: ${reason}${notes.length > 0 ? `. ${notes.join('; ')}` : ''}`, {
      ...(failure !== undefined ? { cause: failure } : {}),
      details: { done, unknown, notTried },
    });
  }
}

// ---------------------------------------------------------------------------
// Decisions (pure)
// ---------------------------------------------------------------------------

const isKind = (st: PathState, dir: boolean): boolean => (dir ? st === 'dir' : st === 'file' || st === 'symlink' || st === 'other');
/** FileKind of a planned path: `dir/` paths are folders, else the first non-folder kind a side has there. */
export const plannedKind = (p: string, ...states: PathState[]): FileKind => {
  if (p.endsWith('/')) return 'dir';
  const k = states.find((s) => s === 'file' || s === 'symlink' || s === 'other');
  return (k as FileKind | undefined) ?? 'file';
};

/** Path states of both sides, by FileChange path (dest spelling; `source` is asked the source spelling). */
export interface PlannedStates {
  source(p: string): PathState;
  dest(p: string): PathState;
}

/** Every leading part of a bare path: `a`, `a/b`, `a/b/c` for `a/b/c`. */
function prefixes(bare: string): string[] {
  const parts = bare.split('/');
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}

/**
 * Which writes (FileChange paths) replace one of `deletes` (FileChange paths): a write at the same name
 * (another kind), inside it (a file becoming a folder), or a non-folder write above it (a folder becoming a
 * file or a symlink: its contents go first).
 */
function replacesOneOf(deletes: readonly string[]): (write: string) => boolean {
  const at = new Set(deletes.map(stripSlash));
  const above = new Set(deletes.flatMap((d) => prefixes(stripSlash(d)).slice(0, -1)));
  return (w) => {
    const bare = stripSlash(w);
    return prefixes(bare).some((q) => at.has(q)) || (!w.endsWith('/') && above.has(bare));
  };
}

/** The `deletes` that one of `writes` replaces (see replacesOneOf), in their order. */
function replacedBy(deletes: readonly string[], writes: readonly string[]): string[] {
  const written = new Set(writes.flatMap((w) => prefixes(stripSlash(w))));
  const nonDirs = new Set(writes.filter((w) => !w.endsWith('/')).map(stripSlash));
  return deletes.filter((d) => {
    const bare = stripSlash(d);
    return written.has(bare) || prefixes(bare).slice(0, -1).some((q) => nonDirs.has(q));
  });
}

/**
 * The planned deletions that still apply (deepest first): the destination still has that kind of entry
 * there, every parent a real directory, and the source still lacks it, or has another kind of entry there
 * that a planned write puts in its place (a kind change: a file becoming a folder or a symlink...).
 */
export function decideDeletes(allowed: PlannedFileChanges, st: PlannedStates): { deletes: string[]; skipped: SkippedFileChange[] } {
  const written = new Set([...allowed.add, ...allowed.update].flatMap((w) => prefixes(stripSlash(w))));
  const deletes: string[] = [];
  const skipped: SkippedFileChange[] = [];
  for (const p of allowed.delete) {
    const d = st.dest(p);
    const skip = (reason: SkippedFileChange['reason'], s: PathState = 'none'): void => {
      skipped.push({ path: p, action: 'delete', kind: plannedKind(p, d, s), reason });
    };
    if (d === 'none') skip('gone');
    else if (d === 'unsafe' || !isKind(d, p.endsWith('/'))) skip('exists');
    else {
      const s = st.source(p);
      if (s === 'none' || s === 'unsafe') deletes.push(p);
      else if (!isKind(s, p.endsWith('/')) && written.has(stripSlash(p))) deletes.push(p);
      else skip('changed', s);
    }
  }
  return { deletes: deletes.sort(deepestFirst), skipped };
}

/** What a deletion's DeleteOutcome reports: deleted, a skipped change (`gone`, `exists`), or an error message. */
export function deleteReport(p: string, o: string): { deleted: true } | { skipped: SkippedFileChange } | { error: string } {
  const kind: FileKind = p.endsWith('/') ? 'dir' : 'file';
  if (o === 'deleted') return { deleted: true };
  if (o === 'none') return { skipped: { path: p, action: 'delete', kind, reason: 'gone' } };
  if (o === 'unsafe' || o === 'kind' || o === 'notempty' || o === 'invalid') return { skipped: { path: p, action: 'delete', kind, reason: 'exists' } };
  return { error: `Could not delete ${p}: ${o.startsWith('error:') ? o.slice('error:'.length) : o}` };
}

/**
 * The planned adds and updates that still apply. Add: the source still has that kind of entry, the
 * destination has nothing there (or only what `cleared`, deletions made first, removes). Update: both
 * sides still have that kind of entry.
 */
export function decideWrites(
  allowed: PlannedFileChanges,
  st: PlannedStates,
  cleared: ReadonlySet<string> = new Set(),
): { adds: string[]; updates: string[]; skipped: SkippedFileChange[] } {
  const removed = new Set([...cleared].map(stripSlash));
  const isCleared = (p: string): boolean => prefixes(stripSlash(p)).some((q) => removed.has(q));
  const adds: string[] = [];
  const updates: string[] = [];
  const skipped: SkippedFileChange[] = [];
  const check = (p: string, action: Exclude<FileAction, 'delete'>): boolean => {
    const dir = p.endsWith('/');
    const s = st.source(p);
    let d = st.dest(p);
    if (d !== 'none' && isCleared(p)) d = 'none';
    const skip = (reason: SkippedFileChange['reason']): false => {
      skipped.push({ path: p, action, kind: plannedKind(p, s, d), reason });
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

/** The apply of a re-checked plan, in order (see transferPlanned in ssh-transport.ts). */
export interface ApplyPlan {
  /** 1. Writes that replace nothing: adds, then updates. */
  writes: { adds: string[]; updates: string[] };
  /** 2. Kind changes: the deletions they need (deepest first), then the writes that replace them. */
  kindChange: { deletes: string[]; adds: string[]; updates: string[] };
  /** 3. Every other planned deletion (deepest first), once every write succeeded. */
  deletes: string[];
  skipped: SkippedFileChange[];
}

/**
 * Orders the planned changes that still apply: writes first, plain deletions last (a failed write leaves
 * no planned deletion applied). Only the deletions a kind change needs (the old entry where a write puts
 * another kind, a folder's planned contents before the folder) come earlier, right before their writes.
 */
export function planApply(allowed: PlannedFileChanges, st: PlannedStates): ApplyPlan {
  const del = decideDeletes(allowed, st);
  const planned = replacedBy(del.deletes, [...allowed.add, ...allowed.update]);
  const w = decideWrites(allowed, st, new Set(planned));
  const early = replacedBy(del.deletes, [...w.adds, ...w.updates]);
  const replaces = replacesOneOf(early);
  const earlySet = new Set(early);
  return {
    writes: { adds: w.adds.filter((p) => !replaces(p)), updates: w.updates.filter((p) => !replaces(p)) },
    kindChange: { deletes: early, adds: w.adds.filter(replaces), updates: w.updates.filter(replaces) },
    deletes: del.deletes.filter((p) => !earlySet.has(p)),
    skipped: [...del.skipped, ...w.skipped],
  };
}

/** The kind-change writes (FileChange paths) that a failed early deletion leaves blocked. */
export function blockedWrites(writes: readonly string[], failedDeletes: readonly string[]): Set<string> {
  if (failedDeletes.length === 0) return new Set();
  const replaces = replacesOneOf(failedDeletes);
  return new Set(writes.filter(replaces));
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
 * SYNC_NAME_COLLISION when remote names would merge into one local file (`resolvable` when every such
 * group holds only files); a deletion of a local entry that folds to a remote name is dropped (it is that
 * remote entry's local file: rsync writes it in place); adds and updates carry the local spelling of what
 * exists locally. `sourceOf`: local spelling -> remote spelling (bare paths), where they differ.
 *
 * `collisions: 'keep-newest'` (contract sync-name-collisions) resolves groups of files instead: `mtimes`
 * reads the remote times of their members (a member that is no longer a file: SYNC_PLAN_STALE), each group
 * keeps its newest (keepNewest), and the others are left out of the changes, listed in `skipped` (reason
 * `name-collision`, with the action rsync gave them, `update` when it listed them unchanged).
 * `nameCollisions` is set when a group was resolved.
 */
export async function foldPullChanges(
  changes: readonly FileChange[],
  sourceEntries: ReadonlyArray<{ path: string; kind: FileKind }>,
  fold: (p: string) => string,
  spelling: (rel: string) => Promise<string>,
  label: string,
  opts: { collisions?: NameCollisionMode | undefined; mtimes?: (paths: readonly string[]) => Promise<ReadonlyMap<string, number>> } = {},
): Promise<{
  changes: FileChange[];
  sourceOf: Map<string, string>;
  nameCollisions?: { groups: NameCollisionGroup[]; folders: CollisionFolder[]; sameTime: string[] };
  skipped: SkippedFileChange[];
}> {
  const manifest: Manifest = new Map();
  for (const e of sourceEntries) {
    const bare = stripSlash(e.path);
    if (bare && bare !== '.') manifest.set(bare, { kind: e.kind, size: 0, mtime: 0, mode: 0 });
  }
  const groups = nameCollisions(manifest, fold);
  let resolved: CollisionResolution | undefined;
  if (groups.length > 0) {
    const resolvable = collisionsResolvable(groups, manifest);
    if (opts.collisions !== 'keep-newest' || !resolvable || !opts.mtimes) throw nameCollisionError([{ label, groups, manifest }], resolvable);
    const members = groups.flat();
    const times = await opts.mtimes(members);
    const changed = members.find((p) => times.get(p) === undefined);
    if (changed !== undefined) throw new NavetteError('SYNC_PLAN_STALE', `${changed} changed on ${label} while the files were compared: preview again`);
    resolved = keepNewest(groups, (p) => times.get(p)!);
  }
  const remoteKeys = new Set([...manifest.keys()].map(fold));
  const out: FileChange[] = [];
  const sourceOf = new Map<string, string>();
  const leftOutAction = new Map<string, FileAction>();
  for (const c of changes) {
    const bare = stripSlash(c.path);
    if (c.action === 'delete') {
      if (!remoteKeys.has(fold(bare))) out.push(c);
      continue;
    }
    if (resolved?.leftOut.has(bare)) {
      leftOutAction.set(bare, c.action);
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
  if (!resolved) return { changes: out, sourceOf, skipped: [] };
  const skipped: SkippedFileChange[] = [...resolved.leftOut].map(([p, { kept }]) => ({
    path: p,
    action: leftOutAction.get(p) ?? 'update',
    kind: 'file',
    reason: 'name-collision',
    kept,
  }));
  const sameTime = [...resolved.leftOut].filter(([, l]) => l.sameTime).map(([p]) => p);
  return { changes: out, sourceOf, nameCollisions: { groups: resolved.groups, folders: collisionFolders(resolved.groups), sameTime }, skipped };
}

// ---------------------------------------------------------------------------
// Pushes from an insensitive local disk
// ---------------------------------------------------------------------------

/** The remote folders a push plan's paths go through (`''` = the root): what assertPushNameRules needs listed. */
export function planFolders(changes: readonly FileChange[]): string[] {
  const dirs = new Set<string>(['']);
  for (const c of changes) for (const q of prefixes(stripSlash(c.path)).slice(0, -1)) dirs.add(q);
  return [...dirs].sort(byPath);
}

/**
 * The remote entries of listed folders (folder -> names from the paths helper's `list`, folders ending with
 * `/`) as a manifest, without what the sync's filter rules exclude.
 */
export function listingManifest(listing: ReadonlyMap<string, readonly string[]>, matcher?: FilterMatcher): Manifest {
  const manifest: Manifest = new Map();
  for (const [dir, names] of listing) {
    for (const name of names) {
      const isDir = name.endsWith('/');
      const rel = (dir ? `${dir}/` : '') + stripSlash(name);
      if (!matcher?.excluded(rel, isDir)) manifest.set(rel, { kind: isDir ? 'dir' : 'file', size: 0, mtime: 0, mode: 0 });
    }
  }
  return manifest;
}

/**
 * Push name rules (T69 review decision): remote hosts are Linux (case-sensitive), so local names never
 * collide there; but the local APFS source cannot represent two remote names that fold together. A push
 * whose plan touches such a remote pair (either name, anything inside it, another spelling of it) refuses
 * with SYNC_NAME_COLLISION before any write, T62's rule for SFTP/FTP pushes; a pair the plan does not touch
 * is left alone. `remote`: the remote entries along the plan's paths (listingManifest of planFolders).
 */
export function assertPushNameRules(changes: readonly FileChange[], remote: Manifest, fold: (p: string) => string, label: string): void {
  const groups = nameCollisions(remote, fold);
  if (groups.length === 0) return;
  const byKey = new Map(groups.map((g) => [fold(g[0]!), g]));
  const touched = new Set<string[]>();
  for (const c of changes) {
    for (const q of prefixes(stripSlash(c.path))) {
      const g = byKey.get(fold(q));
      if (g) touched.add(g);
    }
  }
  if (touched.size === 0) return;
  const manifest: Manifest = new Map();
  for (const g of touched) for (const p of g) manifest.set(p, remote.get(p)!);
  assertNoNameCollisions([{ manifest, label }], fold);
}
