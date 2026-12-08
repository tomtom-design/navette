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
  extra?: readonly string[];
}

/**
 * argv for a docroot transfer. `-rlpt` (no owner/group: pointless as non-root and noisy on shared
 * hosts), `-z` compression, itemized out-format for parsing.
 */
export function buildRsyncArgs(a: RsyncTransferArgs): string[] {
  const args = ['-rlptz', `--out-format=${RSYNC_OUT_FORMAT}`];
  if (a.dryRun) args.push('--dry-run');
  if (a.delete) args.push('--delete');
  if (a.progress && !a.dryRun) args.push('--progress');
  args.push(...filterArgs(a.filters ?? []));
  args.push(...(a.extra ?? []));
  args.push('-e', a.remoteShell, a.source, a.dest);
  return args;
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
  if (updateType === '.') return { matched: true }; // attributes only, nothing transferred
  const flags = item.slice(2);
  const action: FileAction = /^\++$/.test(flags.trim()) ? 'add' : 'update';
  const transfers = (updateType === '<' || updateType === '>') && kind === 'file';
  return { matched: true, change: { path, action, kind, bytes: transfers ? size : 0 } };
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
