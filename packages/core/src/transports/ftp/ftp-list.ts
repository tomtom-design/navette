/*
 * FTP directory listings: MLSD (RFC 3659 facts: exact UTC modify time, size, type, unix.mode) and the
 * LIST fallback, Unix `ls -l` style (times to the minute, or to the day for old files) or DOS/IIS style
 * (`MM-DD-YY  HH:MMAM  <DIR>|size  name`, IIS's default, which has no MLSD).
 *
 * Strict on purpose: a listing line that cannot be parsed fails the whole listing (FTP_LIST_UNSUPPORTED)
 * instead of being skipped, because a file missing from a source listing would be deleted on the
 * destination by a sync with delete.
 */
import { NavetteError } from '../../errors.js';
import type { EntryKind } from '../shared/tree.js';

export interface FtpListEntry {
  name: string;
  kind: EntryKind;
  /** Bytes (regular files; 0 otherwise). */
  size: number;
  /** Modification time, whole seconds since the epoch (UTC); 0 when the listing has none. */
  mtime: number;
  /** True when `mtime` is exact to the second (MLSD, MLST, MDTM); LIST times are minutes or days. */
  precise: boolean;
  /** Permission bits when the listing shows them. */
  mode?: number;
  /** Symlink target, when the listing shows it. */
  target?: string;
}

export type FtpListFormat = 'mlsd' | 'list';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** `YYYYMMDDHHMMSS[.sss]` (MLSD modify, MDTM answer) → unix seconds (UTC), or undefined. */
export function parseFtpTimeval(value: string): number | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.\d+)?$/.exec(value.trim());
  if (!m) return undefined;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 60) return undefined;
  return Math.floor(Date.UTC(y, mo - 1, d, h, mi, s) / 1000);
}

/** Unix seconds → `YYYYMMDDHHMMSS` (UTC), as MFMT / MDTM expect. */
export function formatFtpTimeval(seconds: number): string {
  const d = new Date(seconds * 1000);
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

/**
 * One MLSD/MLST entry line (`fact=value;fact=value; name`). Returns undefined for the `cdir`/`pdir`
 * entries (and `.`/`..`), null when the line is not in that format.
 */
export function parseMlsdLine(line: string): FtpListEntry | undefined | null {
  let facts: string;
  let name: string;
  if (line.startsWith(' ')) {
    facts = '';
    name = line.slice(1);
  } else {
    const sep = line.indexOf('; ');
    if (sep < 0) return null;
    facts = line.slice(0, sep + 1);
    name = line.slice(sep + 2);
  }
  if (name === '') return null;
  const entry: FtpListEntry = { name, kind: 'other', size: 0, mtime: 0, precise: false };
  let type: string | undefined;
  let size: number | undefined;
  for (const fact of facts.split(';')) {
    if (fact === '') continue;
    const eq = fact.indexOf('=');
    if (eq <= 0) return null;
    const key = fact.slice(0, eq).toLowerCase();
    const value = fact.slice(eq + 1);
    switch (key) {
      case 'type':
        type = value.toLowerCase();
        if (type.startsWith('os.unix=slink')) {
          const colon = value.indexOf(':');
          if (colon >= 0 && colon < value.length - 1) entry.target = value.slice(colon + 1);
        }
        break;
      case 'size':
      case 'sizd':
        if (/^\d+$/.test(value)) size = Number(value);
        break;
      case 'modify': {
        const t = parseFtpTimeval(value);
        if (t !== undefined) {
          entry.mtime = t;
          entry.precise = true;
        }
        break;
      }
      case 'unix.mode':
        if (/^[0-7]+$/.test(value)) entry.mode = parseInt(value, 8) & 0o7777;
        break;
      default:
        break;
    }
  }
  if (type === undefined) return null;
  if (type === 'cdir' || type === 'pdir' || name === '.' || name === '..') return undefined;
  if (type === 'file') entry.kind = 'file';
  else if (type === 'dir') entry.kind = 'dir';
  else if (type.startsWith('os.unix=slink') || type === 'os.unix=symlink') entry.kind = 'symlink';
  entry.size = entry.kind === 'file' ? (size ?? 0) : 0;
  return entry;
}

const UNIX_LINE_RE = new RegExp(
  '^([bcdlps-])' + // type
    '([r-][w-][xsS-][r-][w-][xsS-][r-][w-][xtT-])[+.@]?' + // permissions (+ ACL / SELinux marker)
    '\\s+\\d+' + // link count
    '\\s+(?:.*?)' + // owner and group (optional, may be numeric)
    '\\s+(\\d+(?:,\\s*\\d+)?)' + // size (or major, minor for devices)
    '\\s+(?:([A-Za-z]{3})\\s+(\\d{1,2})\\s+(\\d{1,2}:\\d{2}|\\d{4})|(\\d{4})-(\\d{2})-(\\d{2})\\s+(\\d{2}):(\\d{2}))' + // date
    ' (.+)$', // name
);

function modeFromPerms(p: string): number {
  let mode = 0;
  const bit = (i: number, ch: string, value: number): void => {
    if (p[i] === ch) mode |= value;
  };
  bit(0, 'r', 0o400);
  bit(1, 'w', 0o200);
  bit(3, 'r', 0o040);
  bit(4, 'w', 0o020);
  bit(6, 'r', 0o004);
  bit(7, 'w', 0o002);
  const exec = (c: string | undefined, x: number, special: number, setChars: [string, string]): void => {
    if (c === 'x') mode |= x;
    else if (c === setChars[0]) mode |= x | special;
    else if (c === setChars[1]) mode |= special;
  };
  exec(p[2], 0o100, 0o4000, ['s', 'S']);
  exec(p[5], 0o010, 0o2000, ['s', 'S']);
  exec(p[8], 0o001, 0o1000, ['t', 'T']);
  return mode;
}

/**
 * One Unix-style LIST line (`-rw-r--r-- 1 owner group 1234 Dec  8 14:40 name`). Returns undefined for
 * `.`/`..`, null when the line is not in that format. Times are read as UTC: to the minute for recent
 * files, to the day (midnight) for files older than about six months. A `Mmm dd HH:MM` date later than
 * tomorrow is last year's.
 */
export function parseUnixListLine(line: string, now: Date = new Date()): FtpListEntry | undefined | null {
  const m = UNIX_LINE_RE.exec(line);
  if (!m) return null;
  const [, typeChar, perms, sizeField, mon, day, timeOrYear, isoY, isoM, isoD, isoH, isoMin, rest] = m;
  let name = rest!;
  let mtime: number;
  if (mon !== undefined) {
    const month = MONTHS.indexOf(mon.toLowerCase());
    if (month < 0) return null;
    if (timeOrYear!.includes(':')) {
      const [h, mi] = timeOrYear!.split(':').map(Number) as [number, number];
      let year = now.getUTCFullYear();
      let t = Date.UTC(year, month, Number(day), h, mi);
      if (t > now.getTime() + 86_400_000) {
        year--;
        t = Date.UTC(year, month, Number(day), h, mi);
      }
      mtime = Math.floor(t / 1000);
    } else {
      mtime = Math.floor(Date.UTC(Number(timeOrYear), month, Number(day)) / 1000);
    }
  } else {
    mtime = Math.floor(Date.UTC(Number(isoY), Number(isoM) - 1, Number(isoD), Number(isoH), Number(isoMin)) / 1000);
  }
  const kind: EntryKind = typeChar === '-' ? 'file' : typeChar === 'd' ? 'dir' : typeChar === 'l' ? 'symlink' : 'other';
  let target: string | undefined;
  if (kind === 'symlink') {
    const arrow = name.indexOf(' -> ');
    if (arrow > 0) {
      target = name.slice(arrow + 4);
      name = name.slice(0, arrow);
    }
  }
  if (name === '.' || name === '..') return undefined;
  const size = kind === 'file' && /^\d+$/.test(sizeField!) ? Number(sizeField) : 0;
  return { name, kind, size, mtime, precise: false, mode: modeFromPerms(perms!), ...(target !== undefined ? { target } : {}) };
}

const DOS_LINE_RE = /^(\d{2})-(\d{2})-(\d{4}|\d{2})\s+(\d{1,2}):(\d{2})\s*([AaPp][Mm])?\s+(<DIR>|\d+)\s+(.+)$/;

/**
 * One DOS/IIS-style LIST line (`12-09-26  03:15PM       <DIR>          wp-content`, `12-09-2026  15:15
 * 1234 wp-config.php`): MM-DD-YY or MM-DD-YYYY, a 12-hour (AM/PM) or 24-hour time, `<DIR>` or the size,
 * then the name. Returns undefined for `.`/`..`, null when the line is not in that format or its date or
 * time is impossible. Read as UTC, to the minute (like Unix LIST times); two-digit years 70-99 are 19xx.
 */
export function parseDosListLine(line: string): FtpListEntry | undefined | null {
  const m = DOS_LINE_RE.exec(line);
  if (!m) return null;
  const [, mm, dd, yy, hh, mi, ampm, sizeOrDir, name] = m as unknown as [string, string, string, string, string, string, string | undefined, string, string];
  const month = Number(mm);
  const day = Number(dd);
  let year = Number(yy);
  if (yy.length === 2) year += year < 70 ? 2000 : 1900;
  let hour = Number(hh);
  const minute = Number(mi);
  if (ampm !== undefined) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (ampm.toUpperCase() === 'PM' ? 12 : 0);
  } else if (hour > 23) {
    return null;
  }
  if (month < 1 || month > 12 || day < 1 || minute > 59) return null;
  const t = Date.UTC(year, month - 1, day, hour, minute);
  if (new Date(t).getUTCDate() !== day) return null; // 02-31 would roll over into March
  if (name === '.' || name === '..') return undefined;
  const dir = sizeOrDir === '<DIR>';
  const size = dir ? 0 : Number(sizeOrDir);
  if (!Number.isSafeInteger(size)) return null;
  return { name, kind: dir ? 'dir' : 'file', size, mtime: Math.floor(t / 1000), precise: false };
}

/** A LIST line: Unix style, else DOS/IIS style (undefined: skipped; null: neither). */
function parseListLine(line: string, now: Date | undefined): FtpListEntry | undefined | null {
  const unix = parseUnixListLine(line, now);
  return unix === null ? parseDosListLine(line) : unix;
}

/**
 * A whole listing (`\r\n` or `\n` lines; blank and `total N` lines ignored). Throws FTP_LIST_UNSUPPORTED
 * when a line is in none of the formats (MLSD; for LIST, Unix or DOS/IIS style).
 */
export function parseFtpListing(text: string, format: FtpListFormat, opts: { now?: Date; where?: string } = {}): FtpListEntry[] {
  const out: FtpListEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    if (format === 'list' && /^total\s+\d+/i.test(line)) continue;
    const entry = format === 'mlsd' ? parseMlsdLine(line) : parseListLine(line, opts.now);
    if (entry === null) {
      throw new NavetteError(
        'FTP_LIST_UNSUPPORTED',
        `Cannot read the ${format === 'mlsd' ? 'MLSD' : 'LIST'} directory listing${opts.where ? ` of ${opts.where}` : ''}: unsupported line format ${JSON.stringify(line.slice(0, 120))}`,
      );
    }
    if (entry) out.push(entry);
  }
  return out;
}
