/*
 * rsync helpers: binary detection (Homebrew rsync 3.x preferred, macOS openrsync fallback),
 * argv building, and parsers for the itemized change list and progress lines of both flavours.
 */
import { access, constants } from 'node:fs/promises';
import { NavetteError } from '../../errors.js';
import { exec } from '../../util/exec.js';
import type { FileAction, FileChange, FileChangeCounts, FileChangeSet, FileKind, FilterRule } from '../types.js';

export type RsyncFlavor = 'gnu' | 'openrsync';

export interface RsyncInfo {
  path: string;
  flavor: RsyncFlavor;
  /** e.g. `3.4.1`; openrsync reports the rsync version it is compatible with (`2.6.9`). */
  version: string;
  protocol: number;
}

/** Candidates in preference order. `NAVETTE_RSYNC` overrides. */
export const RSYNC_CANDIDATES = ['/opt/homebrew/bin/rsync', '/usr/local/bin/rsync', '/usr/bin/rsync'];

/** Output format of itemized lines: `<itemize>|<length>|<name>`. Works with GNU rsync and openrsync. */
export const RSYNC_OUT_FORMAT = '%i|%l|%n';

export function parseRsyncVersion(text: string, path: string): RsyncInfo {
  const first = text.split('\n')[0] ?? '';
  const open = /openrsync:\s*protocol version (\d+)/i.exec(first);
  if (open) {
    const compat = /rsync version ([\d.]+) compatible/i.exec(text);
    return { path, flavor: 'openrsync', version: compat?.[1] ?? '2.6.9', protocol: Number(open[1]) };
  }
  const gnu = /rsync\s+version\s+v?([\d.]+\S*)\s+protocol version (\d+)/i.exec(first);
  if (gnu) return { path, flavor: 'gnu', version: gnu[1]!, protocol: Number(gnu[2]) };
  throw new NavetteError('RSYNC_UNKNOWN', `Unrecognised rsync version output from ${path}: ${first.slice(0, 120)}`);
}

const detected = new Map<string, Promise<RsyncInfo>>();

/** Detect the rsync to use (cached per path). */
export function detectRsync(preferred?: string, env: NodeJS.ProcessEnv = process.env): Promise<RsyncInfo> {
  const key = preferred ?? env.NAVETTE_RSYNC ?? '';
  let p = detected.get(key);
  if (!p) {
    p = (async () => {
      const candidates = preferred ? [preferred] : env.NAVETTE_RSYNC ? [env.NAVETTE_RSYNC] : RSYNC_CANDIDATES;
      for (const c of candidates) {
        try {
          await access(c, constants.X_OK);
        } catch {
          continue;
        }
        const res = await exec(c, ['--version'], { logCommand: false, timeoutMs: 10_000, okExitCodes: [0, 1] });
        return parseRsyncVersion(res.stdout || res.stderr, c);
      }
      throw new NavetteError('RSYNC_NOT_FOUND', `rsync not found (tried ${candidates.join(', ')})`);
    })();
    p.catch(() => detected.delete(key));
    detected.set(key, p);
  }
  return p;
}

/** Filter rules → rsync argv (`--include=` / `--exclude=`), order preserved (first match wins). */
export function filterArgs(rules: readonly FilterRule[]): string[] {
  return rules.map((r) => `--${r.type}=${r.pattern}`);
}

export interface RsyncTransferArgs {
  rsync: RsyncInfo;
  remoteShell: string;
  source: string;
  dest: string;
  filters?: readonly FilterRule[];
  delete?: boolean;
  dryRun?: boolean;
  progress?: boolean;
  /** Also itemize unchanged entries (`-ii`, GNU rsync and openrsync): every source entry is listed. */
  itemizeUnchanged?: boolean;
  extra?: readonly string[];
}

/**
 * argv for a docroot transfer. `-rlpt` (no owner/group: pointless as non-root and noisy on shared
 * hosts), `-z` compression, itemized out-format for parsing.
 */
export function buildRsyncArgs(a: RsyncTransferArgs): string[] {
  const args = ['-rlptz', `--out-format=${RSYNC_OUT_FORMAT}`];
  if (a.itemizeUnchanged) args.push('-ii');
  if (a.dryRun) args.push('--dry-run');
  if (a.delete) args.push('--delete');
  if (a.progress && !a.dryRun) args.push('--progress');
  args.push(...filterArgs(a.filters ?? []));
  args.push(...(a.extra ?? []));
  args.push('-e', a.remoteShell, a.source, a.dest);
  return args;
}

export interface RsyncFilesFromArgs {
  rsync: RsyncInfo;
  remoteShell: string;
  source: string;
  dest: string;
  /** Local file with the NUL-separated relative paths (see filesFromList). */
  listFile: string;
  /** Never replace an entry that exists on the destination (`--ignore-existing`): for planned adds. */
  ignoreExisting?: boolean;
  /** Also itemize the listed entries rsync left unchanged (`-ii`): what was not transferred is visible. */
  itemizeUnchanged?: boolean;
  dryRun?: boolean;
  progress?: boolean;
  /**
   * Source paths (relative, exact) rsync must never transfer, as anchored exclude rules (rsyncLiteral): a
   * `keep-newest` pull's left-out spellings, which would land in the kept file's local file.
   */
  exclude?: readonly string[];
  extra?: readonly string[];
}

/**
 * An exact path as an rsync pattern: rsync matches a pattern holding `*`, `?` or `[` as a wildcard pattern
 * (where a backslash escapes), any other literally; so those characters (and `\`) are escaped only then.
 */
export function rsyncLiteral(p: string): string {
  return /[*?[]/.test(p) ? p.replace(/[\\*?[]/g, (c) => `\\${c}`) : p;
}

/**
 * argv for a transfer of exactly the listed paths (`--files-from`, NUL-separated). No `-r`: a listed
 * directory is created, never descended into; no `--delete` (deletions are made from an explicit list).
 * `--files-from` implies `--relative` in GNU rsync and openrsync: missing parent directories are created.
 */
export function buildFilesFromArgs(a: RsyncFilesFromArgs): string[] {
  const args = ['-lptz', '--from0', `--files-from=${a.listFile}`, `--out-format=${RSYNC_OUT_FORMAT}`];
  if (a.itemizeUnchanged) args.push('-ii');
  if (a.ignoreExisting) args.push('--ignore-existing');
  if (a.dryRun) args.push('--dry-run');
  if (a.progress && !a.dryRun) args.push('--progress');
  for (const p of a.exclude ?? []) args.push(`--exclude=/${rsyncLiteral(p)}`);
  args.push(...(a.extra ?? []));
  args.push('-e', a.remoteShell, a.source, a.dest);
  return args;
}

/**
 * `--files-from` content for FileChange paths: NUL-separated, directories WITHOUT their trailing `/`
 * (openrsync and GNU rsync copy a `dir/` entry's whole contents). Paths must be relative and plain
 * (no empty, `.` or `..` segment, no NUL), else SYNC_BAD_PATH.
 */
export function filesFromList(paths: readonly string[]): string {
  return paths.map((p) => assertPlannedPath(p).replace(/\/$/, '')).join('\0') + '\0';
}

/** A FileChange path that stays inside the root (`dir/` allowed), else SYNC_BAD_PATH. */
export function assertPlannedPath(p: string): string {
  const bare = p.endsWith('/') ? p.slice(0, -1) : p;
  if (!bare || bare.startsWith('/') || bare.includes('\0') || bare.split('/').some((s) => s === '' || s === '.' || s === '..')) {
    throw new NavetteError('SYNC_BAD_PATH', `Refusing a file path outside the site root: ${JSON.stringify(p)}`);
  }
  return p;
}

// ---------------------------------------------------------------------------
// Itemize parsing
// ---------------------------------------------------------------------------

/** rsync escapes unprintable bytes in names as `\#ooo` (octal). */
export function unescapeRsyncName(name: string): string {
  if (!name.includes('\\#')) return name;
  const bytes: number[] = [];
  for (let i = 0; i < name.length; ) {
    const m = /^\\#([0-7]{3})/.exec(name.slice(i, i + 5));
    if (m) {
      bytes.push(parseInt(m[1]!, 8));
      i += 5;
    } else {
      const cp = name.codePointAt(i)!;
      const ch = String.fromCodePoint(cp);
      bytes.push(...Buffer.from(ch, 'utf8'));
      i += ch.length;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

const ITEM_RE = /^([<>ch.][fdLDS][^|]{5,11})\|(\d+)\|(.*)$/;
const DELETE_RE = /^\*deleting(?:\s*\|\d+\|(.*)|\s+(.*))$/;

export interface ParsedItem {
  change?: FileChange;
  /**
   * A source entry the line names (any itemize line but `*deleting` and `./`, unchanged ones included):
   * with `-ii`, every source entry (directories end with `/`).
   */
  entry?: { path: string; kind: FileKind };
  /** True when the line was an itemize/deleting line (even if it produced no change, e.g. attrs only). */
  matched: boolean;
}

/** Parse one stdout line of an rsync run using RSYNC_OUT_FORMAT (GNU rsync or openrsync). */
export function parseItemizeLine(line: string): ParsedItem {
  const del = DELETE_RE.exec(line);
  if (del) {
    const raw = del[1] ?? del[2] ?? '';
    if (!raw) return { matched: true };
    const path = unescapeRsyncName(raw);
    return { matched: true, change: { path, action: 'delete', kind: path.endsWith('/') ? 'dir' : 'file', bytes: 0 } };
  }
  const m = ITEM_RE.exec(line);
  if (!m) return { matched: false };
  const item = m[1]!;
  const size = Number(m[2]);
  const path = unescapeRsyncName(m[3]!);
  if (path === './' || path === '.') return { matched: true };
  const updateType = item[0]!;
  const kind = kindOf(item[1]!);
  const entry = { path, kind };
  if (updateType === '.') return { matched: true, entry }; // attributes only (or unchanged), nothing transferred
  const flags = item.slice(2);
  const action: FileAction = /^\++$/.test(flags.trim()) ? 'add' : 'update';
  const transfers = (updateType === '<' || updateType === '>') && kind === 'file';
  return { matched: true, entry, change: { path, action, kind, bytes: transfers ? size : 0 } };
}

function kindOf(c: string): FileKind {
  switch (c) {
    case 'f':
      return 'file';
    case 'd':
      return 'dir';
    case 'L':
      return 'symlink';
    default:
      return 'other';
  }
}

export function emptyCounts(): FileChangeCounts {
  return { add: 0, update: 0, delete: 0, dirsAdded: 0, dirsDeleted: 0 };
}

export function countChange(counts: FileChangeCounts, c: FileChange): void {
  if (c.kind === 'dir') {
    if (c.action === 'add') counts.dirsAdded++;
    else if (c.action === 'delete') counts.dirsDeleted++;
    return;
  }
  counts[c.action]++;
}

/** Parse a whole itemized output (dry run) into a change set. */
export function parseItemizeOutput(text: string): FileChangeSet {
  const changes: FileChange[] = [];
  for (const line of text.split(/\r?\n/)) {
    const { change } = parseItemizeLine(line);
    if (change) changes.push(change);
  }
  return summarizeChanges(changes);
}

export function summarizeChanges(changes: FileChange[]): FileChangeSet {
  const counts = emptyCounts();
  let bytes = 0;
  for (const c of changes) {
    countChange(counts, c);
    bytes += c.bytes;
  }
  return { changes, counts, bytes };
}

// ---------------------------------------------------------------------------
// Progress parsing (per-file `--progress`, both flavours; GNU `--info=progress2` too)
// ---------------------------------------------------------------------------

export interface ProgressLine {
  /** Bytes of the current file so far (or total so far for progress2). */
  bytes: number;
  percent: number;
  /** Present on the final line of a file: `(xfer#N, to-check=a/b)` / `(xfr#N, to-chk=a/b)`. */
  done?: { index: number; remaining: number; total: number };
}

const PROGRESS_RE =
  /^\s*([\d,]+)\s+(\d{1,3})%\s+\S+\s+\d+:\d{2}:\d{2}(?:\s+\((?:xfer|xfr)#(\d+),\s*(?:to-check|to-chk|ir-chk)=(\d+)\/(\d+)\))?\s*$/;

export function parseProgressLine(line: string): ProgressLine | undefined {
  const m = PROGRESS_RE.exec(line);
  if (!m) return undefined;
  const out: ProgressLine = { bytes: Number(m[1]!.replace(/,/g, '')), percent: Number(m[2]) };
  if (m[3] !== undefined) out.done = { index: Number(m[3]), remaining: Number(m[4]), total: Number(m[5]) };
  return out;
}

/**
 * Accumulates per-file progress lines into overall transferred bytes.
 * A file's last line carries `(xfer#N...)`; its bytes are then added to the completed total.
 */
export class TransferProgress {
  private completed = 0;
  private current = 0;

  /** Returns the overall bytes after this line, or undefined if the line is not a progress line. */
  push(line: string): number | undefined {
    const p = parseProgressLine(line);
    if (!p) return undefined;
    if (p.done) {
      this.completed += p.bytes;
      this.current = 0;
    } else {
      this.current = p.bytes;
    }
    return this.completed + this.current;
  }

  get bytes(): number {
    return this.completed + this.current;
  }
}

// ---------------------------------------------------------------------------
// stderr of a --files-from run: vanished source files vs other errors
// ---------------------------------------------------------------------------

/**
 * A listed source file that no longer exists, by wording (captured 2026-12-09):
 * - openrsync, exit 23 (it never uses 24), when it builds the file list and when it opens the file:
 *   `rsync(<pid>): error: <path>: stat: No such file or directory`,
 *   `rsync(<pid>): error: <path>: open (2) in <dir>: No such file or directory`;
 * - GNU rsync 3.x sender: `rsync: [sender] link_stat "<abs path>" failed: No such file or directory (2)`
 *   (exit 23), `file has vanished: "<abs path>"` (exit 24).
 */
const VANISHED_RES = [
  /^rsync(?:\(\d+\))?: error: (.+): l?stat: No such file or directory$/,
  /^rsync(?:\(\d+\))?: error: (.+): open \(2\) in .*: No such file or directory$/,
  /^rsync: (?:\[sender\] )?link_stat "(.+)" failed: No such file or directory \(2\)$/,
  /^file has vanished: "(.+)"$/,
];
/** An rsync error or warning line (GNU rsync and openrsync). */
const RSYNC_PROBLEM_RE = /^(?:rsync(?:\(\d+\))?:|rsync (?:error|warning):|file has vanished:)/;
/**
 * Lines that are no error of their own: GNU's end-of-run summaries, and warnings (they do not make the exit
 * code), e.g. openrsync's `warning: sender has empty file list: exiting` after a missing listed entry.
 */
const RSYNC_NOT_AN_ERROR_RE =
  /^(?:rsync (?:error: some files\/attrs were not transferred|warning: some files vanished before they could be transferred)|rsync(?:\(\d+\))?: warning:)/;

/**
 * Classifies one stderr line of a `--files-from` run over `listed`: `{ vanished }` = the listed source path
 * (as listed, without a trailing `/`) that rsync reported missing; `{ error: true }` = any other rsync
 * error line; undefined = not rsync's (ssh chatter), a warning or a GNU end-of-run summary. A message names the
 * path as listed (openrsync) or absolute (GNU rsync): it is matched to the longest listed path it ends with.
 */
export function rsyncStderrClassifier(listed: readonly string[]): (line: string) => { vanished: string } | { error: true } | undefined {
  const bare = new Set(listed.map((p) => p.replace(/\/$/, '')));
  const toListed = (named: string): string | undefined => {
    const name = unescapeRsyncName(named);
    if (bare.has(name)) return name;
    // `/abs/root/sub/f.txt`: try `abs/root/sub/f.txt`, `root/sub/f.txt`, `sub/f.txt`, `f.txt` (longest first).
    for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) {
      const tail = name.slice(i + 1);
      if (bare.has(tail)) return tail;
    }
    return undefined;
  };
  return (raw) => {
    const line = raw.trimEnd();
    if (!RSYNC_PROBLEM_RE.test(line) || RSYNC_NOT_AN_ERROR_RE.test(line)) return undefined;
    const named = VANISHED_RES.map((re) => re.exec(line)?.[1]).find((m) => m !== undefined);
    const p = named === undefined ? undefined : toListed(named);
    return p === undefined ? { error: true } : { vanished: p };
  };
}

/** rsyncStderrClassifier over whole lines: the vanished listed paths (each once) and the other problem lines. */
export function rsyncStderrProblems(lines: readonly string[], listed: readonly string[]): { vanished: string[]; errors: string[] } {
  const classify = rsyncStderrClassifier(listed);
  const vanished = new Set<string>();
  const errors: string[] = [];
  for (const line of lines) {
    const c = classify(line);
    if (c && 'vanished' in c) vanished.add(c.vanished);
    else if (c) errors.push(line);
  }
  return { vanished: [...vanished], errors };
}

/** rsync exit codes worth explaining. 24 (vanished source files) is treated as a warning. */
export function describeRsyncExit(code: number | null): string {
  switch (code) {
    case 1:
      return 'syntax or usage error';
    case 2:
      return 'protocol incompatibility';
    case 5:
      return 'error starting client-server protocol';
    case 10:
      return 'error in socket I/O';
    case 11:
      return 'error in file I/O';
    case 12:
      return 'error in rsync protocol data stream';
    case 20:
      return 'interrupted';
    case 23:
      return 'partial transfer due to error';
    case 24:
      return 'some source files vanished during the transfer';
    case 30:
      return 'timeout in data send/receive';
    case 255:
      return 'ssh connection failed';
    default:
      return `exit code ${code}`;
  }
}
