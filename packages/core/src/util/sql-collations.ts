/*
 * Collation names one database server writes into a dump and another one rejects (T86).
 *
 * - MySQL 8 tables default to utf8mb4_0900_ai_ci. MariaDB before 11.4 and MySQL 5.x stop the
 *   import with `ERROR 1273 Unknown collation`. (MariaDB 11.4.5+ knows the utf8mb4_0900_* names.)
 * - MariaDB 10.10+ writes utf8mb4_uca1400_* names, MariaDB 10.2+ also *_nopad_* names. MySQL never
 *   had them.
 *
 * - DDEV's import-db (v1.25) only rewrites `COLLATE[= ]utf8mb4_0900_ai_ci` / `utf8mb4_uca1400_ai_ci`
 *   lines itself: not utf8mb4_0900_bin / _as_cs, nor `collation_connection = ...` before triggers
 *   and routines, which still stop the import.
 *
 * Before a dump goes into a local server, the names that server does not know are rewritten.
 * Rewrites happen only where SQL names a collation (`COLLATE x`, `COLLATE=x`,
 * `collation_connection = x`, ...) inside DDL statements (CREATE / ALTER / SET, `/*!NNNNN ...*\/`
 * included). Row data (INSERT / REPLACE / anything else), string literals, quoted identifiers and
 * comments are never touched.
 *
 * Streaming and byte-exact: Buffers are split into lines at LF, chunk boundaries can fall anywhere.
 * Only DDL lines are buffered whole and decoded, as latin1 (one char per byte, so every byte of a
 * line round-trips unchanged). Other lines pass through as they arrive, never buffered beyond
 * their first bytes (an INSERT line can be many MB).
 */
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import path from 'node:path';
import { Transform, Writable } from 'node:stream';
import type { TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import type { JobContext } from '../jobs/index.js';

/** The server a dump is imported into (a site's `runtime.database`, or what a remote reports). */
export interface DbServer {
  type: 'mysql' | 'mariadb';
  version: string;
}

/**
 * The server behind a version string as `SELECT VERSION()` or mysqli's `server_info` report it:
 * `8.0.36`, `8.0.36-0ubuntu0.22.04.1`, `10.11.6-MariaDB-1:10.11.6+maria~ubu2204`,
 * `5.5.5-10.11.6-MariaDB-log` (the old replication prefix MariaDB sends to clients), `11.8.2-MariaDB`.
 * MariaDB names itself; anything else that starts with a version is MySQL. Undefined when unreadable.
 */
export function dbServerFromVersion(raw: string | null | undefined): DbServer | undefined {
  if (typeof raw !== 'string') return undefined;
  const mariadb = /mariadb/i.test(raw);
  const s = mariadb ? raw.trim().replace(/^5\.5\.5-(?=\d)/, '') : raw.trim();
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(s);
  if (!m) return undefined;
  return { type: mariadb ? 'mariadb' : 'mysql', version: m.slice(1).filter((p) => p !== undefined).join('.') };
}

/** Where a collation name comes from: MySQL 8 (utf8mb4_0900_*) or MariaDB (uca1400, nopad). */
export type CollationFamily = 'mysql8' | 'mariadb';

export interface CollationRule {
  family: CollationFamily;
  /** Readable form of the names it matches, e.g. `utf8mb4_0900_*`. */
  label: string;
  /** Anchored, case-insensitive. */
  re: RegExp;
  /** Replacement (may use `$1`... from `re`). */
  to: string;
  /** Readable replacement when `to` uses groups. */
  toLabel?: string;
}

const MYSQL8_RULES: CollationRule[] = [
  { family: 'mysql8', label: 'utf8mb4_0900_bin', re: /^utf8mb4_0900_bin$/i, to: 'utf8mb4_bin' },
  // utf8mb4_0900_ai_ci / _as_ci / _as_cs, and the language ones (utf8mb4_de_pb_0900_ai_ci, ...).
  { family: 'mysql8', label: 'utf8mb4_0900_*', re: /^utf8mb4_(?:[a-z]+_)*0900_[a-z0-9_]+$/i, to: 'utf8mb4_unicode_520_ci' },
];

const ucaRules = (utf8mb4To: string): CollationRule[] => [
  { family: 'mariadb', label: 'utf8mb4_uca1400_*', re: /^utf8mb4_uca1400_[a-z0-9_]+$/i, to: utf8mb4To },
  { family: 'mariadb', label: 'utf8mb3_uca1400_*', re: /^utf8mb3_uca1400_[a-z0-9_]+$/i, to: 'utf8mb3_unicode_520_ci' },
];

const NOPAD_RULES: CollationRule[] = [
  // utf8mb4_unicode_520_nopad_ci -> utf8mb4_unicode_520_ci, utf8mb4_general_nopad_ci -> utf8mb4_general_ci
  { family: 'mariadb', label: '*_nopad_ci', re: /^([a-z0-9]+)_([a-z0-9_]+?)_nopad_ci$/i, to: '$1_$2_ci', toLabel: '*_ci' },
  { family: 'mariadb', label: '*_nopad_bin', re: /^([a-z0-9]+)_nopad_bin$/i, to: '$1_bin', toLabel: '*_bin' },
];

/** Numeric `major.minor` comparison: `a` >= `b`. */
function atLeast(a: string, b: string): boolean {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

/**
 * MariaDB knows MySQL 8's utf8mb4_0900_* names from 11.4.5 and 11.7.2 (11.5 and 11.6 never got
 * them). A bare `major.minor` (a site's runtime, a DDEV image) stands for that series' latest
 * release; a remote reports its exact one (T89), so a release before them is translated for.
 */
function mariadbKnows0900(v: string): boolean {
  if (!atLeast(v, '11.4')) return false;
  if (v.split('.').length < 3 || atLeast(v, '11.8')) return true;
  if (atLeast(v, '11.7')) return atLeast(v, '11.7.2');
  return !atLeast(v, '11.5') && atLeast(v, '11.4.5');
}

/**
 * Collation names `target` does not know, with their replacement:
 * - MySQL 8+: MariaDB's utf8mb4_uca1400_* -> utf8mb4_0900_ai_ci, *_nopad_* -> the PAD SPACE one.
 * - MySQL < 8: utf8mb4_0900_bin -> utf8mb4_bin, other utf8mb4_0900_* -> utf8mb4_unicode_520_ci;
 *   uca1400 -> utf8mb4_unicode_520_ci; nopad as above.
 * - MariaDB < 11.4: the utf8mb4_0900_* ones as for MySQL < 8 (11.4.5+ has them natively, see
 *   mariadbKnows0900 for exact releases).
 * - MariaDB < 10.10: uca1400 -> utf8mb4_unicode_520_ci. MariaDB < 10.2: nopad as above.
 */
export function collationRulesFor(target: DbServer): CollationRule[] {
  const v = target.version;
  if (target.type === 'mysql') {
    return atLeast(v, '8.0')
      ? [...ucaRules('utf8mb4_0900_ai_ci'), ...NOPAD_RULES]
      : [...MYSQL8_RULES, ...ucaRules('utf8mb4_unicode_520_ci'), ...NOPAD_RULES];
  }
  return [
    ...(mariadbKnows0900(v) ? [] : MYSQL8_RULES),
    ...(atLeast(v, '10.10') ? [] : ucaRules('utf8mb4_unicode_520_ci')),
    ...(atLeast(v, '10.2') ? [] : NOPAD_RULES),
  ];
}

/** The replacement for one collation name, or undefined when `rules` leave it alone. */
export function translateCollationName(name: string, rules: readonly CollationRule[]): { to: string; rule: CollationRule } | undefined {
  for (const rule of rules) {
    if (rule.re.test(name)) return { to: name.replace(rule.re, rule.to).toLowerCase(), rule };
  }
  return undefined;
}

const serverLabel = (s: DbServer): string => `${s.type === 'mysql' ? 'MySQL' : 'MariaDB'} ${s.version}`;

/**
 * One line for a runtime-change plan switching `from` -> `to`: what the import translates, or
 * undefined when `to` knows every collation `from` can write.
 */
export function collationSwitchNote(from: DbServer, to: DbServer): string | undefined {
  const family: CollationFamily = from.type === 'mysql' ? 'mysql8' : 'mariadb';
  const rules = collationRulesFor(to).filter((r) => r.family === family);
  if (from.type === 'mysql' && !atLeast(from.version, '8.0')) return undefined; // MySQL 5.x writes no 0900 names
  if (rules.length === 0) return undefined;
  const what = family === 'mysql8' ? 'MySQL 8 collations' : 'MariaDB-only collations';
  const map = rules.map((r) => `${r.label} → ${r.toLabel ?? r.to}`).join(', ');
  return `${what} that ${serverLabel(to)} does not know are translated during the import (${map})`;
}

// ---------------------------------------------------------------------------
// Streaming translation
// ---------------------------------------------------------------------------

const LF = 0x0a;
const CR = 0x0d;
const TAB = 0x09;
const SPACE = 0x20;
const BANG = 0x21;
const DQUOTE = 0x22;
const HASH = 0x23;
const DOLLAR = 0x24;
const SQUOTE = 0x27;
const STAR = 0x2a;
const DASH = 0x2d;
const SLASH = 0x2f;
const EQ = 0x3d;
const UPPER_M = 0x4d;
const BACKSLASH = 0x5c;
const UNDERSCORE = 0x5f;
const BACKTICK = 0x60;

/** A line is classified from at most this many bytes; a non-DDL line longer than that streams. */
const HEAD_BYTES = 4096;
/** Statements whose collation clauses are rewritten (also inside `/*!NNNNN ...*\/`). */
const DDL_KEYWORDS = new Set(['CREATE', 'ALTER', 'SET']);
/** A collation name follows these words (after blanks and `=`). */
const COLLATION_KEYS = new Set(['collate', 'collation_connection', 'collation_database', 'collation_server']);

const isBlank = (c: number): boolean => c === SPACE || c === TAB || c === CR || c === LF;
const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;
const isLetter = (c: number): boolean => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
const isWordChar = (c: number): boolean => isLetter(c) || isDigit(c) || c === UNDERSCORE || c === DOLLAR || c >= 0x80;

/** `-- ` (dash dash + blank or end of line) or `#`: the rest of the line is a comment. */
function isLineComment(text: string, i: number): boolean {
  const c = text.charCodeAt(i);
  if (c === HASH) return true;
  if (c !== DASH || text.charCodeAt(i + 1) !== DASH) return false;
  return i + 2 >= text.length || isBlank(text.charCodeAt(i + 2));
}

/** Plain `/* ... *\/` comment (not an executable `/*!` or `/*M!` one) at `i`. */
function isPlainBlockComment(text: string, i: number): boolean {
  if (text.charCodeAt(i) !== SLASH || text.charCodeAt(i + 1) !== STAR) return false;
  const c = text.charCodeAt(i + 2);
  return c !== BANG && !(c === UPPER_M && text.charCodeAt(i + 3) === BANG);
}

/** Index after an executable comment opener (`/*!NNNNN`, `/*M!NNNNN`) at `i`, or `i`. */
function skipExecOpener(text: string, i: number): number {
  let j = i;
  if (text.startsWith('/*!', j)) j += 3;
  else if (text.startsWith('/*M!', j)) j += 4;
  else return i;
  while (j < text.length && isDigit(text.charCodeAt(j))) j++;
  return j;
}

/** First keyword of a statement at `i` (blanks and executable comment openers skipped), upper-cased. */
function keywordAt(text: string, i: number): { word: string; end: number } {
  for (;;) {
    while (i < text.length && isBlank(text.charCodeAt(i))) i++;
    const j = skipExecOpener(text, i);
    if (j === i) break;
    i = j;
  }
  let j = i;
  while (j < text.length && isLetter(text.charCodeAt(j))) j++;
  return { word: text.slice(i, j).toUpperCase(), end: j };
}

/** `text` ends with `delimiter`, trailing blanks ignored. */
function endsWithDelimiter(text: string, delimiter: string): boolean {
  let e = text.length;
  while (e > 0 && isBlank(text.charCodeAt(e - 1))) e--;
  return e >= delimiter.length && text.startsWith(delimiter, e - delimiter.length);
}

/** Same as endsWithDelimiter on raw bytes (only the end of the line is decoded). */
function bufferEndsWithDelimiter(buf: Buffer, delimiter: string): boolean {
  let e = buf.length;
  while (e > 0 && isBlank(buf[e - 1]!)) e--;
  return e >= delimiter.length && buf.toString('latin1', e - delimiter.length, e) === delimiter;
}

export interface CollationCount {
  /** As found in the dump, lower-cased. */
  from: string;
  to: string;
  family: CollationFamily;
  count: number;
}

interface Edit {
  start: number;
  end: number;
  to: string;
}

/**
 * Transform (Buffer in, Buffer out) rewriting the collation names `rules` match in DDL statements;
 * every other byte passes through unchanged. Statements are followed line by line: one whose first
 * keyword (after blanks and `/*!NNNNN`) is CREATE, ALTER or SET is DDL and lexed (quotes, comments,
 * delimiter); any other one (INSERT, REPLACE, ...) passes through untouched until a line ends with
 * the delimiter. `DELIMITER xx` lines (routines, triggers) are followed.
 */
export class CollationTranslator extends Transform {
  /** Collation names rewritten so far. */
  total = 0;
  private readonly byName = new Map<string, CollationCount>();
  private stmt: 'none' | 'ddl' | 'other' = 'none';
  private delimiter = ';';
  // Lexer state (inside a DDL statement, or between statements), carried across lines.
  private quote = 0;
  private blockComment = false;
  /** The previous word asks for a collation name (blanks and `=` keep it). */
  private expect = false;
  // The current line while it spans chunks.
  private held: Buffer[] = [];
  private heldBytes = 0;
  private headChecked = false;
  /** The rest of a long non-DDL line passes through as it arrives. */
  private streaming = false;
  private tail = '';

  constructor(
    private readonly rules: readonly CollationRule[],
    private readonly opts: { onTranslate?: () => void } = {},
  ) {
    super();
  }

  /** What was rewritten, per collation name found. */
  get counts(): CollationCount[] {
    return [...this.byName.values()];
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    let pos = 0;
    let run = 0; // unchanged bytes from `run` to `pos` are pushed in one piece
    const flushRun = (upTo: number): void => {
      if (upTo > run) this.push(chunk.subarray(run, upTo));
      run = upTo;
    };
    try {
      while (pos < chunk.length) {
        const nl = chunk.indexOf(LF, pos);
        const end = nl === -1 ? chunk.length : nl + 1;
        if (this.streaming) {
          this.trackTail(chunk.subarray(pos, end));
          if (nl !== -1) this.endStreamedLine();
        } else if (this.heldBytes === 0 && nl !== -1) {
          const line = chunk.subarray(pos, end);
          const out = this.processLine(line);
          if (out !== line) {
            flushRun(pos);
            this.push(out);
            run = end;
          }
        } else {
          flushRun(pos);
          run = end;
          this.held.push(chunk.subarray(pos, end));
          this.heldBytes += end - pos;
          if (nl !== -1) {
            this.push(this.processLine(this.takeHeld()));
          } else if (!this.headChecked && this.heldBytes >= HEAD_BYTES) {
            this.headChecked = true;
            const head = Buffer.concat(this.held, this.heldBytes);
            this.held = [head];
            if (this.startsDataLine(head)) {
              this.takeHeld();
              this.streaming = true;
              this.trackTail(head);
              this.push(head);
            }
          }
        }
        pos = end;
      }
      flushRun(chunk.length);
      cb();
    } catch (err) {
      cb(err as Error);
    }
  }

  override _flush(cb: TransformCallback): void {
    try {
      if (this.heldBytes > 0) this.push(this.processLine(this.takeHeld()));
      cb();
    } catch (err) {
      cb(err as Error);
    }
  }

  private takeHeld(): Buffer {
    const line = this.held.length === 1 ? this.held[0]! : Buffer.concat(this.held, this.heldBytes);
    this.held = [];
    this.heldBytes = 0;
    this.headChecked = false;
    return line;
  }

  /** Keep the last non-blank bytes of a streamed line (the delimiter check needs nothing else). */
  private trackTail(piece: Buffer): void {
    let e = piece.length;
    while (e > 0 && isBlank(piece[e - 1]!)) e--;
    if (e === 0) return;
    this.tail = (this.tail + piece.toString('latin1', Math.max(0, e - 16), e)).slice(-16);
  }

  private endStreamedLine(): void {
    this.streaming = false;
    if (this.stmt === 'other' && endsWithDelimiter(this.tail, this.delimiter)) this.endStatement();
    this.tail = '';
  }

  private endStatement(): void {
    this.stmt = 'none';
    this.quote = 0;
    this.blockComment = false;
    this.expect = false;
  }

  /**
   * The line (its first bytes) is part of a non-DDL statement: it passes through unread. Marks a
   * new statement as such. False while that is unknown (DDL, comment, DELIMITER, blank head).
   */
  private startsDataLine(line: Buffer): boolean {
    if (this.stmt === 'other') return true;
    if (this.stmt === 'ddl' || this.blockComment) return false;
    const head = line.toString('latin1', 0, Math.min(line.length, HEAD_BYTES));
    let i = 0;
    while (i < head.length && isBlank(head.charCodeAt(i))) i++;
    if (i >= head.length || isLineComment(head, i) || isPlainBlockComment(head, i)) return false;
    const kw = keywordAt(head, i);
    if (kw.end >= head.length || kw.word === 'DELIMITER' || DDL_KEYWORDS.has(kw.word)) return false;
    this.stmt = 'other';
    return true;
  }

  /** One whole line (with its LF, if any): the same Buffer when nothing changes. */
  private processLine(line: Buffer): Buffer {
    if (this.startsDataLine(line)) {
      if (bufferEndsWithDelimiter(line, this.delimiter)) this.endStatement();
      return line;
    }
    const text = line.toString('latin1');
    const edits: Edit[] = [];
    this.lexLine(text, edits);
    if (edits.length === 0) return line;
    let out = '';
    let at = 0;
    for (const e of edits) {
      out += text.slice(at, e.start) + e.to;
      at = e.end;
    }
    return Buffer.from(out + text.slice(at), 'latin1');
  }

  /** Follow statements through one decoded line, collecting the rewrites of DDL parts. */
  private lexLine(text: string, edits: Edit[]): void {
    const n = text.length;
    let i = 0;
    while (i < n) {
      if (this.stmt === 'other') {
        if (endsWithDelimiter(text, this.delimiter)) this.endStatement();
        return;
      }
      if (this.stmt === 'ddl') {
        i = this.lexDdl(text, i, edits);
        continue;
      }
      // Between statements: blanks, comments, DELIMITER, or the first keyword of the next one.
      if (this.blockComment) {
        const e = text.indexOf('*/', i);
        if (e === -1) return;
        this.blockComment = false;
        i = e + 2;
        continue;
      }
      while (i < n && isBlank(text.charCodeAt(i))) i++;
      if (i >= n || isLineComment(text, i)) return;
      if (isPlainBlockComment(text, i)) {
        this.blockComment = true;
        i += 2;
        continue;
      }
      const kw = keywordAt(text, i);
      if (kw.word === 'DELIMITER') {
        const d = /^[ \t]+(\S+)/.exec(text.slice(kw.end))?.[1];
        if (d) this.delimiter = d;
        return;
      }
      this.stmt = DDL_KEYWORDS.has(kw.word) ? 'ddl' : 'other';
    }
  }

  /** Lex DDL from `i` to the delimiter (statement ends, returns the index after it) or the line end. */
  private lexDdl(text: string, i: number, edits: Edit[]): number {
    const n = text.length;
    const d = this.delimiter;
    const d0 = d.charCodeAt(0);
    let quoteStart = -1; // a quoted collation name (`COLLATE 'x'`) opened on this line
    while (i < n) {
      const c = text.charCodeAt(i);
      if (this.quote !== 0) {
        if (c === BACKSLASH && this.quote !== BACKTICK) {
          i += 2;
        } else if (c !== this.quote) {
          i++;
        } else if (text.charCodeAt(i + 1) === c) {
          i += 2; // doubled quote
        } else {
          if (quoteStart >= 0) this.candidate(text, quoteStart, i, edits);
          this.quote = 0;
          quoteStart = -1;
          i++;
        }
        continue;
      }
      if (this.blockComment) {
        const e = text.indexOf('*/', i);
        if (e === -1) return n;
        this.blockComment = false;
        i = e + 2;
        continue;
      }
      if (c === d0 && text.startsWith(d, i)) {
        this.endStatement();
        return i + d.length;
      }
      if (c === SQUOTE || c === DQUOTE || c === BACKTICK) {
        this.quote = c;
        quoteStart = this.expect && c !== BACKTICK ? i + 1 : -1;
        this.expect = false;
        i++;
        continue;
      }
      if (isPlainBlockComment(text, i)) {
        this.blockComment = true;
        i += 2;
        continue;
      }
      const j = skipExecOpener(text, i);
      if (j !== i) {
        i = j;
        continue;
      }
      if (isLineComment(text, i)) return n;
      if (isWordChar(c)) {
        let e = i + 1;
        while (e < n && isWordChar(text.charCodeAt(e))) e++;
        if (this.expect) this.candidate(text, i, e, edits);
        this.expect = COLLATION_KEYS.has(text.slice(i, e).toLowerCase());
        i = e;
        continue;
      }
      if (c !== EQ && !isBlank(c)) this.expect = false;
      i++;
    }
    return n;
  }

  private candidate(text: string, start: number, end: number, edits: Edit[]): void {
    if (end - start > 64) return;
    const name = text.slice(start, end);
    const hit = translateCollationName(name, this.rules);
    if (!hit) return;
    edits.push({ start, end, to: hit.to });
    this.total++;
    const key = name.toLowerCase();
    const seen = this.byName.get(key);
    if (seen) seen.count++;
    else this.byName.set(key, { from: key, to: hit.to, family: hit.rule.family, count: 1 });
    this.opts.onTranslate?.();
  }
}

// ---------------------------------------------------------------------------
// Dump files
// ---------------------------------------------------------------------------

async function isGzipFile(file: string): Promise<boolean> {
  const fh = await open(file, 'r');
  try {
    const magic = Buffer.alloc(2);
    const { bytesRead } = await fh.read(magic, 0, 2, 0);
    return bytesRead === 2 && magic[0] === 0x1f && magic[1] === 0x8b;
  } finally {
    await fh.close();
  }
}

type Stage = NodeJS.ReadableStream | NodeJS.ReadWriteStream | NodeJS.WritableStream;
const runPipeline = pipeline as (...args: unknown[]) => Promise<void>;

async function readStages(file: string): Promise<Stage[]> {
  return (await isGzipFile(file)) ? [createReadStream(file), createGunzip()] : [createReadStream(file)];
}

/** True as soon as `rules` rewrite one collation name of the dump (plain or gzip); reads no further. */
export async function dumpNeedsCollationTranslation(file: string, rules: readonly CollationRule[], signal?: AbortSignal): Promise<boolean> {
  if (rules.length === 0) return false;
  const found = new AbortController();
  const translator = new CollationTranslator(rules, { onTranslate: () => found.abort() });
  const discard = new Writable({ write: (_c, _e, cb) => cb() });
  const stages = await readStages(file);
  try {
    await runPipeline(...stages, translator, discard, { signal: signal ? AbortSignal.any([signal, found.signal]) : found.signal });
  } catch (err) {
    if (!found.signal.aborted) throw err;
  }
  return translator.total > 0;
}

/** Write `src` (plain or gzip) to `dest` as plain SQL with the collation names `rules` match rewritten. */
export async function translateDumpCollations(
  src: string,
  dest: string,
  rules: readonly CollationRule[],
  signal?: AbortSignal,
): Promise<{ total: number; counts: CollationCount[] }> {
  const translator = new CollationTranslator(rules);
  const stages = await readStages(src);
  try {
    await runPipeline(...stages, translator, createWriteStream(dest, { mode: 0o600 }), ...(signal ? [{ signal }] : []));
  } catch (err) {
    await rm(dest, { force: true });
    throw err;
  }
  return { total: translator.total, counts: translator.counts };
}

/** "Translated 42 MySQL 8 collations for MariaDB 10.11 (utf8mb4_0900_ai_ci → utf8mb4_unicode_520_ci ×42)". */
export function collationLogLine(total: number, counts: readonly CollationCount[], target: DbServer): string {
  const families = new Set(counts.map((c) => c.family));
  const what = families.size > 1 ? 'MySQL 8 and MariaDB' : families.has('mysql8') ? 'MySQL 8' : 'MariaDB';
  const detail = counts.map((c) => `${c.from} → ${c.to} ×${c.count}`).join(', ');
  return `Translated ${total} ${what} collation${total === 1 ? '' : 's'} for ${serverLabel(target)} (${detail})`;
}

/**
 * Before importing `src` (plain or gzip) into a `target` server: when the dump names collations
 * `target` does not know, writes a translated plain-SQL copy next to it, logs one info line with
 * the count and returns the copy's path (import it, then delete it). Undefined when nothing
 * applies: no copy written, nothing logged.
 */
export async function translatedDumpFor(src: string, target: DbServer, ctx: JobContext): Promise<string | undefined> {
  const rules = collationRulesFor(target);
  if (!(await dumpNeedsCollationTranslation(src, rules, ctx.signal))) return undefined;
  const base = path.basename(src).replace(/(?:\.sql)?(?:\.gz)?$/i, '');
  const dest = path.join(path.dirname(src), `${base}.collations-${randomBytes(4).toString('hex')}.sql`);
  const { total, counts } = await translateDumpCollations(src, dest, rules, ctx.signal);
  ctx.info(collationLogLine(total, counts, target));
  return dest;
}
